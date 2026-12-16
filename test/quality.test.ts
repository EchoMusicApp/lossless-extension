import test from "node:test";
import assert from "node:assert/strict";
import { parseFlacInfo } from "../src/flac.js";
import { compareFlacQuality, flacTier, FLAC_TIER_RANK, qualityScore, streamTier } from "../src/quality.js";
import { flacHeader } from "./helpers.js";

test("parses FLAC STREAMINFO bit depth and sample rate", () => {
  assert.deepEqual(parseFlacInfo(flacHeader(16, 44100)), {
    sampleRate: 44100,
    channels: 2,
    bitDepth: 16,
    totalSamples: 44100 * 180,
    duration: 180,
  });
  assert.equal(parseFlacInfo(flacHeader(24, 96000))?.sampleRate, 96000);
  assert.equal(parseFlacInfo(new Uint8Array(42)), null);
});

test("classifies and ranks FLAC tiers in priority order", () => {
  assert.equal(flacTier(24, 192000), "ULTRA_HIRES");
  assert.equal(flacTier(24, 96000), "HIRES");
  assert.equal(flacTier(24, 48000), "HIGH_RESOLUTION");
  assert.equal(flacTier(16, 44100), "LOSSLESS");
  assert.equal(
    FLAC_TIER_RANK.ULTRA_HIRES > FLAC_TIER_RANK.HIRES &&
      FLAC_TIER_RANK.HIRES > FLAC_TIER_RANK.HIGH_RESOLUTION &&
      FLAC_TIER_RANK.HIGH_RESOLUTION > FLAC_TIER_RANK.LOSSLESS,
    true,
  );
  assert.ok(qualityScore({ bitDepth: 24, sampleRate: 192000 }) > qualityScore({ bitDepth: 24, sampleRate: 96000 }));
  assert.ok(compareFlacQuality({ bitDepth: 24, sampleRate: 48000 }, { bitDepth: 16, sampleRate: 44100 }) > 0);
  assert.equal(streamTier({ url: "https://example.test/a.flac", bitDepth: 24, sampleRate: 192000 }), "ULTRA_HIRES");
});
