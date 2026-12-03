import test from 'node:test';
import assert from 'node:assert/strict';
import { relayAudio, planChunks, parseRange, type RelayOptions } from '../src/relay.js';

const FILE = new Uint8Array(3_000_123).map((_, i) => (i * 31 + 7) % 251);
const OPTS: RelayOptions = { parallel: 6, maxSubrequests: 45, firstChunk: 64 * 1024, retries: 1 };

/** A fake origin serving FILE with Range support; tracks concurrency and calls. */
function origin(opts: { delayMs?: number; failOnce?: number } = {}) {
  const stats = { calls: 0, inFlight: 0, maxInFlight: 0, ranges: [] as string[] };
  let failed = false;
  const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    stats.calls += 1;
    stats.inFlight += 1;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    try {
      await new Promise((r) => setTimeout(r, opts.delayMs ?? 5));
      if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
      const range = new Headers(init?.headers).get('range');
      stats.ranges.push(range ?? '');
      const m = /^bytes=(\d+)-(\d*)$/.exec(range ?? '');
      if (!m) return new Response(FILE, { status: 200, headers: { 'content-length': String(FILE.length) } });
      const start = Number(m[1]);
      if (start >= FILE.length) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${FILE.length}` } });
      if (opts.failOnce !== undefined && start === opts.failOnce && !failed) {
        failed = true;
        return new Response('boom', { status: 503 });
      }
      const end = Math.min(m[2] ? Number(m[2]) : FILE.length - 1, FILE.length - 1);
      return new Response(FILE.slice(start, end + 1), {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end}/${FILE.length}`, 'content-length': String(end - start + 1) },
      });
    } finally {
      stats.inFlight -= 1;
    }
  }) as typeof fetch;
  return { fetchImpl, stats };
}

async function withOrigin<T>(o: ReturnType<typeof origin>, fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = o.fetchImpl;
  try { return await fn(); } finally { globalThis.fetch = real; }
}

const bytes = async (res: Response) => new Uint8Array(await res.arrayBuffer());

test('open-ended range is reassembled byte-exact, in parallel, within budget', async () => {
  const o = origin();
  const res = await withOrigin(o, async () => {
    const r = await relayAudio('https://x.test/f', 'bytes=1000-', 'GET', 'audio/flac', OPTS);
    return { r, body: await bytes(r) };
  });
  assert.equal(res.r.status, 206);
  assert.equal(res.r.headers.get('content-range'), `bytes 1000-${FILE.length - 1}/${FILE.length}`);
  assert.equal(Number(res.r.headers.get('content-length')), FILE.length - 1000);
  assert.deepEqual(res.body, FILE.slice(1000));
  assert.ok(o.stats.maxInFlight <= 6, `in flight ${o.stats.maxInFlight}`);
  assert.ok(o.stats.maxInFlight >= 4, 'chunks should download in parallel');
  assert.ok(o.stats.calls <= 45, `calls ${o.stats.calls}`);
});

test('bounded range and no-range requests', async () => {
  const o = origin();
  await withOrigin(o, async () => {
    const a = await relayAudio('https://x.test/f', 'bytes=10-500009', 'GET', 'audio/flac', OPTS);
    assert.equal(a.status, 206);
    assert.deepEqual(await bytes(a), FILE.slice(10, 500010));
    const b = await relayAudio('https://x.test/f', null, 'GET', 'audio/flac', OPTS);
    assert.equal(b.status, 200);
    assert.equal(b.headers.get('content-range'), null);
    assert.deepEqual(await bytes(b), FILE);
    const tiny = await relayAudio('https://x.test/f', 'bytes=0-1', 'GET', 'audio/flac', OPTS);
    assert.deepEqual(await bytes(tiny), FILE.slice(0, 2));
  });
});

test('a failed chunk is retried; 416 passes through; HEAD sends headers only', async () => {
  const o = origin({ failOnce: 64 * 1024 });
  await withOrigin(o, async () => {
    const r = await relayAudio('https://x.test/f', 'bytes=0-', 'GET', 'audio/flac', OPTS);
    assert.deepEqual(await bytes(r), FILE);
    const bad = await relayAudio('https://x.test/f', `bytes=${FILE.length}-`, 'GET', 'audio/flac', OPTS);
    assert.equal(bad.status, 416);
    assert.equal(bad.headers.get('content-range'), `bytes */${FILE.length}`);
    const head = await relayAudio('https://x.test/f', 'bytes=0-', 'HEAD', 'audio/flac', OPTS);
    assert.equal(head.status, 206);
    assert.equal(Number(head.headers.get('content-length')), FILE.length);
    assert.equal(head.body, null);
  });
});

test('player disconnect stops upstream downloads', async () => {
  const o = origin({ delayMs: 30 });
  await withOrigin(o, async () => {
    const r = await relayAudio('https://x.test/f', 'bytes=0-', 'GET', 'audio/flac', OPTS);
    const reader = r.body!.getReader();
    await reader.read();
    await reader.cancel();
    const callsAtCancel = o.stats.calls;
    await new Promise((res) => setTimeout(res, 200));
    assert.ok(o.stats.calls <= callsAtCancel + 1, `kept fetching: ${callsAtCancel} -> ${o.stats.calls}`);
  });
});

test('chunk planning stays within the subrequest budget', () => {
  const MB = 1 << 20;
  for (const size of [1, 100 * 1024, 88 * MB, 400 * MB, 2000 * MB]) {
    const sizes = planChunks(size, 512 * 1024, 44);
    assert.equal(sizes.reduce((a, b) => a + b, 0), size);
    assert.ok(sizes.length <= 44, `${size}: ${sizes.length} chunks`);
  }
  assert.deepEqual(parseRange('bytes=5-'), { start: 5, end: undefined });
  assert.equal(parseRange('bytes=-500'), 'passthrough');
  assert.equal(parseRange('bytes=0-1,5-9'), 'passthrough');
  assert.equal(parseRange(null), null);
});

test('range near the end of the file: initial chunks past EOF are skipped', async () => {
  const o = origin();
  await withOrigin(o, async () => {
    const from = FILE.length - 10;
    const r = await relayAudio('https://x.test/f', `bytes=${from}-`, 'GET', 'audio/flac', OPTS);
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), `bytes ${from}-${FILE.length - 1}/${FILE.length}`);
    assert.deepEqual(await bytes(r), FILE.slice(from));
    const mid = 100_000;
    const r2 = await relayAudio('https://x.test/f', `bytes=${mid}-`, 'GET', 'audio/flac', OPTS);
    assert.deepEqual(await bytes(r2), FILE.slice(mid));
  });
});

test('streamed body is wrapped in FixedLengthStream when the runtime has one', async () => {
  const o = origin();
  const seen: number[] = [];
  class FakeFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
    constructor(n: number) { super(); seen.push(n); }
  }
  (globalThis as any).FixedLengthStream = FakeFixedLengthStream;
  try {
    await withOrigin(o, async () => {
      const r = await relayAudio('https://x.test/f', 'bytes=500-', 'GET', 'audio/flac', OPTS);
      assert.deepEqual(await bytes(r), FILE.slice(500));
      const full = await relayAudio('https://x.test/f', null, 'GET', 'audio/flac', OPTS);
      assert.equal(Number(full.headers.get('content-length')), FILE.length);
      assert.deepEqual(await bytes(full), FILE);
    });
  } finally {
    delete (globalThis as any).FixedLengthStream;
  }
  assert.deepEqual(seen, [FILE.length - 500, FILE.length]);
});

test('once the file size is known, no Range request goes past EOF', async () => {
  const o = origin();
  await withOrigin(o, async () => {
    const url = 'https://x.test/size-known';
    await bytes(await relayAudio(url, 'bytes=0-1', 'GET', 'audio/flac', OPTS));
    o.stats.ranges.length = 0;
    const from = FILE.length - 100;
    const r = await relayAudio(url, `bytes=${from}-`, 'GET', 'audio/flac', OPTS);
    assert.deepEqual(await bytes(r), FILE.slice(from));
    for (const range of o.stats.ranges) {
      const start = Number(/bytes=(\d+)-/.exec(range)![1]);
      assert.ok(start < FILE.length, `requested past EOF: ${range}`);
    }
    const past = await relayAudio(url, `bytes=${FILE.length}-`, 'GET', 'audio/flac', OPTS);
    assert.equal(past.status, 416);
  });
});

test('first chunk streams before it has fully arrived (fast seek probes)', async () => {
  const real = globalThis.fetch;
  let firstChunkDone = false;
  globalThis.fetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
    const m = /^bytes=(\d+)-(\d*)$/.exec(new Headers(init?.headers).get('range') ?? '')!;
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), FILE.length - 1);
    const headers = { 'content-range': `bytes ${start}-${end}/${FILE.length}` };
    if (start !== 1000) return new Response(FILE.slice(start, end + 1), { status: 206, headers });
    // First chunk: send 4 KB now, the rest only after 300 ms.
    const body = new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(FILE.slice(start, start + 4096));
        await new Promise((r) => setTimeout(r, 300));
        c.enqueue(FILE.slice(start + 4096, end + 1));
        firstChunkDone = true;
        c.close();
      },
    });
    return new Response(body, { status: 206, headers });
  }) as typeof fetch;
  try {
    const t0 = Date.now();
    const r = await relayAudio('https://x.test/stream-first', 'bytes=1000-', 'GET', 'audio/flac', OPTS);
    const reader = r.body!.getReader();
    const { value } = await reader.read();
    assert.ok(Date.now() - t0 < 200, `first bytes took ${Date.now() - t0} ms`);
    assert.equal(firstChunkDone, false);
    assert.deepEqual(value, FILE.slice(1000, 1000 + 4096));
    let rest = value!.byteLength;
    for (;;) { const { done, value: v } = await reader.read(); if (done) break; rest += v.byteLength; }
    assert.equal(rest, FILE.length - 1000);
  } finally {
    globalThis.fetch = real;
  }
});
