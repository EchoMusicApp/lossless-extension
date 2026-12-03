import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const app = createApp({ QOBUZ_PROVIDER: 'stub', QOBUZ_ID_SECRET: 'test-secret' });
const call = (path: string, init?: RequestInit) => app.fetch(new Request(`https://example.test${path}`, init));

test('health and manifest work through the Web-standard handler', async () => {
  assert.deepEqual(await (await call('/health')).json(), { ok: true });
  const manifest = await (await call('/c/manifest.json')).json() as { id: string };
  assert.equal(manifest.id, 'com.EchoMusic.qobuz.monochrome');
});

test('validates input and rejects unsupported methods', async () => {
  assert.equal((await call('/search')).status, 400);
  assert.equal((await call('/search?q=x&quality=BAD')).status, 400);
  assert.equal((await call('/stream/qobuz_bogusbogusbogus')).status, 404);
  assert.equal((await call('/health', { method: 'POST' })).status, 405);
  assert.equal((await call('/nope')).status, 404);
});

test('config is read from the supplied env, not process.env', () => {
  assert.equal(loadConfig({ CACHE_TTL_SECONDS: '10' }).cacheTtlMs, 10_000);
  assert.throws(() => loadConfig({ QOBUZ_PROVIDER: 'wat' }));
});

test('monochrome streams are relayed through /play with Range passthrough', async () => {
  const { publicId } = await import('../src/normalize.js');
  const id = publicId({ upstreamId: '154148526534692864', title: 't' }, 'test-secret');

  const stream = await (await call(`/c/stream/${id}?quality=lossless`)).json() as { url: string; format: string };
  assert.equal(stream.url, `https://example.test/c/play/${id}?quality=lossless`);
  assert.equal(stream.format, 'flac');

  const realFetch = globalThis.fetch;
  let seen: { url: string; range: string | null; cf: unknown } | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit & { cf?: unknown }) => {
    // The first upstream request is the player's own range; later ones fill the seek cache.
    seen ??= { url: String(input), range: new Headers(init?.headers).get('range'), cf: init?.cf };
    return new Response('abcd', {
      status: 206,
      headers: { 'content-type': 'application/octet-stream', 'content-range': 'bytes 10-13/100', 'content-length': '4' },
    });
  }) as typeof fetch;
  try {
    const res = await call(`/c/play/${id}?quality=lossless`, { headers: { range: 'bytes=10-13' } });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-type'), 'audio/flac');
    assert.equal(res.headers.get('content-range'), 'bytes 10-13/100');
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(await res.text(), 'abcd');
    assert.equal(seen?.url, 'https://tracks.monochrome.st/track/154148526534692864');
    assert.equal(seen?.range, 'bytes=10-13');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('relay is off when STREAM_PROXY_HOSTS is empty and rejects bad ids', async () => {
  const { publicId } = await import('../src/normalize.js');
  const direct = createApp({ QOBUZ_PROVIDER: 'stub', QOBUZ_ID_SECRET: 'test-secret', STREAM_PROXY_HOSTS: '' });
  const id = publicId({ upstreamId: '42', title: 't' }, 'test-secret');
  const body = await (await direct.fetch(new Request(`https://example.test/c/stream/${id}`))).json() as { url: string };
  assert.equal(body.url, 'https://tracks.monochrome.st/track/42');
  assert.equal((await direct.fetch(new Request(`https://example.test/c/play/${id}`))).status, 404);
  assert.equal((await call('/c/play/qobuz_bogusbogusbogus_aaaaaaaaaaaaaaaa')).status, 404);
});

test('relay passes through 416 with Content-Range', async () => {
  const { publicId } = await import('../src/normalize.js');
  const id = publicId({ upstreamId: '77', title: 't' }, 'test-secret');
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 416, headers: { 'content-range': 'bytes */100' } })) as typeof fetch;
  try {
    const res = await call(`/c/play/${id}`, { headers: { range: 'bytes=100-' } });
    assert.equal(res.status, 416);
    assert.equal(res.headers.get('content-range'), 'bytes */100');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('PUBLIC_BASE_URL sets the relay origin', async () => {
  const { publicId } = await import('../src/normalize.js');
  const pub = createApp({ QOBUZ_PROVIDER: 'stub', QOBUZ_ID_SECRET: 'test-secret', PUBLIC_BASE_URL: 'https://addon.example.com/ignored' });
  const id = publicId({ upstreamId: '42', title: 't' }, 'test-secret');
  const body = await (await pub.fetch(new Request(`http://internal:3000/c/stream/${id}`))).json() as { url: string };
  assert.equal(body.url, `https://addon.example.com/c/play/${id}?quality=lossless`);
  assert.throws(() => loadConfig({ PUBLIC_BASE_URL: 'not a url' }));
});

test('backend 4xx on search becomes 502, favicon is 204', async () => {
  const live = createApp({ QOBUZ_ID_SECRET: 'test-secret' });
  const realFetch = globalThis.fetch;
  for (const status of [401, 404]) {
    globalThis.fetch = (async () => new Response(JSON.stringify({ success: false, error: 'x' }), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    try {
      for (const prefix of ['/a', '/d']) {
        const res = await live.fetch(new Request(`https://example.test${prefix}/search?q=x`));
        assert.equal(res.status, 502, `${prefix} with upstream ${status}`);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  }
  assert.equal((await call('/favicon.ico')).status, 204);
});

test('the relay helper endpoint needs the key and a relayed host', async () => {
  const realFetch = globalThis.fetch;
  let upstream = 0;
  globalThis.fetch = (async () => {
    upstream += 1;
    return new Response('x', { status: 206, headers: { 'content-range': 'bytes 0-0/1' } });
  }) as typeof fetch;
  try {
    const res = await call('/_relay/chunk?u=https%3A%2F%2Ftracks.monochrome.st%2Ftrack%2F1&from=0&to=0');
    assert.equal(res.status, 404);
    const wrong = await call('/_relay/chunk?u=https%3A%2F%2Ftracks.monochrome.st%2Ftrack%2F1&from=0&to=0', {
      headers: { 'x-relay-key': 'guess' },
    });
    assert.equal(wrong.status, 404);
    assert.equal(upstream, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});
