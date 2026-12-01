const { ActivityType, Events, Status } = require("discord.js");
const { sanitizeSingleLine } = require("../ai/contentFilters");

// Discord allows five game status updates per 20 seconds on a gateway connection.
const UPDATE_INTERVAL = 4_500;
const COALESCE_DELAY = 100;
const MONITORING_WINDOW = 15_000;
const DEFAULT = { type: ActivityType.Watching, name: "/help" };
const MONITORING = { type: ActivityType.Watching, name: "Server Activity" };
const AI = { type: ActivityType.Playing, name: "AI Assistant" };

function initialPresence() {
    return { status: "online", activities: [{ ...DEFAULT }] };
}

function latest(map) {
    return [...map.values()].at(-1);
}

function createPresence(client, {
    write = true, onMusicChange, onDebug, onError, now = () => performance.now(),
} = {}) {
    const music = new Map();
    const games = new Map();
    const ai = new Set();
    const shards = new Map();
    let monitoringUntil = 0;
    let timer;
    let due = Infinity;
    let closed = false;

    function desired(time) {
        return latest(music)?.activity ?? (ai.size ? AI : latest(games)) ??
            (time < monitoringUntil ? MONITORING : DEFAULT);
    }

    function matches(shard, activity) {
        return shard.sent?.type === activity.type && shard.sent.name === activity.name;
    }

    function schedule() {
        if (!write || closed) return;
        const time = now();
        const activity = desired(time);
        let next = time < monitoringUntil ? monitoringUntil : Infinity;
        for (const shard of shards.values()) {
            if (shard.ready && !matches(shard, activity)) next = Math.min(next, shard.next);
        }
        next = Math.max(time + COALESCE_DELAY, next);
        if (next >= due) return;
        clearTimeout(timer);
        due = next;
        timer = setTimeout(flush, Math.ceil(due - time));
        timer.unref();
    }

    function flush() {
        due = Infinity;
        const time = now();
        const activity = desired(time);
        for (const [shardId, shard] of shards) {
            if (!shard.ready || shard.next > time || matches(shard, activity)) continue;
            shard.next = time + UPDATE_INTERVAL;
            try {
                client.user.setPresence({ status: "online", activities: [{ ...activity }], shardId });
            } catch (error) {
                shard.failures++;
                const retry = Math.min(60_000, 5_000 * 2 ** (shard.failures - 1));
                shard.next = time + retry;
                onError?.(error, shardId, retry);
                continue;
            }
            shard.sent = activity;
            shard.failures = 0;
            onDebug?.(`setPresence returned for Discord shard ${shardId} · ${ActivityType[activity.type]} ${activity.name}`);
        }
        schedule();
    }

    function shardReady(id) {
        if (closed) return;
        const shard = shards.get(id) ?? { next: 0, failures: 0 };
        shard.ready = true;
        shard.sent = null;
        shards.set(id, shard);
        onDebug?.(`Discord shard ${id} ready for presence updates`);
        schedule();
    }

    function shardOffline(id) {
        const shard = shards.get(id);
        if (!shard?.ready) return;
        shard.ready = false;
        onDebug?.(`Discord shard ${id} paused presence updates`);
    }

    function syncReadyShards() {
        for (const [id, shard] of client.ws.shards) {
            if (shard.status === Status.Ready && !shards.get(id)?.ready) shardReady(id);
        }
    }

    const listeners = [
        [Events.ClientReady, syncReadyShards],
        [Events.ShardReady, shardReady],
        [Events.ShardResume, shardReady],
        [Events.ShardReconnecting, shardOffline],
        [Events.ShardDisconnect, (_, id) => shardOffline(id)],
    ];
    if (write) {
        for (const [event, handler] of listeners) client.on(event, handler);
        if (client.isReady()) syncReadyShards();
    }

    return {
        setMusic(key, title, track) {
            if (closed) return;
            const name = typeof title === "string"
                ? sanitizeSingleLine(title, 128).replace(/[\uD800-\uDBFF]$/u, "") : "";
            const old = music.get(key);
            if (name ? old?.activity.name === name && old.track === track : !old) return;
            const before = latest(music)?.activity.name;
            music.delete(key);
            if (name) music.set(key, { track, activity: { type: ActivityType.Listening, name } });
            const after = latest(music)?.activity.name;
            if (before !== after) {
                onDebug?.(after ? `Music activity selected · ${after}` : "Music activity cleared");
                onMusicChange?.(after);
            }
            schedule();
        },
        startAI() {
            if (closed) return;
            const request = Symbol();
            ai.add(request);
            schedule();
            return () => {
                if (ai.delete(request)) schedule();
            };
        },
        setGame(key, name) {
            if (closed || games.get(key)?.name === name) return;
            if (name) games.set(key, { type: ActivityType.Playing, name });
            else games.delete(key);
            schedule();
        },
        monitored() {
            if (closed) return;
            monitoringUntil = now() + MONITORING_WINDOW;
            schedule();
        },
        close() {
            closed = true;
            clearTimeout(timer);
            if (write) for (const [event, handler] of listeners) client.off(event, handler);
            music.clear();
            games.clear();
            ai.clear();
            shards.clear();
        },
    };
}

module.exports = { createPresence, initialPresence };
