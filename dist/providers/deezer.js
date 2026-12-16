import { createHash } from "node:crypto";
import { UpstreamError } from "./http.js";
import { flacTier } from "../quality.js";
const DEEZER_SEARCH = "https://api.deezer.com/search/track";
const DZMEDIA_URL = "https://lufts-dzmedia.fly.dev/get_url";
const BLOWFISH_SECRET = "g4el58wc0zvf9na1";
/** Deezer public search + dzmedia full-quality audio with BF_CBC_STRIPE decryption. */
export class DeezerProvider {
    config;
    constructor(config) {
        this.config = config;
    }
    async search(query, _quality, _atmos) {
        const url = new URL(DEEZER_SEARCH);
        url.searchParams.set("q", query);
        url.searchParams.set("limit", "15");
        const body = await this.getJson(url.toString());
        const items = isRecord(body) && Array.isArray(body.data) ? body.data : [];
        const tracks = [];
        for (const raw of items) {
            if (!isRecord(raw))
                continue;
            const track = toTrack(raw);
            if (track)
                tracks.push(track);
        }
        return tracks;
    }
    async getStream(trackId, quality, _atmos) {
        if (!/^\d+$/.test(trackId))
            return null;
        const formatSets = quality === "LOSSLESS"
            ? [["FLAC_24"], ["FLAC"], ["MP3_320"]]
            : quality === "HIGH"
                ? [["MP3_320"]]
                : [["MP3_128"], ["MP3_320"]];
        let lastError;
        for (const formats of formatSets) {
            let media;
            try {
                media = await this.requestMedia(trackId, formats);
            }
            catch (error) {
                lastError = error;
                continue;
            }
            if (!media)
                continue;
            const stream = toStream(media, trackId, quality);
            if (stream)
                return stream;
        }
        if (lastError)
            throw lastError;
        return null;
    }
    async requestMedia(trackId, formats) {
        const body = await this.getJson(DZMEDIA_URL, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ formats, ids: [Number(trackId)] }),
        });
        if (!isRecord(body))
            return null;
        const data = Array.isArray(body.data) ? body.data : [];
        for (const entry of data) {
            if (!isRecord(entry) || !Array.isArray(entry.media))
                continue;
            for (const item of entry.media) {
                if (!isRecord(item))
                    continue;
                if (typeof item.media_type === "string" && item.media_type !== "FULL")
                    continue;
                if (!Array.isArray(item.sources))
                    continue;
                const hasUrl = item.sources.some((source) => isRecord(source) && typeof source.url === "string" && /^https:\/\//i.test(source.url));
                if (hasUrl)
                    return item;
            }
        }
        return null;
    }
    async getJson(url, init = {}) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), Math.max(this.config.requestTimeoutMs, 10000));
        try {
            const headers = { accept: "application/json" };
            if (init.headers)
                Object.assign(headers, init.headers);
            const response = await fetch(url, { ...init, headers, signal: controller.signal });
            let body;
            try {
                body = await response.json();
            }
            catch {
                throw new UpstreamError(502, "Deezer returned invalid JSON");
            }
            if (!response.ok)
                throw new UpstreamError(response.status === 404 ? 404 : 502, "Deezer request failed");
            return body;
        }
        catch (error) {
            if (error instanceof UpstreamError)
                throw error;
            throw new UpstreamError(502, "Deezer request failed");
        }
        finally {
            clearTimeout(timeout);
        }
    }
}
function toTrack(raw) {
    const id = raw.id;
    const title = typeof raw.title === "string" ? raw.title : typeof raw.title_short === "string" ? raw.title_short : "";
    if ((typeof id !== "number" && typeof id !== "string") || !title.trim())
        return null;
    const artist = isRecord(raw.artist) && typeof raw.artist.name === "string" ? raw.artist.name : undefined;
    const album = isRecord(raw.album)
        ? {
            title: typeof raw.album.title === "string" ? raw.album.title : undefined,
            artwork: typeof raw.album.cover_xl === "string"
                ? raw.album.cover_xl
                : typeof raw.album.cover_big === "string"
                    ? raw.album.cover_big
                    : typeof raw.album.cover_medium === "string"
                        ? raw.album.cover_medium
                        : typeof raw.album.cover === "string"
                            ? raw.album.cover
                            : undefined,
        }
        : undefined;
    return {
        upstreamId: String(id),
        title: title.trim(),
        artist,
        album: album?.title,
        duration: typeof raw.duration === "number" ? raw.duration : undefined,
        artworkURL: album?.artwork,
        format: "flac",
        audioQuality: "LOSSLESS",
    };
}
function toStream(media, trackId, quality) {
    const sources = Array.isArray(media.sources) ? media.sources : [];
    let streamUrl;
    for (const source of sources) {
        if (isRecord(source) && typeof source.url === "string" && /^https:\/\//i.test(source.url)) {
            streamUrl = source.url;
            break;
        }
    }
    if (!streamUrl)
        return null;
    const rawFormat = typeof media.format === "string" ? media.format.toUpperCase() : "";
    const isFlac24 = rawFormat === "FLAC_24";
    const isFlac = rawFormat === "FLAC" || isFlac24;
    const cipher = isRecord(media.cipher) && typeof media.cipher.type === "string" ? media.cipher.type : "";
    const size = typeof media.filesize === "number" && media.filesize > 0 ? media.filesize : undefined;
    if (cipher !== "BF_CBC_STRIPE" || !size)
        return null;
    const bitrate = rawFormat === "MP3_320" ? 320000 : rawFormat === "MP3_128" ? 128000 : undefined;
    const bitDepth = isFlac24 ? 24 : rawFormat === "FLAC" ? 16 : positiveNumber(media.bit_depth ?? media.bitDepth);
    const sampleRate = positiveNumber(media.sample_rate ?? media.sampleRate ?? media.sampleRateHz ?? media.sampling_rate);
    const tier = isFlac ? flacTier(bitDepth, sampleRate) : undefined;
    return {
        url: streamUrl,
        format: isFlac ? "flac" : "mp3",
        quality: isFlac ? "FLAC" : quality,
        codec: isFlac ? "flac" : "mp3",
        container: isFlac ? "flac" : "mp3",
        manifest: "none",
        encrypted: false,
        bitrate,
        ...(bitDepth !== undefined ? { bitDepth } : {}),
        ...(sampleRate !== undefined ? { sampleRate } : {}),
        ...(tier ? { tier } : {}),
        decrypt: "deezer",
        decryptKey: deezerKey(trackId),
        decryptSize: size,
    };
}
function deezerKey(trackId) {
    const md5 = createHash("md5").update(trackId).digest("hex");
    let key = "";
    for (let i = 0; i < 16; i += 1) {
        key += String.fromCharCode(md5.charCodeAt(i) ^ md5.charCodeAt(i + 16) ^ BLOWFISH_SECRET.charCodeAt(i));
    }
    return key;
}
function positiveNumber(value) {
    const number = typeof value === "string" ? Number(value) : value;
    return typeof number === "number" && Number.isFinite(number) && number > 0 ? number : undefined;
}
function isRecord(value) {
    return typeof value === "object" && value !== null;
}
