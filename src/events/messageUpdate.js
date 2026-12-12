const { EmbedBuilder } = require("discord.js");
const { sendAllLog } = require("../utils/allLogger");
const { hasLogDestination, sendConfiguredLog } = require("../utils/logger");
const { claimLogEvent } = require("../utils/logEvents");

module.exports = {
    name: "messageUpdate",

    async execute(oldMessage, newMessage) {
        const author = newMessage.author || oldMessage.author;
        if (!author || author.bot) return;

        // Ignore DMs
        if (!newMessage.guild) return;

        // Ignore messages where content did not actually change
        if (typeof newMessage.content !== "string" || oldMessage.content === newMessage.content) return;

        const logChannel = await hasLogDestination(newMessage.guild, "editedMessages");

        if (!logChannel) {
            return;
        }
        if (newMessage.editedTimestamp &&
            !(await claimLogEvent(newMessage.guild.id, "messageUpdate", newMessage.id, newMessage.editedTimestamp))) return;

        const before =
            oldMessage.content?.trim() || "*No content*";

        const after =
            newMessage.content?.trim() || "*No content*";

        const editedAt = new Intl.DateTimeFormat("en-IN", {
            timeZone: "Asia/Kolkata",
            day: "2-digit",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hour12: true,
        }).format(new Date());

        const embed = new EmbedBuilder()
            .setColor(0xF1C40F)
            .setTitle("✏️ Message Edited")
            .setDescription(
                `👤 **User**\n` +
                `${author} \`${author.tag}\`\n\n` +

                `📍 **Channel**\n` +
                `${newMessage.channel}\n\n` +

                `📝 **Before**\n` +
                `> ${before.substring(0, 900)}\n\n` +

                `📝 **After**\n` +
                `> ${after.substring(0, 900)}`
            )
            .addFields({
                name: "🆔 Message ID",
                value: `\`${newMessage.id}\``,
            })
            .setFooter({
                text: `BauaaCore • Edited at ${editedAt} IST`,
            });

        // Detailed log
        await sendConfiguredLog(newMessage.guild, "editedMessages", {
            embeds: [embed],
        });

        // Short log in all-logs
        await sendAllLog({
            guild: newMessage.guild,
            title: "✏️ Message Edited",
            description:
                `👤 **User**\n${author}\n\n` +
                `📍 **Channel**\n${newMessage.channel}`,
            color: 0xF1C40F,

            ignoredUserId: author.id,
            ignoredWebhookId: newMessage.webhookId,
        });

        console.log("✅ Edited message logs sent!");
    },
};
