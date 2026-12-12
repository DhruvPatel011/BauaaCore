const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const http = require("node:http");
const { test } = require("node:test");
const {
    ApplicationCommandType, Client, Events, GatewayIntentBits, GatewayOpcodes, InteractionType, Status,
} = require("discord.js");
const { WebSocketServer } = require("ws");
const { createHelpCommand } = require("../src/commands/help");
const { isGatewayReady, monitorGateway } = require("../src/utils/discordGateway");
const { interactionDispatcher } = require("../src/utils/interactions");
const { createHealthHandler } = require("../src/utils/health");
const { connectDatabase, closeDatabase } = require("../src/config/database");

function gatewayMonitor(t, login, options) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const client = new EventEmitter();
    const shard = { status: Status.Ready };
    client.ws = { gateway: null, shards: new Map([[0, shard]]) };
    client.isReady = () => false;
    client.login = t.mock.fn(login);
    const failures = [];
    const gateway = monitorGateway(client, {
        onFailure: (...args) => failures.push(args),
        log() {},
        startupTimeout: 10_000,
        recoveryTimeout: 5_000,
        ...options,
    });
    t.after(gateway.stop);
    return { client, shard, gateway, failures };
}

test("a discovery cooldown leaves HTTP available without starting a second login or firing the startup watchdog", async t => {
    const discoveryReady = Promise.withResolvers();
    const { client, gateway, failures } = gatewayMonitor(t, () => new Promise(() => {}), {
        prepareDiscovery: (_token, { onCooldown }) => {
            onCooldown(Date.now() + 90_000);
            return discoveryReady.promise;
        },
    });
    gateway.start("example-token");
    gateway.start("example-token");
    t.mock.timers.tick(60_000);
    assert.equal(gateway.diagnostics().phase, "rate_limited");
    assert.equal(client.login.mock.callCount(), 0);
    assert.equal(failures.length, 0);
    discoveryReady.resolve();
    await Promise.resolve();
    assert.equal(client.login.mock.callCount(), 1);
    t.mock.timers.tick(10_000);
    assert.equal(failures.length, 1);
});

test("a stalled Gateway login has a deadline and is attempted only once", async t => {
    let rejectLogin;
    const { client, gateway, failures } = gatewayMonitor(t, () => new Promise((_resolve, reject) => { rejectLogin = reject; }));
    gateway.start(" example-token\r\n");
    t.mock.timers.tick(9_000);
    gateway.start("another-token");
    assert.deepEqual(client.login.mock.calls.map(call => call.arguments), [["example-token"]]);
    assert.equal(failures.length, 0);
    gateway.recordDiscovery(429);
    assert.deepEqual(gateway.diagnostics(), { phase: "discovery", discoveryHttpStatus: 429, closeCode: undefined });
    t.mock.timers.tick(1_000);
    assert.equal(failures.length, 1);
    assert.match(failures[0][0], /startup timed out after 10s \(Discord REST gateway discovery\)/);
    rejectLogin(new Error("late socket error"));
    await Promise.resolve();
    assert.equal(failures.length, 1);
});

test("a resolved login still has a deadline for client readiness", async t => {
    const { client, shard, gateway, failures } = gatewayMonitor(t, async () => {});
    client.ws.gateway = "wss://example.test/";
    shard.status = Status.WaitingForGuilds;
    gateway.start("example-token");
    await Promise.resolve();
    t.mock.timers.tick(10_000);
    assert.match(failures[0][0], /startup timed out after 10s \(shard 0: WaitingForGuilds\)/);
});

test("shutdown cancels a pending startup deadline", t => {
    const { gateway, failures } = gatewayMonitor(t, () => new Promise(() => {}));
    gateway.start("example-token");
    t.mock.timers.tick(9_000);
    gateway.stop();
    t.mock.timers.tick(9_000);
    assert.equal(failures.length, 0);
});

test("resumed shards clear the recovery deadline and reconnect loops cannot extend it", t => {
    const { client, shard, gateway, failures } = gatewayMonitor(t, async () => {});
    gateway.start("example-token");
    client.ws.gateway = "wss://example.test/";
    client.isReady = () => true;
    client.emit(Events.ClientReady);
    t.mock.timers.tick(12_000);
    assert.equal(failures.length, 0);

    shard.status = Status.Connecting;
    client.emit(Events.ShardReconnecting, 0);
    t.mock.timers.tick(4_000);
    shard.status = Status.Ready;
    client.emit(Events.ShardResume, 0, 0);
    t.mock.timers.tick(2_000);
    assert.equal(failures.length, 0);

    shard.status = Status.Connecting;
    client.emit(Events.ShardReconnecting, 0);
    t.mock.timers.tick(4_000);
    client.emit(Events.ShardReconnecting, 0);
    t.mock.timers.tick(1_000);
    assert.equal(failures.length, 1);
    assert.match(failures[0][0], /recovery timed out after 5s \(shard 0: Connecting\)/);
    assert.equal(client.login.mock.callCount(), 1);
});

test("permanent intent failures report the close code immediately", t => {
    const { client, gateway, failures } = gatewayMonitor(t, () => new Promise(() => {}));
    gateway.start("example-token");
    client.emit(Events.ShardDisconnect, { code: 4014 }, 0);
    t.mock.timers.tick(10_000);
    assert.equal(failures.length, 1);
    assert.match(failures[0][0], /4014.*Server Members Intent and Message Content Intent/);
    assert.equal(gateway.diagnostics().closeCode, 4014);
    assert.equal(client.login.mock.callCount(), 1);
});

test("discord.js resumes the same Gateway session and handles /help after recovery", { timeout: 8_000 }, async t => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const client = new Client({ intents: [GatewayIntentBits.Guilds] });
    const monitor = monitorGateway(client, { onFailure: assert.fail, log() {} });
    t.after(async () => {
        monitor.stop();
        for (const socket of server.clients) socket.terminate();
        await client.destroy();
        await new Promise(resolve => server.close(resolve));
    });
    await once(server, "listening");
    let readiness;
    if (process.env.TEST_MONGODB_URI) {
        const previousUri = process.env.MONGODB_URI;
        process.env.MONGODB_URI = process.env.TEST_MONGODB_URI;
        t.after(async () => {
            await closeDatabase();
            if (previousUri === undefined) delete process.env.MONGODB_URI;
            else process.env.MONGODB_URI = previousUri;
        });
        const database = await connectDatabase();
        assert.equal((await database.command({ ping: 1 })).ok, 1);
        const server = http.createServer(createHealthHandler(client, "general", {
            discordDiagnostics: monitor.diagnostics,
        }));
        server.listen(0, "127.0.0.1");
        t.after(() => new Promise(resolve => server.close(resolve)));
        await once(server, "listening");
        readiness = async expected => {
            const result = await fetch(`http://127.0.0.1:${server.address().port}/ready`);
            assert.equal(result.status, expected);
            assert.equal((await result.json()).database, "connected");
        };
        await readiness(503);
    }
    const url = `ws://127.0.0.1:${server.address().port}`;
    const botId = "100000000000000001";
    const operations = [];
    const sockets = [];
    const dispatchPacket = (socket, type, data, sequence) =>
        socket.send(JSON.stringify({ op: GatewayOpcodes.Dispatch, t: type, d: data, s: sequence }));
    server.on("connection", socket => {
        sockets.push(socket);
        socket.send(JSON.stringify({ op: GatewayOpcodes.Hello, d: { heartbeat_interval: 45_000 } }));
        socket.on("message", raw => {
            const { op, d } = JSON.parse(raw);
            if (op === GatewayOpcodes.Heartbeat) {
                socket.send(JSON.stringify({ op: GatewayOpcodes.HeartbeatAck, d: null }));
                return;
            }
            operations.push(op);
            if (op === GatewayOpcodes.Identify) {
                dispatchPacket(socket, "READY", {
                    user: { id: botId, username: "Bauaa", discriminator: "0", bot: true },
                    guilds: [], application: { id: botId }, session_id: "same-session", resume_gateway_url: url,
                }, 1);
            } else if (op === GatewayOpcodes.Resume) {
                assert.equal(d.session_id, "same-session");
                dispatchPacket(socket, "RESUMED", {}, 2);
            }
        });
    });
    t.mock.method(client.rest, "get", async route => {
        assert.equal(route, "/gateway/bot");
        return { url, shards: 1, session_start_limit: { remaining: 100, max_concurrency: 1 } };
    });
    const callbacks = new EventEmitter();
    t.mock.method(client.rest, "post", async (route, { body }) => {
        callbacks.emit("reply", route, body);
        return {};
    });
    const help = createHelpCommand([]);
    const dispatch = interactionDispatcher({ onError: assert.fail });
    client.on(Events.InteractionCreate, interaction => void dispatch(interaction, help.execute));

    const ready = once(client, Events.ClientReady);
    monitor.start("fixture-token");
    await ready;
    assert.equal(isGatewayReady(client), true);
    await readiness?.(200);

    const reconnecting = once(client, Events.ShardReconnecting);
    const resumed = once(client, Events.ShardResume);
    sockets[0].close(4000);
    await reconnecting;
    assert.equal(client.isReady(), true);
    assert.equal(isGatewayReady(client), false);
    await readiness?.(503);
    await resumed;
    assert.equal(isGatewayReady(client), true);
    await readiness?.(200);
    assert.deepEqual(operations, [GatewayOpcodes.Identify, GatewayOpcodes.Resume]);
    assert.equal(server.clients.size, 1);

    const reply = once(callbacks, "reply");
    dispatchPacket(sockets[1], "INTERACTION_CREATE", {
        id: String(BigInt(Date.now() - 1_420_070_400_000) << 22n),
        application_id: botId, type: InteractionType.ApplicationCommand, token: "fixture-interaction",
        version: 1, locale: "en-US", entitlements: [], authorizing_integration_owners: {},
        user: { id: "100000000000000002", username: "Tester", discriminator: "0" },
        data: { id: "100000000000000003", name: "help", type: ApplicationCommandType.ChatInput },
    }, 3);
    const [route, body] = await reply;
    assert.match(route, /^\/interactions\/\d+\/fixture-interaction\/callback$/);
    assert.match(JSON.stringify(body), /BauaaCore Command Guide/);
});
