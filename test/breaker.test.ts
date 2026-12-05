import test from 'node:test';
import assert from 'node:assert/strict';
import { CircuitBreakerProvider } from '../src/providers/breaker.js';
import { UpstreamError } from '../src/providers/http.js';
import type { QobuzProvider } from '../src/types.js';

test('a failing source is skipped after the threshold, then retried once after cooldown', async () => {
  let now = 0;
  let calls = 0;
  let fail = true;
  const inner: QobuzProvider = {
    async search() { calls += 1; if (fail) throw new UpstreamError(502, 'down', true); return [{ upstreamId: '1', title: 't' }]; },
    async getStream() { return null; },
  };
  const b = new CircuitBreakerProvider('x', inner, { threshold: 3, cooldownMs: 1000, maxCooldownMs: 8000, now: () => now });
  for (let i = 0; i < 3; i += 1) await assert.rejects(b.search('q', 'LOSSLESS', 'auto'));
  assert.equal(calls, 3);
  for (let i = 0; i < 10; i += 1) await assert.rejects(b.search('q', 'LOSSLESS', 'auto'));
  assert.equal(calls, 3, 'no upstream calls while open');
  now = 1001;
  await assert.rejects(b.search('q', 'LOSSLESS', 'auto')); // trial fails
  assert.equal(calls, 4);
  now = 1500;
  await assert.rejects(b.search('q', 'LOSSLESS', 'auto'));
  assert.equal(calls, 4, 'cooldown doubled after failed trial');
  now = 3002;
  fail = false;
  assert.equal((await b.search('q', 'LOSSLESS', 'auto')).length, 1);
  await b.search('q', 'LOSSLESS', 'auto');
  assert.equal(calls, 6, 'closed again after a success');
});

test('404 does not trip the breaker and getStream always passes through', async () => {
  let calls = 0;
  const inner: QobuzProvider = {
    async search() { calls += 1; throw new UpstreamError(404, 'not found'); },
    async getStream() { calls += 1; return { url: 'https://x' }; },
  };
  const b = new CircuitBreakerProvider('x', inner, { threshold: 1, cooldownMs: 1000, maxCooldownMs: 1000 });
  for (let i = 0; i < 5; i += 1) await assert.rejects(b.search('q', 'LOSSLESS', 'auto'));
  assert.equal(calls, 5);
  assert.ok(await b.getStream('1', 'LOSSLESS', 'auto'));
});
