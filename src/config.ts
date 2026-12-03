export interface Config {
  host: string;
  port: number;
  requestTimeoutMs: number;
  upstreamRetries: number;
  cacheTtlMs: number;
  idSecret: string;
  provider: "stub" | "http" | "qobuzdl" | "multi";
  apiBaseUrl?: string;
  searchPath?: string;
  streamPath?: string;
  apiToken?: string;
  lastBabeBaseUrl?: string;
  monochromeBaseUrl?: string;
  deezerBaseUrl?: string;
  eljohnzcBaseUrl?: string;
  instableBaseUrl?: string;
  /** Stream hosts whose audio is relayed through this server and edge-cached. */
  streamProxyHosts: string[];
  /** Concurrent upstream Range requests per relayed song. */
  streamParallel: number;
  /** Upstream requests allowed per relayed response (Workers free plan: 50). */
  streamMaxSubrequests: number;
  /** Helper invocations (service binding SELF) for the bulk of a relayed file; 0 = off. */
  streamHelpers: number;
  /** Public origin used to build relay URLs, e.g. https://addon.example.com. */
  publicBaseUrl?: string;
}

/** Environment variables: `process.env` on Node, the `env` binding on Workers. */
export type Env = Record<string, string | undefined>;

const positiveInt = (env: Env, name: string, fallback: number): number => {
  const value = Number(env[name] ?? fallback);
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(`${name} must be a positive integer`);
  return value;
};

function publicBaseUrl(value?: string): string | undefined {
  if (!value?.trim()) return undefined;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("PUBLIC_BASE_URL must be an absolute URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("PUBLIC_BASE_URL must be an http(s) URL");
  return url.origin;
}

export function loadConfig(env: Env = {}): Config {
  const provider = (env.QOBUZ_PROVIDER ?? "multi").toLowerCase();
  if (
    provider !== "stub" &&
    provider !== "http" &&
    provider !== "qobuzdl" &&
    provider !== "multi"
  )
    throw new Error("QOBUZ_PROVIDER must be stub, http, qobuzdl, or multi");
  const apiBaseUrl =
    env.QOBUZ_API_BASE_URL ??
    env.QOBUZ_UPSTREAM_BASE_URL ??
    "https://qobuz-dll.foreyou.workers.dev";
  if (
    provider === "http" &&
    (!apiBaseUrl || !/^https:\/\//i.test(apiBaseUrl))
  ) {
    throw new Error(
      "QOBUZ_API_BASE_URL must be an HTTPS URL when QOBUZ_PROVIDER=http",
    );
  }
  return {
    host: env.HOST ?? "0.0.0.0",
    port: positiveInt(
      env,
      "PORT",
      Number(env.X_ZOHO_CATALYST_LISTEN_PORT) ||
        Number(env.SERVER_PORT) ||
        3000,
    ),
    requestTimeoutMs: positiveInt(env, "REQUEST_TIMEOUT_MS", 6000),
    upstreamRetries: positiveInt(env, "UPSTREAM_RETRIES", 1),
    cacheTtlMs: positiveInt(env, "CACHE_TTL_SECONDS", 300) * 1000,
    idSecret: env.QOBUZ_ID_SECRET ?? "qobuz-EchoMusic-id-secret-v1",
    provider,
    apiBaseUrl,
    searchPath: env.QOBUZ_SEARCH_PATH,
    streamPath: env.QOBUZ_STREAM_PATH,
    apiToken: env.QOBUZ_API_TOKEN,
    lastBabeBaseUrl:
      env.LASTBABE_BASE_URL ?? "https://lastbabe.velixir.run",
    monochromeBaseUrl:
      env.MONOCHROME_BASE_URL ?? "https://tracks.monochrome.st",
    deezerBaseUrl:
      env.DEEZER_BASE_URL ?? "https://dzr.tabs-vs-spaces.wtf",
    eljohnzcBaseUrl:
      env.ELJOHNZC_BASE_URL ??
      "https://eljohnzc-addon.de.deplexo.com/4433c7caff7fd070309e",
    instableBaseUrl:
      env.INSTABLE_BASE_URL ?? "https://instable.arcod.xyz",
    // tracks.monochrome.st caps each connection (~0.9 Mbps) below the
    // bitrate of hi-res FLAC (~3 Mbps), so playback stalls. The relay
    // downloads it over several connections at once. Set
    // STREAM_PROXY_HOSTS="" (or "none") to send players to the host directly.
    streamProxyHosts: (env.STREAM_PROXY_HOSTS ?? "tracks.monochrome.st")
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
    streamParallel: Math.min(positiveInt(env, "STREAM_PARALLEL", 6), 6),
    streamMaxSubrequests: Math.max(positiveInt(env, "STREAM_MAX_SUBREQUESTS", 45), 2),
    // Each helper is another invocation of this worker with its own six
    // connections; needs the SELF service binding (wrangler.toml). Off by
    // default: measured on tracks.monochrome.st, 2 helpers (12 connections)
    // gave 7.5 Mbps against 7.75 Mbps for 6 direct ones - the host caps the
    // total per client, not only per connection. Try it for other hosts.
    streamHelpers: Math.min(Math.max(Number.parseInt(env.STREAM_HELPERS ?? "0", 10) || 0, 0), 4),
    publicBaseUrl: publicBaseUrl(env.PUBLIC_BASE_URL),
  };
}
