const { randomUUID } = require("node:crypto");

const HEARTBEAT_MS = 5_000;
const LEASE_MS = 15_000;
const POLL_MS = 3_000;
const OPERATION = { timeoutMS: 2_000 };

// The music worker shares activity through MongoDB. Only the general worker
// sends Discord presence updates in the split deployment.
function createMusicPresenceRelay({ publish, onTitle, onDebug, onError }) {
    const owner = publish ? randomUUID() : null;
    let collection;
    let id;
    let title;
    let published;
    let observed;
    let firstRead = true;
    let lease;
    let pending;
    let timer;
    let closed = false;
    let failed = false;

    function report(error) {
        if (!failed) onError?.(error);
        failed = true;
    }

    function schedule(delay) {
        clearTimeout(timer);
        if (closed || !collection || pending) return;
        timer = setTimeout(run, delay);
        timer.unref();
    }

    async function exchange(current) {
        if (!publish) {
            lease = await collection.findOne({ _id: id }, OPERATION);
        } else if (current) {
            await collection.updateOne({ _id: id }, {
                $set: { owner, title: current, expiresAt: new Date(Date.now() + LEASE_MS) },
            }, { ...OPERATION, upsert: true });
        } else {
            await collection.deleteOne({ _id: id, owner }, OPERATION);
        }
    }

    function run() {
        const current = title;
        pending = exchange(current).then(() => {
            if (publish && (current !== published || failed)) {
                onDebug?.(current ? `MongoDB published music activity · ${current}` : "MongoDB cleared music activity");
            }
            published = current;
            failed = false;
        }, report).finally(() => {
            pending = null;
            if (closed) return;
            if (!publish) {
                const nextTitle = lease?.expiresAt > Date.now() ? lease.title : undefined;
                if (nextTitle !== observed || (firstRead && !failed)) {
                    onDebug?.(nextTitle ? `MongoDB received music activity · ${nextTitle}` : "MongoDB has no live music activity");
                    firstRead = false;
                    observed = nextTitle;
                    onTitle(nextTitle);
                }
                schedule(POLL_MS);
            } else if (failed) {
                schedule(HEARTBEAT_MS);
            } else if (title !== published) {
                schedule(0);
            } else if (title) {
                schedule(HEARTBEAT_MS);
            }
        });
    }

    return {
        start(store, botId) {
            if (closed || collection) return;
            collection = store;
            id = botId;
            onDebug?.(`MongoDB music presence ${publish ? "publisher" : "reader"} started · database ${store.dbName}`);
            if (!publish || title) schedule(0);
        },
        setTitle(value) {
            title = value;
            if (!failed) schedule(0);
        },
        async close() {
            closed = true;
            clearTimeout(timer);
            if (publish && collection) {
                await pending;
                await collection.deleteOne({ _id: id, owner }, OPERATION).catch(report);
            }
        },
    };
}

module.exports = { createMusicPresenceRelay };
