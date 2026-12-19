// Cloudflare Workers entrypoint.
// Config comes from wrangler.toml [vars] and secrets (`wrangler secret put`).
import { createApp, type App } from "./app.js";
import type { Env } from "./config.js";
import blowfishWasm from "./providers/blowfish.wasm";
import { setBlowfishWasmModule } from "./providers/blowfish.js";

setBlowfishWasmModule(blowfishWasm);

// One app per isolate; rebuilt only if the env object changes (e.g. new deploy).
const apps = new WeakMap<object, App>();

export default {
  async fetch(request: Request, env: Env, ctx?: { waitUntil(promise: Promise<unknown>): void }): Promise<Response> {
    let app = apps.get(env);
    if (!app) {
      try {
        app = createApp(env);
      } catch (error) {
        console.error(
          JSON.stringify({
            level: "error",
            msg: error instanceof Error ? error.message : String(error),
          }),
        );
        return new Response(JSON.stringify({ error: "invalid configuration" }), {
          status: 500,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      }
      apps.set(env, app);
    }
    return app.fetch(request, ctx ? (promise) => ctx.waitUntil(promise) : undefined);
  },
};
