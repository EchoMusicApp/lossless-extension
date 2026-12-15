<p align="center">
  <img src="assets/banner.png" alt="Echo Music · Lossless Extension" width="100%">
</p>

<p align="center">
  A self-hosted lossless audio addon for Echo Music, powered by multi-provider streaming.
</p>

> **Actively maintained by the repository owner.** This fork is working and verified with FLAC playback. For the app itself, releases, setup, and more information, please refer to [EchoMusicApp/Echo-Music](https://github.com/EchoMusicApp/Echo-Music).

## Overview

Lossless Extension resolves lossless audio streams across multiple upstream providers in parallel, serving whichever responds first. It integrates directly into Echo Music to deliver FLAC and high-fidelity audio with automatic quality fallback.

> **Note:** This addon is actively maintained by the repository owner and relies on third-party upstream providers. Streams may still change or stop working unexpectedly, but fixes and updates are actively maintained. For app info, see [EchoMusicApp/Echo-Music](https://github.com/EchoMusicApp/Echo-Music).

## Quick Setup

Pick one host: **Cloudflare Workers** (recommended, free tier works) or Vercel.

### 1a. Deploy to Cloudflare Workers

```bash
npm install
npx wrangler login
npx wrangler secret put QOBUZ_ID_SECRET   # paste output of: openssl rand -hex 32
npm run deploy:cf
```

Wrangler prints your URL (e.g. `https://lossless-extension.<account>.workers.dev`). Optional settings (`QOBUZ_PROVIDER`, `CACHE_TTL_SECONDS`, provider base URLs, ...) can go in the `[vars]` block of `wrangler.toml`. Test locally with `npm run dev:cf` (put `QOBUZ_ID_SECRET=...` in a `.dev.vars` file).

You can also connect the GitHub repo in the Cloudflare dashboard (Workers & Pages → Create → Import a repository) with build command `npm install` and deploy command `npx wrangler deploy`.

### 1b. Deploy to Vercel

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/EchoMusicApp/lossless-extension&project-name=lossless-extension&repository-name=lossless-extension&env=QOBUZ_ID_SECRET&envDescription=A%20long%20random%20secret%20used%20to%20sign%20track%20IDs.%20Generate%20one%20with%20openssl%20rand%20-hex%2032&envLink=https://github.com/EchoMusicApp/lossless-extension%23configuration)

Configure the required environment variable during deployment:

| Variable | Required | Description |
| :--- | :---: | :--- |
| `QOBUZ_ID_SECRET` | Yes | 32-byte secret used to sign track IDs. Generate via `openssl rand -hex 32`. |

All other provider settings include preconfigured defaults.

### 2. Copy Deployment URL

Copy your production URL (e.g. `https://lossless-extension.<account>.workers.dev` or `https://lossless-extension-xxxx.vercel.app`). Do not append `/search` or `/stream` paths.

### 3. Connect to Echo Music

1. Open **Echo Music**.
2. Go to **Settings → Sources → Add an Addon**.
3. Set an addon name (e.g. `Lossless`) and paste your deployment URL into **Server URL**.
4. Save and enable the addon.

## Configuration

Custom upstream URLs and provider modes can be customized using environment variables:

```dotenv
# Required
QOBUZ_ID_SECRET=                   # generate with: openssl rand -hex 32

# Optional (defaults shown)
QOBUZ_PROVIDER=multi               # multi | qobuzdl | http | stub
QOBUZ_UPSTREAM_BASE_URL=https://qobuz-dll.foreyou.workers.dev
LASTBABE_BASE_URL=https://lastbabe.velixir.run
MONOCHROME_BASE_URL=https://tracks.monochrome.st
DEEZER_BASE_URL=https://dzr.tabs-vs-spaces.wtf
ELJOHNZC_BASE_URL=https://eljohnzc-addon.de.deplexo.com/4433c7caff7fd070309e
INSTABLE_BASE_URL=https://instable.arcod.xyz
```

### Provider Routing

Providers can be queried collectively or routed individually using path prefixes:

| Route Prefix | Provider | Target Quality |
| :---: | :--- | :--- |
| `/` *(root)* | Multi (races all providers) | FLAC / Best Available |
| `/a` | Qobuz-DL | Lossless |
| `/b` | LastBabe | Lossless |
| `/c` | Monochrome | FLAC |
| `/d` | Deezer | FLAC / Lossless (MP3 fallback) |
| `/e` | Eljohnzc | Lossless |
| `/f` | Instable | Lossless |

Each route exposes standard addon endpoints:
- `GET /manifest.json`
- `GET /search?q=<query>&quality=<quality>`
- `GET /stream/:id`

## Local Development

Requires Node.js 22.12 or higher (the minimum Wrangler 4 supports). The request logic lives in `src/app.ts` (Web-standard `Request`/`Response`); `src/worker.ts` is the Cloudflare entry and `src/server.ts` the Node/Vercel adapter.

```bash
# Install dependencies
npm install

# Start local dev server (Node)
npm run dev

# Or run it in the Cloudflare Workers runtime
npm run dev:cf

# Run test suite and build
npm test
npm run build
```

Example requests:

```bash
# Addon manifest
curl http://localhost:3000/manifest.json

# Search
curl "http://localhost:3000/search?q=kind+of+blue&quality=LOSSLESS"

# Stream metadata
curl -i "http://localhost:3000/stream/<track_id>?quality=LOSSLESS"
```

With `npm run dev:cf`, Wrangler serves on port 8787 instead:

```bash
curl http://localhost:8787/manifest.json
curl "http://localhost:8787/search?q=kind+of+blue&quality=LOSSLESS"
curl -i "http://localhost:8787/stream/<track_id>?quality=LOSSLESS"
```

### Stream relay

`tracks.monochrome.st` limits each connection to well under the ~3 Mbps a hi-res FLAC needs, so a player streaming it directly stalls. For hosts in `STREAM_PROXY_HOSTS`, `/stream` returns a `/play/<id>` link on this server instead; `/play` downloads the file over several Range requests at once and streams the pieces to the player in order.

Deezer streams use `BF_CBC_STRIPE` encryption (every third 2048-byte stripe is Blowfish-CBC encrypted). Their `/play/<id>` relay fetches aligned byte ranges and decrypts the encrypted stripes with a statically imported WebAssembly Blowfish module, so Range requests and seeking work byte-exactly on Cloudflare Workers.

| Variable | Default | Meaning |
|---|---|---|
| `STREAM_PROXY_HOSTS` | `tracks.monochrome.st` | Comma-separated hosts to relay; `""` or `none` turns the relay off |
| `STREAM_PARALLEL` | `6` | Concurrent upstream requests per song (max 6, the Workers connection limit) |
| `STREAM_MAX_SUBREQUESTS` | `45` | Upstream requests per response; keep under 50 on the Workers free plan |

Behind a TLS proxy on Node (Vercel sets this automatically), set `TRUST_PROXY=1` or `PUBLIC_BASE_URL=https://your-host` so relay URLs come back as `https://`.

## Legal & Disclaimer

- **No Media Stored:** This server operates as a real-time metadata resolver and stream relay. It keeps no audio on disk or in a cache. For hosts listed in `STREAM_PROXY_HOSTS` (default `tracks.monochrome.st`), audio passes through the server in memory while it plays. Set `STREAM_PROXY_HOSTS=""` to turn relaying off.
- **Host Responsibility:** Users deploying and hosting this software are solely responsible for compliance with applicable local laws, regulations, and third-party terms of service.
- **Availability:** This fork is actively maintained by the repository owner; FLAC playback has been verified working. Upstream provider endpoints may change or go offline without notice, and fixes are applied to restore streaming as quickly as possible. For more info, see [EchoMusicApp/Echo-Music](https://github.com/EchoMusicApp/Echo-Music).
- **Disclaimer:** This is an independent, community-driven project not affiliated with, endorsed by, or sponsored by Qobuz, Deezer, JioSaavn, or any upstream service providers.

## Credits

All source files and provider implementations provided by [Silly Kat](https://github.com/KATx-dev). Actively maintained fork; see [EchoMusicApp/Echo-Music](https://github.com/EchoMusicApp/Echo-Music) for more information about the app.

## License

Licensed under the [GNU General Public License v3.0](LICENSE).
