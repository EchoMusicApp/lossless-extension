// Runtime-agnostic request handler built on the Web-standard Request/Response
// API. It runs unchanged on Cloudflare Workers, Node.js, Vercel and Zoho.
import { loadConfig } from "./config.js";
import { homePage } from "./home.js";
import { TtlCache } from "./cache.js";
import { AppError, badRequest, notFound } from "./errors.js";
import { normalizeTrack, streamResponse, upstreamIdFromPublicId, } from "./normalize.js";
import { createProvider, createSourceProvider } from "./providers/index.js";
import { relayAudio, RelayError, DEFAULT_RELAY_OPTIONS } from "./relay.js";
import { relayDeezerAudio } from "./deezer-relay.js";
// The waitUntil of the request being handled, for handlers that start
// background work (the relay keeps filling its seek cache after a cancel).
const backgroundFor = new WeakMap();
const manifests = {
    root: { id: "com.echomusic.lossless", name: "Lossless", version: "1.0.0" },
    qobuzdl: {
        id: "com.EchoMusic.qobuz.qobuzdl",
        name: "Qobuz-DL",
        version: "1.0.0",
    },
    lastbabe: {
        id: "com.EchoMusic.qobuz.lastbabe",
        name: "LastBabe",
        version: "1.0.0",
    },
    monochrome: {
        id: "com.EchoMusic.qobuz.monochrome",
        name: "Monochrome Lossless",
        version: "1.0.0",
    },
    deezer: {
        id: "com.EchoMusic.qobuz.deezer",
        name: "Deezer Fallback",
        version: "1.0.0",
    },
    eljohnzc: {
        id: "com.EchoMusic.qobuz.eljohnzc",
        name: "Eljohnzc Lossless",
        version: "1.0.0",
    },
    instable: {
        id: "com.EchoMusic.qobuz.instable",
        name: "Instable Lossless",
        version: "1.0.0",
    },
    netease: {
        id: "com.EchoMusic.qobuz.netease",
        name: "NetEase Lossless",
        version: "1.0.0",
    },
    kuwo: {
        id: "com.EchoMusic.qobuz.kuwo",
        name: "Kuwo Lossless",
        version: "1.0.0",
    },
    kugou: {
        id: "com.EchoMusic.qobuz.kugou",
        name: "Kugou Lossless",
        version: "1.0.0",
    },
    muzo: {
        id: "com.EchoMusic.qobuz.muzo",
        name: "Muzo Lossless",
        version: "1.0.0",
    },
};
const SEARCH_CACHE = "public, max-age=30, s-maxage=300, stale-while-revalidate=600";
const AUDIO_TYPES = {
    flac: "audio/flac",
    mp3: "audio/mpeg",
    mpeg: "audio/mpeg",
    m4a: "audio/mp4",
    mp4: "audio/mp4",
    aac: "audio/aac",
    ogg: "audio/ogg",
    opus: "audio/ogg",
    wav: "audio/wav",
};
function respond(status, body, headers = {}) {
    const isText = typeof body === "string";
    return new Response(isText ? body : JSON.stringify(body), {
        status,
        headers: {
            "Content-Type": isText
                ? "text/html; charset=utf-8"
                : "application/json; charset=utf-8",
            ...headers,
        },
    });
}
export function parseQuality(value) {
    const normalized = (value ?? "LOSSLESS").toUpperCase();
    if (normalized === "LOSSLESS" ||
        normalized === "HIGH" ||
        normalized === "LOW")
        return normalized;
    throw badRequest("quality must be LOSSLESS, HIGH, or LOW");
}
/**
 * Build an app from an environment. On Workers the env comes from the `fetch`
 * handler (bindings/vars/secrets); on Node it is `process.env`.
 */
export function createApp(env) {
    const config = loadConfig(env);
    const relayOptions = {
        ...DEFAULT_RELAY_OPTIONS,
        parallel: config.streamParallel,
        maxSubrequests: config.streamMaxSubrequests,
    };
    const routes = [];
    const get = (pattern, handler) => {
        routes.push({ pattern, handler });
    };
    function registerAddon(prefix, provider, manifest) {
        const searchCache = new TtlCache(config.cacheTtlMs);
        // Resolved streams, so range requests during playback and seeking do not
        // re-run the provider lookup.
        const streamCache = new TtlCache(Math.min(config.cacheTtlMs, 5 * 60 * 1000), 500);
        async function resolveStream(rawId, quality, atmos) {
            let id;
            try {
                id = decodeURIComponent(rawId ?? "");
            }
            catch {
                throw notFound("track not found");
            }
            if (!/^qobuz_[A-Za-z0-9_-]{10,1024}$/.test(id))
                throw notFound("track not found");
            const key = `${id}\u0000${quality}\u0000${atmos}`;
            const cached = streamCache.get(key);
            if (cached)
                return { id, stream: cached };
            const upstreamId = upstreamIdFromPublicId(id, config.idSecret);
            if (!upstreamId)
                throw notFound("track not available");
            const stream = await provider.getStream(upstreamId, quality, atmos);
            if (!stream)
                throw notFound("track not available");
            let result;
            try {
                result = streamResponse(stream, quality);
            }
            catch {
                throw notFound("track has no playable rendition");
            }
            streamCache.set(key, result);
            return { id, stream: result };
        }
        const isProxied = (stream) => {
            if (stream.manifest && stream.manifest !== "none")
                return false;
            if (stream.decrypt === "deezer")
                return true;
            if (stream.headers && Object.keys(stream.headers).length > 0)
                return true;
            try {
                return config.streamProxyHosts.includes(new URL(stream.url).hostname.toLowerCase());
            }
            catch {
                return false;
            }
        };
        get(new RegExp(`^${prefix}/manifest\\.json$`), async () => respond(200, {
            ...manifest,
            resources: ["search", "stream"],
            allowDownloads: 0,
            settings: [
                {
                    key: "quality",
                    type: "select",
                    default: "lossless",
                    options: [
                        { label: "Lossless", value: "lossless" },
                        { label: "High", value: "high" },
                        { label: "Low", value: "low" },
                    ],
                },
            ],
        }, { "Cache-Control": "public, max-age=3600, s-maxage=86400" }));
        get(new RegExp(`^${prefix}/search$`), async (params) => {
            const query = params.get("q")?.trim();
            if (!query)
                throw badRequest("q is required");
            const quality = parseQuality(params.get("quality") ?? undefined);
            const atmos = params.get("atmos") ?? "auto";
            const key = `${query}\u0000${quality}\u0000${atmos}`;
            const cached = searchCache.get(key);
            if (cached)
                return respond(200, { tracks: cached }, { "Cache-Control": SEARCH_CACHE });
            try {
                const tracks = (await provider.search(query, quality, atmos)).flatMap((track) => {
                    try {
                        return [normalizeTrack(track, config.idSecret)];
                    }
                    catch {
                        return [];
                    }
                });
                searchCache.set(key, tracks);
                return respond(200, { tracks }, { "Cache-Control": SEARCH_CACHE });
            }
            catch (error) {
                const stale = searchCache.getStale(key);
                if (stale)
                    return respond(200, { tracks: stale, stale: true }, {
                        "Cache-Control": "public, max-age=10, s-maxage=30, stale-while-revalidate=120",
                    });
                // A failed upstream search is a gateway failure, not a bad request:
                // a 401 or 404 from the backend means the backend is broken.
                if (error instanceof AppError)
                    throw error;
                const status = error.status;
                if (typeof status === "number" && status >= 500)
                    throw error;
                throw new AppError(502, "upstream service unavailable");
            }
        });
        get(new RegExp(`^${prefix}/stream/([^/]+)$`), async (params, [rawId], request) => {
            const quality = parseQuality(params.get("quality") ?? undefined);
            const atmos = params.get("atmos") ?? "auto";
            const { id, stream } = await resolveStream(rawId, quality, atmos);
            if (!isProxied(stream))
                return respond(200, stream);
            // Point the player at our relay instead of the slow upstream host.
            const play = new URL(`${prefix}/play/${encodeURIComponent(id)}`, config.publicBaseUrl ?? request.url);
            play.searchParams.set("quality", quality.toLowerCase());
            if (params.has("atmos"))
                play.searchParams.set("atmos", atmos);
            const { decrypt: _decrypt, decryptKey: _decryptKey, decryptSize: _decryptSize, headers: _headers, ...publicStream } = stream;
            return respond(200, { ...publicStream, url: play.toString() });
        });
        // Audio relay: downloads the file in parallel Range chunks and streams
        // them in order (see relay.ts), because the upstream caps each
        // connection below the bitrate of hi-res FLAC. Only hosts listed in
        // STREAM_PROXY_HOSTS are relayed, and only for signed track IDs.
        get(new RegExp(`^${prefix}/play/([^/]+)$`), async (params, [rawId], request) => {
            const quality = parseQuality(params.get("quality") ?? undefined);
            const atmos = params.get("atmos") ?? "auto";
            const { stream } = await resolveStream(rawId, quality, atmos);
            if (!isProxied(stream))
                throw notFound("track not available");
            const format = (stream.format ?? stream.container ?? "").toLowerCase();
            const contentType = AUDIO_TYPES[format] ?? "application/octet-stream";
            try {
                if (stream.decrypt === "deezer" && stream.decryptKey) {
                    return await relayDeezerAudio(stream.url, stream.decryptKey, stream.decryptSize, request.headers.get("range"), request.method, contentType);
                }
                return await relayAudio(stream.url, request.headers.get("range"), request.method, contentType, relayOptions, backgroundFor.get(request), stream.headers);
            }
            catch (error) {
                // 503 means "busy, try again": Echo Music then waits and pauses its
                // prefetching instead of dropping the song.
                if (error instanceof RelayError)
                    throw new AppError(error.status === 404 ? 404 : error.status === 503 ? 503 : 502, "audio upstream unavailable");
                throw new AppError(502, "audio upstream unavailable");
            }
        });
    }
    get(/^\/$/, async () => respond(200, homePage));
    get(/^\/health$/, async () => respond(200, { ok: true }));
    get(/^\/favicon\.ico$/, async () => new Response(null, {
        status: 204,
        headers: { "Cache-Control": "public, max-age=86400" },
    }));
    registerAddon("", createProvider(config), manifests.root);
    registerAddon("/a", createSourceProvider(config, "qobuzdl"), manifests.qobuzdl);
    registerAddon("/b", createSourceProvider(config, "lastbabe"), manifests.lastbabe);
    registerAddon("/c", createSourceProvider(config, "monochrome"), manifests.monochrome);
    registerAddon("/d", createSourceProvider(config, "deezer"), manifests.deezer);
    registerAddon("/e", createSourceProvider(config, "eljohnzc"), manifests.eljohnzc);
    registerAddon("/f", createSourceProvider(config, "instable"), manifests.instable);
    registerAddon("/g", createSourceProvider(config, "netease"), manifests.netease);
    registerAddon("/h", createSourceProvider(config, "kuwo"), manifests.kuwo);
    registerAddon("/i", createSourceProvider(config, "kugou"), manifests.kugou);
    registerAddon("/j", createSourceProvider(config, "muzo"), manifests.muzo);
    return {
        async fetch(request, waitUntil) {
            if (waitUntil)
                backgroundFor.set(request, waitUntil);
            try {
                if (request.method !== "GET" && request.method !== "HEAD")
                    return respond(405, { error: "method not allowed" });
                const url = new URL(request.url);
                for (const route of routes) {
                    const match = route.pattern.exec(url.pathname);
                    if (match)
                        return await route.handler(url.searchParams, match.slice(1), request);
                }
                return respond(404, { error: "not found" });
            }
            catch (error) {
                if (error instanceof AppError)
                    return respond(error.statusCode, { error: error.message });
                const candidate = error;
                const status = typeof candidate.statusCode === "number"
                    ? candidate.statusCode
                    : typeof candidate.status === "number"
                        ? candidate.status
                        : 500;
                console.error(JSON.stringify({
                    level: "error",
                    msg: error instanceof Error ? error.message : String(error),
                }));
                return respond(status, {
                    error: status >= 500 ? "upstream service unavailable" : "request failed",
                });
            }
        },
    };
}
