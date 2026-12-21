const SEARCH_URL = 'https://search.kuwo.cn/r.s';
const RESOLVERS = [
    { name: 'kxwa', base: 'https://yy.kxwa.top/lx/api/', kind: 'kxwa' },
    { name: 'haitangw', base: 'https://musicapi.haitangw.net/music/kw.php', kind: 'json' },
    { name: 'nxinxz', base: 'https://music.nxinxz.com/kw.php', kind: 'json' },
];
const TIMEOUT_MS = 8500;
const FLAC = [0x66, 0x4c, 0x61, 0x43];
export class KuwoProvider {
    async search(query, _quality, _atmos) {
        const url = new URL(SEARCH_URL);
        for (const [key, value] of Object.entries({
            client: 'kt', all: query, uid: '0', ver: 'kwplayer_ar_9.2.2.1', vipver: '1',
            show_copyright_off: '1', new_format: '1', ft: 'music', rformat: 'json',
            encoding: 'utf8', pn: '0', rn: '30',
        }))
            url.searchParams.set(key, value);
        const response = await fetch(url, {
            headers: { accept: 'application/json,text/plain,*/*', 'user-agent': browserUA() },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok)
            throw new Error('KUWO_SEARCH_HTTP_' + response.status);
        const parsed = parseKuwo(await response.text());
        if (!parsed || !Array.isArray(parsed.abslist))
            throw new Error('KUWO_SEARCH_INVALID_RESPONSE');
        const seen = new Set();
        return parsed.abslist.flatMap((row) => {
            if (!isRecord(row))
                return [];
            const rawDcId = stringValue(row.DC_TARGETID);
            const dcId = rawDcId && rawDcId !== '0' ? rawDcId : undefined;
            const musicRid = stringValue(row.MUSICRID)?.replace(/^MUSIC_/i, '');
            // The LX resolver expects DC_TARGETID (songmid), while the JSON mirrors
            // expect the numeric MUSICRID. Preserve both instead of reusing one ID.
            const resolverId = dcId ?? musicRid;
            const title = stringValue(row.SONGNAME) ?? stringValue(row.NAME);
            const formats = stringValue(row.FORMATS) ?? '';
            const minfo = stringValue(row.MINFO) ?? '';
            if (!resolverId || !/^\w[\w-]{0,127}$/.test(resolverId) ||
                (musicRid !== undefined && !/^\w[\w-]{0,127}$/.test(musicRid)) ||
                !title || seen.has(resolverId))
                return [];
            if (!/\b(?:AL|HIR|EX)?FLAC\b/i.test(formats) && !/format:flac/i.test(minfo))
                return [];
            seen.add(resolverId);
            const duration = positiveNumber(row.DURATION);
            const artwork = kuwoArtwork(row.web_albumpic_short) ?? kuwoArtwork(row.hts_MVPIC) ?? kuwoArtwork(row.albumpic) ?? kuwoArtwork(row.pic);
            return [{
                    upstreamId: 'kuwo:' + (dcId ?? '') + ':' + (musicRid ?? '') + ':' + (duration ?? ''),
                    title: cleanKuwoTitle(title), artist: cleanKuwoArtist(stringValue(row.ARTIST) ?? 'Kuwo'),
                    album: cleanKuwoTitle(stringValue(row.ALBUM) ?? ''), duration, artworkURL: artwork,
                    format: 'FLAC', audioQuality: 'LOSSLESS',
                }];
        });
    }
    async getStream(trackId, _quality, _atmos) {
        if (!trackId.startsWith('kuwo:'))
            return null;
        const parts = trackId.slice(5).split(':');
        // New IDs carry both Kuwo identifiers. Continue accepting IDs issued by
        // earlier Worker versions (kuwo:<id>[:<duration>]).
        const legacy = parts.length <= 2;
        const dcId = legacy ? parts[0] : (parts[0] || parts[1]);
        const musicRid = legacy ? parts[0] : (parts[1] || parts[0]);
        const expectedDuration = positiveNumber(legacy ? parts[1] : parts[2]);
        if (!dcId || !/^\w[\w-]{0,127}$/.test(dcId) ||
            !musicRid || !/^\w[\w-]{0,127}$/.test(musicRid))
            return null;
        // Race independent resolvers. A slow or dead mirror must not block the others.
        const attempts = RESOLVERS.map(async (resolver) => {
            const endpoint = new URL(resolver.base);
            if (resolver.kind === 'kxwa') {
                endpoint.searchParams.set('source', 'kw');
                endpoint.searchParams.set('songmid', dcId);
                endpoint.searchParams.set('quality', 'flac');
            }
            else {
                endpoint.searchParams.set('id', musicRid);
                endpoint.searchParams.set('level', 'lossless');
                endpoint.searchParams.set('type', 'json');
            }
            const response = await fetch(endpoint, {
                headers: { accept: 'application/json,text/plain,*/*', 'user-agent': resolver.kind === 'kxwa' ? 'lx-music' : browserUA() },
                redirect: 'follow',
                signal: AbortSignal.timeout(6000),
            });
            if (!response.ok)
                throw new Error(resolver.name + '_HTTP_' + response.status);
            const body = await response.json().catch(() => null);
            const doc = isRecord(body) && isRecord(body.data) ? body.data : body;
            if (!isRecord(doc) || (doc.code !== undefined && Number(doc.code) !== 200))
                throw new Error(resolver.name + '_NO_STREAM');
            const audio = safeAudioUrl(doc.url, isKuwoAudioHost);
            if (!audio || /\.(mp3|m4a|aac|ogg|opus|kwm)(?:$|\?)/i.test(audio.pathname + audio.search))
                throw new Error(resolver.name + '_NOT_FLAC');
            const inspected = await inspectFlac(audio, expectedDuration);
            if (!inspected)
                throw new Error(resolver.name + '_INVALID_FLAC');
            return inspected;
        });
        try {
            const inspected = await Promise.any(attempts);
            return {
                url: inspected.url, format: 'flac', codec: 'flac', container: 'flac',
                quality: 'LOSSLESS', manifest: 'none', encrypted: false,
                sampleRate: inspected.sampleRate, bitDepth: inspected.bitDepth, bitrate: inspected.bitrate,
            };
        }
        catch {
            return null;
        }
    }
}
function parseKuwo(raw) {
    let text = raw.trim().replace(/^\s*\w+\s*\(/, '').replace(/\);?\s*$/, '');
    try {
        return JSON.parse(text);
    }
    catch { /* Kuwo may emit non-standard JSON. */ }
    text = text.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')
        .replace(/'((?:\\.|[^'\\])*)'/g, (_m, value) => JSON.stringify(value.replace(/\\'/g, "'")));
    try {
        return JSON.parse(text);
    }
    catch {
        return null;
    }
}
function decodeHtml(value) {
    let text = value.replace(/\\u([0-9a-f]{4})/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
    for (let i = 0; i < 3; i++) {
        const decoded = text
            .replace(/&nbsp;/gi, ' ').replace(/&quot;/gi, '"').replace(/&apos;|&#39;/gi, "'")
            .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&amp;/gi, '&')
            .replace(/&#(\d+);/g, (_m, n) => { const cp = Number(n); return cp >= 32 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ' '; })
            .replace(/&#x([0-9a-f]+);/gi, (_m, h) => { const cp = parseInt(h, 16); return cp >= 32 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ' '; });
        if (decoded === text)
            break;
        text = decoded;
    }
    return text.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}
function cleanKuwoTitle(value) { return decodeHtml(value); }
function cleanKuwoArtist(value) {
    // Kuwo uses ampersands as a multi-artist separator. Decode entities first,
    // then normalize the separator so Echo does not display raw "&" chains.
    return decodeHtml(value)
        // Kuwo can emit runs such as backslash-slash combinations between artists; keep a lone slash (AC/DC).
        .replace(/\s*[\\/]*\\[\\/]*\s*&?\s*/g, ', ')
        .replace(/\s*\/{2,}\s*&?\s*/g, ', ')
        .replace(/\s*&\s*/g, ', ')
        .replace(/\s*,\s*/g, ', ')
        .replace(/(?:,\s*){2,}/g, ', ')
        .replace(/^,\s*|,\s*$/g, '')
        .replace(/\s+/g, ' ').trim();
}
function positiveNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}
function stringValue(value) {
    return typeof value === 'string' || typeof value === 'number' ? String(value).trim() || undefined : undefined;
}
function isRecord(value) { return typeof value === 'object' && value !== null; }
function kuwoArtwork(value) {
    const raw = stringValue(value);
    if (!raw || raw.startsWith('../'))
        return undefined;
    const normalized = raw.startsWith('//') ? 'https:' + raw : raw.startsWith('http') ? raw :
        'https://img2.kuwo.cn/star/albumcover/' + raw.replace(/^\/+/, '').replace(/^120\//, '300/');
    try {
        const parsed = new URL(normalized);
        return parsed.protocol === 'https:' && /(^|\.)kuwo\.(?:cn|com)$/i.test(parsed.hostname) ? parsed.toString() : undefined;
    }
    catch {
        return undefined;
    }
}
function safeAudioUrl(value, hostCheck) {
    if (typeof value !== 'string')
        return undefined;
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && (hostCheck(url.hostname) || (url.hostname === 'yy.kxwa.top' && url.pathname.toLowerCase() === '/kwplay.php')) ? url : undefined;
    }
    catch {
        return undefined;
    }
}
function isKuwoAudioHost(host) {
    const h = host.toLowerCase();
    return h === 'kuwo.cn' || h.endsWith('.kuwo.cn') || h === 'kuwo.com' || h.endsWith('.kuwo.com');
}
function browserUA() {
    return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
}
async function inspectFlac(url, expectedDuration) {
    const response = await fetch(url, {
        headers: { Range: 'bytes=0-41', accept: 'audio/*,application/octet-stream,*/*' },
        redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const finalUrl = new URL(response.url || url);
    if ((!response.ok && response.status !== 206) || !isKuwoAudioHost(finalUrl.hostname)) {
        await response.body?.cancel();
        return null;
    }
    const reader = response.body?.getReader();
    if (!reader)
        return null;
    const bytes = [];
    try {
        while (bytes.length < 42) {
            const part = await reader.read();
            if (part.done)
                break;
            for (const b of part.value) {
                bytes.push(b);
                if (bytes.length === 42)
                    break;
            }
        }
    }
    finally {
        await reader.cancel().catch(() => undefined);
    }
    if (bytes.length < 42 || !FLAC.every((b, i) => bytes[i] === b))
        return null;
    const packed = (BigInt(bytes[18]) << 56n) | (BigInt(bytes[19]) << 48n) |
        (BigInt(bytes[20]) << 40n) | (BigInt(bytes[21]) << 32n) |
        (BigInt(bytes[22]) << 24n) | (BigInt(bytes[23]) << 16n) |
        (BigInt(bytes[24]) << 8n) | BigInt(bytes[25]);
    const sampleRate = Number((packed >> 44n) & 0xfffffn);
    const bitDepth = Number(((packed >> 36n) & 31n) + 1n);
    const totalSamples = Number(packed & 0xfffffffffn);
    if (!sampleRate || !totalSamples || ![16, 20, 24, 32].includes(bitDepth))
        return null;
    const duration = totalSamples / sampleRate;
    if (expectedDuration && Math.abs(duration - expectedDuration) > Math.max(5, expectedDuration * 0.03))
        return null;
    const totalBytes = parseTotalBytes(response.headers.get('content-range')) ?? positiveNumber(response.headers.get('content-length'));
    return { url: finalUrl.toString(), sampleRate, bitDepth, bitrate: totalBytes ? Math.round(totalBytes * 8 / duration / 1000) : undefined };
}
function parseTotalBytes(value) {
    const match = value?.match(/\/(\d+)$/);
    return match ? positiveNumber(match[1]) : undefined;
}
