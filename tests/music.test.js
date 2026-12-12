const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { EventEmitter, once } = require("node:events");
const { readFile } = require("node:fs/promises");
const { createRequire } = require("node:module");
const { setTimeout: delay } = require("node:timers/promises");
const { ChannelType, Collection, MessageFlags, PermissionsBitField } = require("discord.js");
const { WebSocketServer } = createRequire(require.resolve("lavalink-client"))("ws");
const { installMusic, definitions, slashData } = require("../src/music/commands");
const { playInput } = require("../src/music/playback");
const { library, defaultSettings } = require("../src/music/library");
const { createMediaCache } = require("../src/music/media");
const { audioStage, loadTracks } = require("../src/music/audioDeadline");
const { checkedQuery, parseSpotifyEmbed, matchTrack, matchSoundCloudTrack, directProviderTrack, searchTracks } = require("../src/music/sources");
const { ytDlpErrorDetail } = require("../src/music/shared");
const { createAccounts } = require("../src/music/accounts");

const guildId = "111111111111111111";
const voiceId = "222222222222222222";
const textId = "333333333333333333";
const botId = "444444444444444444";
const userId = "555555555555555555";
const spotifyId = "37i9dQZF1DXcBWIGoYBM5M";

test("Spotify logout cancels a callback already exchanging its authorization code", async t => {
    let saved = {};
    const exchange = Promise.withResolvers();
    const complete = Promise.withResolvers();
    const fetchToken = t.mock.method(global, "fetch", () => exchange.promise);
    const accounts = createAccounts({
        guard: async () => ({ userId }),
        data: { async change(_id, _initial, update) { saved = update(saved); } },
    }, {
        MUSIC_ACCOUNT_SECRET: "test secret",
        SPOTIFY_CLIENT_ID: "test-client",
        SPOTIFY_CLIENT_SECRET: "test-client-secret",
        SPOTIFY_REDIRECT_URI: "https://example.test/music/spotify/callback",
    });
    const link = await accounts.spotify({}, { sub: "login" });
    const state = new URL(/\((https:\/\/[^)]+)\)/.exec(link)[1]).searchParams.get("state");
    const req = { method: "GET", url: `/music/spotify/callback?state=${state}&code=fixture` };
    assert.equal(accounts.handleHttp(req, {
        writeHead: status => assert.equal(status, 502),
        end: complete.resolve,
    }), true);
    assert.equal(accounts.handleHttp(req, {
        writeHead: status => assert.equal(status, 400),
        end() {},
    }), true);
    assert.equal(fetchToken.mock.callCount(), 1);
    await accounts.spotify({}, { sub: "logout" });
    exchange.resolve({ ok: true, json: async () => ({ refresh_token: "fixture-refresh-token" }) });
    await complete.promise;
    assert.deepEqual(saved, {});
});

test("all music commands serialize within Discord’s registration limits", () => {
    const commands = definitions.map(slashData).map(builder => builder.toJSON());
    const names = new Set(commands.map(item => item.name));
    assert.equal(names.size, commands.length);
    for (const name of ["play", "playfile", "search", "playlist", "247", "8d", "spotify", "lastfm"]) assert.ok(names.has(name));
});

test("a pending hosted play shows progress and answers a repeat without waiting for the guild queue", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let release;
    const waiting = new Promise(resolve => { release = resolve; });
    t.after(release);
    let markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });
    const music = installMusic(new EventEmitter(), {
        env: { BAUAA_EMBEDDED_LAVALINK: "1" },
        data: { async settings() {
            markStarted();
            await waiting;
            return defaultSettings;
        } },
    });
    const play = music.commands.find(item => item.data.name === "play");
    const interaction = () => ({ guildId, inGuild: () => true, user: { id: userId },
        guild: { id: guildId, members: { cache: new Map() }, voiceStates: { cache: new Map() } },
        options: { getString: () => "Husn", getBoolean: () => false },
        async deferReply() {}, async editReply(reply) { this.output = reply.content; },
    });
    const first = interaction();
    const pending = play.execute(first);
    await started;
    t.mock.timers.tick(3000);
    assert.match(first.output, /Checking audio sources/);
    const repeat = interaction();
    await play.execute(repeat);
    assert.match(repeat.output, /already checking that song/);
    release();
    await pending;
    assert.equal(first.output, "Join a voice channel first.");
});

test("track preparation stops on shutdown and does not start another provider", { timeout: 2000 }, async () => {
    const music = installMusic(new EventEmitter(), { env: { BAUAA_EMBEDDED_LAVALINK: "1", LAVALINK_PASSWORD: "test-password" } });
    let finishSearch;
    const search = new Promise(resolve => { finishSearch = resolve; });
    const sources = [];
    const node = { async search({ source }) {
        sources.push(source);
        return search;
    } };
    const track = music.unresolved({ kind: "match", title: "Husn", author: "Anuv Jain", source: "spotify" }, userId);
    const player = { node, queue: { current: track } };
    const pending = track.resolve(player);
    await new Promise(resolve => setImmediate(resolve));
    await music.close();
    await assert.rejects(pending, /No playable match/);
    assert.equal(player.queue.current, null);

    finishSearch({ tracks: [] });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sources, ["ytsearch"]);
});

test("the audio deadline closes a pending Lavalink response and ignores a late result", { timeout: 2000 }, async t => {
    let requestStarted;
    let requestClosed;
    const started = new Promise(resolve => { requestStarted = resolve; });
    const closed = new Promise(resolve => { requestClosed = resolve; });
    const server = http.createServer((_, res) => {
        res.on("close", requestClosed);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"loadType":');
        requestStarted();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const controller = new AbortController();
    const node = { async rawRequest(path, configure) {
        const options = {};
        configure(options);
        return { response: await fetch(`http://127.0.0.1:${server.address().port}${path}`, options) };
    } };
    const resolving = audioStage(controller.signal, 1000, signal => loadTracks(node, { query: "Husn Anuv Jain", source: "ytsearch" }, {}, signal));
    await started;
    controller.abort(new DOMException("Superseded", "AbortError"));
    await assert.rejects(resolving, { name: "AbortError" });
    await closed;
});

test("music help opens the listening guide from slash and prefix commands", async () => {
    const music = installMusic(new EventEmitter(), { env: {}, data: { settings: async () => ({ ...defaultSettings, prefix: "!" }) } });
    const interaction = {
        guild: { id: guildId, members: { cache: new Map() }, voiceStates: { cache: new Map() } },
        guildId, channelId: textId, user: { id: userId }, inGuild: () => true,
        options: { getSubcommand: () => "help" },
        async deferReply(reply) { assert.equal(reply.flags, MessageFlags.Ephemeral); },
        async editReply(reply) { this.output = reply; },
    };
    await music.commands.find(item => item.data.name === "music").execute(interaction);

    const card = interaction.output.components[0].toJSON();
    assert.equal(interaction.output.flags, MessageFlags.IsComponentsV2);
    assert.match(card.components[0].content, /Join a voice channel.*`\/play`.*`\/nowplaying`/);
    const menu = card.components.find(item => item.components?.[0]?.options).components[0];
    assert.equal(menu.options[0].label, "Start listening");
    await music.component({ ...interaction, customId: menu.custom_id, values: [menu.options[0].value],
        isStringSelectMenu: () => true, async update(reply) { interaction.output = reply; } });
    const playMenu = interaction.output.components[0].toJSON().components.find(item => item.components?.[0]?.options).components[0];
    assert.deepEqual(playMenu.options.slice(0, 2).map(option => option.label), ["/play", "/nowplaying"]);

    const message = { guild: interaction.guild, channelId: textId, author: interaction.user,
        inGuild: () => true, content: "!music help", async reply(payload) { this.output = payload; } };
    assert.equal(await music.message(message), true);
    assert.deepEqual(message.output.components[0].toJSON(), card);
});

test("Spotify’s public embed yields ordered metadata and matching rejects a different song", async () => {
    const payload = { props: { pageProps: { state: { data: { entity: { name: "Test playlist", trackList: [
        { uri: "spotify:track:4HCOHRCSQelz2GPX8iTamO", title: "A track", subtitle: "The artist", duration: 180000 },
        { uri: "spotify:episode:4HCOHRCSQelz2GPX8iTamO", title: "Episode", subtitle: "Host", duration: 400000 },
        { uri: "spotify:track:37i9dQZF1DXcBWIGoYBM5M", title: "Second", subtitle: "Other artist", duration: 140000 },
    ] } } } } } };
    const result = parseSpotifyEmbed(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(payload)}</script>`, "playlist", spotifyId);
    assert.deepEqual(result.tracks.map(track => track.title), ["A track", "Second"]);
    assert.equal(result.tracks[0].kind, "match");
    const correct = { info: { title: "A track", author: "The artist - Topic", duration: 180500 } };
    const wrong = { info: { title: "Another track", author: "The artist", duration: 180000 } };
    const node = { search: async ({ source }) => ({ tracks: source === "ytsearch" ? [wrong] : [correct] }) };
    assert.equal(await matchTrack(node, result.tracks[0], { id: userId }), correct);
    assert.equal(checkedQuery(`spotify:playlist:${spotifyId}`).href, `https://open.spotify.com/playlist/${spotifyId}`);
    assert.equal(checkedQuery("https://audio.example/song.mp3", ["audio.example"]).hostname, "audio.example");
    assert.equal(checkedQuery("https://audio.example/download?id=12", ["audio.example"]).pathname, "/download");
    assert.equal(checkedQuery("//audio.example/video.mov", ["audio.example"]).href, "https://audio.example/video.mov");
    assert.equal(checkedQuery("https://cdn.discordapp.com/attachments/123/456/My%20Video.mkv?ex=123").pathname.split("/").at(-1), "My%20Video.mkv");
    assert.equal(checkedQuery("https://archive.org/download/example/clip.mov").hostname, "archive.org");
    for (const url of ["http://127.0.0.1/audio.mp3", "file:///music.mp3", "https://youtube.com.fake.test/file.mp3", "https://evil@youtube.com/file.mp3"]) {
        assert.throws(() => checkedQuery(url), /supported streaming link/);
    }
});

test("playlist edits survive simultaneous writes and remain private by user ID", async () => {
    const entries = new Map();
    const db = { collection: () => ({
        async findOne({ _id }) { return structuredClone(entries.get(_id)); },
        async insertOne(doc) {
            if (entries.has(doc._id)) throw Object.assign(new Error("Duplicate"), { code: 11000 });
            entries.set(doc._id, structuredClone(doc));
        },
        async updateOne(filter, write) {
            const doc = entries.get(filter._id);
            if (doc.revision !== filter.revision) return { matchedCount: 0 };
            entries.set(filter._id, { ...doc, ...structuredClone(write.$set), revision: doc.revision + write.$inc.revision });
            return { matchedCount: 1 };
        },
    }) };
    const data = library(() => db);
    await data.editPlaylist(userId, "Test Playlist", item => item, true);
    await Promise.all(["A", "B"].map(title => data.editPlaylist(userId, "Test Playlist", item => ({ ...item, tracks: [...item.tracks, { title }] }))));
    assert.deepEqual((await data.getPlaylist(userId, "test playlist")).tracks.map(track => track.title).sort(), ["A", "B"]);
    await assert.rejects(data.getPlaylist(botId, "Test Playlist"), /don’t have a playlist/);
});

test("yt-dlp supplies an HTTP audio track while preserving the original link and title", async () => {
    const video = "https://www.youtube.com/watch?v=abcdefghijk";
    const media = "https://rr1.googlevideo.com/videoplayback?signature=short-lived";
    const track = { encoded: "engine-track", info: { sourceName: "http", uri: media, title: "Unknown title", duration: 20000 } };
    const testNode = { search: async query => {
        assert.deepEqual(query, { query: media });
        return { tracks: [track] };
    } };
    const ready = await directProviderTrack(testNode, video, { id: userId }, "yt-dlp", async (binary, args) => {
        assert.equal(binary, "yt-dlp");
        assert.deepEqual(args.slice(-2), ["--", video]);
        return { stdout: JSON.stringify({ url: media, title: "A Video", author: "Creator", duration: 20, id: "abcdefghijk" }) };
    });
    assert.equal(ready.encoded, "engine-track");
    assert.equal(ready.info.uri, video);
    assert.equal(ready.info.title, "A Video");
    assert.equal(ready.info.sourceName, "youtube");
    assert.equal(await directProviderTrack(testNode, video, { id: userId }, "yt-dlp", async () => ({
        stdout: JSON.stringify({ url: "https://googlevideo.com.attacker.example/stream" }),
    })), null);
});

test("audio fallback serves private links and byte ranges for Lavalink seeking", async t => {
    const body = Buffer.alloc(2048, 9);
    body.writeUInt32BE(0x1a45dfa3);
    let media;
    const server = http.createServer((req, res) => { if (!media.handleHttp(req, res)) res.writeHead(404).end(); });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    media = createMediaCache(`http://127.0.0.1:${server.address().port}`, async () => ({ stdout: body }));
    const result = await media.load({ async search({ query }) {
        const head = await fetch(query, { method: "HEAD" });
        assert.equal(head.headers.get("content-length"), "2048");
        const range = await fetch(query, { headers: { Range: "bytes=5-9" } });
        assert.equal(range.status, 206);
        assert.equal(range.headers.get("content-range"), "bytes 5-9/2048");
        assert.deepEqual(Buffer.from(await range.arrayBuffer()), body.subarray(5, 10));
        const invalid = await fetch(query, { headers: { Range: "bytes=2048-" } });
        assert.equal(invalid.status, 416);
        assert.equal((await fetch(query.replace(/\/[^/]+$/, "/unknown.webm"))).status, 404);
        return { tracks: [{ encoded: "cached-audio" }] };
    } }, "https://www.youtube.com/watch?v=abcdefghijk", { id: userId }, "yt-dlp");
    assert.deepEqual(result, { encoded: "cached-audio" });

    const hls = "https://playback.media-streaming.soundcloud.cloud/track/playlist.m3u8";
    const opus = Buffer.alloc(2048, 2);
    media = createMediaCache(`http://127.0.0.1:${server.address().port}`, async (binary, args) => {
        assert.equal(binary, "ffmpeg");
        assert.equal(args[args.indexOf("-i") + 1], hls);
        assert.equal(args[args.indexOf("-c:a") + 1], "libopus");
        assert.equal(args[args.indexOf("-compression_level") + 1], "0");
        assert.deepEqual(args.slice(-3), ["-f", "ogg", "pipe:1"]);
        return { stdout: opus };
    });
    const converted = await media.loadHls({ async search({ query }) {
        assert.match(query, /\.opus$/);
        const response = await fetch(query, { headers: { Range: "bytes=0-99" } });
        assert.equal(response.status, 206);
        assert.equal(response.headers.get("content-type"), "audio/ogg");
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), opus.subarray(0, 100));
        assert.equal((await fetch(query.replace(/\.opus$/, ".m4a"))).status, 404);
        return { tracks: [{ encoded: "converted-audio" }] };
    } }, hls, { id: userId });
    assert.deepEqual(converted, { encoded: "converted-audio" });
});

test("uploaded and linked media is decoded from a seekable file with restricted FFmpeg input", async t => {
    const input = Buffer.from("test video bytes");
    const audio = Buffer.alloc(2048);
    let media;
    let decoded = 0;
    const server = http.createServer((req, res) => {
        if (req.url === "/clip.mov") return res.end(input);
        if (req.url === "/redirect") return res.writeHead(302, { Location: "/clip.mov" }).end();
        if (req.url === "/large.mkv") return res.writeHead(200, { "Content-Length": 65 * 1024 ** 2 }).end();
        if (!media.handleHttp(req, res)) res.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const origin = `http://127.0.0.1:${server.address().port}`;
    media = createMediaCache(origin, async (binary, args) => {
        decoded++;
        assert.equal(binary, "ffmpeg");
        assert.deepEqual(await readFile(args[args.indexOf("-i") + 1]), input);
        assert.equal(args[args.indexOf("-protocol_whitelist") + 1], "file,pipe");
        assert.doesNotMatch(args[args.indexOf("-format_whitelist") + 1], /concat|hls|dash/);
        assert.equal(args[args.indexOf("-map") + 1], "0:a:0");
        return { stdout: audio };
    });
    const node = { async search({ query }) {
        const response = await fetch(query);
        assert.equal(response.headers.get("content-type"), "audio/ogg");
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), audio);
        return { tracks: [{ encoded: "converted-file" }] };
    } };
    assert.equal((await media.loadFile(node, `${origin}/clip.mov`, { id: userId })).encoded, "converted-file");
    await assert.rejects(media.loadFile(node, `${origin}/redirect`, { id: userId }));
    assert.equal(await media.loadFile(node, `${origin}/large.mkv`, { id: userId }), null);
    assert.equal(decoded, 1);
});

test("YouTube playback reuses search metadata and still supports direct streams without a cache", async () => {
    const video = "https://www.youtube.com/watch?v=abcdefghijk";
    const media = "https://rr1.googlevideo.com/videoplayback?signature=short-lived";
    const requester = { id: userId };
    const knownInfo = { uri: video, sourceName: "youtube", identifier: "abcdefghijk", title: "A Video", duration: 20000 };
    let probes = 0;
    const extract = async (_, args, options) => {
        probes++;
        assert.ok(options.signal instanceof AbortSignal);
        assert.equal(args[args.indexOf("--socket-timeout") + 1], "5");
        return { stdout: JSON.stringify({ url: media, title: "A Video" }) };
    };
    const httpTrack = encoded => ({ encoded, info: { sourceName: "http", title: "Unknown title" } });
    const requests = [];
    const node = { search: async ({ query }) => {
        requests.push(query);
        return { tracks: [httpTrack("direct-audio")] };
    } };
    const hosted = await directProviderTrack(node, video, requester, "yt-dlp", extract,
        async (target, url, user, binary, signal) => {
            assert.deepEqual([target, url, user, binary], [node, video, requester, "yt-dlp"]);
            assert.ok(signal instanceof AbortSignal);
            return httpTrack("hosted-audio");
        }, knownInfo);
    assert.equal(hosted.encoded, "hosted-audio");
    assert.equal(hosted.info.uri, video);
    assert.equal(hosted.info.title, knownInfo.title);
    assert.equal(hosted.info.duration, knownInfo.duration);
    assert.equal(probes, 0);
    assert.deepEqual(requests, []);

    const timeout = Object.assign(new Error("Audio download timed out"), { killed: true });
    assert.equal((await directProviderTrack(node, video, requester, "yt-dlp", extract, async () => { throw timeout; }, knownInfo)).encoded, "direct-audio");
    const failed = Object.assign(new Error("Audio download failed"), { code: 1, stderr: Buffer.from("ERROR: Unable to download the video data") });
    assert.equal((await directProviderTrack(node, video, requester, "yt-dlp", extract, async () => { throw failed; }, knownInfo)).encoded, "direct-audio");

    const direct = await directProviderTrack(node, video, requester, "yt-dlp", extract, async () => null, knownInfo);
    assert.equal(direct.encoded, "direct-audio");
    assert.equal(probes, 3);
    assert.deepEqual(requests, [media, media, media]);
});

test("local YouTube playback tries the stream before downloading the full track", async () => {
    const video = "https://www.youtube.com/watch?v=abcdefghijk";
    const url = "https://rr1.googlevideo.com/videoplayback?signature=short-lived";
    const knownInfo = { uri: video, sourceName: "youtube", title: "A Video" };
    const requester = { id: userId };
    const extract = async () => ({ stdout: JSON.stringify({ url, title: "A Video" }) });
    const playable = encoded => ({ encoded, info: { sourceName: "http" } });
    let downloads = 0;
    let available = true;
    const node = { async search({ query }) {
        assert.equal(query, url);
        return { tracks: available ? [playable("direct")] : [] };
    } };
    const download = async () => { downloads++; return playable("cached"); };
    const load = () => directProviderTrack(node, video, requester, "yt-dlp", extract, download, knownInfo, undefined,
        { preferDirect: true });
    assert.equal((await load()).encoded, "direct");
    assert.equal(downloads, 0);
    available = false;
    assert.equal((await load()).encoded, "cached");
    assert.equal(downloads, 1);
});

test("slow name search starts the backup whilst preserving the primary result", { timeout: 3000 }, async () => {
    const primary = { encoded: "primary" };
    const backup = { encoded: "backup" };
    await Promise.all([[primary], []].map(async tracks => {
        let release;
        const waiting = new Promise(resolve => { release = resolve; });
        const node = { async search({ source }) {
            if (source === "ytsearch") {
                await waiting;
                return { tracks };
            }
            assert.equal(source, "scsearch");
            release();
            return { tracks: [backup] };
        } };
        const result = await searchTracks(node, "Artist song", { id: userId });
        assert.deepEqual(result.tracks, tracks.length ? [primary] : [backup]);
    }));
});

test("yt-dlp diagnostics keep the error reason and redact URLs and credentials", () => {
    const stderr = Buffer.from("WARNING: attempt failed\nERROR: Could not load https://video.test/download?token=signed Authorization: Bearer secret\n");
    assert.equal(ytDlpErrorDetail({ stderr }), "Could not load [url] [redacted]");
    assert.equal(ytDlpErrorDetail({ stderr: "\nyt-dlp: runtime could not start\n" }), "yt-dlp: runtime could not start");
    assert.equal(ytDlpErrorDetail({ stderr: "ERROR: HTTP Error 403: Forbidden" }), "upstream returned HTTP 403");
    assert.equal(ytDlpErrorDetail({ stderr: "ERROR: Requested format is not available" }), "no supported audio format returned");
});

test("SoundCloud fallback matches the recording and rejects remixes and different artists", async () => {
    const video = { info: { title: "Artist - Song (Official Video)", author: "Artist", duration: 180000 } };
    const song = { encoded: "song", info: { title: "Song", author: "Artist", duration: 179000, sourceName: "soundcloud" } };
    const remix = { ...song, encoded: "remix", info: { ...song.info, title: "Song (Remix)" } };
    const cover = { ...song, encoded: "cover", info: { ...song.info, author: "Someone Else" } };
    const node = { async search({ query, source }) {
        assert.deepEqual({ query, source }, { query: "song Artist", source: "scsearch" });
        return { tracks: [remix, cover, song] };
    } };
    assert.equal(await matchSoundCloudTrack(node, video, { id: userId }), song);
    assert.equal(await matchSoundCloudTrack({ search: async () => ({ tracks: [remix, cover] }) }, video, { id: userId }), null);
});

test("SoundCloud fallback searches independently and converts a full HLS match when native search fails", async () => {
    const video = { info: { title: "Artist - Song (Official Video)", author: "Artist", duration: 239000 } };
    const url = "https://soundcloud.com/uploader/song";
    const hls = "https://playback.media-streaming.soundcloud.cloud/track/playlist.m3u8";
    const requester = { id: userId };
    const node = { async search() { throw new Error("Did not detect any supported formats"); } };
    const ready = await matchSoundCloudTrack(node, video, requester, {
        binary: "yt-dlp",
        async exec(binary, args) {
            assert.equal(binary, "yt-dlp");
            assert.deepEqual(args.slice(-2), ["--", "scsearch4:song Artist"]);
            return { stdout: JSON.stringify({ entries: [
                { title: "Song", uploader: "Artist", duration: 119, webpage_url: "https://soundcloud.com/artist/short" },
                { title: "Song (Remix)", uploader: "Artist", duration: 239, webpage_url: "https://soundcloud.com/artist/remix" },
                { title: "Song - Artist", uploader: "Uploader", duration: 239, webpage_url: url },
            ] }) };
        },
        resolve: publicUrl => directProviderTrack(node, publicUrl, requester, "yt-dlp", async (_, args) => {
            assert.deepEqual(args.slice(-2), ["--", url]);
            assert.match(args[args.indexOf("-f") + 1], /m3u8.*!\*=preview/);
            return { stdout: JSON.stringify({ url: hls, protocol: "m3u8_native", title: "Song - Artist", duration: 239 }) };
        }, undefined, undefined, async (target, url, user, signal) => {
            assert.deepEqual([target, url, user], [node, hls, requester]);
            assert.ok(signal instanceof AbortSignal);
            return { encoded: "converted", info: { sourceName: "http" } };
        }),
    });
    assert.equal(ready.encoded, "converted");
    assert.equal(ready.info.sourceName, "soundcloud");
    assert.equal(ready.info.uri, url);
});

test("Husn's exact SoundCloud title and artist match the longer official video", async () => {
    const video = { info: { title: "Anuv Jain - HUSN (Official Video)", author: "Anuv Jain", duration: 239_000 } };
    const uri = "https://soundcloud.com/anuvjainjatt/husn";
    const second = "https://soundcloud.com/uploader/husn-by-anuv-jain";
    const tried = [];
    const match = { encoded: "husn" };
    const result = await matchSoundCloudTrack({ search: async () => ({ loadType: "error", tracks: [] }) }, video, { id: userId }, {
        binary: "yt-dlp",
        exec: async () => ({ stdout: JSON.stringify({ entries: [
            { title: "Husn", uploader: "Cover artist", duration: 171.353, webpage_url: "https://soundcloud.com/cover/husn" },
            { title: "Husn", uploader: "Anuv Jain", duration: 171.353, webpage_url: uri },
            { title: "HUSN - Anuv Jain", uploader: "Uploader", duration: 239.42, webpage_url: second },
        ] }) }),
        resolve: async url => {
            tried.push(url);
            if (url === uri) throw new Error("SoundCloud media timed out");
            return match;
        },
    });
    assert.equal(result, match);
    assert.deepEqual(tried, [uri, second]);
});

test("SoundCloud fallback uses the performers credited in a label-channel upload", async () => {
    const video = { info: {
        title: "Jhol | Coke Studio Pakistan | Season 15 | Maanu x Annural Khalid",
        author: "Coke Studio Pakistan", duration: 279_000,
    } };
    const originalUrl = "https://soundcloud.com/performers/original";
    const original = { encoded: "original" };
    const result = await matchSoundCloudTrack({ async search() {
        return { loadType: "error", tracks: [] };
    } }, video, { id: userId }, {
        binary: "yt-dlp",
        async exec(_, args) {
            assert.equal(args.at(-1), "scsearch4:jhol Maanu Annural Khalid");
            return { stdout: JSON.stringify({ entries: [
                { title: "Jhol", uploader: "Different Artist", duration: 278, webpage_url: "https://soundcloud.com/other/song" },
                { title: "Jhol (Slowed + Reverb)", artists: ["Maanu", "Annural Khalid"], duration: 279,
                    webpage_url: "https://soundcloud.com/other/remix" },
                { title: "Jhol", artists: ["Maanu", "Annural Khalid"], duration: 265, webpage_url: originalUrl },
            ] }) };
        },
        async resolve(url) {
            assert.equal(url, originalUrl);
            return original;
        },
    });
    assert.equal(result, original);
});

function rawTrack(id, title) {
    return { encoded: `encoded-${id}`, info: { identifier: id, title, author: "Artist", length: 90000, isSeekable: true,
        isStream: false, sourceName: "youtube", uri: `https://www.youtube.com/watch?v=${id}` }, pluginInfo: {}, userData: {} };
}

async function waitFor(predicate) {
    for (let n = 0; n < 100; n++) {
        if (predicate()) return;
        await delay(25);
    }
    assert.fail("Timed out waiting for a music event");
}

test("the embedded audio node waits for authenticated HTTP readiness while its backup connects", { timeout: 10_000 }, async t => {
    let primaryReady = false;
    let primaryProbes = 0;
    const upgrades = [];
    const connected = [];
    const server = http.createServer((req, res) => {
        if (req.method === "DELETE") return res.writeHead(204).end();
        if (new URL(req.url, "http://localhost").pathname !== "/v4/info") return res.writeHead(404).end();
        const password = req.headers.authorization;
        if (password === "test-primary") {
            primaryProbes++;
            if (!primaryReady) return res.writeHead(503).end();
        } else if (password !== "test-backup") {
            return res.writeHead(401).end();
        }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ version: { semver: "4.2.2" }, sourceManagers: [], plugins: [] }));
    });
    const socket = new WebSocketServer({ server });
    socket.on("connection", (ws, req) => {
        const password = req.headers.authorization;
        upgrades.push(password);
        ws.send(JSON.stringify({ op: "ready", resumed: false, sessionId: `session-${password}` }));
    });
    t.after(() => {
        for (const ws of socket.clients) ws.terminate();
        socket.close();
        server.close();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    const client = new EventEmitter();
    client.user = { id: botId };
    const origin = `http://127.0.0.1:${server.address().port}`;
    const music = installMusic(client, {
        env: {
            BAUAA_EMBEDDED_LAVALINK: "1",
            LAVALINK_URL: origin, LAVALINK_PASSWORD: "test-primary",
            LAVALINK_URL_BACKUP: origin, LAVALINK_PASSWORD_BACKUP: "test-backup",
        },
        onNodeReady: id => connected.push(id),
    });
    t.after(() => music.close());

    const startup = music.start();
    await waitFor(() => primaryProbes > 0 && connected.includes("backup"));
    assert.deepEqual(upgrades, ["test-backup"]);
    primaryReady = true;
    await startup;
    await waitFor(() => connected.includes("primary"));
    assert.deepEqual(upgrades, ["test-backup", "test-primary"]);
});

test("music controls update one public panel without routine replies and preserve private results and errors", { timeout: 15000 }, async t => {
    const tracks = [rawTrack("first-track", "First song"), rawTrack("secondtrack", "Second song")];
    const alternate = { ...rawTrack("soundcloud-first", "First song"),
        info: { ...tracks[0].info, identifier: "soundcloud-first", sourceName: "soundcloud", uri: "https://soundcloud.com/artist/first-song" } };
    const secondAlternate = { ...rawTrack("soundcloud-second", "Second song"),
        info: { ...tracks[1].info, identifier: "soundcloud-second", sourceName: "soundcloud", uri: "https://soundcloud.com/artist/second-song" } };
    const extracted = { ...rawTrack("http-alternate", "First song"),
        info: { ...tracks[0].info, identifier: "http-alternate", sourceName: "http", uri: "https://media.sndcdn.com/audio.mp3" } };
    const soundCloudSearches = [];
    const sent = [];
    const voiceUpdates = [];
    const cards = [];
    let connection;
    let current = null;
    let paused = false;
    let volume = 70;
    let failYouTube = false;
    let stallYouTube = false;
    let allowProgress = true;
    let deferVoice = false;
    let deliverVoice;
    let session = "lavalink-session";
    const cachedAudioOrigin = "http://127.0.0.1:10000";
    const audioLoads = [];
    const resumeHeaders = [];
    const progress = () => send({ op: "playerUpdate", guildId, state: { time: Date.now(), position: 650, connected: true, ping: 1 } });
    const send = event => connection.send(JSON.stringify(event));
    function end(reason = "finished") {
        const track = current;
        current = null;
        if (track) send({ op: "event", type: "TrackEndEvent", guildId, track, reason });
    }
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        res.setHeader("Content-Type", "application/json");
        if (url.pathname === "/v4/info") return res.end(JSON.stringify({ version: { semver: "4.2.2" }, sourceManagers: ["youtube", "soundcloud", "http"], plugins: [] }));
        if (url.pathname === "/version") return res.end("4.2.2");
        if (url.pathname === `/v4/sessions/${session}`) return res.end(JSON.stringify({ resuming: true, timeout: 60 }));
        if (url.pathname === `/v4/sessions/${session}/players`) return res.end(JSON.stringify([
            { guildId, track: current, paused, state: { connected: true, position: 1_700 } },
        ]));
        if (url.pathname === "/v4/loadtracks") {
            const identifier = url.searchParams.get("identifier");
            if (identifier.startsWith(`${cachedAudioOrigin}/music/audio/`)) {
                audioLoads.push(identifier);
                return res.end(JSON.stringify({ loadType: "track", data: extracted }));
            }
            if (identifier.startsWith("ytsearch:")) {
                const data = identifier === "ytsearch:Second song" ? tracks.slice(1) : tracks;
                return res.end(JSON.stringify({ loadType: "search", data }));
            }
            if (identifier.startsWith("scsearch:")) {
                soundCloudSearches.push(identifier);
                const data = identifier === "scsearch:second song Artist" ? [secondAlternate] : [alternate];
                return res.end(JSON.stringify({ loadType: "search", data }));
            }
            const linkedTrack = tracks.find(item => item.info.uri === identifier);
            if (linkedTrack) return res.end(JSON.stringify({ loadType: "track", data: linkedTrack }));
            if (identifier === alternate.info.uri) return res.end(JSON.stringify({ loadType: "track", data: alternate }));
            if (identifier === extracted.info.uri) return res.end(JSON.stringify({ loadType: "track", data: extracted }));
            return res.end(JSON.stringify({ loadType: "playlist", data: { info: { name: "Test playlist", selectedTrack: -1 }, tracks } }));
        }
        if (req.method === "DELETE") { res.statusCode = 204; return res.end(); }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const payload = JSON.parse(Buffer.concat(chunks).toString() || "{}");
        if (payload.voice) voiceUpdates.push(payload.voice);
        if (payload.volume != null) volume = payload.volume;
        if (payload.paused != null) paused = payload.paused;
        if (payload.track) {
            if (!payload.track.encoded) end("stopped");
            else {
                const raw = [...tracks, alternate, secondAlternate, extracted].find(item => item.encoded === payload.track.encoded);
                current = { ...raw, userData: payload.track.userData };
                sent.push(current.info.title);
                send({ op: "event", type: "TrackStartEvent", guildId, track: current });
                if (failYouTube && current.info.sourceName === "youtube") {
                    send({ op: "event", type: "TrackExceptionEvent", guildId, track: current,
                        exception: { message: "Simulated provider failure", severity: "common", cause: "remote returned 403" } });
                    end("loadFailed");
                } else if (allowProgress && !(stallYouTube && current.info.sourceName === "youtube")) progress();
            }
        }
        res.end(JSON.stringify({ guildId, track: current, volume, paused, state: { time: Date.now(), position: 0, connected: true, ping: 1 } }));
    });
    const socket = new WebSocketServer({ server });
    socket.on("connection", (ws, req) => {
        connection = ws;
        const previous = req.headers["session-id"];
        resumeHeaders.push(previous);
        send({ op: "ready", resumed: previous === session, sessionId: session });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { for (const ws of socket.clients) ws.terminate(); socket.close(); server.close(); });
    const client = new EventEmitter();
    client.user = { id: botId, username: "BauaaCore" };
    const playbackPresence = new Map();
    client.activityPresence = {
        setMusic(player, title) {
            if (title) playbackPresence.set(player, title);
            else playbackPresence.delete(player);
        },
    };
    const member = { id: userId, user: { id: userId, bot: false }, roles: { cache: new Collection() } };
    const permissions = new PermissionsBitField(PermissionsBitField.All);
    const voice = { id: voiceId, type: ChannelType.GuildVoice, permissionsFor: () => permissions, joinable: true,
        members: new Collection([[userId, member]]) };
    const guild = { id: guildId, members: { cache: new Collection([[userId, member]]), me: { id: botId } },
        voiceStates: { cache: new Collection([[userId, { channel: voice }]]) }, channels: { cache: new Collection([[voiceId, voice]]) } };
    guild.shard = { send: packet => {
        if (!packet.d.channel_id) return;
        const deliver = () => {
            client.emit("raw", { t: "VOICE_SERVER_UPDATE", d: { guild_id: guildId, endpoint: "discord.voice.test:443", token: "test-voice-token" } });
            client.emit("raw", { t: "VOICE_STATE_UPDATE", d: { guild_id: guildId, user_id: botId, channel_id: voiceId, session_id: "voice-session" } });
        };
        if (deferVoice) deliverVoice = deliver;
        else deliver();
    } };
    client.guilds = { cache: new Collection([[guildId, guild]]) };
    const text = { id: textId, isSendable: () => true, async send(payload) {
        const card = { channelId: textId, url: `https://discord.com/channels/${guildId}/${textId}/666666666666666666`,
            payload, async edit(next) { this.payload = next; return this; } };
        cards.push(card);
        return card;
    } };
    client.channels = { cache: guild.channels.cache, fetch: async id => id === textId ? text : null };
    const settings = { ...defaultSettings, djRole: "666666666666666666", djCommands: ["skip"] };
    const env = {
        LAVALINK_URL: `http://127.0.0.1:${server.address().port}`, LAVALINK_PASSWORD: "test-password",
        MUSIC_YTDLP_PATH: "./missing-test-yt-dlp",
    };
    const startup = installMusic(new EventEmitter(), { env: { ...env, BAUAA_EMBEDDED_LAVALINK: "1" } });
    assert.equal(startup.audioStatus(), "starting");
    assert.throws(() => startup.nodeFor(guildId), /starting up/);
    const music = installMusic(client, { data: { settings: async () => settings }, env });
    t.after(async () => { await music.close(); });
    await music.start();
    await waitFor(() => music.audioStatus() === "connected");
    function interaction(values) {
        return { guild, guildId, channelId: textId, inGuild: () => true, user: member.user, member,
            memberPermissions: new PermissionsBitField(), options: {
                getString: key => values[key], getBoolean: key => values[key], getInteger: key => values[key],
            },
            deferReply: async function (reply) { assert.equal(reply.flags, MessageFlags.Ephemeral); },
            editReply: async function (reply) { this.output = reply; },
            deleteReply: async function () { this.deleted = true; },
        };
    }
    const play = interaction({ query: "https://www.youtube.com/playlist?list=demo" });
    allowProgress = false;
    const starting = music.commands.find(item => item.data.name === "play").execute(play);
    await waitFor(() => sent.length === 1);
    assert.equal(play.deleted, undefined);
    assert.equal(cards.length, 0);
    assert.equal(playbackPresence.size, 0);
    allowProgress = true;
    progress();
    await starting;
    assert.deepEqual([...playbackPresence.values()], ["First song"]);
    send({ op: "event", type: "WebSocketClosedEvent", guildId, code: 4015, reason: "Voice server crashed", byRemote: true });
    await waitFor(() => playbackPresence.size === 0);
    progress();
    await waitFor(() => playbackPresence.get(music.playerFor(guildId)) === "First song");
    assert.equal(play.deleted, true);
    assert.equal(play.output, undefined);
    assert.deepEqual(voiceUpdates, [{ token: "test-voice-token", endpoint: "discord.voice.test:443", sessionId: "voice-session", channelId: voiceId }]);
    await waitFor(() => sent.length === 1 && cards.length === 1);
    const now = interaction({});
    await music.commands.find(item => item.data.name === "nowplaying").execute(now);
    assert.equal(now.output.content, `[Open the music controller](${cards[0].url})`);
    const volumeCommand = music.commands.find(item => item.data.name === "volume");
    const setVolume = interaction({ level: 50 });
    await volumeCommand.execute(setVolume);
    assert.equal(setVolume.deleted, true);
    assert.equal(setVolume.output, undefined);
    const getVolume = interaction({});
    await volumeCommand.execute(getVolume);
    assert.match(getVolume.output.content, /50%/);
    const rows = cards[0].payload.components.map(row => row.toJSON().components);
    assert.deepEqual(rows.map(row => row.map(button => button.label)), [
        ["Previous", "Pause", "Skip", "Replay"],
        ["Queue", "Shuffle", "Loop", "Autoplay"],
        ["Like", "Unlike", "Lyrics", "Save DM"],
        ["Vote skip", "Open", "Stop", "Leave"],
    ]);
    const buttons = rows.flat();
    const button = label => ({ ...interaction({}), isButton: () => true, isStringSelectMenu: () => false,
        customId: buttons.find(item => item.label === label).custom_id, message: { flags: { has: () => false } },
        deferUpdate: async () => {}, async followUp(payload) { this.output = payload; } });
    const pause = button("Pause");
    await music.component(pause);
    assert.equal(pause.output, undefined);
    assert.equal(paused, true);
    assert.equal(playbackPresence.size, 0);
    await waitFor(() => cards[0].payload.embeds[0].toJSON().title === "Paused");
    const resume = interaction({});
    await music.commands.find(item => item.data.name === "resume").execute(resume);
    assert.equal(resume.deleted, true);
    assert.equal(paused, false);
    assert.deepEqual([...playbackPresence.values()], ["First song"]);
    const queue = button("Queue");
    await music.component(queue);
    assert.match(queue.output.embeds[0].toJSON().description, /Second song/);
    assert.equal(queue.output.flags, MessageFlags.Ephemeral);
    const denied = button("Skip");
    await music.component(denied);
    assert.match(denied.output.content, /requires the DJ role/);
    assert.deepEqual(sent, ["First song"]);
    member.roles.cache.set(settings.djRole, {});
    const skip = button("Skip");
    await music.component(skip);
    assert.equal(skip.output, undefined);
    await waitFor(() => sent.length === 2);
    assert.deepEqual(sent, ["First song", "Second song"]);
    await waitFor(() => playbackPresence.get(music.playerFor(guildId)) === "Second song");
    await music.component(button("Stop"));
    await waitFor(() => !music.playerFor(guildId)?.queue.current);
    assert.equal(playbackPresence.size, 0);
    const leave = button("Leave");
    await music.component(leave);
    assert.equal(leave.output, undefined);
    await waitFor(() => cards[0].payload.embeds[0].toJSON().description.includes("Join a voice channel"));

    const search = interaction({ query: "First song" });
    await music.commands.find(item => item.data.name === "search").execute(search);
    const menu = search.output.components[0].toJSON().components[0];
    const select = { ...interaction({}), values: ["0"], customId: menu.custom_id,
        deferUpdate: async () => {}, isStringSelectMenu: () => true,
        async followUp(reply) { this.output = reply; } };
    await music.component(select);
    assert.equal(select.deleted, true);
    assert.equal(select.output, undefined);
    await waitFor(() => cards[0].payload.embeds[0].toJSON().description.includes("First song"));
    assert.equal(cards.length, 1);
    assert.equal(current.info.sourceName, "youtube");

    end();
    await waitFor(() => !music.playerFor(guildId)?.queue.current);
    const playByName = interaction({ query: "First song" });
    failYouTube = true;
    await music.commands.find(item => item.data.name === "play").execute(playByName);
    await waitFor(() => current?.info.sourceName === "soundcloud");
    assert.equal(playByName.deleted, true);

    const queuedByName = interaction({ query: "Second song" });
    await music.commands.find(item => item.data.name === "play").execute(queuedByName);
    assert.equal(queuedByName.deleted, true);
    const nextSearches = () => soundCloudSearches.filter(query => query === "scsearch:second song Artist").length;
    assert.equal(nextSearches(), 0);
    assert.equal(current.info.title, "First song");
    const skipByCommand = interaction({});
    await music.commands.find(item => item.data.name === "skip").execute(skipByCommand);
    assert.equal(skipByCommand.deleted, true);
    await waitFor(() => current?.info.identifier === "soundcloud-second");
    assert.equal(nextSearches(), 1);

    const originalPlayer = music.playerFor(guildId);
    originalPlayer.node.options.retryDelay = 30;
    connection.terminate();
    await waitFor(() => music.playerFor(guildId)?.lastPosition === 1700);
    assert.equal(resumeHeaders[1], session);
    assert.equal(music.playerFor(guildId), originalPlayer);
    assert.equal(originalPlayer.connected, true);
    assert.equal(originalPlayer.playing, true);
    assert.equal(playbackPresence.get(originalPlayer), "Second song");

    session = "new-session";
    current = null;
    connection.terminate();
    await waitFor(() => music.playerFor(guildId) !== originalPlayer && current?.info.identifier === "soundcloud-second");
    await waitFor(() => playbackPresence.get(music.playerFor(guildId)) === "Second song");
    assert.equal(playbackPresence.has(originalPlayer), false);
    assert.equal(resumeHeaders[2], "lavalink-session");

    end();
    await waitFor(() => !music.playerFor(guildId)?.queue.current);
    const broken = interaction({ query: tracks[0].info.uri });
    await music.commands.find(item => item.data.name === "play").execute(broken);
    assert.match(broken.output?.content || "", /could not start audio|No playable match/);
    assert.equal(music.playerFor(guildId).queue.current, null);
    assert.equal(playbackPresence.size, 0);
    failYouTube = false;
    const recovered = interaction({ query: tracks[0].info.uri });
    await music.commands.find(item => item.data.name === "play").execute(recovered);
    assert.equal(recovered.deleted, true);
    assert.equal(music.playerFor(guildId).queue.current?.info.identifier, tracks[0].info.identifier);
    end();
    await waitFor(() => !music.playerFor(guildId)?.queue.current);
    const soundCloudLink = interaction({ query: alternate.info.uri });
    await music.commands.find(item => item.data.name === "play").execute(soundCloudLink);
    assert.equal(soundCloudLink.deleted, true);
    assert.equal(music.playerFor(guildId).queue.current?.info.sourceName, "soundcloud");

    await music.close();
    await t.test("local YouTube playback uses cached audio before the native plugin", async t => {
        let cacheAvailable = true;
        let downloads = 0;
        const local = installMusic(client, {
            data: { settings: async () => settings }, env: { ...env, BAUAA_LOCAL_LAVALINK: "1", MUSIC_MEDIA_BASE_URL: cachedAudioOrigin },
            async extractExec(_, args, { encoding }) {
                if (encoding === "buffer") {
                    downloads++;
                    return { stdout: Buffer.alloc(cacheAvailable ? 2048 : 0) };
                }
                if (args.at(-1) === "scsearch4:Second song") {
                    return { stdout: JSON.stringify({ entries: [
                        { id: "1233", title: "Second song karaoke", uploader: "Artist", duration: 90, webpage_url: alternate.info.uri },
                        { id: "1234", title: "Second song", uploader: "Another uploader", duration: 90, webpage_url: secondAlternate.info.uri },
                    ] }) };
                }
                if (args.at(-1) === "https://api.soundcloud.com/tracks/1234") {
                    return { stdout: JSON.stringify({ id: "1234", title: "Second song", author: "Another uploader", duration: 90,
                        url: extracted.info.uri, protocol: "https" }) };
                }
                return { stdout: JSON.stringify({ entries: [] }) };
            },
        });
        t.after(() => local.close());
        await local.start();
        await waitFor(() => local.audioStatus() === "connected");
        const attachment = "https://cdn.discordapp.com/attachments/123/456/My%20Video.mkv?ex=123";
        const [file] = (await local.lookup(guildId, attachment, userId)).tracks;
        assert.equal(file.info.title, "My Video.mkv");
        assert.equal(file.info.uri, attachment);
        assert.equal(local.storeTrack(file), null);
        failYouTube = true;
        const command = local.commands.find(item => item.data.name === "play");
        const play = interaction({ query: "First song" });
        const playsBeforeJoin = sent.length;
        deferVoice = true;
        const pending = command.execute(play);
        try {
            await waitFor(() => deliverVoice && downloads === 1);
            assert.equal(sent.length, playsBeforeJoin);
        } finally {
            deferVoice = false;
            deliverVoice?.();
        }
        await pending;
        assert.equal(play.deleted, true);
        assert.equal(audioLoads.length, 1);
        assert.equal(current.encoded, extracted.encoded);
        assert.equal(local.playerFor(guildId).queue.current.info.sourceName, "youtube");
        assert.equal(local.playerFor(guildId).queue.current.info.uri, tracks[0].info.uri);

        end();
        await waitFor(() => !local.playerFor(guildId)?.queue.current);
        cacheAvailable = false;
        const repeat = interaction({ query: tracks[0].info.uri });
        await command.execute(repeat);
        assert.equal(repeat.deleted, true);
        assert.equal(downloads, 1);
        assert.equal(audioLoads.length, 2);
        assert.equal(audioLoads[1], audioLoads[0]);

        end();
        await waitFor(() => !local.playerFor(guildId)?.queue.current);
        failYouTube = false;
        const fallback = interaction({ query: tracks[1].info.uri });
        await command.execute(fallback);
        assert.equal(fallback.deleted, true);
        assert.equal(audioLoads.length, 2);
        assert.equal(current.encoded, tracks[1].encoded);

        end();
        await waitFor(() => !local.playerFor(guildId)?.queue.current);
        failYouTube = true;
        const fallbackByName = interaction({ query: "Second song" });
        await command.execute(fallbackByName);
        assert.equal(fallbackByName.deleted, true);
        assert.equal(local.playerFor(guildId).queue.current.info.sourceName, "soundcloud");
        assert.equal(local.playerFor(guildId).queue.current.info.uri, secondAlternate.info.uri);
        assert.equal(local.storeTrack(local.playerFor(guildId).queue.current).url, secondAlternate.info.uri);
        failYouTube = false;
    });

    await t.test("hosted play prepares the match before a native stall and reports a late failure only once", async t => {
        const calls = [];
        let blockSearch = false;
        let canceled = false;
        const hosted = installMusic(client, {
            data: { settings: async () => settings }, env: { ...env, BAUAA_EMBEDDED_LAVALINK: "1" },
            async extractExec(_, args, { signal }) {
                const query = args.at(-1);
                calls.push(query);
                if (query === "scsearch4:First song") {
                    if (blockSearch) await new Promise((_, reject) => {
                        signal.addEventListener("abort", () => { canceled = true; reject(signal.reason); }, { once: true });
                    });
                    return { stdout: JSON.stringify({ entries: [{ id: "1234", title: "First song", uploader: "Artist",
                        duration: 90, webpage_url: alternate.info.uri }] }) };
                }
                assert.equal(query, "https://api.soundcloud.com/tracks/1234");
                return { stdout: JSON.stringify({ id: "1234", title: "First song", author: "Artist", duration: 90,
                    url: extracted.info.uri, protocol: "https" }) };
            },
        });
        t.after(() => hosted.close());
        await hosted.start();
        await waitFor(() => hosted.audioStatus() === "connected");
        stallYouTube = true;
        const start = sent.length;
        const publicSearches = soundCloudSearches.length;
        const song = interaction({ query: "First song" });
        const play = hosted.commands.find(item => item.data.name === "play").execute(song);
        await waitFor(() => sent.length === start + 1 && calls.length === 2);
        assert.equal(song.deleted, undefined);
        assert.equal(current.info.sourceName, "youtube");
        send({ op: "event", type: "TrackStuckEvent", guildId, track: current, thresholdMs: 8000 });
        await play;
        assert.equal(song.deleted, true);
        assert.equal(hosted.playerFor(guildId).queue.current.info.sourceName, "soundcloud");
        assert.deepEqual(calls, ["scsearch4:First song", "https://api.soundcloud.com/tracks/1234"]);
        assert.equal(soundCloudSearches.length, publicSearches);

        end();
        await waitFor(() => !hosted.playerFor(guildId)?.queue.current);
        blockSearch = true;
        const deadline = new AbortController();
        const timing = { ...hosted, playbackDeadline: fn => fn(deadline.signal) };
        const failed = playInput(timing, interaction({}), "play", { query: "First song" });
        const failure = assert.rejects(failed, /Playback did not start in time/);
        await waitFor(() => current?.info.sourceName === "youtube" && calls.length === 3);
        send({ op: "event", type: "TrackStuckEvent", guildId, track: current, thresholdMs: 8000 });
        await waitFor(() => hosted.playerFor(guildId)?.getData("audioTransition"));
        deadline.abort(new DOMException("Timed out", "TimeoutError"));
        await failure;
        await waitFor(() => canceled);
        assert.equal(cards.filter(card => card.payload.content?.includes("play **")).length, 0);
    });
});
