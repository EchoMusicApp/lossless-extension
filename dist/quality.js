export const FLAC_TIER_ORDER = [
    "ULTRA_HIRES",
    "HIRES",
    "HIGH_RESOLUTION",
    "LOSSLESS",
];
export const FLAC_TIER_RANK = {
    ULTRA_HIRES: 4,
    HIRES: 3,
    HIGH_RESOLUTION: 2,
    LOSSLESS: 1,
};
export const FLAC_TIER_LABEL = {
    ULTRA_HIRES: "Ultra Hi-Res",
    HIRES: "Hi-Res",
    HIGH_RESOLUTION: "High Resolution",
    LOSSLESS: "Standard Lossless",
};
export function flacTier(bitDepth, sampleRate) {
    if (bitDepth === undefined || !Number.isFinite(bitDepth) || bitDepth <= 0)
        return undefined;
    if (bitDepth >= 24) {
        if (sampleRate !== undefined && Number.isFinite(sampleRate) && sampleRate >= 192000)
            return "ULTRA_HIRES";
        if (sampleRate !== undefined && Number.isFinite(sampleRate) && sampleRate >= 96000)
            return "HIRES";
        return "HIGH_RESOLUTION";
    }
    if (bitDepth >= 16)
        return "LOSSLESS";
    return undefined;
}
export function tierRank(tier) {
    return tier ? FLAC_TIER_RANK[tier] : 0;
}
export function qualityScore(quality) {
    const tier = quality.tier ?? flacTier(quality.bitDepth, quality.sampleRate);
    if (!tier)
        return 0;
    const bitDepth = quality.bitDepth ?? (tier === "LOSSLESS" ? 16 : 24);
    const sampleRate = quality.sampleRate ?? 0;
    return FLAC_TIER_RANK[tier] * 10_000_000 + bitDepth * 100_000 + sampleRate;
}
export function compareFlacQuality(a, b) {
    return qualityScore(a) - qualityScore(b);
}
export function streamTier(stream) {
    return stream.tier ?? flacTier(stream.bitDepth, stream.sampleRate);
}
export function attachFlacInfo(stream, info) {
    if (!info)
        return stream;
    const bitDepth = info.bitDepth ?? stream.bitDepth;
    const sampleRate = info.sampleRate ?? stream.sampleRate;
    const tier = flacTier(bitDepth, sampleRate);
    return {
        ...stream,
        ...(stream.format ? {} : { format: "flac" }),
        ...(bitDepth !== undefined ? { bitDepth } : {}),
        ...(sampleRate !== undefined ? { sampleRate } : {}),
        ...(info.bitrate !== undefined ? { bitrate: info.bitrate } : {}),
        ...(tier ? { tier } : {}),
    };
}
