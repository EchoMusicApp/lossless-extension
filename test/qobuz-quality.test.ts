import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { QobuzDlProvider } from "../src/providers/qobuzdl.js";
import { flacHeader } from "./helpers.js";

function mockQobuzDl(byQuality: Record<string, { status?: number; bitDepth?: number; sampleRate?: number }>) {
  const requested: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "qobuz.example") {
      const quality = url.searchParams.get("quality") ?? "";
      requested.push(quality);
      const entry = byQuality[quality];
      if (!entry || entry.status) {
        return new Response(JSON.stringify({ error: "not found" }), {
          status: entry?.status ?? 404,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: { url: `https://cdn.example/${quality}.flac` } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.hostname === "cdn.example") {
      const quality = url.pathname.replace("/", "").replace(".flac", "");
      const entry = byQuality[quality]!;
      return new Response(flacHeader(entry.bitDepth ?? 16, entry.sampleRate ?? 44100), {
        status: 206,
        headers: { "content-range": "bytes 0-41/1000" },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  return { requested, restore: () => { globalThis.fetch = realFetch; } };
}

const config = loadConfig({ QOBUZ_PROVIDER: "qobuzdl", QOBUZ_API_BASE_URL: "https://qobuz.example", MUZO_BASE_URL: "https://muzo.example" });

test("Qobuz-DL prefers ultra hi-res and stops when it gets it", async () => {
  const mock = mockQobuzDl({ "27": { bitDepth: 24, sampleRate: 192000 } });
  try {
    const stream = await new QobuzDlProvider(config).getStream("1", "LOSSLESS", "auto");
    assert.equal(stream?.bitDepth, 24);
    assert.equal(stream?.sampleRate, 192000);
    assert.equal(stream?.tier, "ULTRA_HIRES");
    assert.deepEqual(mock.requested, ["27"]);
  } finally { mock.restore(); }
});

test("Qobuz-DL falls back from 24/192 to 24/96 before standard lossless", async () => {
  const mock = mockQobuzDl({
    "27": { bitDepth: 16, sampleRate: 44100 },
    "7": { bitDepth: 24, sampleRate: 96000 },
  });
  try {
    const stream = await new QobuzDlProvider(config).getStream("1", "LOSSLESS", "auto");
    assert.equal(stream?.bitDepth, 24);
    assert.equal(stream?.sampleRate, 96000);
    assert.equal(stream?.tier, "HIRES");
    assert.deepEqual(mock.requested, ["27", "7"]);
  } finally { mock.restore(); }
});

test("Qobuz-DL falls back to standard lossless when hi-res tiers are unavailable", async () => {
  const mock = mockQobuzDl({
    "27": { status: 404 },
    "7": { status: 404 },
    "6": { bitDepth: 16, sampleRate: 44100 },
  });
  try {
    const stream = await new QobuzDlProvider(config).getStream("1", "LOSSLESS", "auto");
    assert.equal(stream?.bitDepth, 16);
    assert.equal(stream?.sampleRate, 44100);
    assert.equal(stream?.tier, "LOSSLESS");
    assert.deepEqual(mock.requested, ["27", "7", "6"]);
  } finally { mock.restore(); }
});
