const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { setImmediate } = require("node:timers/promises");
const test = require("node:test");
const { ActivityType, Events, Status } = require("discord.js");
const { createPresence, initialPresence } = require("../src/utils/presence");
const { createMusicPresenceRelay } = require("../src/utils/musicPresenceRelay");
const { createFakeDb } = require("./fakeDb");

function fixture(t, send) {
    const client = new EventEmitter();
    const updates = [];
    const debug = [];
    const errors = [];
    client.isReady = () => false;
    client.user = {
        setPresence(payload) {
            send?.(payload);
            updates.push({ ...payload, time: Date.now() });
        },
    };
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const presence = createPresence(client, {
        now: Date.now,
        onDebug: message => debug.push(message),
        onError: error => errors.push(error),
    });
    t.after(() => presence.close());
    return {
        client, presence, updates, errors, debug,
        current: () => updates.at(-1)?.activities[0],
        tick: time => t.mock.timers.tick(time),
    };
}

test("the writer identifies with the idle activity and discovers ready shards at client startup", t => {
    const { client, updates, debug, tick } = fixture(t);
    client.ws = { shards: new Map([
        [0, { status: Status.Ready }],
        [1, { status: Status.Connecting }],
    ]) };
    client.emit(Events.ClientReady, client);
    tick(100);
    const idle = { status: "online", activities: [{ type: ActivityType.Watching, name: "/help" }] };
    assert.deepEqual(initialPresence(), idle);
    assert.deepEqual(updates, [{ ...idle, shardId: 0, time: Date.now() }]);
    assert.ok(debug.includes("setPresence returned for Discord shard 0 · Watching /help"));
    client.emit(Events.ShardReady, 1);
    tick(100);
    assert.deepEqual(updates.at(-1), { ...idle, shardId: 1, time: Date.now() });
});

test("presence selects live activity by priority and falls back as it ends", t => {
    const { client, presence, current, tick } = fixture(t);
    const watching = name => ({ name, type: ActivityType.Watching });
    const playing = name => ({ name, type: ActivityType.Playing });
    const listening = name => ({ name, type: ActivityType.Listening });
    tick(500);
    assert.equal(current(), undefined);
    client.emit(Events.ShardReady, 0);
    tick(100);
    assert.deepEqual(current(), watching("/help"));

    presence.monitored();
    presence.setGame("guess", "Number Guess");
    presence.setGame("tic", "Tic-Tac-Toe");
    const endFirst = presence.startAI();
    const endSecond = presence.startAI();
    presence.setMusic("guild1", "  First\n song  ");
    presence.setMusic("guild2", "Second song");
    presence.setMusic("guild1", "First song");
    tick(4_500);
    assert.deepEqual(current(), listening("Second song"));
    presence.setMusic("guild2");
    tick(4_500);
    assert.deepEqual(current(), listening("First song"));
    presence.setMusic("guild1");
    endFirst();
    tick(4_500);
    assert.deepEqual(current(), playing("AI Assistant"));
    endFirst();
    endSecond();
    tick(4_500);
    assert.deepEqual(current(), playing("Tic-Tac-Toe"));
    presence.setGame("tic");
    tick(4_500);
    assert.deepEqual(current(), playing("Number Guess"));
    presence.monitored();
    presence.setGame("guess");
    tick(4_500);
    assert.deepEqual(current(), watching("Server Activity"));
    tick(10_500);
    assert.deepEqual(current(), watching("/help"));
});

test("presence coalesces bursts, deduplicates and rate limits per shard through reconnects", t => {
    const { client, presence, updates, tick } = fixture(t);
    client.emit(Events.ShardReady, 0);
    client.emit(Events.ShardReady, 1);
    tick(100);
    assert.equal(updates.length, 2);
    for (let step = 0; step < 240; step++) {
        presence.setMusic("guild", `Track ${step}`);
        presence.monitored();
        tick(100);
    }
    assert.equal(updates.length, 12);
    for (const id of [0, 1]) {
        const sends = updates.filter(update => update.shardId === id);
        assert.ok(sends.every((update, index) => !index || update.time - sends[index - 1].time >= 4_500));
        assert.ok(sends.every((update, index) => index < 5 || update.time - sends[index - 5].time > 20_000));
    }
    tick(4_500);
    assert.equal(updates.at(-1).activities[0].name, "Track 239");
    const stable = updates.length;
    presence.setMusic("guild", "Track 239");
    tick(6_000);
    assert.equal(updates.length, stable);

    client.emit(Events.ShardReconnecting, 0);
    presence.setMusic("guild", "After reconnect");
    tick(100);
    assert.equal(updates.at(-1).shardId, 1);
    client.emit(Events.ShardResume, 0);
    tick(100);
    assert.equal(updates.at(-1).shardId, 0);
    assert.equal(updates.at(-1).activities[0].name, "After reconnect");
    presence.close();
    client.emit(Events.ShardReady, 0);
    tick(5_000);
    assert.equal(updates.length, stable + 2);
});

test("presence retries gateway errors with backoff and sends the newest activity", t => {
    let attempt = 0;
    const { client, presence, current, errors, tick } = fixture(t, () => {
        if (++attempt < 3) throw new Error("Gateway unavailable");
    });
    client.emit(Events.ShardReady, 0);
    tick(100);
    assert.equal(errors.length, 1);
    tick(5_000);
    assert.equal(errors.length, 2);
    presence.setGame("guess", "Number Guess");
    tick(9_999);
    assert.equal(attempt, 2);
    tick(1);
    assert.equal(attempt, 3);
    assert.equal(current().name, "Number Guess");
});

test("the split music worker relays changes, renews live playback and expires stale leases", async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const advance = async time => {
        t.mock.timers.tick(time);
        await setImmediate();
    };
    const db = createFakeDb();
    const collection = db.collection("bot_music_presence");
    const published = [];
    const received = [];
    const musicWorker = createMusicPresenceRelay({ publish: true, onDebug: message => published.push(message) });
    const titles = [];
    const errors = [];
    const generalWorker = createMusicPresenceRelay({
        publish: false, onTitle: title => titles.push(title),
        onDebug: message => received.push(message), onError: error => errors.push(error),
    });
    const publisher = createPresence(new EventEmitter(), { write: false, onMusicChange: musicWorker.setTitle });
    t.after(async () => {
        publisher.close();
        await Promise.all([generalWorker.close(), musicWorker.close()]);
    });
    musicWorker.start(collection, "bot");
    generalWorker.start(collection, "bot");
    await advance(0);
    assert.equal(titles.at(-1), undefined);

    publisher.setMusic("guild", "Real track");
    await advance(0);
    const initialLease = await collection.findOne({ _id: "bot" });
    await advance(3_000);
    assert.equal(titles.at(-1), "Real track");
    assert.ok(published.includes("MongoDB published music activity · Real track"));
    assert.ok(received.includes("MongoDB received music activity · Real track"));
    await advance(2_000);
    assert.ok((await collection.findOne({ _id: "bot" })).expiresAt > initialLease.expiresAt);
    assert.equal(published.filter(message => message.includes("published music activity")).length, 1);

    publisher.setMusic("guild");
    await advance(0);
    assert.equal(await collection.findOne({ _id: "bot" }), null);
    await advance(1_000);
    assert.equal(titles.at(-1), undefined);

    await collection.insertOne({ _id: "bot", owner: "stopped-worker", title: "Stale track", expiresAt: new Date(Date.now() + 5_000) });
    await advance(3_000);
    assert.equal(titles.at(-1), "Stale track");
    db.state.failing = true;
    await advance(3_000);
    assert.equal(titles.at(-1), undefined);
    assert.equal(errors.length, 1);
    db.state.failing = false;
    await advance(3_000);
    assert.equal(titles.at(-1), undefined);
});
