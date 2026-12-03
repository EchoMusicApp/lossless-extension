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
  /**
   * Bytes before a seek position to fetch into the seek cache (0 = off).
   * See "Seek cache" below.
   */
  seekWindow?: number;
  /** Requests the seek window is split into. */
  seekWindowChunks?: number;
  /**
   * Helper invocations for the bulk of a file (0 = off). Each fetches its
   * chunk over its own `parallel` connections, lifting the 6-connection cap
   * of one Workers invocation. See `helper`.
   */
  helpers?: number;
  /**
   * Fetches bytes `from`-`to` of `url` through another invocation of this
   * worker (a service binding to itself); answers 206 with exactly those bytes.
   */
  helper?: (url: string, from: number, to: number, signal: AbortSignal) => Promise<Response>;
}

export const DEFAULT_RELAY_OPTIONS: RelayOptions = {
  parallel: 6,
  maxSubrequests: 45,
  firstChunk: 64 * 1024,
  retries: 2,
  seekWindow: 1536 * 1024,
  seekWindowChunks: 12,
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
 * Cloudflare drops Content-Length from streamed responses unless the body is
 * a FixedLengthStream. Players need that length: ExoPlayer (Echo Music)
 * treats a FLAC without a known length as unseekable and restarts the song
 * from the beginning on every seek. Node keeps the header as is.
 */
function withLength(body: ReadableStream<Uint8Array>, length: number): ReadableStream<Uint8Array> {
  const Fixed = (globalThis as { FixedLengthStream?: new (n: number) => TransformStream<Uint8Array, Uint8Array> })
    .FixedLengthStream;
  return Fixed ? body.pipeThrough(new Fixed(length)) : body;
}

interface Chunk {
  from: number;
  to: number;
}

// File sizes seen recently, per URL. Once the size is known, the parallel
// chunks are planned inside the file, so a request that starts near the end
// never sends Range requests past EOF (which the upstream answers with 416).
const knownSizes = new Map<string, number>();
function rememberSize(url: string, total: number): void {
  if (knownSizes.size >= 500 && !knownSizes.has(url)) knownSizes.delete(knownSizes.keys().next().value as string);
  knownSizes.set(url, total);
}

// Seek cache.
//
// ExoPlayer seeks a FLAC with no seek table by binary search: 4-8 Range
// requests one after another, each read for a few KB and then dropped, each
// landing near the last. Through the relay every one of them used to wait a
// full upstream round trip (1-3 s on Monochrome), so a tap on the seek bar
// took 10 s or more. Now the bytes a request fetches near its start (its
// first chunks, plus `seekWindow` bytes before it) are kept for a couple of
// minutes, and kept downloading after the player hangs up; a later request
// that starts inside them is answered from memory, and the relay goes
// upstream only from where they end. Requests from one player reach the same
// isolate, so the probes after the first are served without a round trip.
interface Span {
  url: string;
  from: number;
  to: number;
  data: Promise<Uint8Array | null>;
  /** Set once `data` has arrived: only finished spans answer requests. */
  bytes?: Uint8Array;
  at: number;
}
const SPAN_TTL_MS = 120_000;
const SPAN_MAX_BYTES = 40 * 1024 * 1024;
const spans: Span[] = [];
let spanBytes = 0;

/**
 * The span holding `pos`. With `ready`, only one whose bytes have arrived:
 * a single upstream connection is slow (often under 1 Mbps), so waiting for
 * a span still in flight can take longer than a fresh request.
 */
function findSpan(url: string, pos: number, ready = false): Span | undefined {
  const now = Date.now();
  while (spans.length && now - spans[0]!.at > SPAN_TTL_MS) dropOldestSpan();
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const span = spans[i]!;
    if (span.url !== url || span.from > pos || pos > span.to) continue;
    if (!ready) return span;
    if (span.bytes && pos - span.from < span.bytes.byteLength) return span;
  }
  return undefined;
}

function dropOldestSpan(): void {
  const span = spans.shift();
  if (span) spanBytes -= span.to - span.from + 1;
}

function addSpan(url: string, from: number, to: number, data: Promise<Uint8Array>): Promise<unknown> {
  const span: Span = {
    url,
    from,
    to,
    data: data.then(
      (bytes) => (span.bytes = bytes),
      () => null,
    ),
    at: Date.now(),
  };
  spans.push(span);
  spanBytes += to - from + 1;
  while (spanBytes > SPAN_MAX_BYTES && spans.length > 1) dropOldestSpan();
  return span.data;
}

/** Test hook: forget cached spans and file sizes. */
export function resetRelayCache(): void {
  spans.length = 0;
  spanBytes = 0;
  knownSizes.clear();
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.byteLength;
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

type WaitUntil = (promise: Promise<unknown>) => void;

/** One relayed chunk as the in-order writer reads it. */
interface Source {
  /** The next bytes, or null at the end of the chunk. */
  next(): Promise<Uint8Array | null>;
}

function once(bytes: Uint8Array): Source {
  let used = false;
  return {
    async next() {
      if (used) return null;
      used = true;
      return bytes;
    },
  };
}

/**
 * Reads a body eagerly into memory and hands it out in order: a helper's
 * chunk must keep downloading while chunks before it are still being sent.
 */
class Spool {
  private parts: Uint8Array[] = [];
  private done = false;
  private error: unknown;
  private waiting: Array<() => void> = [];

  constructor(body: ReadableStream<Uint8Array>) {
    const reader = body.getReader();
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          this.parts.push(value);
          this.wake();
        }
        this.done = true;
      } catch (error) {
        this.error = error ?? new Error("helper stream failed");
      }
      this.wake();
    })();
  }

  private wake(): void {
    const waiting = this.waiting;
    this.waiting = [];
    for (const resolve of waiting) resolve();
  }

  async next(): Promise<Uint8Array | null> {
    for (;;) {
      if (this.parts.length) return this.parts.shift()!;
      if (this.error) throw this.error;
      if (this.done) return null;
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
  }
}

/** Relays one bounded chunk for a helper invocation: no seek cache, no helpers. */
export function relayChunk(url: string, from: number, to: number, options: RelayOptions): Promise<Response> {
  return relay(
    url,
    `bytes=${from}-${to}`,
    "GET",
    "application/octet-stream",
    { ...options, helpers: 0, helper: undefined, seekWindow: 0, firstChunk: Math.max(options.firstChunk, 256 * 1024) },
    undefined,
    false,
  );
}

/**
 * Answers a range that starts inside the seek cache: cached bytes first,
 * then (only if the player keeps reading) a relay from where they end.
 */
function fromCache(
  url: string,
  start: number,
  end: number,
  total: number,
  contentType: string,
  options: RelayOptions,
  waitUntil: WaitUntil | undefined,
): Response {
  const length = end - start + 1;
  let pos = start;
  let tail: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (pos > end) {
          controller.close();
          return;
        }
        if (!tail) {
          const span = findSpan(url, pos, true);
          if (span) {
            const piece = span.bytes!.subarray(pos - span.from, Math.min(span.bytes!.byteLength, end - span.from + 1));
            pos += piece.byteLength;
            controller.enqueue(piece);
            return;
          }
          const rest = await relay(url, `bytes=${pos}-${end}`, "GET", contentType, options, waitUntil, false);
          if (rest.status !== 206 || !rest.body) throw new RelayError(502, `relay of ${pos}-${end}: ${rest.status}`);
          tail = rest.body.getReader();
        }
        const { done, value } = await tail.read();
        if (done) {
          if (pos <= end) throw new RelayError(502, `relay stopped at ${pos} of ${end}`);
          controller.close();
          return;
        }
        pos += value.byteLength;
        controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel() {
      tail?.cancel().catch(() => undefined);
    },
  });
  const headers = new Headers({
    "content-type": contentType,
    "content-length": String(length),
    "accept-ranges": "bytes",
    "cache-control": "public, max-age=3600",
    "content-range": `bytes ${start}-${end}/${total}`,
    "x-relay-cache": "hit",
  });
  return new Response(withLength(body, length), { status: 206, headers });
}

/**
 * Relays `url` for a client request with the given Range header. All
 * `parallel` connections start at once: the first chunks are small so the
 * player gets audio quickly, and later chunks grow to amortise per-request
 * latency. Resolves once the first chunk's headers arrive; the body streams.
 */
export async function relayAudio(
  url: string,
  rangeHeader: string | null,
  method: string,
  contentType: string,
  options: RelayOptions = DEFAULT_RELAY_OPTIONS,
  waitUntil?: WaitUntil,
): Promise<Response> {
  return relay(url, rangeHeader, method, contentType, options, waitUntil, true);
}

async function relay(
  url: string,
  rangeHeader: string | null,
  method: string,
  contentType: string,
  options: RelayOptions,
  waitUntil: WaitUntil | undefined,
  useCache: boolean,
): Promise<Response> {
  const parsed = parseRange(rangeHeader);
  // `abort` stops the bulk of the transfer when the player hangs up; `keep`
  // covers the requests that fill the seek cache, which run to completion.
  const abort = new AbortController();
  const keep = new AbortController();
  const stopAll = () => {
    abort.abort();
    keep.abort();
  };
  const background: Array<Promise<unknown>> = [];
  const baseHeaders: HeadersInit = { accept: "*/*" };
  const get = (range: string | undefined, signal: AbortSignal) =>
    fetch(url, { headers: range ? { ...baseHeaders, range } : baseHeaders, signal });

  // Ranges we don't split go straight through as one request.
  if (parsed === "passthrough") return finish(await get(rangeHeader!, abort.signal), method, contentType);

  const start = parsed?.start ?? 0;
  const known = knownSizes.get(url);
  if (known !== undefined && start >= known) {
    return new Response(null, {
      status: 416,
      headers: { "accept-ranges": "bytes", "content-range": `bytes */${known}` },
    });
  }
  const wantedEnd =
    known === undefined ? parsed?.end : Math.min(parsed?.end ?? known - 1, known - 1);

  if (useCache && method === "GET" && parsed && known !== undefined && findSpan(url, start, true))
    return fromCache(url, start, wantedEnd!, known, contentType, options, waitUntil);

  // Initial chunks: first, 2x, 4x, 8x, 16x, 16x of `firstChunk`, launched
  // together before the file size is known (chunks past the end come back
  // 416 and count as empty).
  const initial: Chunk[] = [];
  let cursor = start;
  const initialCount = method === "HEAD" ? 1 : options.parallel;
  for (let i = 0; i < initialCount; i += 1) {
    if (wantedEnd !== undefined && cursor > wantedEnd) break;
    const size = method === "HEAD" ? 1 : options.firstChunk * 2 ** Math.min(i, options.parallel - 2);
    const to = wantedEnd === undefined ? cursor + size - 1 : Math.min(cursor + size - 1, wantedEnd);
    initial.push({ from: cursor, to });
    cursor = to + 1;
  }

  const firstResponse = get(`bytes=${initial[0]!.from}-${initial[0]!.to}`, keep.signal);
  const pending: Array<Promise<Source>> = [];
  const launch = (chunk: Chunk, cache = false) => {
    const keepIt = cache && useCache;
    const p = fetchChunk(chunk, keepIt ? keep.signal : abort.signal);
    p.catch(() => undefined); // surfaced when awaited in order
    if (keepIt) background.push(addSpan(url, chunk.from, chunk.to, p));
    pending.push(p.then(once));
  };
  const helperCount = options.helper ? Math.max(0, options.helpers ?? 0) : 0;
  let helpersInFlight = 0;
  const launchHelper = (chunk: Chunk) => {
    helpersInFlight += 1;
    const source = helperSource(chunk);
    pending.push(Promise.resolve(source));
  };

  let first: Response;
  try {
    first = await firstResponse;
  } catch (error) {
    stopAll();
    throw new RelayError(502, `audio upstream unreachable: ${String(error)}`);
  }
  const contentRange = CONTENT_RANGE.exec(first.headers.get("content-range") ?? "");
  const usable =
    first.status === 206 && contentRange && contentRange[3] !== "*" && Number(contentRange[1]) === start;
  if (!usable) {
    // 416, errors, an origin that ignores Range, or no total length:
    // stop the parallel work and answer with a single request.
    stopAll();
    if (first.status === 416 || !first.ok) return finish(first, method, contentType);
    await first.body?.cancel();
    const retry = await fetch(url, {
      headers: rangeHeader ? { ...baseHeaders, range: rangeHeader } : baseHeaders,
    });
    return finish(retry, method, contentType);
  }

  const total = Number(contentRange![3]);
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
  if (status === 206) headers.set("content-range", `bytes ${start}-${end}/${total}`);

  if (method === "HEAD") {
    stopAll();
    await first.body?.cancel();
    return new Response(null, { status, headers });
  }

  // The other initial chunks start only once the first one has answered:
  // started together, they compete with it at the upstream and a seek
  // probe (which reads a few KB, then cancels) waits up to twice as long.
  // Knowing the size now also drops chunks that would fall past the end.
  for (let i = 1; i < initial.length; i += 1) {
    const chunk = initial[i]!;
    if (chunk.from > end) {
      initial.length = i;
      break;
    }
    chunk.to = Math.min(chunk.to, end);
    launch(chunk, true);
  }

  // The seek window: the bytes just before a seek position, where the
  // player's next probe is likely to land.
  let windowUsed = 0;
  const windowSize = useCache && start > 0 ? Math.min(options.seekWindow ?? 0, start) : 0;
  if (windowSize > 0) {
    const pieces = Math.max(1, options.seekWindowChunks ?? 4);
    const step = Math.ceil(windowSize / pieces);
    // Nearest the seek position first: that is where the next probe lands.
    for (let to = start - 1; to >= start - windowSize; to -= step) {
      const from = Math.max(to - step + 1, start - windowSize);
      if (findSpan(url, from) && findSpan(url, to)) continue;
      const p = fetchChunk({ from, to }, keep.signal);
      background.push(addSpan(url, from, to, p));
      windowUsed += 1;
    }
  }

  // The first chunk feeds the player and the seek cache at once.
  let firstBody = first.body;
  if (firstBody && useCache) {
    const [toPlayer, toCache] = firstBody.tee();
    firstBody = toPlayer;
    background.push(addSpan(url, initial[0]!.from, Math.min(initial[0]!.to, end), collect(toCache)));
  }
  if (background.length) waitUntil?.(Promise.allSettled(background));

  // The first chunk is streamed to the player as it arrives, not buffered:
  // ExoPlayer seeks a FLAC without a seek table by binary search, opening
  // 6-8 ranges in a row and reading only a few KB of each, so each probe
  // must answer at the upstream's first byte.
  let firstReader: ReadableStreamDefaultReader<Uint8Array> | undefined = firstBody?.getReader();

  // Plan the rest of the range now that its end is known.
  const rest: Chunk[] = [];
  const lastInitial = initial[initial.length - 1]!;
  let next = lastInitial.to + 1;
  const used = initial.length;
  for (const size of planChunks(end - next + 1, (lastInitial.to - lastInitial.from + 1) * 2, options.maxSubrequests - used - windowUsed)) {
    rest.push({ from: next, to: next + size - 1 });
    next += size;
  }
  let launched = 0;
  const fill = () => {
    if (helperCount > 0) {
      // Each helper uses its own connections: keep `helperCount` of them busy.
      while (helpersInFlight < helperCount && launched < rest.length) launchHelper(rest[launched++]!);
      return;
    }
    // The first chunk's connection counts while it is still streaming.
    const limit = options.parallel - (firstReader ? 1 : 0);
    while (pending.length < limit && launched < rest.length) launch(rest[launched++]!);
  };

  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (firstReader) {
          const { done, value } = await firstReader.read();
          if (!done) {
            let bytes = value;
            if (sent + bytes.byteLength > length) bytes = bytes.subarray(0, length - sent);
            sent += bytes.byteLength;
            if (bytes.byteLength) controller.enqueue(bytes);
            return;
          }
          firstReader = undefined;
          fill();
        }
        // Loop past empty chunks (past EOF): returning without enqueueing
        // would leave the reader waiting forever.
        for (;;) {
          const head = pending[0];
          if (!head) {
            if (sent !== length) throw new RelayError(502, `relay sent ${sent} of ${length} bytes`);
            controller.close();
            return;
          }
          const source = await head;
          const piece = await source.next();
          if (piece === null) {
            pending.shift();
            if ((source as { helper?: boolean }).helper) helpersInFlight -= 1;
            fill();
            continue;
          }
          let bytes = piece;
          if (sent + bytes.byteLength > length) bytes = bytes.subarray(0, length - sent);
          sent += bytes.byteLength;
          if (bytes.byteLength) {
            controller.enqueue(bytes);
            return;
          }
        }
      } catch (error) {
        stopAll();
        controller.error(error);
      }
    },
    cancel() {
      // The cache-filling requests (first chunks, seek window) keep going.
      abort.abort();
      firstReader?.cancel().catch(() => undefined);
    },
  });
  return new Response(withLength(body, length), { status, headers });

  /**
   * A chunk fetched by a helper invocation, streamed as it arrives. If the
   * helper fails or comes up short, the rest of the chunk is fetched here.
   */
  function helperSource({ from, to }: Chunk): Source & { helper: true } {
    const size = to - from + 1;
    let got = 0;
    let spool: Spool | undefined;
    let fellBack = false;
    const started = (async () => {
      try {
        const res = await options.helper!(url, from, to, abort.signal);
        if (res.status !== 206 || Number(res.headers.get("content-length")) !== size || !res.body) {
          await res.body?.cancel();
          return;
        }
        spool = new Spool(res.body);
      } catch {
        // falls back below
      }
    })();
    return {
      helper: true,
      async next() {
        await started;
        if (spool) {
          try {
            const part = await spool.next();
            if (part && got + part.byteLength <= size) {
              got += part.byteLength;
              return part;
            }
            if (!part && got === size) return null;
          } catch {
            // falls back below
          }
          spool = undefined;
        }
        if (got < size && !fellBack) {
          fellBack = true;
          return fetchChunk({ from: from + got, to }, abort.signal);
        }
        return null;
      },
    };
  }

  async function fetchChunk({ from, to }: Chunk, signal: AbortSignal): Promise<Uint8Array> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= options.retries; attempt += 1) {
      if (signal.aborted) throw new RelayError(499, "client went away");
      try {
        const res = await get(`bytes=${from}-${to}`, signal);
        if (res.status === 416) {
          await res.body?.cancel();
          return new Uint8Array(0); // chunk starts past the end of the file
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        const cr = CONTENT_RANGE.exec(res.headers.get("content-range") ?? "");
        const crEnd = cr ? Number(cr[2]) : -1;
        const fileEnd = cr && cr[3] !== "*" ? Number(cr[3]) - 1 : -1;
        if (
          res.status === 206 &&
          cr &&
          Number(cr[1]) === from &&
          bytes.byteLength === crEnd - from + 1 &&
          (crEnd === to || crEnd === fileEnd)
        )
          return bytes;
        lastError = new RelayError(502, `chunk ${from}-${to}: HTTP ${res.status}, ${bytes.byteLength} bytes`);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }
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
  const length = Number(headers.get("content-length"));
  return new Response(
    Number.isSafeInteger(length) && length > 0 ? withLength(upstream.body, length) : upstream.body,
    { status, headers },
  );
}
