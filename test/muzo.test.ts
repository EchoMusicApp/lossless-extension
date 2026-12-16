import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { MuzoProvider } from "../src/providers/muzo.js";
import { flacHeader } from "./helpers.js";

test("Muzo searches with MUZO_API_KEY and probes actual FLAC metadata", async () => {
  const config = loadConfig({ MUZO_API_KEY: "muzo_live_test", MUZO_BASE_URL: "https://muzo.example" });
  assert.equal(config.muzoApiKey, "muzo_live_test");
  const provider = new MuzoProvider(config);
  const seen: Array<{ url: string; headers: Headers }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    seen.push({ url: url.toString(), headers });
    if (url.pathname === "/api/v1/ytm/search") {
      return new Response(JSON.stringify({
        items: [{
          type: "song",
          videoId: "R-hYM3BqTbA",
          title: "Self Aware",
          artists: [{ name: "Temper City" }],
          duration: "3:01",
          thumbnails: [{ url: "https://img.example/small.jpg", width: 120 }, { url: "https://img.example/large.jpg", width: 544 }],
        }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/api/v1/stream/lossless") {
      return new Response(JSON.stringify({
        available: true,
        url: "https://cdn.example/flac/R-hYM3BqTbA",
        urls: ["https://cdn.example/flac/R-hYM3BqTbA"],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.hostname === "cdn.example") {
      return new Response(flacHeader(24, 96000), {
        status: 206,
        headers: { "content-range": "bytes 0-41/1000" },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  try {
    const tracks = await provider.search("self aware temper city", "LOSSLESS", "auto");
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0]?.upstreamId, "R-hYM3BqTbA");
    assert.equal(tracks[0]?.artist, "Temper City");
    assert.equal(tracks[0]?.duration, 181);
    assert.equal(tracks[0]?.artworkURL, "https://img.example/large.jpg");

    const stream = await provider.getStream("R-hYM3BqTbA", "LOSSLESS", "auto");
    assert.equal(stream?.format, "flac");
    assert.equal(stream?.bitDepth, 24);
    assert.equal(stream?.sampleRate, 96000);
    assert.equal(stream?.tier, "HIRES");
    assert.equal(stream?.headers?.Authorization, "Bearer muzo_live_test");
    assert.equal(seen.find((entry) => entry.url.includes("/ytm/search"))?.headers.get("x-api-key"), "muzo_live_test");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("Muzo requires MUZO_API_KEY", async () => {
  const provider = new MuzoProvider(loadConfig({ MUZO_BASE_URL: "https://muzo.example" }));
  await assert.rejects(provider.search("x", "LOSSLESS", "auto"), /Muzo API key/);
  await assert.rejects(provider.getStream("R-hYM3BqTbA", "LOSSLESS", "auto"), /Muzo API key/);
});

test("Muzo addon keeps its API key on the relay and never exposes it to the player", async () => {
  const { createApp } = await import("../src/app.js");
  const { publicId } = await import("../src/normalize.js");
  const app = createApp({
    QOBUZ_PROVIDER: "stub",
    QOBUZ_ID_SECRET: "test-secret",
    MUZO_API_KEY: "muzo_live_secret",
    MUZO_BASE_URL: "https://muzo.example",
  });
  const id = publicId({ upstreamId: "R-hYM3BqTbA", title: "Self Aware" }, "test-secret");
  const cdnHeaders: Array<string | null> = [];
  const file = new Uint8Array(1000).fill(1);
  file.set(flacHeader(16, 44100), 0);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (url.pathname === "/api/v1/stream/lossless") {
      assert.equal(headers.get("x-api-key"), "muzo_live_secret");
      return new Response(JSON.stringify({ available: true, url: "https://cdn.example/flac/R-hYM3BqTbA" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.hostname === "cdn.example") {
      cdnHeaders.push(headers.get("authorization"));
      const range = headers.get("range") ?? "bytes=0-999";
      const match = /^bytes=(\d+)-(\d+)/.exec(range);
      const start = match ? Number(match[1]) : 0;
      const end = Math.min(match ? Number(match[2]) : 999, file.length - 1);
      const body = file.slice(start, end + 1);
      return new Response(body, {
        status: 206,
        headers: {
          "content-range": `bytes ${start}-${end}/${file.length}`,
          "content-length": String(body.length),
        },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  try {
    const meta = await app.fetch(new Request(`https://addon.test/j/stream/${id}?quality=lossless`));
    assert.equal(meta.status, 200);
    const stream = await meta.json() as Record<string, unknown>;
    assert.equal(stream.headers, undefined);
    assert.equal(String(stream.url).includes("muzo_live_secret"), false);
    assert.match(String(stream.url), /\/j\/play\//);
    assert.equal(stream.bitDepth, 16);

    const play = await app.fetch(new Request(`https://addon.test/j/play/${id}?quality=lossless`, {
      headers: { range: "bytes=0-99" },
    }));
    assert.equal(play.status, 206);
    assert.equal((await play.arrayBuffer()).byteLength, 100);
    assert.ok(cdnHeaders.length > 1);
    assert.ok(cdnHeaders.every((value) => value === "Bearer muzo_live_secret"));
  } finally {
    globalThis.fetch = realFetch;
  }
});
