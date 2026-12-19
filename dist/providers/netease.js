import { UpstreamError } from './http.js';
/** Official NetEase catalog search with Meting-compatible stream URL resolution. */
export class NeteaseProvider {
    config;
    constructor(config) {
        this.config = config;
    }
    async search(query, _quality, _atmos) {
        // Use NetEase's own search API. The Meting-compatible endpoint is retained
        // only for stream URL resolution; its search adapter has inconsistent catalog coverage.
        const body = await this.searchOfficial(query);
        const result = isRecord(body) && isRecord(body.result) ? body.result : undefined;
        if (!result || !Array.isArray(result.songs))
            throw new UpstreamError(502, 'NetEase official search returned an invalid response');
        const seen = new Set();
        return result.songs.filter(isRecord).flatMap((row) => {
            const id = songId(row);
            const title = stringValue(row.name);
            if (!id || !title || seen.has(id))
                return [];
            seen.add(id);
            const artist = artistName(row.artists);
            const album = albumName(row.album);
            const albumRecord = isRecord(row.album) ? row.album : undefined;
            const artworkURL = stringValue(albumRecord?.picUrl) ?? stringValue(row.picUrl);
            const rawDuration = Number(row.dt);
            const duration = Number.isFinite(rawDuration) && rawDuration > 0
                ? Math.round(rawDuration / 1000)
                : undefined;
            return [{
                    upstreamId: id,
                    title,
                    artist,
                    album,
                    duration,
                    artworkURL: artworkURL && /^https:\/\//i.test(artworkURL) ? artworkURL : this.coverUrl(id),
                }];
        });
    }
    async searchOfficial(query) {
        const url = new URL('https://music.163.com/api/search/get');
        const body = new URLSearchParams({ s: query, type: '1', limit: '20', offset: '0' });
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    accept: 'application/json, text/plain, */*',
                    'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
                    'user-agent': 'Mozilla/5.0 EchoMusic Lossless Addon',
                    referer: 'https://music.163.com/',
                },
                body: body.toString(),
                signal: controller.signal,
            });
            if (!response.ok)
                throw new UpstreamError(response.status >= 500 ? 502 : response.status, `NetEase official search returned HTTP ${response.status}`);
            try {
                return await response.json();
            }
            catch {
                throw new UpstreamError(502, 'NetEase official search returned invalid JSON');
            }
        }
        catch (error) {
            if (error instanceof UpstreamError)
                throw error;
            if (error instanceof Error && error.name === 'AbortError')
                throw new UpstreamError(504, 'NetEase official search timed out');
            throw new UpstreamError(502, 'NetEase official search request failed');
        }
        finally {
            clearTimeout(timeout);
        }
    }
    async diagnoseStream(trackId, quality) {
        if (!/^\d+$/.test(trackId))
            return { stage: 'track_id', error: 'invalid_numeric_track_id' };
        const br = quality === 'LOSSLESS' ? '2000' : quality === 'HIGH' ? '320' : '128';
        const apiUrl = this.baseUrl();
        for (const [key, value] of Object.entries({ server: 'netease', type: 'url', id: trackId, br }))
            apiUrl.searchParams.set(key, value);
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
        try {
            const apiResponse = await fetch(apiUrl, {
                headers: { accept: 'application/json, text/plain, audio/*, */*', 'user-agent': 'Mozilla/5.0 EchoMusic Lossless Addon' },
                redirect: 'manual',
                signal: controller.signal,
            });
            const location = apiResponse.headers.get('location');
            let audioUrl;
            if (apiResponse.status >= 300 && apiResponse.status < 400 && location) {
                audioUrl = new URL(location, apiUrl);
            }
            else if (apiResponse.ok && /json|text\//i.test(apiResponse.headers.get('content-type') ?? '')) {
                const text = (await apiResponse.text()).trim();
                let body;
                try {
                    body = JSON.parse(text);
                }
                catch {
                    body = undefined;
                }
                const candidate = isRecord(body) ? stringValue(body.url) : /^https:\/\//i.test(text) ? text : undefined;
                if (candidate)
                    audioUrl = new URL(candidate);
                else
                    return { stage: 'api_resolution', apiStatus: apiResponse.status, apiContentType: apiResponse.headers.get('content-type'), error: 'api_response_has_no_audio_url' };
            }
            else if (apiResponse.ok) {
                const reader = apiResponse.body?.getReader();
                let bytes = new Uint8Array();
                if (reader) {
                    try {
                        const part = await reader.read();
                        if (part.value)
                            bytes = part.value.slice(0, 4);
                    }
                    finally {
                        await reader.cancel().catch(() => undefined);
                    }
                }
                return {
                    stage: 'api_direct_audio',
                    apiStatus: apiResponse.status,
                    contentType: apiResponse.headers.get('content-type'),
                    contentLength: apiResponse.headers.get('content-length'),
                    contentRange: apiResponse.headers.get('content-range'),
                    bytesHex: Array.from(bytes, value => value.toString(16).padStart(2, '0')).join(' '),
                };
            }
            else {
                return { stage: 'api_resolution', apiStatus: apiResponse.status, apiContentType: apiResponse.headers.get('content-type'), error: 'api_http_error' };
            }
            if (!audioUrl || audioUrl.protocol !== 'https:')
                return { stage: 'api_resolution', error: 'api_returned_invalid_audio_url' };
            const probe = await fetch(audioUrl, {
                headers: { Range: 'bytes=0-3', accept: 'audio/*, application/octet-stream;q=0.9, */*;q=0.1' },
                redirect: 'follow',
                signal: controller.signal,
            });
            const reader = probe.body?.getReader();
            let bytes = new Uint8Array();
            if (reader) {
                try {
                    const part = await reader.read();
                    if (part.value)
                        bytes = part.value.slice(0, 4);
                }
                finally {
                    await reader.cancel().catch(() => undefined);
                }
            }
            return {
                stage: 'audio_probe',
                apiStatus: apiResponse.status,
                audioHost: audioUrl.hostname,
                httpStatus: probe.status,
                contentType: probe.headers.get('content-type'),
                contentLength: probe.headers.get('content-length'),
                contentRange: probe.headers.get('content-range'),
                acceptRanges: probe.headers.get('accept-ranges'),
                bytesHex: Array.from(bytes, value => value.toString(16).padStart(2, '0')).join(' '),
                signature: bytes.length >= 4 && bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43 ? 'flac'
                    : bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33 ? 'mp3-id3'
                        : bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 ? 'mp3-frame'
                            : 'unknown',
            };
        }
        catch (error) {
            return { stage: 'api_resolution', error: error instanceof Error ? error.message : String(error) };
        }
        finally {
            clearTimeout(timeout);
        }
    }
    async getStream(trackId, quality, _atmos) {
        if (!/^\d+$/.test(trackId))
            return null;
        const br = quality === 'LOSSLESS' ? '2000' : quality === 'HIGH' ? '320' : '128';
        const response = await this.request({ type: 'url', id: trackId, br }, true);
        const audioUrl = isRecord(response) ? stringValue(response.url) : undefined;
        if (!audioUrl)
            return null;
        const detected = await this.inspectAudio(audioUrl);
        if (!detected)
            return null;
        // Never label a lossy fallback as lossless.
        if (quality === 'LOSSLESS' && detected.codec !== 'flac')
            return null;
        return {
            url: audioUrl,
            format: detected.codec,
            codec: detected.codec,
            container: detected.codec,
            manifest: 'none',
            encrypted: false,
            quality: detected.codec === 'flac' ? 'LOSSLESS' : quality,
        };
    }
    coverUrl(trackId) {
        const url = this.baseUrl();
        for (const [key, value] of Object.entries({ server: "netease", type: "pic", id: trackId, cover: "500" }))
            url.searchParams.set(key, value);
        return url.toString();
    }
    baseUrl() {
        return new URL(this.config.neteaseBaseUrl ?? 'https://api.qijieya.cn/meting/');
    }
    async request(params, allowRedirect = false) {
        const url = this.baseUrl();
        for (const [key, value] of Object.entries({ server: 'netease', ...params }))
            url.searchParams.set(key, value);
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
        try {
            const response = await fetch(url, {
                headers: { accept: 'application/json, text/plain, */*', 'user-agent': 'Mozilla/5.0 EchoMusic Lossless Addon' },
                redirect: allowRedirect ? 'manual' : 'follow',
                signal: controller.signal,
            });
            if (allowRedirect && response.status >= 300 && response.status < 400) {
                const location = response.headers.get('location');
                if (!location)
                    throw new UpstreamError(502, 'NetEase returned a redirect without a Location header');
                return { url: new URL(location, url).toString() };
            }
            if (!response.ok)
                throw new UpstreamError(response.status >= 500 ? 502 : response.status, `NetEase API returned HTTP ${response.status}`);
            if (allowRedirect) {
                const text = (await response.text()).trim();
                if (/^https:\/\//i.test(text))
                    return { url: text };
                try {
                    const body = JSON.parse(text);
                    if (isRecord(body) && typeof body.url === 'string')
                        return { url: body.url };
                }
                catch { /* The response may be a non-JSON API error. */ }
                return {};
            }
            try {
                return await response.json();
            }
            catch {
                throw new UpstreamError(502, 'NetEase API returned invalid JSON');
            }
        }
        catch (error) {
            if (error instanceof UpstreamError)
                throw error;
            if (error instanceof Error && error.name === 'AbortError')
                throw new UpstreamError(504, 'NetEase API request timed out');
            throw new UpstreamError(502, 'NetEase API request failed');
        }
        finally {
            clearTimeout(timeout);
        }
    }
    async inspectAudio(url) {
        let parsed;
        try {
            parsed = new URL(url);
        }
        catch {
            return null;
        }
        if (parsed.protocol !== 'https:')
            return null;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
        try {
            const response = await fetch(parsed, {
                headers: { Range: 'bytes=0-15', accept: 'audio/*, application/octet-stream;q=0.9, */*;q=0.1' },
                redirect: 'follow',
                signal: controller.signal,
            });
            if (!response.ok && response.status !== 206)
                return null;
            const reader = response.body?.getReader();
            if (!reader)
                return null;
            const chunks = [];
            let length = 0;
            try {
                while (length < 4) {
                    const part = await reader.read();
                    if (part.done)
                        break;
                    chunks.push(part.value);
                    length += part.value.length;
                }
            }
            finally {
                await reader.cancel().catch(() => undefined);
            }
            const bytes = new Uint8Array(Math.min(length, 4));
            let offset = 0;
            for (const chunk of chunks) {
                const count = Math.min(chunk.length, bytes.length - offset);
                bytes.set(chunk.subarray(0, count), offset);
                offset += count;
                if (offset >= bytes.length)
                    break;
            }
            if (bytes.length >= 4 && bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43)
                return { codec: 'flac' };
            if (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33)
                return { codec: 'mp3' };
            if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
                return { codec: 'mp3' };
            return null;
        }
        catch {
            return null;
        }
        finally {
            clearTimeout(timeout);
        }
    }
}
function songId(row) {
    const direct = row.id;
    if ((typeof direct === 'string' || typeof direct === 'number') && /^\d+$/.test(String(direct)))
        return String(direct);
    const playback = stringValue(row.url);
    if (!playback)
        return undefined;
    try {
        const id = new URL(playback).searchParams.get('id');
        return id && /^\d+$/.test(id) ? id : undefined;
    }
    catch {
        return undefined;
    }
}
function artistName(value) {
    if (typeof value === 'string')
        return value;
    if (Array.isArray(value))
        return value.map(item => typeof item === 'string' ? item : isRecord(item) ? stringValue(item.name) : undefined).filter(Boolean).join(', ') || undefined;
    return isRecord(value) ? stringValue(value.name) : undefined;
}
function albumName(value) {
    return typeof value === 'string' ? value : isRecord(value) ? stringValue(value.name) ?? stringValue(value.title) : undefined;
}
function stringValue(value) { return typeof value === 'string' && value.trim() ? value.trim() : undefined; }
function isRecord(value) { return typeof value === 'object' && value !== null; }
