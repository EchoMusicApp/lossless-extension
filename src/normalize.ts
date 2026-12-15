import { createHmac, timingSafeEqual } from "node:crypto";
import type { PublicTrack, QobuzStream, QobuzTrack, Quality } from "./types.js";

const DEFAULT_ID_SECRET = "qobuz-EchoMusic-id-secret-v1";

export function publicId(
  track: QobuzTrack,
  secret = DEFAULT_ID_SECRET,
): string {
  const encoded = Buffer.from(track.upstreamId, "utf8").toString("base64url");
  const signature = sign(encoded, secret);
  return `qobuz_${encoded}_${signature}`;
}

export function upstreamIdFromPublicId(
  id: string,
  secret = DEFAULT_ID_SECRET,
): string | undefined {
  const match = /^qobuz_([A-Za-z0-9_-]+)_([A-Za-z0-9_-]{16})$/.exec(id);
  if (!match) return undefined;
  const [encoded, supplied] = [match[1], match[2]];
  const expected = sign(encoded, secret);
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
  try {
    const upstreamId = Buffer.from(encoded, "base64url").toString("utf8");
    return upstreamId.trim() || undefined;
  } catch {
    return undefined;
  }
}

export function normalizeTrack(
  track: QobuzTrack,
  secret?: string,
): PublicTrack {
  if (!track.upstreamId.trim() || !track.title.trim())
    throw new Error("provider returned an unusable track");
  return {
    id: publicId(track, secret),
    title: track.title.trim(),
    artist: track.artist?.trim() || undefined,
    album: track.album?.trim() || undefined,
    duration:
      Number.isFinite(track.duration) && (track.duration as number) >= 0
        ? track.duration
        : undefined,
    artworkURL: absoluteUrl(track.artworkURL),
    format: track.format?.toLowerCase(),
    audioQuality: track.audioQuality?.trim(),
    audioModes: track.audioModes,
    atmos: track.atmos,
  };
}

export function streamResponse(
  stream: QobuzStream,
  requested: Quality,
): QobuzStream {
  if (!/^https:\/\//i.test(stream.url) || stream.encrypted === true)
    throw new Error("stream is not an openable HTTPS rendition");
  try {
    const host = new URL(stream.url).hostname.toLowerCase();
    if (host.endsWith("arcod.xyz") || host.endsWith("deplexo.com")) {
      throw new Error("stream upstream host is unavailable");
    }
  } catch (e) {
    if (e instanceof Error && e.message.includes("unavailable")) throw e;
    throw new Error("invalid stream URL");
  }
  if (stream.manifest && !["none", "hls", "dash"].includes(stream.manifest))
    throw new Error("unsupported manifest type");
  return {
    ...stream,
    format: (stream.format ?? inferFormat(stream)).toLowerCase() || undefined,
    quality: stream.quality ?? requested,
  };
}

/**
 * A format for a provider that did not name one, from the codec, the
 * container or the URL's extension. Echo Music on Android labels a stream
 * without "flac" in its format as MP3 and keeps its cache as YouTube bytes.
 */
export function inferFormat(stream: QobuzStream): string {
  const named = (stream.codec ?? stream.container ?? "").toLowerCase();
  if (named) return named;
  try {
    const ext = /\.([a-z0-9]{2,4})$/i.exec(new URL(stream.url).pathname)?.[1];
    return ext?.toLowerCase() ?? "";
  } catch {
    return "";
  }
}

function sign(encoded: string, secret: string): string {
  return createHmac("sha256", secret || DEFAULT_ID_SECRET)
    .update(encoded)
    .digest("base64url")
    .slice(0, 16);
}

function absoluteUrl(value?: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}
