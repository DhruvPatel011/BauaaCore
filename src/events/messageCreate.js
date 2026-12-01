"use strict";

const { PermissionFlagsBits } = require("discord.js");

const { peekAIConfig } = require("../ai/aiConfigManager");
const { getRuntimeSettings, MOODS, usesRoastReply } = require("../ai/aiConfig");
const {
    getConversation, getConversationLanguage, saveConversation, setConversationLanguage,
} = require("../ai/conversationManager");
const { resolveLanguage } = require("../ai/languageDetector");
const { generateAIResponseStream } = require("../ai/geminiClient");
const { buildSystemPrompt } = require("../ai/prompt");
const { buildContext } = require("../ai/contextManager");
const {
    getLiveSearchHistory, getIndiaMusicChartLimit, fetchIndiaMusicChart, formatLiveSearchReply,
} = require("../ai/liveSearch");
const { getCustomInstructions } = require("../ai/instructionManager");
const memoryManager = require("../ai/memoryManager");
const usage = require("../ai/usageLimiter");
const { redactPrivateData, stripControlChars } = require("../ai/contentFilters");
const { splitMessage, SHORT_CHAT_TYPES, formatShortChatReply, isRepeatedChatReply } = require("../ai/messageUtils");
const {
    createAIError,
    getFriendlyError,
    logThrottled,
    describeError,
} = require("../ai/aiErrors");

// One active request per user per server. A newer message cancels the older one.
const activeRequests = new Map();

// Message IDs already handled in this process (guards against duplicate event delivery).
const handledMessages = new Map();

// Last time a rate-limit notice was shown to a user (avoids spamming the notice itself).
const rateNotices = new Map();

const MAX_MESSAGE_LENGTH = 12000;
const DUPLICATE_REPLY_TIMEOUT_MS = 6000;
const HANDLED_TTL_MS = 2 * 60 * 1000;
const NO_MENTIONS = { parse: [], repliedUser: false };

// --------------------------------------------------
// Small helpers
// --------------------------------------------------

function getRequestKey(guildId, userId) {
    return `${guildId}:${userId}`;
}

function isCurrentRequest(requestKey, request) {
    return activeRequests.get(requestKey) === request;
}

function cancelActiveRequest(guildId, userId) {
    const key = getRequestKey(guildId, userId);
    const request = activeRequests.get(key);
    if (!request) return false;
    activeRequests.delete(key);
    request.controller.abort();
    request.endPresence?.();
    usage.releaseSlot(request);
    return true;
}

function isDuplicateMessage(messageId) {
    const now = Date.now();

    if (handledMessages.size > 1000) {
        for (const [id, time] of handledMessages) {
            if (now - time > HANDLED_TTL_MS) handledMessages.delete(id);
        }
    }

    if (handledMessages.has(messageId)) return true;

    handledMessages.set(messageId, now);

    return false;
}

async function safeDelete(message) {
    try {
        if (message?.deletable) await message.delete();
    } catch {
        // Ignore Discord deletion errors.
    }
}

async function safeSend(channel, content) {
    try {
        return await channel.send({ content, allowedMentions: NO_MENTIONS });
    } catch (error) {
        console.error("AI Send Error:", describeError(error));
        return null;
    }
}

function canRespond(message) {
    try {
        const permissions = message.channel.permissionsFor?.(message.client?.user);

        if (!permissions) return true; // cannot tell; try anyway

        return permissions.has(PermissionFlagsBits.ViewChannel) &&
            permissions.has(PermissionFlagsBits.SendMessages);
    } catch {
        return true;
    }
}

// --------------------------------------------------
// Final delivery
// --------------------------------------------------

async function sendAIResponse(message, response, requestKey, request) {
    if (!isCurrentRequest(requestKey, request)) return;

    const chunks = splitMessage(response);
    const firstChunk = chunks.shift() || "I couldn't generate a response. Please try again.";
    let sent;
    try {
        sent = await message.reply({ content: firstChunk, allowedMentions: NO_MENTIONS });
    } catch {
        if (isCurrentRequest(requestKey, request)) {
            sent = await safeSend(message.channel, firstChunk);
        }
    }

    if (!isCurrentRequest(requestKey, request)) {
        await safeDelete(sent);
        return;
    }

    for (const chunk of chunks) {
        if (!isCurrentRequest(requestKey, request)) return;
        await safeSend(message.channel, chunk);
    }
}

// --------------------------------------------------
// Memory intents typed in chat ("remember that ...", "forget my memory")
// --------------------------------------------------

async function handleMemoryIntent(message, userMessage, appNotes) {
    const intent = memoryManager.detectMemoryIntent(userMessage);

    if (!intent) return;

    const guildId = message.guild.id;
    const userId = message.author.id;

    try {
        if (intent.action === "clear_all") {
            const removed = await memoryManager.clearMemories(guildId, userId);

            appNotes.push(
                `The user asked to erase everything saved about them and ${removed} saved memory item(s) were deleted. Confirm briefly.`
            );

            return;
        }

        const result = await memoryManager.addMemory(guildId, userId, intent.content, { source: "chat" });

        if (result.ok) {
            appNotes.push(
                `The user asked you to remember something and it was saved to their long-term memory: "${result.text}". Confirm briefly in one short sentence.`
            );
        } else {
            appNotes.push(
                `The user asked you to remember something but it was NOT saved. Reason: ${result.message} Tell them briefly and kindly.`
            );
        }
    } catch (error) {
        logThrottled("ai-memory-write", 60000, "[AI Memory] Write failed:", describeError(error));

        appNotes.push(
            "The user asked about saved memory but it could not be updated because of a temporary technical problem. Say so briefly."
        );
    }
}

// --------------------------------------------------
// Main processor
// --------------------------------------------------

async function processAIMessage({
    message, userMessage, request, requestKey, config, language = resolveLanguage(userMessage),
}) {
    let typingInterval = null;

    // A request is "superseded" when the same user sent a newer message (or it was cancelled).
    const superseded = () =>
        !isCurrentRequest(requestKey, request) || request.controller.signal.aborted;

    try {
        if (superseded()) return;
        request.endPresence = message.client?.activityPresence?.startAI();

        const settings = getRuntimeSettings();
        const guildId = message.guild.id;
        const userId = message.author.id;
        const appNotes = [];

        const memoryEnabled = settings.longTermMemory;

        // A conversation language switch should not also become a saved memory.
        const isLanguageSwitch = language.explicit?.ongoing && /^from now on\b/i.test(userMessage);
        if (memoryEnabled && !isLanguageSwitch) {
            await handleMemoryIntent(message, userMessage, appNotes);
        }

        if (superseded()) return;

        const ownerId = process.env.BOT_OWNER_ID?.trim();
        const ownerTag = /^\d{17,20}$/.test(ownerId) ? new RegExp(`<@!?${ownerId}>`, "g") : null;
        const chatText = ownerTag ? userMessage.replace(ownerTag, "Bauaa") : userMessage;
        const bauaaMentioned = /\bbauaa\b/i.test(chatText) || Boolean(ownerTag && message.mentions?.users?.has(ownerId));
        const safeUserMessage = redactPrivateData(chatText);
        const history = getConversation(guildId, userId);

        const context = await buildContext({
            guildId,
            userId,
            message: safeUserMessage,
            history,
            memoryEnabled,
            language,
        });

        if (superseded()) return;

        const searchHistory = appNotes.length || context.conversationType === "emotional" ||
            context.conversationType === "dismissal" ? null : getLiveSearchHistory(safeUserMessage, history);
        const liveSearch = searchHistory !== null;
        const roast = !liveSearch && usesRoastReply(config.mood, context.conversationType, appNotes);
        const shortChat = !liveSearch && (roast || SHORT_CHAT_TYPES.has(context.conversationType));
        const shortOptions = {
            type: context.conversationType, language: language.key, mood: config.mood, bauaaMentioned, roast,
            recentReplies: history.slice(-8).filter(item => item.role === "model").map(item => item.parts[0].text),
        };
        if (context.conversationType === "dismissal") {
            const response = formatShortChatReply("", shortOptions);
            saveConversation(guildId, userId, safeUserMessage, response);
            await sendAIResponse(message, response, requestKey, request);
            return;
        }

        let customInstructions = null;

        try {
            customInstructions = await getCustomInstructions(guildId);
        } catch (error) {
            logThrottled("ai-instructions-read", 60000, "[AI Instructions] Read failed:", describeError(error));
        }

        if (superseded()) return;

        const systemPrompt = buildSystemPrompt(config.mood, {
            customInstructions: liveSearch ? "" : customInstructions,
            memories: liveSearch ? [] : context.memories,
            languageDirective: context.language.directive,
            conversationType: context.conversationType,
            appNotes,
            bauaaMentioned,
            liveSearch,
        });

        // Typing indicator (errors ignored; refreshed while generating).
        message.channel.sendTyping().catch(() => {});

        typingInterval = setInterval(() => {
            if (isCurrentRequest(requestKey, request) && !request.controller.signal.aborted) {
                message.channel.sendTyping().catch(() => {});
            }
        }, 8000);

        console.log(
            `AI Processing | Mood: ${config.mood} | Type: ${context.conversationType}`
        );

        const chartCount = searchHistory?.length === 0 ? getIndiaMusicChartLimit(safeUserMessage) : 0;
        if (chartCount) {
            const chart = await fetchIndiaMusicChart(chartCount, language.key, request.controller.signal);
            if (superseded()) return;
            if (chart) {
                const answer = redactPrivateData(chart);
                saveConversation(guildId, userId, safeUserMessage, answer);
                await sendAIResponse(message, answer, requestKey, request);
                return;
            }
        }

        let meta = {};
        const mood = MOODS[config.mood] || MOODS.default;
        const generation = {
            history: searchHistory ?? context.history,
            message: safeUserMessage,
            systemPrompt,
            signal: request.controller.signal,
            maxTokens: liveSearch ? settings.maxOutputTokens : context.maxOutputTokens,
            temperature: liveSearch ? 0.3 : mood.temperature,
            liveSearch,
            meta,
        };

        // Wait for a complete response so secrets split across chunks cannot reach Discord.
        const response = await generateAIResponseStream(generation);

        if (superseded()) return;

        if (liveSearch) {
            const answer = formatLiveSearchReply(redactPrivateData(response), {
                ...meta, language: language.key,
                query: [...searchHistory.map(item => item.parts[0].text), safeUserMessage].join("\n"),
            });
            const screenedAnswer = redactPrivateData(answer);
            saveConversation(guildId, userId, safeUserMessage, screenedAnswer);
            await sendAIResponse(message, screenedAnswer, requestKey, request);
            return;
        }

        const formatReply = (text, result) => {
            const screened = redactPrivateData(text);
            return shortChat
                ? formatShortChatReply(result.finishReason === "length" ? "" : screened, shortOptions)
                : screened;
        };
        const repeatsHistory = text => isRepeatedChatReply(text, history, safeUserMessage,
            shortChat || context.conversationType === "reaction");
        let chatReply = formatReply(response, meta);

        if (!appNotes.length && meta.finishReason !== "length" && repeatsHistory(chatReply) &&
            usage.consumeGuildBudget(guildId).allowed) {
            const retryMeta = {};
            try {
                const retry = await generateAIResponseStream({
                    ...generation,
                    systemPrompt: `${systemPrompt}\n\nThe draft reused a recent reply. Respond to the latest message with a fresh, specific answer. For a follow-up, address the new detail directly.`,
                    signal: AbortSignal.any([generation.signal, AbortSignal.timeout(DUPLICATE_REPLY_TIMEOUT_MS)]),
                    meta: retryMeta,
                });
                const revisedReply = formatReply(retry, retryMeta);
                if (revisedReply && retryMeta.finishReason !== "length" && !repeatsHistory(revisedReply)) {
                    chatReply = revisedReply;
                    meta = retryMeta;
                }
            } catch {
                // The first screened reply is still usable if regeneration fails.
            }
        }

        if (superseded()) return;
        saveConversation(guildId, userId, safeUserMessage, chatReply);

        const finalText = !shortChat && meta.finishReason === "length"
            ? `${chatReply}\n\n${language.continuation}`
            : chatReply;

        await sendAIResponse(message, finalText, requestKey, request);

    } catch (error) {
        if (
            request.controller.signal.aborted ||
            error?.name === "AbortError" ||
            error?.code === "REQUEST_CANCELLED"
        ) {
            console.log("AI Request Cancelled");
            return;
        }

        console.error("AI Message Handler Error:", describeError(error));

        if (!superseded()) await sendAIResponse(message, getFriendlyError(error), requestKey, request);

    } finally {
        if (typingInterval) clearInterval(typingInterval);

        request.endPresence?.();
        usage.releaseSlot(request);

        if (isCurrentRequest(requestKey, request)) {
            activeRequests.delete(requestKey);
        }
    }
}

// --------------------------------------------------
// Discord event
// --------------------------------------------------

async function sendRateNotice(message, text) {
    const key = `${message.guild.id}:${message.author.id}`;
    const now = Date.now();

    if (now - (rateNotices.get(key) || 0) < 15000) return;

    if (rateNotices.size > 1000) rateNotices.clear();

    rateNotices.set(key, now);

    try {
        await message.reply({ content: text, allowedMentions: NO_MENTIONS });
    } catch {
        // Ignore: user may have deleted the message or we lack permission.
    }
}

module.exports = {
    name: "messageCreate",

    async execute(message) {
        try {
            // Cheap structural checks first (no database access).
            if (!message.guild) return;
            if (!message.author || message.author.bot) return;
            if (message.webhookId || message.system) return;
            if (typeof message.content !== "string" || !message.content.trim()) return;

            // Decide whether this channel is an AI channel BEFORE doing anything visible.
            let config;

            try {
                config = await peekAIConfig(message.guild.id);
            } catch (error) {
                logThrottled("ai-config-read", 60000, "[AI] Config lookup failed:", describeError(error));
                return;
            }

            if (!config || !config.enabled) return;
            if (!config.channels.includes(message.channel.id)) return;
            if (!canRespond(message)) return;
            if (isDuplicateMessage(message.id)) return;

            const userMessage = stripControlChars(message.content).trim();

            if (!userMessage) return;

            if (userMessage.length > MAX_MESSAGE_LENGTH) {
                await message.reply({
                    content: `Your message is too long. Maximum allowed length is ${MAX_MESSAGE_LENGTH} characters.`,
                    allowedMentions: NO_MENTIONS,
                });
                return;
            }

            // Usage controls.
            const userRate = usage.consumeUserRate(message.guild.id, message.author.id);

            if (!userRate.allowed) {
                const seconds = Math.ceil(userRate.retryAfterMs / 1000);
                await sendRateNotice(message, `⏳ You're sending messages too fast. Try again in about ${seconds}s.`);
                return;
            }

            const budget = usage.consumeGuildBudget(message.guild.id);

            if (!budget.allowed) {
                await sendRateNotice(message, getFriendlyError(createAIError("AI_GUILD_LIMIT", "limit")));
                return;
            }

            const guildId = message.guild.id;
            const userId = message.author.id;
            const requestKey = getRequestKey(guildId, userId);

            // A new message from the same user cancels their previous request.
            cancelActiveRequest(guildId, userId);

            const request = { controller: new AbortController(), slotHeld: false };

            if (!usage.tryAcquireSlot(request)) {
                await sendRateNotice(message, getFriendlyError(createAIError("AI_BUSY", "busy")));
                return;
            }

            activeRequests.set(requestKey, request);
            const language = resolveLanguage(userMessage, getConversationLanguage(guildId, userId));
            if (language.explicit?.ongoing) {
                setConversationLanguage(guildId, userId, language.key);
            }

            // Process in the background so other users are never blocked.
            void processAIMessage({
                message,
                userMessage,
                request,
                requestKey,
                config,
                language,
            });

        } catch (error) {
            console.error("AI Message Event Error:", describeError(error));
        }
    },

    cancelActiveRequest,
    // Exposed for tests only.
    processAIMessage,
    __internals: { activeRequests, handledMessages, rateNotices },
};
