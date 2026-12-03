// Parallel-chunk audio relay.
//
// Some audio hosts (tracks.monochrome.st) cap throughput per connection:
// measured at ~0.9 Mbps for one connection but ~10 Mbps across six, while a
// hi-res FLAC needs ~3 Mbps. A single passthrough stream therefore stalls.
// This relay splits the requested byte range into chunks, keeps up to
// `parallel` Range requests in flight, and streams the chunks to the player
// strictly in order. Chunk sizes start small (fast first byte) and grow, and
// the total number of upstream requests stays under `maxSubrequests` (the
// Cloudflare Workers free plan allows 50 per invocation).
export const DEFAULT_RELAY_OPTIONS = {
    parallel: 6,
    maxSubrequests: 45,
    firstChunk: 64 * 1024,
    retries: 2,
};
export class RelayError extends Error {
    status;
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}
/**
 * Parses a single-range `bytes=a-b` / `bytes=a-` header. Returns null for no
 * header and "passthrough" for forms this relay does not split (suffix
 * ranges, multiple ranges, other units); those go upstream unchanged.
 */
export function parseRange(header) {
    if (!header)
        return null;
    const match = /^bytes=(\d+)-(\d*)$/i.exec(header.trim());
    if (!match)
        return "passthrough";
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : undefined;
    if (!Number.isSafeInteger(start) || (end !== undefined && (!Number.isSafeInteger(end) || end < start)))
        return "passthrough";
    return { start, end };
}
/** Chunk sizes covering `length` bytes: doubling from `first`, within `budget` chunks. */
export function planChunks(length, first, budget) {
    if (length <= 0)
        return [];
    for (let cap = Math.max(first, 4 * 1024 * 1024);; cap *= 2) {
        const sizes = [];
        let size = first;
        let left = length;
        while (left > 0) {
            const take = Math.min(size, left);
            sizes.push(take);
            left -= take;
            size = Math.min(size * 2, cap);
        }
        if (sizes.length <= budget || cap >= length)
            return sizes;
    }
}
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i;
/**
 * Cloudflare drops Content-Length from streamed responses unless the body is
 * a FixedLengthStream. Players need that length: ExoPlayer (Echo Music)
 * treats a FLAC without a known length as unseekable and restarts the song
 * from the beginning on every seek. Node keeps the header as is.
 */
function withLength(body, length) {
    const Fixed = globalThis
        .FixedLengthStream;
    return Fixed ? body.pipeThrough(new Fixed(length)) : body;
}
// File sizes seen recently, per URL. Once the size is known, the parallel
// chunks are planned inside the file, so a request that starts near the end
// never sends Range requests past EOF (which the upstream answers with 416).
const knownSizes = new Map();
function rememberSize(url, total) {
    if (knownSizes.size >= 500 && !knownSizes.has(url))
        knownSizes.delete(knownSizes.keys().next().value);
    knownSizes.set(url, total);
}
/**
 * Relays `url` for a client request with the given Range header. All
 * `parallel` connections start at once: the first chunks are small so the
 * player gets audio quickly, and later chunks grow to amortise per-request
 * latency. Resolves once the first chunk's headers arrive; the body streams.
 */
export async function relayAudio(url, rangeHeader, method, contentType, options = DEFAULT_RELAY_OPTIONS) {
    const parsed = parseRange(rangeHeader);
    const abort = new AbortController();
    const baseHeaders = { accept: "*/*" };
    const get = (range) => fetch(url, { headers: range ? { ...baseHeaders, range } : baseHeaders, signal: abort.signal });
    // Ranges we don't split go straight through as one request.
    if (parsed === "passthrough")
        return finish(await get(rangeHeader), method, contentType);
    const start = parsed?.start ?? 0;
    const known = knownSizes.get(url);
    if (known !== undefined && start >= known) {
        return new Response(null, {
            status: 416,
            headers: { "accept-ranges": "bytes", "content-range": `bytes */${known}` },
        });
    }
    const wantedEnd = known === undefined ? parsed?.end : Math.min(parsed?.end ?? known - 1, known - 1);
    // Initial chunks: first, 2x, 4x, 8x, 16x, 16x of `firstChunk`, launched
    // together before the file size is known (chunks past the end come back
    // 416 and count as empty).
    const initial = [];
    let cursor = start;
    const initialCount = method === "HEAD" ? 1 : options.parallel;
    for (let i = 0; i < initialCount; i += 1) {
        if (wantedEnd !== undefined && cursor > wantedEnd)
            break;
        const size = method === "HEAD" ? 1 : options.firstChunk * 2 ** Math.min(i, options.parallel - 2);
        const to = wantedEnd === undefined ? cursor + size - 1 : Math.min(cursor + size - 1, wantedEnd);
        initial.push({ from: cursor, to });
        cursor = to + 1;
    }
    const firstResponse = get(`bytes=${initial[0].from}-${initial[0].to}`);
    const pending = [];
    const launch = (chunk) => {
        const p = fetchChunk(chunk);
        p.catch(() => undefined); // surfaced when awaited in order
        pending.push(p);
    };
    let first;
    try {
        first = await firstResponse;
    }
    catch (error) {
        abort.abort();
        throw new RelayError(502, `audio upstream unreachable: ${String(error)}`);
    }
    const contentRange = CONTENT_RANGE.exec(first.headers.get("content-range") ?? "");
    const usable = first.status === 206 && contentRange && contentRange[3] !== "*" && Number(contentRange[1]) === start;
    if (!usable) {
        // 416, errors, an origin that ignores Range, or no total length:
        // stop the parallel work and answer with a single request.
        abort.abort();
        if (first.status === 416 || !first.ok)
            return finish(first, method, contentType);
        await first.body?.cancel();
        const retry = await fetch(url, {
            headers: rangeHeader ? { ...baseHeaders, range: rangeHeader } : baseHeaders,
        });
        return finish(retry, method, contentType);
    }
    const total = Number(contentRange[3]);
    rememberSize(url, total);
    const end = Math.min(wantedEnd ?? total - 1, total - 1);
    const length = end - start + 1;
    const headers = new Headers({
        "content-type": contentType,
        "content-length": String(length),
        "accept-ranges": "bytes",
        "cache-control": "public, max-age=3600",
    });
    const status = rangeHeader ? 206 : 200;
    if (status === 206)
        headers.set("content-range", `bytes ${start}-${end}/${total}`);
    if (method === "HEAD") {
        abort.abort();
        await first.body?.cancel();
        return new Response(null, { status, headers });
    }
    // The other initial chunks start only once the first one has answered:
    // started together, they compete with it at the upstream and a seek
    // probe (which reads a few KB, then cancels) waits up to twice as long.
    // Knowing the size now also drops chunks that would fall past the end.
    for (let i = 1; i < initial.length; i += 1) {
        const chunk = initial[i];
        if (chunk.from > end) {
            initial.length = i;
            break;
        }
        chunk.to = Math.min(chunk.to, end);
        launch(chunk);
    }
    // The first chunk is streamed to the player as it arrives, not buffered:
    // ExoPlayer seeks a FLAC without a seek table by binary search, opening
    // 6-8 ranges in a row and reading only a few KB of each, so each probe
    // must answer at the upstream's first byte.
    let firstReader = first.body?.getReader();
    // Plan the rest of the range now that its end is known.
    const rest = [];
    const lastInitial = initial[initial.length - 1];
    let next = lastInitial.to + 1;
    const used = initial.length;
    for (const size of planChunks(end - next + 1, (lastInitial.to - lastInitial.from + 1) * 2, options.maxSubrequests - used)) {
        rest.push({ from: next, to: next + size - 1 });
        next += size;
    }
    let launched = 0;
    const fill = () => {
        // The first chunk's connection counts while it is still streaming.
        const limit = options.parallel - (firstReader ? 1 : 0);
        while (pending.length < limit && launched < rest.length)
            launch(rest[launched++]);
    };
    let sent = 0;
    const body = new ReadableStream({
        async pull(controller) {
            try {
                if (firstReader) {
                    const { done, value } = await firstReader.read();
                    if (!done) {
                        let bytes = value;
                        if (sent + bytes.byteLength > length)
                            bytes = bytes.subarray(0, length - sent);
                        sent += bytes.byteLength;
                        if (bytes.byteLength)
                            controller.enqueue(bytes);
                        return;
                    }
                    firstReader = undefined;
                    fill();
                }
                // Loop past empty chunks (past EOF): returning without enqueueing
                // would leave the reader waiting forever.
                for (;;) {
                    const nextChunk = pending.shift();
                    if (!nextChunk) {
                        if (sent !== length)
                            throw new RelayError(502, `relay sent ${sent} of ${length} bytes`);
                        controller.close();
                        return;
                    }
                    let bytes = await nextChunk;
                    fill();
                    if (sent + bytes.byteLength > length)
                        bytes = bytes.subarray(0, length - sent);
                    sent += bytes.byteLength;
                    if (bytes.byteLength) {
                        controller.enqueue(bytes);
                        return;
                    }
                }
            }
            catch (error) {
                abort.abort();
                controller.error(error);
            }
        },
        cancel() {
            abort.abort();
            firstReader?.cancel().catch(() => undefined);
        },
    });
    return new Response(withLength(body, length), { status, headers });
    async function fetchChunk({ from, to }) {
        let lastError;
        for (let attempt = 0; attempt <= options.retries; attempt += 1) {
            if (abort.signal.aborted)
                throw new RelayError(499, "client went away");
            try {
                const res = await get(`bytes=${from}-${to}`);
                if (res.status === 416) {
                    await res.body?.cancel();
                    return new Uint8Array(0); // chunk starts past the end of the file
                }
                const bytes = new Uint8Array(await res.arrayBuffer());
                const cr = CONTENT_RANGE.exec(res.headers.get("content-range") ?? "");
                const crEnd = cr ? Number(cr[2]) : -1;
                const fileEnd = cr && cr[3] !== "*" ? Number(cr[3]) - 1 : -1;
                if (res.status === 206 &&
                    cr &&
                    Number(cr[1]) === from &&
                    bytes.byteLength === crEnd - from + 1 &&
                    (crEnd === to || crEnd === fileEnd))
                    return bytes;
                lastError = new RelayError(502, `chunk ${from}-${to}: HTTP ${res.status}, ${bytes.byteLength} bytes`);
            }
            catch (error) {
                lastError = error;
            }
        }
        throw lastError;
    }
}
/** Single-request response: 416 and passthrough cases. */
async function finish(upstream, method, contentType, forceStatus) {
    if (upstream.status === 416) {
        // Unsatisfiable range: pass it through so the player can tell it apart
        // from an upstream failure (RFC 9110 §15.5.17).
        await upstream.body?.cancel();
        const headers = new Headers({ "accept-ranges": "bytes" });
        const contentRange = upstream.headers.get("content-range");
        if (contentRange)
            headers.set("content-range", contentRange);
        return new Response(null, { status: 416, headers });
    }
    if (!upstream.ok) {
        await upstream.body?.cancel();
        throw new RelayError(upstream.status === 404 ? 404 : 502, "audio upstream unavailable");
    }
    const headers = new Headers({
        "content-type": contentType,
        "accept-ranges": upstream.headers.get("accept-ranges") ?? "bytes",
        "cache-control": "public, max-age=3600",
    });
    for (const name of ["content-length", "content-range", "etag", "last-modified"]) {
        const value = upstream.headers.get(name);
        if (value)
            headers.set(name, value);
    }
    const status = forceStatus ?? upstream.status;
    if (method === "HEAD" || !upstream.body) {
        await upstream.body?.cancel();
        return new Response(null, { status, headers });
    }
    const length = Number(headers.get("content-length"));
    return new Response(Number.isSafeInteger(length) && length > 0 ? withLength(upstream.body, length) : upstream.body, { status, headers });
}
