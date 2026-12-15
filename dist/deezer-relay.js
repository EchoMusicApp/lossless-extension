// Decrypting audio relay for Deezer's BF_CBC_STRIPE files.
//
// Deezer encrypts every third 2048-byte stripe with Blowfish-CBC (IV 0..7, no
// padding) and leaves the other stripes as plaintext. The addon resolves the
// signed CDN URL + Blowfish key in the provider, then this relay answers the
// player's Range requests by fetching aligned stripes, decrypting the encrypted
// ones in WebAssembly and streaming the requested slice in order.
import { RelayError, withLength } from "./relay.js";
import { createDeezerDecryptor } from "./providers/blowfish.js";
const STRIPE_SIZE = 2048;
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i;
const UPSTREAM_TIMEOUT_MS = 20_000;
function parseByteRange(header, size) {
    if (!header)
        return { start: 0, end: size - 1, partial: false };
    const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
    if (!match)
        return null;
    let start;
    let end;
    if (match[1] === "" && match[2] !== "") {
        const suffix = Number(match[2]);
        if (!Number.isSafeInteger(suffix) || suffix <= 0)
            return null;
        start = Math.max(0, size - suffix);
        end = size - 1;
    }
    else if (match[1] !== "") {
        start = Number(match[1]);
        end = match[2] !== "" ? Number(match[2]) : size - 1;
    }
    else {
        return null;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end))
        return null;
    if (start >= size || start > end)
        return null;
    return { start, end: Math.min(end, size - 1), partial: true };
}
function concat(a, b) {
    if (a.length === 0)
        return b;
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
}
async function getSize(url) {
    const response = await fetch(url, { method: "HEAD", headers: { accept: "*/*" } });
    if (!response.ok)
        throw new RelayError(502, `deezer upstream HEAD: ${response.status}`);
    const length = Number(response.headers.get("content-length"));
    if (!Number.isSafeInteger(length) || length <= 0)
        throw new RelayError(502, "deezer upstream has no size");
    return length;
}
export async function relayDeezerAudio(url, key, sizeHint, rangeHeader, method, contentType) {
    const size = sizeHint !== undefined && Number.isSafeInteger(sizeHint) && sizeHint > 0 ? sizeHint : await getSize(url);
    const range = parseByteRange(rangeHeader, size);
    if (!range) {
        return new Response(null, {
            status: 416,
            headers: { "accept-ranges": "bytes", "content-range": `bytes */${size}` },
        });
    }
    const { start, end, partial } = range;
    const length = end - start + 1;
    const headers = new Headers({
        "content-type": contentType,
        "content-length": String(length),
        "accept-ranges": "bytes",
        "cache-control": "public, max-age=3600",
    });
    if (partial)
        headers.set("content-range", `bytes ${start}-${end}/${size}`);
    const status = partial ? 206 : 200;
    if (method === "HEAD")
        return new Response(null, { status, headers });
    const alignedStart = Math.floor(start / STRIPE_SIZE) * STRIPE_SIZE;
    const alignedEnd = Math.min(size - 1, Math.ceil((end + 1) / STRIPE_SIZE) * STRIPE_SIZE - 1);
    const abort = new AbortController();
    let response;
    const connectTimer = setTimeout(() => abort.abort(), UPSTREAM_TIMEOUT_MS);
    try {
        response = await fetch(url, {
            headers: { accept: "*/*", range: `bytes=${alignedStart}-${alignedEnd}` },
            signal: abort.signal,
        });
    }
    catch {
        throw new RelayError(503, "deezer audio upstream did not answer");
    }
    finally {
        clearTimeout(connectTimer);
    }
    if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new RelayError(response.status === 404 ? 404 : response.status >= 500 ? 503 : 502, "deezer audio upstream unavailable");
    }
    let skip = 0;
    if (response.status === 206) {
        const cr = CONTENT_RANGE.exec(response.headers.get("content-range") ?? "");
        if (cr) {
            const first = Number(cr[1]);
            if (first > alignedStart) {
                await response.body.cancel();
                throw new RelayError(502, "deezer upstream sent an unexpected range");
            }
            skip = alignedStart - first;
        }
    }
    else if (response.status === 200) {
        skip = alignedStart;
    }
    const decrypt = await createDeezerDecryptor(key);
    const reader = response.body.getReader();
    let carry = new Uint8Array(0);
    let nextOffset = alignedStart;
    let eof = false;
    let sent = 0;
    let closed = false;
    let idleTimer;
    const resetIdle = () => {
        if (idleTimer !== undefined)
            clearTimeout(idleTimer);
        idleTimer = setTimeout(() => abort.abort(), UPSTREAM_TIMEOUT_MS);
    };
    const clearIdle = () => {
        if (idleTimer !== undefined)
            clearTimeout(idleTimer);
        idleTimer = undefined;
    };
    resetIdle();
    const body = new ReadableStream({
        async pull(controller) {
            try {
                if (closed)
                    return;
                let produced = 0;
                while (produced === 0) {
                    while (carry.length >= STRIPE_SIZE || (eof && carry.length > 0)) {
                        const full = carry.length >= STRIPE_SIZE;
                        const blockLength = full ? STRIPE_SIZE : carry.length;
                        const block = carry.subarray(0, blockLength);
                        const blockOffset = nextOffset;
                        nextOffset += blockLength;
                        carry = carry.subarray(blockLength);
                        const stripeIndex = Math.floor(blockOffset / STRIPE_SIZE);
                        const output = full && stripeIndex % 3 === 0 ? decrypt(block) : block;
                        const from = Math.max(start, blockOffset);
                        const to = Math.min(end, blockOffset + blockLength - 1);
                        if (from <= to) {
                            const slice = output.subarray(from - blockOffset, to - blockOffset + 1);
                            sent += slice.byteLength;
                            produced += slice.byteLength;
                            if (slice.byteLength > 0)
                                controller.enqueue(slice);
                            if (sent >= length) {
                                closed = true;
                                clearIdle();
                                abort.abort();
                                reader.cancel().catch(() => undefined);
                                controller.close();
                                return;
                            }
                        }
                    }
                    if (eof) {
                        if (sent !== length)
                            throw new RelayError(502, `deezer relay sent ${sent} of ${length} bytes`);
                        closed = true;
                        clearIdle();
                        controller.close();
                        return;
                    }
                    resetIdle();
                    const { done, value } = await reader.read();
                    if (done) {
                        eof = true;
                        continue;
                    }
                    let chunk = value;
                    if (skip > 0) {
                        if (chunk.byteLength <= skip) {
                            skip -= chunk.byteLength;
                            continue;
                        }
                        chunk = chunk.subarray(skip);
                        skip = 0;
                    }
                    carry = concat(carry, chunk);
                }
            }
            catch (error) {
                clearIdle();
                abort.abort();
                reader.cancel().catch(() => undefined);
                if (error instanceof RelayError)
                    controller.error(error);
                else
                    controller.error(new RelayError(502, "deezer audio relay failed"));
            }
        },
        cancel() {
            closed = true;
            clearIdle();
            abort.abort();
            reader.cancel().catch(() => undefined);
        },
    });
    return new Response(withLength(body, length), { status, headers });
}
