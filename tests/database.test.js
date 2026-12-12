const { test } = require("node:test");
const assert = require("node:assert/strict");
const { MongoClient } = require("mongodb");
const { closeDatabase, connectDatabase, getDatabase } = require("../src/config/database");

function mockDatabase(t) {
    const originalUri = process.env.MONGODB_URI;
    process.env.MONGODB_URI = " mongodb://127.0.0.1:27017/audit_fixture ";
    t.after(async () => {
        await closeDatabase();
        if (originalUri === undefined) delete process.env.MONGODB_URI;
        else process.env.MONGODB_URI = originalUri;
    });

    const indexes = [];
    const database = {
        async command(command, options) {
            assert.deepEqual(command, { ping: 1 });
            assert.ok(options.timeoutMS > 0);
        },
        collection: name => ({ createIndex: (...args) => indexes.push([name, ...args]) }),
    };
    t.mock.method(MongoClient.prototype, "db", function () {
        assert.equal(this.options.dbName, "audit_fixture");
        return database;
    });
    const close = t.mock.method(MongoClient.prototype, "close", async () => {});
    return { close, database, indexes };
}

test("database starts once, and becomes visible after indexes complete", async t => {
    const { database, indexes } = mockDatabase(t);
    const pending = Promise.withResolvers();
    const connect = t.mock.method(MongoClient.prototype, "connect", () => pending.promise);
    const first = connectDatabase();
    const second = connectDatabase();
    assert.throws(getDatabase, /not connected/);
    assert.equal(connect.mock.callCount(), 1);
    pending.resolve();
    assert.deepEqual(await Promise.all([first, second]), [database, database]);
    assert.equal(getDatabase(), database);
    assert.deepEqual(indexes.map(([name, , options]) => [name, options]), [
        ["ignored_entities", { unique: true, timeoutMS: 10_000 }],
        ["logged_events", { expireAfterSeconds: 0, timeoutMS: 10_000 }],
    ]);
});

test("a failed database startup closes the failed client and permits a clean retry", async t => {
    const { database, close } = mockDatabase(t);
    const connect = t.mock.method(MongoClient.prototype, "connect", async () => {});
    connect.mock.mockImplementationOnce(async () => { throw new Error("network unavailable"); });
    await assert.rejects(connectDatabase(), /network unavailable/);
    assert.equal(close.mock.callCount(), 1);
    assert.throws(getDatabase, /not connected/);
    assert.equal(await connectDatabase(), database);
});

test("database completion after shutdown cannot republish a closed client", async t => {
    mockDatabase(t);
    const pending = Promise.withResolvers();
    t.mock.method(MongoClient.prototype, "connect", () => pending.promise);
    const starting = connectDatabase();
    await closeDatabase();
    pending.resolve();
    await assert.rejects(starting, /startup was canceled/);
    assert.throws(getDatabase, /not connected/);
});
