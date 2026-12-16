import { parseFlacInfo, readLeadingBytes } from '../flac.js';
import { compareFlacQuality, flacTier } from '../quality.js';
const SEARCH_URL = 'https://mobiles.kugou.com/api/v3/search/song';
const RESOLVER = 'https://yy.kxwa.top/lx/api/';
const HAITANG_BASES = ['https://musicapi.haitangw.net/kgqq/kg.php', 'https://music.haitangw.cc/kgqq/kg.php'];
const TIMEOUT_MS = 8500;
export class KugouProvider {
    // The stream resolver can issue short-lived CDN URLs. Reuse the validated
    // URL between /stream and the subsequent Range requests from the player.
    streamCache = new Map();
    async search(query, _quality, _atmos) {
        const url = SEARCH_URL + '?format=json&keyword=' + encodeURIComponent(query) + '&page=1&pagesize=30';
        const response = await fetch(url, {
            headers: { accept: 'application/json,*/*', 'user-agent': browserUA() },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok)
            throw new Error('KUGOU_SEARCH_HTTP_' + response.status);
        const body = await response.json().catch(() => null);
        if (!isRecord(body) || !(Number(body.status) === 1 || (body.status === undefined && Number(body.errcode ?? 0) === 0)))
            throw new Error('KUGOU_SEARCH_INVALID_RESPONSE');
        const data = isRecord(body.data) ? body.data : {};
        if (!Array.isArray(data.info))
            return [];
        const seen = new Set();
        return data.info.flatMap((row) => {
            if (!isRecord(row))
                return [];
            const hash = stringValue(row.hash), sqhash = stringValue(row.sqhash);
            const title = stringValue(row.songname) ?? stringValue(row.songname_original);
            if (!hash || !sqhash || !title || !/^[a-f0-9]{16,64}$/i.test(hash) ||
                !/^[a-f0-9]{16,64}$/i.test(sqhash) || seen.has(hash) ||
                (row.sqfilesize !== undefined && positiveNumber(row.sqfilesize) === undefined))
                return [];
            seen.add(hash);
            const duration = positiveNumber(row.duration);
            const albumId = stringValue(row.album_id) ?? '';
            const albumAudioId = stringValue(row.album_audio_id) ?? '';
            const cover = isRecord(row.trans_param) ? stringValue(row.trans_param.union_cover) : undefined;
            const artworkURL = kugouArtwork(cover) ?? kugouArtwork(stringValue(row.album_sizable_cover));
            return [{
                    // Kugou's sqhash is the actual Super-Quality/FLAC resource hash.
                    // The plain catalog hash points to the standard rendition instead.
                    upstreamId: ['kugou', hash, sqhash, duration ?? '', albumId, albumAudioId].join(':'),
                    title: cleanText(title), artist: cleanText(stringValue(row.singername) ?? 'Kugou'),
                    album: cleanText(stringValue(row.album_name) ?? ''), duration, artworkURL,
                    format: 'FLAC', audioQuality: 'LOSSLESS',
                }];
        });
    }
    async getStream(trackId, _quality, _atmos) {
        if (!trackId.startsWith('kugou:'))
            return null;
        const cached = this.streamCache.get(trackId);
        if (cached && cached.expiresAt > Date.now())
            return cached.stream;
        if (cached)
            this.streamCache.delete(trackId);
        const parts = trackId.slice(6).split(':');
        // New IDs retain both Kugou hashes and catalog IDs. Older cached IDs used
        // only sqhash; continue accepting them for compatibility.
        const legacy = parts.length < 5;
        const hash = parts[0] ?? '';
        const sqhash = legacy ? hash : (parts[1] ?? '');
        const durationPart = legacy ? parts[1] : parts[2];
        const albumId = legacy ? '' : (parts[3] ?? '');
        const albumAudioId = legacy ? '' : (parts[4] ?? '');
        const expectedDuration = positiveNumber(durationPart);
        if (!/^[a-f0-9]{16,64}$/i.test(hash) || !/^[a-f0-9]{16,64}$/i.test(sqhash))
            return null;
        const resolveForHash = async (resourceHash) => {
            const highResolution = [];
            const lossless = [];
            const run = (target, name, resolve) => target.push(async () => {
                const found = await resolve();
                const audio = safeKugouUrl(found);
                if (!audio || /\.(mp3|m4a|aac|ogg|opus|kgm|mflac)(?:$|\?)/i.test(audio.pathname + audio.search))
                    throw new Error(name + '_NO_FLAC_URL');
                const inspected = await inspectFlac(audio, expectedDuration);
                if (!inspected)
                    throw new Error(name + '_INVALID_FLAC');
                const tier = flacTier(inspected.bitDepth, inspected.sampleRate);
                return {
                    url: inspected.url, format: 'flac', codec: 'flac', container: 'flac',
                    quality: 'LOSSLESS', manifest: 'none', encrypted: false,
                    sampleRate: inspected.sampleRate, bitDepth: inspected.bitDepth, bitrate: inspected.bitrate,
                    ...(tier ? { tier } : {}),
                };
            });
            const addCommon = (endpoint, key) => {
                endpoint.searchParams.set(key, resourceHash);
                if (albumId)
                    endpoint.searchParams.set('album_id', albumId);
                if (albumAudioId)
                    endpoint.searchParams.set('album_audio_id', albumAudioId);
            };
            run(highResolution, 'kxwa', async () => {
                const endpoint = new URL(RESOLVER);
                endpoint.searchParams.set('source', 'kg');
                addCommon(endpoint, 'songmid');
                endpoint.searchParams.set('quality', 'flac24bit');
                const doc = await jsonDoc(endpoint, 'lx-music');
                if (/^(mp3|aac|m4a|ogg|opus|kgm|mflac)/i.test(String(doc.format ?? doc.ext ?? doc.extname ?? '')))
                    throw new Error('kxwa_NOT_FLAC');
                return resolverAudio(doc);
            });
            run(lossless, 'kxwa', async () => {
                const endpoint = new URL(RESOLVER);
                endpoint.searchParams.set('source', 'kg');
                addCommon(endpoint, 'songmid');
                endpoint.searchParams.set('quality', 'flac');
                const doc = await jsonDoc(endpoint, 'lx-music');
                if (/^(mp3|aac|m4a|ogg|opus|kgm|mflac)/i.test(String(doc.format ?? doc.ext ?? doc.extname ?? '')))
                    throw new Error('kxwa_NOT_FLAC');
                return resolverAudio(doc);
            });
            for (const base of HAITANG_BASES) {
                run(highResolution, 'haitangw', async () => {
                    const endpoint = new URL(base);
                    endpoint.searchParams.set('type', 'json');
                    addCommon(endpoint, 'id');
                    endpoint.searchParams.set('level', 'hires');
                    return resolverAudio(await jsonDoc(endpoint, browserUA()));
                });
                run(lossless, 'haitangw', async () => {
                    const endpoint = new URL(base);
                    endpoint.searchParams.set('type', 'json');
                    addCommon(endpoint, 'id');
                    endpoint.searchParams.set('level', 'lossless');
                    return resolverAudio(await jsonDoc(endpoint, browserUA()));
                });
            }
            run(highResolution, 'coco', async () => {
                const endpoint = new URL('https://cocodownloader.markqq.com/api/url');
                addCommon(endpoint, 'id');
                endpoint.searchParams.set('hash', resourceHash);
                endpoint.searchParams.set('provider', 'kugou');
                return resolverAudio(await jsonDoc(endpoint, browserUA()));
            });
            run(highResolution, 'chksz', async () => {
                const endpoint = new URL('https://api.chksz.com/api/kugou_music');
                addCommon(endpoint, 'id');
                endpoint.searchParams.set('hash', resourceHash);
                endpoint.searchParams.set('size', 'master');
                return resolverAudio(await jsonDoc(endpoint, browserUA()));
            });
            run(lossless, 'baka', async () => {
                const endpoint = new URL('https://api.baka.plus/meting/');
                for (const [key, value] of Object.entries({ server: 'kugou', type: 'url', id: resourceHash, br: '2000' }))
                    endpoint.searchParams.set(key, value);
                const response = await fetch(endpoint, {
                    headers: { 'user-agent': browserUA() }, redirect: 'manual', signal: AbortSignal.timeout(5500),
                });
                await response.body?.cancel();
                const location = response.headers.get('location');
                if (!location)
                    throw new Error('baka_NO_REDIRECT');
                return new URL(location, endpoint).toString();
            });
            const best = await racePreferred(highResolution.map((attempt) => attempt()), (stream) => (stream.bitDepth ?? 0) >= 24);
            if (best)
                return best;
            return racePreferred(lossless.map((attempt) => attempt()), () => true);
        };
        let stream;
        try {
            // The public Kugou APIs accept the catalog hash and select the FLAC
            // rendition by quality. sqhash is the actual lossless-file hash and is
            // tried only as a compatibility fallback for resolvers using that form.
            stream = await resolveForHash(hash);
        }
        catch {
            if (sqhash === hash)
                return null;
            try {
                stream = await resolveForHash(sqhash);
            }
            catch {
                return null;
            }
        }
        this.streamCache.set(trackId, { stream, expiresAt: Date.now() + 8 * 60_000 });
        return stream;
    }
}
async function racePreferred(attempts, accept) {
    if (attempts.length === 0)
        throw new Error('NO_ATTEMPTS');
    return new Promise((resolve, reject) => {
        let pending = attempts.length;
        let fallback;
        let lastError;
        let settled = false;
        const finish = () => {
            if (settled)
                return;
            settled = true;
            if (fallback)
                resolve(fallback);
            else
                reject(lastError ?? new Error('NO_STREAM'));
        };
        for (const attempt of attempts) {
            attempt.then((stream) => {
                if (settled)
                    return;
                if (accept(stream)) {
                    settled = true;
                    resolve(stream);
                    return;
                }
                if (!fallback || compareFlacQuality(stream, fallback) > 0)
                    fallback = stream;
                pending -= 1;
                if (pending === 0)
                    finish();
            }).catch((error) => {
                lastError = error;
                pending -= 1;
                if (pending === 0)
                    finish();
            });
        }
    });
}
async function jsonDoc(endpoint, userAgent) {
    const response = await fetch(endpoint, {
        headers: { accept: 'application/json,*/*', 'user-agent': userAgent },
        redirect: 'follow', signal: AbortSignal.timeout(5500),
    });
    if (!response.ok)
        throw new Error('RESOLVER_HTTP_' + response.status);
    const body = await response.json().catch(() => null);
    const doc = isRecord(body) && isRecord(body.data) ? body.data : body;
    if (!isRecord(doc) || (doc.code !== undefined && Number(doc.code) !== 200))
        throw new Error('RESOLVER_NO_STREAM');
    return doc;
}
function kugouArtwork(value) {
    if (!value)
        return undefined;
    const raw = value.replace(/\{size\}/gi, '400').replace(/^http:\/\//i, 'https://');
    try {
        const url = new URL(raw);
        return url.protocol === 'https:' && /(^|\.)kugou\.com$/i.test(url.hostname) ? url.toString() : undefined;
    }
    catch {
        return undefined;
    }
}
function resolverAudio(doc) {
    const value = doc.url ?? doc.play_url ?? doc.audio_url ?? doc.playUrl;
    if (Array.isArray(value))
        return value.find(item => typeof item === 'string');
    return value;
}
function safeKugouUrl(value) {
    if (typeof value !== 'string')
        return undefined;
    try {
        const url = new URL(value);
        // Kugou's own CDN URLs are commonly returned as HTTP even though the
        // same hosts support HTTPS. Upgrade only Kugou-owned hosts.
        if (url.protocol === 'http:' && /(^|\.)kugou\.com$/i.test(url.hostname))
            url.protocol = 'https:';
        return isPublicHttpsUrl(url) ? url : undefined;
    }
    catch {
        return undefined;
    }
}
function isPublicHttpsUrl(url) {
    let host = url.hostname.toLowerCase();
    while (host.endsWith("."))
        host = host.slice(0, -1);
    const ipv4 = host.split(".");
    const isIpv4 = ipv4.length === 4 && ipv4.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
    return url.protocol === 'https:' && host.includes('.') && host !== 'localhost' &&
        !host.endsWith('.localhost') && !host.endsWith('.local') && !host.endsWith('.internal') &&
        !isIpv4 && !host.includes(':');
}
function cleanText(value) {
    return value.replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'").replace(/&nbsp;/gi, ' ').replace(/<[^>]*>/g, '').trim();
}
function positiveNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}
function stringValue(value) {
    return typeof value === 'string' || typeof value === 'number' ? String(value).trim() || undefined : undefined;
}
function isRecord(value) { return typeof value === 'object' && value !== null; }
function browserUA() {
    return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
}
async function inspectFlac(url, expectedDuration) {
    const response = await fetch(url, {
        headers: {
            Range: 'bytes=0-41', accept: 'audio/*,application/octet-stream,*/*',
            'user-agent': browserUA(), referer: 'https://www.kugou.com/', origin: 'https://www.kugou.com',
        },
        redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const finalUrl = new URL(response.url || url);
    if ((!response.ok && response.status !== 206) || !safeKugouUrl(finalUrl.toString())) {
        await response.body?.cancel();
        return null;
    }
    const bytes = await readLeadingBytes(response, 42);
    const info = parseFlacInfo(bytes);
    if (!info)
        return null;
    if (expectedDuration && Math.abs(info.duration - expectedDuration) > Math.max(5, expectedDuration * 0.03))
        return null;
    const match = response.headers.get('content-range')?.match(/\/(\d+)$/);
    const size = match ? Number(match[1]) : positiveNumber(response.headers.get('content-length'));
    return {
        url: finalUrl.toString(),
        sampleRate: info.sampleRate,
        bitDepth: info.bitDepth,
        bitrate: size ? Math.round(size * 8 / info.duration / 1000) : undefined,
    };
}
