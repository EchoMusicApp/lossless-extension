// Node.js adapter (local dev, Zoho Catalyst, Vercel). For Cloudflare see worker.ts.
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { loadConfig } from "./config.js";
import { createApp, parseQuality } from "./app.js";

const env = process.env;
const app = createApp(env);

// Behind a TLS-terminating proxy (Vercel, Zoho, nginx) the socket is plain
// HTTP, so trust X-Forwarded-Proto there. Otherwise keep http:// for local dev.
const trustProxy = env.VERCEL === "1" || env.TRUST_PROXY === "1";

function requestScheme(req: IncomingMessage): "http" | "https" {
  if (!trustProxy) return "http";
  const header = req.headers["x-forwarded-proto"];
  const proto = (Array.isArray(header) ? header[0] : header)
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  return proto === "https" ? "https" : "http";
}

function toRequest(req: IncomingMessage): Request {
  const host = req.headers.host ?? "localhost";
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const v of value) headers.append(key, v);
    else if (value !== undefined) headers.set(key, value);
  }
  return new Request(new URL(req.url ?? "/", `${requestScheme(req)}://${host}`), {
    method: req.method,
    headers,
  });
}

export async function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const response = await app.fetch(toRequest(req));
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  if (!response.body || req.method === "HEAD") {
    await response.body?.cancel();
    res.end();
    return;
  }
  // Stream the body so audio starts playing before the upstream download
  // finishes; pipeline applies backpressure and tears down on client abort.
  await pipeline(
    Readable.fromWeb(response.body as unknown as NodeWebReadableStream),
    res,
  );
}

const server = createServer((req, res) => {
  handler(req, res).catch((error) => {
    // A client that stops playback mid-track closes the socket; not an error.
    if ((error as { code?: string }).code === "ERR_STREAM_PREMATURE_CLOSE") return;
    console.error(error);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
});

if (process.env.VERCEL !== "1") {
  const config = loadConfig(env);
  server.listen(config.port, config.host, () => {
    console.log(
      JSON.stringify({
        level: "info",
        msg: "EchoMusic addon listening",
        host: config.host,
        port: config.port,
        provider: config.provider,
      }),
    );
  });
  server.on("error", (error) => {
    console.error(error);
    process.exit(1);
  });
}

export { server as app, parseQuality };
