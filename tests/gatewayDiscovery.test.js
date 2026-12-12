const assert = require("node:assert/strict");
const { once } = require("node:events");
const http = require("node:http");
const { test } = require("node:test");
const { REST } = require("discord.js");
const { gatewayRoute, prepareGatewayDiscovery } = require("../src/utils/gatewayDiscovery");

test("Discord discovery respects Retry-After and uses the successful result for login", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
    const requests = [];
    const initial = Date.now();
    const info = { url: "wss://gateway.example.test", shards: 1, session_start_limit: { remaining: 1 } };
    const server = http.createServer((req, res) => {
        assert.equal(req.url, "/v10/gateway/bot");
        assert.equal(req.headers.authorization, "Bot fixture");
        requests.push(Date.now());
        if (requests.length === 1) {
            res.writeHead(429, { "Content-Type": "text/plain", "Retry-After": "77" });
            res.end("Throttled");
        } else {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(info));
        }
    });
    server.listen(0, "127.0.0.1");
    t.after(() => new Promise(resolve => server.close(resolve)));
    await once(server, "listening");
    const rest = new REST({
        api: `http://127.0.0.1:${server.address().port}`,
        rejectOnRateLimit: ({ route }) => route === gatewayRoute,
    });
    const writes = [];
    const prepare = prepareGatewayDiscovery(rest, {
        loadCooldown: async () => initial + 30_000,
        saveCooldown: async until => writes.push(until),
        log() {},
        async waitForCooldown(milliseconds) {
            assert.ok(milliseconds > 0);
            t.mock.timers.tick(milliseconds);
        },
    });
    await prepare("Bot fixture", { signal: new AbortController().signal, onCooldown() {} });
    assert.equal(writes.length, 1);
    assert.ok(writes[0] >= initial + 30_000 + 77_000);
    assert.deepEqual(requests, [initial + 30_000, writes[0]]);
    assert.deepEqual(await rest.get(gatewayRoute), info);
    assert.equal(requests.length, 2);
});

test("shutdown interrupts persisted cooldown without contacting Discord", async t => {
    const rest = new REST();
    const get = t.mock.method(rest, "get", assert.fail);
    const controller = new AbortController();
    const prepare = prepareGatewayDiscovery(rest, {
        loadCooldown: async () => Date.now() + 60_000,
        saveCooldown: assert.fail,
        log: assert.fail,
    });
    await assert.rejects(prepare("fixture", {
        signal: controller.signal,
        onCooldown: () => controller.abort(),
    }), { name: "AbortError" });
    assert.equal(get.mock.callCount(), 0);
});
