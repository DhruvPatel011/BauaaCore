const { MongoClient } = require("mongodb");

const CONNECT_TIMEOUT_MS = 15_000;
const STARTUP_OPERATION = { timeoutMS: 10_000 };
let connection;
let closing;

async function connectDatabase() {
    if (closing) await closing;
    if (connection) return connection.ready;
    const uri = process.env.MONGODB_URI?.trim();
    if (!uri) throw new Error("MONGODB_URI is missing!");

    const client = new MongoClient(uri, {
        serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS,
        connectTimeoutMS: CONNECT_TIMEOUT_MS,
    });
    const current = { client };
    connection = current;
    current.ready = initialize(current);
    return current.ready;
}

async function initialize(current) {
    const { client } = current;
    try {
        await client.connect();
        if (connection !== current) throw new Error("MongoDB startup was canceled.");
        const database = client.db();
        await database.command({ ping: 1 }, STARTUP_OPERATION);
        await Promise.all([
            database.collection("ignored_entities").createIndex({ guildId: 1, id: 1 }, {
                ...STARTUP_OPERATION, unique: true,
            }),
            database.collection("logged_events").createIndex({ expiresAt: 1 }, {
                ...STARTUP_OPERATION, expireAfterSeconds: 0,
            }),
        ]);
        if (connection !== current) throw new Error("MongoDB startup was canceled.");
        current.database = database;
        return database;
    } catch (error) {
        try {
            if (connection === current) await closeDatabase();
            else await client.close();
        } catch (closeError) {
            console.error("Failed to close MongoDB after startup failure", closeError);
        }
        throw error;
    }
}

function getDatabase() {
    if (!connection?.database) throw new Error("MongoDB is not connected!");
    return connection.database;
}

async function closeDatabase() {
    if (closing) return closing;
    if (!connection) return;
    const { client } = connection;
    connection = undefined;
    closing = client.close().finally(() => { closing = undefined; });
    return closing;
}

module.exports = { connectDatabase, getDatabase, closeDatabase };
