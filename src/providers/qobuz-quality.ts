import { probeFlac, type ProbedFlac } from "../flac.js";
import type { FlacTier, QobuzStream } from "../types.js";
import { attachFlacInfo, FLAC_TIER_RANK, streamTier } from "../quality.js";

const QOBUZ_LOSSLESS_ATTEMPTS: ReadonlyArray<{ id: string; tier: FlacTier }> = [
  { id: "27", tier: "ULTRA_HIRES" },
  { id: "7", tier: "HIRES" },
  { id: "6", tier: "LOSSLESS" },
];

export async function bestQobuzLossless(
  resolve: (qualityId: string) => Promise<QobuzStream | null>,
  probe: (url: string) => Promise<ProbedFlac | null> = probeFlac,
): Promise<QobuzStream | null> {
  let best: QobuzStream | null = null;
  let bestRank = -1;
  let lastError: unknown;
  for (let index = 0; index < QOBUZ_LOSSLESS_ATTEMPTS.length; index += 1) {
    const attempt = QOBUZ_LOSSLESS_ATTEMPTS[index]!;
    let stream: QobuzStream | null;
    try {
      stream = await resolve(attempt.id);
    } catch (error) {
      lastError = error;
      continue;
    }
    if (!stream) continue;
    const info = stream.format && stream.format.toLowerCase() !== "flac"
      ? null
      : await probe(stream.url);
    const candidate = attachFlacInfo(stream, info ?? undefined);
    const rank = FLAC_TIER_RANK[streamTier(candidate) ?? "LOSSLESS"] - 1;
    if (!best || rank > bestRank) {
      best = candidate;
      bestRank = rank;
    }
    if (!info) break;
    const remainingRank = Math.max(
      ...QOBUZ_LOSSLESS_ATTEMPTS.slice(index + 1).map((item) => FLAC_TIER_RANK[item.tier]),
      0,
    );
    if (bestRank + 1 >= remainingRank) break;
  }
  if (best) return best;
  if (lastError) throw lastError;
  return null;
}
