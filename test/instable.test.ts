import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { InstableProvider } from '../src/providers/instable.js';
import { streamResponse } from '../src/normalize.js';

function withFetch<T>(impl: typeof fetch, run: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = impl;
  return run().finally(() => {
    globalThis.fetch = realFetch;
  });
}

test('Arcod search encodes 24-bit metadata and ranks hi-res results first', async () => {
  const provider = new InstableProvider(loadConfig({ QOBUZ_ID_SECRET: 'test-secret' }));
  let seenUrl = '';
  let seenHeaders: Headers | undefined;
  const body = {
    data: {
      tracks: {
        items: [
          {
            id: 101,
            title: 'Song CD',
            performer: { name: 'Artist' },
            album: { title: 'Album', image: { large: 'https://static.qobuz.com/a.jpg' } },
            duration: 200,
            maximum_bit_depth: 16,
            maximum_sampling_rate: 44.1,
            hires: false,
          },
          {
            id: 202,
            title: 'Song Hi-Res',
            performer: { name: 'Artist' },
            album: { title: 'Album', image: { large: 'https://static.qobuz.com/a.jpg' } },
            duration: 201,
            maximum_bit_depth: 24,
            maximum_sampling_rate: 96,
            hires: true,
          },
        ],
      },
    },
  };
  const tracks = await withFetch(
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(input);
      seenHeaders = new Headers(init?.headers);
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }) as typeof fetch,
    () => provider.search('test', 'LOSSLESS', 'auto'),
  );
  assert.match(seenUrl, /^https:\/\/arcod\.xyz\/api\/search\?/);
  assert.equal(seenHeaders?.get('sec-fetch-mode'), 'cors');
  assert.equal(tracks.length, 2);
  assert.equal(tracks[0]?.title, 'Song Hi-Res');
  assert.equal(tracks[0]?.audioQuality, 'FLAC 24-bit');
  assert.equal(tracks[0]?.upstreamId, '202:24:96000:201');
  assert.equal(tracks[1]?.audioQuality, 'LOSSLESS');
});

test('Arcod stream resolves quality 27 and returns 24-bit metadata', async () => {
  const provider = new InstableProvider(loadConfig({ QOBUZ_ID_SECRET: 'test-secret' }));
  let seenUrl = '';
  const stream = await withFetch(
    (async (input: RequestInfo | URL) => {
      seenUrl = String(input);
      return new Response(
        JSON.stringify({
          url: 'https://relay.arcod.xyz/stream?t=token',
          quality: 27,
          mimeType: 'audio/flac',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch,
    () => provider.getStream('37858398:24:44100:234', 'LOSSLESS', 'auto'),
  );
  assert.match(seenUrl, /^https:\/\/arcod\.xyz\/api\/player\/stream\/37858398\?quality=27$/);
  assert.ok(stream);
  assert.equal(stream.bitDepth, 24);
  assert.equal(stream.sampleRate, 44100);
  assert.equal(stream.quality, 'HIRES');
  assert.equal(stream.format, 'flac');
  assert.doesNotThrow(() => streamResponse(stream, 'LOSSLESS'));
});
