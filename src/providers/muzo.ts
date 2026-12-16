import type { Config } from '../config.js';
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';
import { probeFlac } from '../flac.js';
import { attachFlacInfo } from '../quality.js';
import { UpstreamError } from './http.js';

type RecordValue = Record<string, unknown>;

export class MuzoProvider implements QobuzProvider {
  constructor(private readonly config: Config) {}

  async search(query: string, _quality: Quality, _atmos: string): Promise<QobuzTrack[]> {
    const body = await this.request('/api/v1/ytm/search', { q: query, filter: 'songs', limit: '20' });
    const items = isRecord(body) && Array.isArray(body.items) ? body.items : [];
    return items.filter(isRecord).map(toTrack).filter((track): track is QobuzTrack => track !== null);
  }

  async getStream(trackId: string, quality: Quality, _atmos: string): Promise<QobuzStream | null> {
    if (!/^[A-Za-z0-9_-]{11}$/.test(trackId)) return null;
    if (quality === 'LOSSLESS') {
      const body = await this.request('/api/v1/stream/lossless', { id: trackId });
      if (!isRecord(body) || body.available === false) return null;
      const url = streamUrl(body);
      if (!url) return null;
      const headers = this.upstreamHeaders();
      const stream: QobuzStream = {
        url,
        format: 'flac',
        codec: 'flac',
        container: 'flac',
        quality: 'LOSSLESS',
        manifest: 'none',
        encrypted: false,
        ...(headers ? { headers } : {}),
      };
      return attachFlacInfo(stream, (await probeFlac(url, headers)) ?? undefined);
    }
    const body = await this.request('/api/v1/stream/aac', { id: trackId });
    if (!isRecord(body)) return null;
    const url = streamUrl(body);
    if (!url) return null;
    const headers = this.upstreamHeaders();
    return {
      url,
      format: 'm4a',
      codec: 'aac',
      container: 'm4a',
      quality,
      manifest: 'none',
      encrypted: false,
      bitrate: 320000,
      ...(headers ? { headers } : {}),
    };
  }

  private baseUrl(): string {
    return (this.config.muzoBaseUrl ?? 'https://data.kouzu.in').replace(/\/$/, '');
  }

  private upstreamHeaders(): Record<string, string> | undefined {
    const key = this.config.muzoApiKey?.trim();
    return key ? { Authorization: `Bearer ${key}` } : undefined;
  }

  private async request(path: string, params: Record<string, string>): Promise<unknown> {
    const apiKey = this.config.muzoApiKey?.trim();
    if (!apiKey) throw new UpstreamError(502, 'Muzo API key is not configured');
    const url = new URL(path, `${this.baseUrl()}/`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.config.upstreamRetries; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), Math.max(this.config.requestTimeoutMs, 10000));
      try {
        const response = await fetch(url, {
          headers: { accept: 'application/json', 'x-api-key': apiKey, authorization: `Bearer ${apiKey}` },
          signal: controller.signal,
        });
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          throw new UpstreamError(502, 'Muzo returned invalid JSON', true);
        }
        if (!response.ok) {
          const message = isRecord(body) && typeof body.message === 'string'
            ? body.message
            : isRecord(body) && typeof body.error === 'string'
              ? body.error
              : 'Muzo request failed';
          const final = response.status === 400 || response.status === 401 || response.status === 403;
          const error = new UpstreamError(response.status === 404 ? 404 : 502, message, final);
          if (final || !retryable(response.status) || attempt >= this.config.upstreamRetries) throw error;
          lastError = error;
        } else return body;
      } catch (error) {
        if (error instanceof UpstreamError) {
          if (error.status !== 502 || error.final || attempt >= this.config.upstreamRetries) throw error;
        }
        lastError = error;
      } finally {
        clearTimeout(timeout);
      }
      await delay(200 * 2 ** attempt);
    }
    throw lastError instanceof UpstreamError ? lastError : new UpstreamError(502, 'Muzo request failed');
  }
}

function toTrack(raw: RecordValue): QobuzTrack | null {
  const type = typeof raw.type === 'string' ? raw.type.toLowerCase() : undefined;
  if (type && type !== 'song' && type !== 'video' && type !== 'track') return null;
  const id = raw.videoId ?? raw.id;
  const title = raw.title;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(id) || typeof title !== 'string' || !title.trim()) return null;
  const artist = artistName(raw.artists) ?? (typeof raw.artist === 'string' ? raw.artist : undefined);
  const album = typeof raw.album === 'string'
    ? raw.album
    : isRecord(raw.album) && typeof raw.album.title === 'string'
      ? raw.album.title
      : undefined;
  return {
    upstreamId: id,
    title: title.trim(),
    artist,
    album,
    duration: durationSeconds(raw),
    artworkURL: thumbnailUrl(raw.thumbnails),
    format: 'flac',
    audioQuality: 'LOSSLESS',
  };
}

function artistName(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return undefined;
  const names = value.flatMap((item) => {
    if (typeof item === 'string') return [item];
    if (isRecord(item) && typeof item.name === 'string') return [item.name];
    return [];
  });
  return names.length ? names.join(', ') : undefined;
}

function durationSeconds(raw: RecordValue): number | undefined {
  const direct = raw.durationSeconds ?? raw.duration_seconds;
  if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) return Math.round(direct);
  const value = raw.duration;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value);
  if (typeof value === 'string' && /^\d+(?::\d{1,2}){1,2}$/.test(value.trim())) {
    const parts = value.trim().split(':').map(Number);
    return parts.reduce((total, part) => total * 60 + part, 0);
  }
  return undefined;
}

function thumbnailUrl(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  let best: { url: string; width: number } | undefined;
  for (const item of value) {
    if (!isRecord(item) || typeof item.url !== 'string' || !/^https?:\/\//i.test(item.url)) continue;
    const width = typeof item.width === 'number' && Number.isFinite(item.width) ? item.width : 0;
    if (!best || width >= best.width) best = { url: item.url, width };
  }
  return best?.url;
}

function streamUrl(body: RecordValue): string | undefined {
  const direct = typeof body.url === 'string' ? body.url : undefined;
  const fromList = Array.isArray(body.urls) ? body.urls.find((value): value is string => typeof value === 'string') : undefined;
  const candidate = direct ?? fromList;
  return candidate && /^https:\/\//i.test(candidate) ? candidate : undefined;
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null;
}

function retryable(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
