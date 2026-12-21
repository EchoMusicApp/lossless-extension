import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';

interface Source { name: string; provider: QobuzProvider }

const PREFERRED_HEAD_START_MS = 1500;

export class RacingProvider implements QobuzProvider {
  constructor(
    private readonly sources: Source[],
    private readonly preferred: Source[] = [],
  ) {}

  async search(query: string, quality: Quality, atmos: string): Promise<QobuzTrack[]> {
    if (this.preferred.length === 0) return this.raceSearch(query, quality, atmos);
    return new Promise((resolve, reject) => {
      let done = false;
      let pending = this.sources.length;
      let lastError: unknown;
      let fallbackStarted = false;
      let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

      const finish = (action: () => void): void => {
        if (done) return;
        done = true;
        if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
        action();
      };

      const startFallback = (): void => {
        if (fallbackStarted || done) return;
        fallbackStarted = true;
        if (pending === 0) {
          finish(() => resolve([]));
          return;
        }
        for (const source of this.sources) {
          source.provider.search(query, quality, atmos).then((tracks) => {
            pending -= 1;
            if (done) return;
            if (tracks.length > 0) {
              finish(() =>
                resolve(
                  tracks.map((track) => ({
                    ...track,
                    upstreamId: `${source.name}:${track.upstreamId}`,
                  })),
                ),
              );
            } else if (pending === 0) {
              finish(() => resolve([]));
            }
          }).catch((error) => {
            lastError = error;
            pending -= 1;
            if (pending === 0) finish(() => reject(lastError));
          });
        }
      };

      const tryPreferred = async (): Promise<void> => {
        for (const source of this.preferred) {
          try {
            const tracks = await source.provider.search(query, quality, atmos);
            if (tracks.length > 0) {
              finish(() =>
                resolve(
                  tracks.map((track) => ({
                    ...track,
                    upstreamId: `${source.name}:${track.upstreamId}`,
                  })),
                ),
              );
              return;
            }
          } catch (error) {
            lastError = error;
          }
        }
        if (!done) {
          if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
          startFallback();
        }
      };

      fallbackTimer = setTimeout(startFallback, PREFERRED_HEAD_START_MS);
      void tryPreferred();
    });
  }

  private raceSearch(query: string, quality: Quality, atmos: string): Promise<QobuzTrack[]> {
    return new Promise((resolve, reject) => {
      let pending = this.sources.length;
      let lastError: unknown;
      for (const source of this.sources) {
        source.provider.search(query, quality, atmos).then(tracks => {
          if (tracks.length > 0) {
            resolve(tracks.map(track => ({ ...track, upstreamId: `${source.name}:${track.upstreamId}` })));
            return;
          }
          pending -= 1;
          if (pending === 0) resolve([]);
        }).catch(error => {
          lastError = error;
          pending -= 1;
          if (pending === 0) reject(lastError);
        });
      }
    });
  }

  async getStream(trackId: string, quality: Quality, atmos: string): Promise<QobuzStream | null> {
    const separator = trackId.indexOf(':');
    if (separator <= 0) return null;
    const sourceName = trackId.slice(0, separator);
    const upstreamId = trackId.slice(separator + 1);
    const source =
      this.preferred.find(candidate => candidate.name === sourceName) ??
      this.sources.find(candidate => candidate.name === sourceName);
    return source ? source.provider.getStream(upstreamId, quality, atmos) : null;
  }
}

export function createRacingProvider(
  qobuzdl: QobuzProvider,
  lastbabe: QobuzProvider,
  monochrome?: QobuzProvider,
  deezer?: QobuzProvider,
  eljohnzc?: QobuzProvider,
  instable?: QobuzProvider,
  netease?: QobuzProvider,
  kuwo?: QobuzProvider,
  kugou?: QobuzProvider,
): QobuzProvider {
  const sources: Source[] = [
    { name: 'lastbabe', provider: lastbabe },
    { name: 'qobuzdl', provider: qobuzdl },
  ];
  const preferred: Source[] = [];
  if (deezer) sources.unshift({ name: 'deezer', provider: deezer });
  if (monochrome) sources.unshift({ name: 'monochrome', provider: monochrome });
  if (eljohnzc) sources.unshift({ name: 'eljohnzc', provider: eljohnzc });
  if (instable) preferred.push({ name: 'instable', provider: instable });
  if (netease) sources.unshift({ name: 'netease', provider: netease });
  if (kuwo) sources.unshift({ name: 'kuwo', provider: kuwo });
  if (kugou) sources.unshift({ name: 'kugou', provider: kugou });
  return new RacingProvider(sources, preferred);
}
