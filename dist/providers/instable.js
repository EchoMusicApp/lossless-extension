import { UpstreamError } from './http.js';
const BROWSER_HEADERS = {
    accept: 'application/json, text/plain, */*',
    'accept-language': 'en-US,en;q=0.9',
    'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};
export class InstableProvider {
    config;
    constructor(config) {
        this.config = config;
    }
    async search(query, _quality, _atmos) {
        const body = await this.request('/api/search', { q: query, limit: '20' });
        const data = isRecord(body) && isRecord(body.data) ? body.data : undefined;
        const items = data && isRecord(data.tracks) && Array.isArray(data.tracks.items)
            ? data.tracks.items
            : [];
        const tracks = items
            .filter(isRecord)
            .map(toTrack)
            .filter((track) => track !== null);
        // Surface the 24-bit rendition of a song before its CD-quality duplicates
        // while keeping the upstream relevance order inside each group.
        return tracks
            .map((track, index) => ({
            track,
            index,
            hires: track.audioQuality?.includes('24-bit') ? 1 : 0,
        }))
            .sort((a, b) => b.hires - a.hires || a.index - b.index)
            .map((entry) => entry.track);
    }
    async getStream(trackId, quality, _atmos) {
        const meta = parseUpstreamId(trackId);
        if (!meta)
            return null;
        const body = await this.request(`/api/player/stream/${encodeURIComponent(meta.id)}`, { quality: qualityId(quality) });
        if (!isRecord(body) || typeof body.url !== 'string' || !/^https:\/\//i.test(body.url))
            return null;
        let host;
        try {
            host = new URL(body.url).hostname.toLowerCase();
        }
        catch {
            return null;
        }
        if (host !== 'arcod.xyz' && !host.endsWith('.arcod.xyz'))
            return null;
        return {
            url: body.url,
            format: mimeFormat(body.mimeType) ?? 'flac',
            codec: 'flac',
            container: 'flac',
            quality: meta.bitDepth !== undefined && meta.bitDepth >= 24 ? 'HIRES' : quality,
            manifest: 'none',
            encrypted: false,
            sampleRate: meta.sampleRate,
            bitDepth: meta.bitDepth,
        };
    }
    async request(path, params) {
        const base = (this.config.instableBaseUrl ?? 'https://arcod.xyz').replace(/\/$/, '');
        const url = new URL(`${base}${path}`);
        for (const [key, value] of Object.entries(params))
            url.searchParams.set(key, value);
        let lastError;
        const maxAttempts = Math.max(this.config.upstreamRetries, 2);
        for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), Math.max(this.config.requestTimeoutMs, 15000));
            try {
                const response = await fetch(url, {
                    headers: {
                        ...BROWSER_HEADERS,
                        referer: `${base}/`,
                        origin: base,
                    },
                    signal: controller.signal,
                });
                let body;
                try {
                    body = await response.json();
                }
                catch {
                    throw new UpstreamError(502, 'Instable returned invalid JSON', true);
                }
                if (!response.ok) {
                    const error = new UpstreamError(retryable(response.status) || response.status !== 404 ? 502 : 404, 'Instable request failed', !retryable(response.status));
                    if (!retryable(response.status) || attempt >= maxAttempts)
                        throw error;
                    lastError = error;
                }
                else if (isRecord(body) && body.success === false) {
                    throw new UpstreamError(502, 'Instable request failed');
                }
                else
                    return body;
            }
            catch (error) {
                if (error instanceof UpstreamError) {
                    if (error.status !== 502 || error.final || attempt >= maxAttempts)
                        throw error;
                    lastError = error;
                }
                else
                    lastError = error;
            }
            finally {
                clearTimeout(timeout);
            }
            await delay(200 * 2 ** attempt);
        }
        throw lastError instanceof UpstreamError
            ? lastError
            : new UpstreamError(502, 'Instable request failed');
    }
}
function toTrack(raw) {
    const id = raw.id;
    const title = raw.title;
    if ((typeof id !== 'number' && typeof id !== 'string') ||
        typeof title !== 'string' ||
        !title.trim())
        return null;
    const performer = isRecord(raw.performer) ? raw.performer : undefined;
    const album = isRecord(raw.album) ? raw.album : undefined;
    const image = album && isRecord(album.image) ? album.image : undefined;
    const bitDepth = positiveNumber(raw.maximum_bit_depth);
    const sampleRateKhz = positiveNumber(raw.maximum_sampling_rate);
    const sampleRate = sampleRateKhz ? Math.round(sampleRateKhz * 1000) : undefined;
    const duration = positiveNumber(raw.duration);
    const hires = raw.hires === true || (bitDepth !== undefined && bitDepth >= 24);
    return {
        upstreamId: [
            String(id),
            bitDepth ?? '',
            sampleRate ?? '',
            duration ?? '',
        ].join(':'),
        title: title.trim(),
        artist: performer && typeof performer.name === 'string'
            ? performer.name
            : undefined,
        album: album && typeof album.title === 'string' ? album.title : undefined,
        duration,
        artworkURL: image && typeof image.large === 'string' ? image.large : undefined,
        format: bitDepth !== undefined ? 'flac' : undefined,
        audioQuality: hires ? 'FLAC 24-bit' : bitDepth !== undefined ? 'LOSSLESS' : undefined,
    };
}
function parseUpstreamId(trackId) {
    const parts = trackId.split(':');
    const id = parts[0];
    if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id))
        return null;
    if (parts.length < 4)
        return { id };
    return {
        id,
        bitDepth: positiveNumber(parts[1]),
        sampleRate: positiveNumber(parts[2]),
    };
}
function positiveNumber(value) {
    if (typeof value === 'number')
        return Number.isFinite(value) && value > 0 ? value : undefined;
    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
    }
    return undefined;
}
function qualityId(quality) {
    return quality === 'HIGH' || quality === 'LOW' ? '5' : '27';
}
function mimeFormat(value) {
    return typeof value === 'string' ? value.split('/').pop() : undefined;
}
function isRecord(value) {
    return typeof value === 'object' && value !== null;
}
function retryable(status) {
    return status === 408 || status === 425 || status === 429 || status >= 500;
}
function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
