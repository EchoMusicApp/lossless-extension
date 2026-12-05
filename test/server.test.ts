import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';

process.env.QOBUZ_PROVIDER = 'stub';
process.env.QOBUZ_ID_SECRET = 'test-secret';
process.env.TRUST_PROXY = '1';
process.env.VERCEL = '1'; // don't auto-listen on import

const { app: server } = await import('../src/server.js');
const { publicId } = await import('../src/normalize.js');

function get(port: number, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: Record<string, unknown>; firstChunkMs: number; body: string }>((resolve, reject) => {
    const t0 = Date.now();
    let firstChunkMs = -1;
    const req = request({ port, path, headers }, (res) => {
      let body = '';
      res.on('data', (c) => { if (firstChunkMs < 0) firstChunkMs = Date.now() - t0; body += c; });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, firstChunkMs, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('Node adapter: https relay URL behind proxy and streamed audio body', async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const id = publicId({ upstreamId: '9', title: 't' }, 'test-secret');

  const meta = await get(port, `/c/stream/${id}`, { host: 'addon.example.com', 'x-forwarded-proto': 'https' });
  assert.equal(JSON.parse(meta.body).url, `https://addon.example.com/c/play/${id}?quality=lossless`);

  // Upstream sends one chunk, then waits 500 ms before the next.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(enc.encode('first'));
        await new Promise((r) => setTimeout(r, 500));
        c.enqueue(enc.encode('second'));
        c.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
  }) as typeof fetch;
  try {
    const audio = await get(port, `/c/play/${id}`);
    assert.equal(audio.status, 200);
    assert.equal(audio.headers['content-type'], 'audio/flac');
    assert.equal(audio.body, 'firstsecond');
    assert.ok(audio.firstChunkMs < 400, `first chunk took ${audio.firstChunkMs} ms; body was buffered`);
  } finally {
    globalThis.fetch = realFetch;
    await new Promise((r) => server.close(r));
  }
});
