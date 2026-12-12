const { setTimeout: delay } = require("node:timers/promises");
const { RateLimitError, RESTEvents, Routes } = require("discord.js");

const gatewayRoute = Routes.gatewayBot();
const requestTimeout = 20_000;
const maxTimer = 2_147_483_647;

function retryAfterHeader(headers) {
    const raw = headers.get("retry-after");
    if (!raw) return 0;
    const seconds = Number(raw);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
    return Math.max(0, Date.parse(raw) - Date.now()) || 0;
}

function prepareGatewayDiscovery(rest, { loadCooldown, saveCooldown, log, waitForCooldown = delay }) {
    const get = rest.get.bind(rest);
    let information;
    let retryAfter = 0;

    rest.on(RESTEvents.Response, ({ path }, { status, headers }) => {
        if (path === gatewayRoute && status === 429) retryAfter = retryAfterHeader(headers);
    });

    // discord.js consumes the authenticated discovery response during login. Serve it once
    // from the same REST client so login does not send a second discovery request.
    rest.get = (route, options) => {
        if (route !== gatewayRoute || !information) return get(route, options);
        const response = information;
        information = undefined;
        return Promise.resolve(response);
    };

    return async (token, { signal, onCooldown }) => {
        rest.setToken(token.replace(/^(Bot|Bearer)\s*/i, ""));
        let until = await loadCooldown().catch(error => {
            log("WARNING", "Could not read the saved Gateway discovery cooldown.", error);
            return 0;
        });
        let fallback = 60_000;
        while (true) {
            signal.throwIfAborted();
            while (until > Date.now()) {
                onCooldown(until);
                await waitForCooldown(Math.min(until - Date.now(), maxTimer), undefined, { signal, ref: false });
            }
            onCooldown(undefined);
            retryAfter = 0;
            try {
                information = await get(gatewayRoute, {
                    signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeout)]),
                });
                return;
            } catch (error) {
                signal.throwIfAborted();
                if (!(error instanceof RateLimitError) && error?.status !== 429) throw error;
                const discordDelays = [retryAfter, error?.retryAfter, error?.timeToReset, error?.sublimitTimeout];
                const wait = Math.max(fallback, ...discordDelays.filter(Number.isFinite));
                fallback = Math.min(fallback * 2, 5 * 60_000);
                until = Date.now() + Math.ceil(wait);
                onCooldown(until);
                log("WARNING", `Discord Gateway discovery rate limited. Next attempt in ${Math.ceil(wait / 1_000)}s.`);
                await saveCooldown(until).catch(error => log("WARNING", "Could not save the Gateway discovery cooldown.", error));
            }
        }
    };
}

module.exports = { gatewayRoute, prepareGatewayDiscovery };
