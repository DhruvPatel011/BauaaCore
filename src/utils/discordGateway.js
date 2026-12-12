const { Events, Status } = require("discord.js");

function isGatewayReady(client) {
    const { shards } = client.ws;
    return client.isReady() && shards.size > 0 &&
        [...shards.values()].every(shard => shard.status === Status.Ready);
}

function gatewayPhase(client) {
    if (isGatewayReady(client)) return "ready";
    if (!client.ws.gateway) return "discovery";
    const shards = [...client.ws.shards.values()];
    if (shards.some(shard => shard.status === Status.Identifying)) return "identifying";
    if (shards.some(shard => shard.status === Status.WaitingForGuilds)) return "waiting_for_guilds";
    if (shards.some(shard => shard.status === Status.Resuming)) return "resuming";
    return "connecting";
}

function monitorGateway(client, {
    onFailure, log, startupTimeout = 60_000, recoveryTimeout = 45_000,
}) {
    let started = false;
    let stopped = false;
    let wasReady = false;
    let deadline;
    let discoveryHttpStatus;
    let closeCode;

    function stop() {
        stopped = true;
        clearTimeout(deadline);
        client.off(Events.ClientReady, checkReady);
        client.off(Events.ShardReady, checkReady);
        client.off(Events.ShardResume, checkReady);
        client.off(Events.ShardReconnecting, reconnecting);
        client.off(Events.ShardDisconnect, disconnected);
    }

    function fail(message, error) {
        if (stopped) return;
        stop();
        onFailure(message, error);
    }

    function arm(timeout, message) {
        if (deadline) return;
        deadline = setTimeout(() => {
            if (isGatewayReady(client)) return checkReady();
            const phase = client.ws.gateway
                ? [...client.ws.shards].map(([id, shard]) => `shard ${id}: ${Status[shard.status]}`).join(", ") || "shard setup"
                : "Discord REST gateway discovery";
            fail(`${message} after ${timeout / 1_000}s (${phase})`);
        }, timeout);
        deadline.unref();
    }

    function checkReady() {
        if (!isGatewayReady(client)) return;
        clearTimeout(deadline);
        deadline = undefined;
        wasReady = true;
    }

    function reconnecting(shardId) {
        log("INFO", `Shard ${shardId} reconnecting`);
        if (wasReady) arm(recoveryTimeout, "Discord Gateway recovery timed out");
    }

    function disconnected({ code }, shardId) {
        closeCode = code;
        const hint = code === 4014
            ? " Enable Server Members Intent and Message Content Intent for this bot in the Discord Developer Portal."
            : code === 4004 ? " Check DISCORD_TOKEN for this deployment." : "";
        fail(`Discord Gateway shard ${shardId} disconnected permanently (close code ${code}).${hint}`);
    }

    return {
        start(token) {
            if (started || stopped) return;
            started = true;
            client.on(Events.ClientReady, checkReady);
            client.on(Events.ShardReady, checkReady);
            client.on(Events.ShardResume, checkReady);
            client.on(Events.ShardReconnecting, reconnecting);
            client.on(Events.ShardDisconnect, disconnected);
            arm(startupTimeout, "Discord Gateway startup timed out");
            // discord.js owns reconnect and resume. A timed-out login can still be pending,
            // and a failed login destroys the client. Let the process supervisor replace it.
            void client.login(token.trim()).catch(error => {
                const hint = error?.code === "TokenInvalid" ? " Check DISCORD_TOKEN for this deployment." : "";
                fail(`Discord Gateway login failed.${hint}`, error);
            });
        },
        recordDiscovery(status) {
            discoveryHttpStatus = status;
        },
        diagnostics() {
            if (!started) return { phase: "waiting_for_database" };
            return { phase: gatewayPhase(client), discoveryHttpStatus, closeCode };
        },
        stop,
    };
}

module.exports = { isGatewayReady, monitorGateway };
