const PREFERRED_HEAD_START_MS = 1500;
export class RacingProvider {
    sources;
    preferred;
    constructor(sources, preferred = []) {
        this.sources = sources;
        this.preferred = preferred;
    }
    async search(query, quality, atmos) {
        if (this.preferred.length === 0)
            return this.raceSearch(query, quality, atmos);
        return new Promise((resolve, reject) => {
            let done = false;
            let pending = this.sources.length;
            let lastError;
            let fallbackStarted = false;
            let fallbackTimer;
            const finish = (action) => {
                if (done)
                    return;
                done = true;
                if (fallbackTimer !== undefined)
                    clearTimeout(fallbackTimer);
                action();
            };
            const startFallback = () => {
                if (fallbackStarted || done)
                    return;
                fallbackStarted = true;
                if (pending === 0) {
                    finish(() => resolve([]));
                    return;
                }
                for (const source of this.sources) {
                    source.provider.search(query, quality, atmos).then((tracks) => {
                        pending -= 1;
                        if (done)
                            return;
                        if (tracks.length > 0) {
                            finish(() => resolve(tracks.map((track) => ({
                                ...track,
                                upstreamId: `${source.name}:${track.upstreamId}`,
                            }))));
                        }
                        else if (pending === 0) {
                            finish(() => resolve([]));
                        }
                    }).catch((error) => {
                        lastError = error;
                        pending -= 1;
                        if (pending === 0)
                            finish(() => reject(lastError));
                    });
                }
            };
            const tryPreferred = async () => {
                for (const source of this.preferred) {
                    try {
                        const tracks = await source.provider.search(query, quality, atmos);
                        if (tracks.length > 0) {
                            finish(() => resolve(tracks.map((track) => ({
                                ...track,
                                upstreamId: `${source.name}:${track.upstreamId}`,
                            }))));
                            return;
                        }
                    }
                    catch (error) {
                        lastError = error;
                    }
                }
                if (!done) {
                    if (fallbackTimer !== undefined)
                        clearTimeout(fallbackTimer);
                    startFallback();
                }
            };
            fallbackTimer = setTimeout(startFallback, PREFERRED_HEAD_START_MS);
            void tryPreferred();
        });
    }
    raceSearch(query, quality, atmos) {
        return new Promise((resolve, reject) => {
            let pending = this.sources.length;
            let lastError;
            for (const source of this.sources) {
                source.provider.search(query, quality, atmos).then(tracks => {
                    if (tracks.length > 0) {
                        resolve(tracks.map(track => ({ ...track, upstreamId: `${source.name}:${track.upstreamId}` })));
                        return;
                    }
                    pending -= 1;
                    if (pending === 0)
                        resolve([]);
                }).catch(error => {
                    lastError = error;
                    pending -= 1;
                    if (pending === 0)
                        reject(lastError);
                });
            }
        });
    }
    async getStream(trackId, quality, atmos) {
        const separator = trackId.indexOf(':');
        if (separator <= 0)
            return null;
        const sourceName = trackId.slice(0, separator);
        const upstreamId = trackId.slice(separator + 1);
        const source = this.preferred.find(candidate => candidate.name === sourceName) ??
            this.sources.find(candidate => candidate.name === sourceName);
        return source ? source.provider.getStream(upstreamId, quality, atmos) : null;
    }
}
export function createRacingProvider(qobuzdl, lastbabe, monochrome, deezer, eljohnzc, instable, netease, kuwo, kugou) {
    const sources = [
        { name: 'lastbabe', provider: lastbabe },
        { name: 'qobuzdl', provider: qobuzdl },
    ];
    const preferred = [];
    if (deezer)
        sources.unshift({ name: 'deezer', provider: deezer });
    if (monochrome)
        sources.unshift({ name: 'monochrome', provider: monochrome });
    if (eljohnzc)
        sources.unshift({ name: 'eljohnzc', provider: eljohnzc });
    if (instable)
        preferred.push({ name: 'instable', provider: instable });
    if (netease)
        sources.unshift({ name: 'netease', provider: netease });
    if (kuwo)
        sources.unshift({ name: 'kuwo', provider: kuwo });
    if (kugou)
        sources.unshift({ name: 'kugou', provider: kugou });
    return new RacingProvider(sources, preferred);
}
