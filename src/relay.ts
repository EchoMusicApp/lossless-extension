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

export interface RelayOptions {
  /** Concurrent upstream requests (Workers allow 6 open connections). */
  parallel: number;
  /** Upstream requests allowed for one relayed response. */
  maxSubrequests: number;
  /** Size of the first chunk, in bytes; later chunks double from here. */
  firstChunk: number;
  /** Times to retry a failed chunk before giving up. */
  retries: number;
}

export const DEFAULT_RELAY_OPTIONS: RelayOptions = {
  parallel: 6,
  maxSubrequests: 45,
  firstChunk: 256 * 1024,
  retries: 2,
};

export class RelayError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface ByteRange {
  start: number;
  /** Inclusive; undefined means "to the end of the file". */
  end?: number;
}

/**
 * Parses a single-range `bytes=a-b` / `bytes=a-` header. Returns null for no
 * header and "passthrough" for forms this relay does not split (suffix
 * ranges, multiple ranges, other units); those go upstream unchanged.
 */
export function parseRange(header: string | null): ByteRange | null | "passthrough" {
  if (!header) return null;
  const match = /^bytes=(\d+)-(\d*)$/i.exec(header.trim());
  if (!match) return "passthrough";
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : undefined;
  if (!Number.isSafeInteger(start) || (end !== undefined && (!Number.isSafeInteger(end) || end < start)))
    return "passthrough";
  return { start, end };
}

/** Chunk sizes covering `length` bytes: doubling from `first`, within `budget` chunks. */
export function planChunks(length: number, first: number, budget: number): number[] {
  if (length <= 0) return [];
  for (let cap = Math.max(first, 4 * 1024 * 1024); ; cap *= 2) {
    const sizes: number[] = [];
    let size = first;
    let left = length;
    while (left > 0) {
      const take = Math.min(size, left);
      sizes.push(take);
      left -= take;
      size = Math.min(size * 2, cap);
    }
    if (sizes.length <= budget || cap >= length) return sizes;
  }
}

const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i;

/**
 * Relays `url` for a client request with the given Range header. Resolves
 * once the first chunk's headers are known; the body then streams.
 */
export async function relayAudio(
  url: string,
  rangeHeader: string | null,
  method: string,
  contentType: string,
  options: RelayOptions = DEFAULT_RELAY_OPTIONS,
): Promise<Response> {
  const parsed = parseRange(rangeHeader);
  const abort = new AbortController();
  const baseHeaders: HeadersInit = { accept: "*/*" };

  // Ranges we don't split go straight through as one request.
  if (parsed === "passthrough") {
    const upstream = await fetch(url, {
      headers: { ...baseHeaders, range: rangeHeader! },
      signal: abort.signal,
    });
    return finish(upstream, method, contentType);
  }

  const start = parsed?.start ?? 0;
  const wantedEnd = parsed?.end;
  const firstSize = method === "HEAD" ? 1 : options.firstChunk;
  const firstEnd = wantedEnd === undefined ? start + firstSize - 1 : Math.min(wantedEnd, start + firstSize - 1);

  const first = await fetch(url, {
    headers: { ...baseHeaders, range: `bytes=${start}-${firstEnd}` },
    signal: abort.signal,
  });
  if (first.status === 416) return finish(first, method, contentType);
  if (!first.ok) {
    await first.body?.cancel();
    throw new RelayError(first.status === 404 ? 404 : 502, "audio upstream unavailable");
  }
  // Origin ignored the Range header and sent the whole file: pass it on.
  if (first.status !== 206) return finish(first, method, contentType, rangeHeader ? undefined : 200);

  const contentRange = CONTENT_RANGE.exec(first.headers.get("content-range") ?? "");
  if (!contentRange || contentRange[3] === "*" || Number(contentRange[1]) !== start) {
    // No usable total length: fall back to a single passthrough request.
    await first.body?.cancel();
    const upstream = await fetch(url, {
      headers: rangeHeader ? { ...baseHeaders, range: rangeHeader } : baseHeaders,
      signal: abort.signal,
    });
    return finish(upstream, method, contentType);
  }

  const total = Number(contentRange[3]);
  const gotEnd = Number(contentRange[2]);
  const end = Math.min(wantedEnd ?? total - 1, total - 1);
  const length = end - start + 1;

  const headers = new Headers({
    "content-type": contentType,
    "content-length": String(length),
    "accept-ranges": "bytes",
    "cache-control": "public, max-age=3600",
  });
  const status = rangeHeader ? 206 : 200;
  if (status === 206) headers.set("content-range", `bytes ${start}-${end}/${total}`);

  if (method === "HEAD") {
    await first.body?.cancel();
    return new Response(null, { status, headers });
  }

  // Plan the chunks after the first one and start the parallel window now,
  // so later chunks download while the first one is still arriving.
  const offsets: Array<[number, number]> = [];
  let cursor = gotEnd + 1;
  for (const size of planChunks(end - gotEnd, options.firstChunk * 2, options.maxSubrequests - 1)) {
    offsets.push([cursor, cursor + size - 1]);
    cursor += size;
  }

  const fetchChunk = async ([from, to]: [number, number]): Promise<Uint8Array> => {
    let lastError: unknown;
    for (let attempt = 0; attempt <= options.retries; attempt += 1) {
      if (abort.signal.aborted) throw new RelayError(499, "client went away");
      try {
        const res = await fetch(url, {
          headers: { ...baseHeaders, range: `bytes=${from}-${to}` },
          signal: abort.signal,
        });
        const body = new Uint8Array(await res.arrayBuffer());
        if (res.status === 206 && body.byteLength === to - from + 1) return body;
        lastError = new RelayError(502, `chunk ${from}-${to}: HTTP ${res.status}, ${body.byteLength} bytes`);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  };

  // A window of in-flight chunk promises, in file order. The first chunk's
  // connection is still open, so the window starts one smaller.
  const pending: Array<Promise<Uint8Array>> = [];
  let launched = 0;
  const fill = (limit: number) => {
    while (pending.length < limit && launched < offsets.length) {
      const p = fetchChunk(offsets[launched]!);
      p.catch(() => undefined); // handled when awaited in order
      pending.push(p);
      launched += 1;
    }
  };
  fill(options.parallel - 1);

  let firstBody: ReadableStreamDefaultReader<Uint8Array> | undefined = first.body?.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (firstBody) {
          const { done, value } = await firstBody.read();
          if (!done) {
            controller.enqueue(value);
            return;
          }
          firstBody = undefined;
          fill(options.parallel);
        }
        const next = pending.shift();
        if (!next) {
          controller.close();
          return;
        }
        const bytes = await next;
        fill(options.parallel);
        controller.enqueue(bytes);
      } catch (error) {
        abort.abort();
        controller.error(error);
      }
    },
    cancel() {
      abort.abort();
      firstBody?.cancel().catch(() => undefined);
    },
  });

  return new Response(body, { status, headers });
}

/** Single-request response: 416 and passthrough cases. */
async function finish(
  upstream: Response,
  method: string,
  contentType: string,
  forceStatus?: number,
): Promise<Response> {
  if (upstream.status === 416) {
    // Unsatisfiable range: pass it through so the player can tell it apart
    // from an upstream failure (RFC 9110 §15.5.17).
    await upstream.body?.cancel();
    const headers = new Headers({ "accept-ranges": "bytes" });
    const contentRange = upstream.headers.get("content-range");
    if (contentRange) headers.set("content-range", contentRange);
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
    if (value) headers.set(name, value);
  }
  const status = forceStatus ?? upstream.status;
  if (method === "HEAD" || !upstream.body) {
    await upstream.body?.cancel();
    return new Response(null, { status, headers });
  }
  return new Response(upstream.body, { status, headers });
}
