import type { Config } from '../config.js';
import type { QobuzProvider } from '../types.js';
import { StubQobuzProvider } from './stub.js';
import { HttpQobuzProvider } from './http.js';
import { QobuzDlProvider } from './qobuzdl.js';
import { LastBabeProvider } from './lastbabe.js';
import { createRacingProvider } from './racing.js';
import { MonochromeProvider } from './monochrome.js';
import { RemoteAddonProvider } from './remote-addon.js';
import { InstableProvider } from './instable.js';
import { DeezerProvider } from './deezer.js';
import { NeteaseProvider } from './netease.js';
import { KuwoProvider } from './kuwo.js';
import { KugouProvider } from './kugou.js';
import { MuzoProvider } from './muzo.js';
import { CircuitBreakerProvider, DEFAULT_BREAKER, type BreakerOptions } from './breaker.js';

export type IsolatedSource = 'qobuzdl' | 'lastbabe' | 'monochrome' | 'deezer' | 'eljohnzc' | 'instable' | 'netease' | 'kuwo' | 'kugou' | 'muzo';

export function createProvider(config: Config): QobuzProvider {
  if (config.provider === 'qobuzdl') return new QobuzDlProvider(config);
  if (config.provider === 'multi') {
    return createRacingProvider(
      guarded(config, 'qobuzdl', new QobuzDlProvider(config)),
      guarded(config, 'lastbabe', new LastBabeProvider(config)),
      guarded(config, 'monochrome', new MonochromeProvider(config)),
      guarded(config, 'deezer', new DeezerProvider(config)),
      undefined,
      undefined,
      guarded(config, 'netease', new NeteaseProvider(config)),
      guarded(config, 'kuwo', new KuwoProvider()),
      guarded(config, 'kugou', new KugouProvider()),
      config.muzoApiKey ? guarded(config, 'muzo', new MuzoProvider(config)) : undefined,
    );
  }
  if (config.provider === 'http') return new HttpQobuzProvider(config);
  return new StubQobuzProvider();
}

// One breaker per source per app, shared by the default addon and the
// per-source addons, so a dead backend is skipped everywhere at once.
const breakers = new WeakMap<Config, Map<string, CircuitBreakerProvider>>();
// Monochrome is the source that works; only pause it briefly.
const BREAKER_OPTIONS: Record<string, BreakerOptions> = {
  monochrome: { threshold: 3, cooldownMs: 30 * 1000, maxCooldownMs: 2 * 60 * 1000 },
};
function guarded(config: Config, name: string, provider: QobuzProvider): QobuzProvider {
  let forConfig = breakers.get(config);
  if (!forConfig) breakers.set(config, (forConfig = new Map()));
  let breaker = forConfig.get(name);
  if (!breaker) {
    breaker = new CircuitBreakerProvider(name, provider, BREAKER_OPTIONS[name] ?? DEFAULT_BREAKER);
    forConfig.set(name, breaker);
  }
  return breaker;
}

export function createSourceProvider(config: Config, source: IsolatedSource): QobuzProvider {
  return guarded(config, source, createUnguardedSource(config, source));
}

function createUnguardedSource(config: Config, source: IsolatedSource): QobuzProvider {
  if (source === 'qobuzdl') return new QobuzDlProvider({ ...config, apiBaseUrl: config.apiBaseUrl ?? 'https://qobuz-dll.foreyou.workers.dev' });
  if (source === 'monochrome') return new MonochromeProvider(config);
  if (source === 'deezer') return new DeezerProvider(config);
  if (source === 'netease') return new NeteaseProvider(config);
  if (source === 'kuwo') return new KuwoProvider();
  if (source === 'kugou') return new KugouProvider();
  if (source === 'muzo') return new MuzoProvider(config);
  if (source === 'eljohnzc') return new RemoteAddonProvider(config, config.eljohnzcBaseUrl);
  if (source === 'instable') return new InstableProvider(config);
  return new LastBabeProvider(config);
}
