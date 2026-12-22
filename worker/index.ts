/**
 * Cloudflare Workers entry. Runs the same Express app as server.ts (Node), via
 * Cloudflare's node:http support, plus a Cron Trigger for the AI batch.
 *
 * Static files (the React build and pre-rendered OG images) are served by
 * Workers Static Assets before this code runs, so they cost no Worker request.
 */
import { httpServerHandler } from "cloudflare:node";
import { waitUntil } from "cloudflare:workers";
import zlib from "node:zlib";
// Build-time snapshot of published quotes (see tools/export-published-snapshot.mjs).
// Bundled as a Data module and decoded once per isolate, at startup.
import snapshotGz from "../dist/data/published-quotes.json.gz";
import { setEmbeddedSnapshot, setContentChangedHook } from "../published-snapshot.ts";
import { runWithRequestPool } from "../db.ts";
import { startWorkerApp, ensureWorkerInit, aiBatchTick } from "../server.ts";

interface Env {
  ASSETS: { fetch(req: Request | string): Promise<Response> };
  HYPERDRIVE?: { connectionString: string };
}

try {
  setEmbeddedSnapshot(JSON.parse(zlib.gunzipSync(new Uint8Array(snapshotGz as ArrayBuffer)).toString("utf8")));
} catch (e: any) {
  console.error("[worker] bundled snapshot unreadable — will read Neon:", e?.message);
}

// After an admin edits quotes, ask GitHub Actions to rebuild + redeploy
// (.github/workflows/deploy-worker.yml via workflow_dispatch). Debounced per
// isolate; the workflow's concurrency group collapses bursts across isolates.
// Needs DEPLOY_TRIGGER_TOKEN: a fine-grained token for this repo only with
// "Actions: Read and write" — it can start workflows but can't change code.
let lastDispatch = 0;
setContentChangedHook(() => {
  const token = process.env.DEPLOY_TRIGGER_TOKEN;
  const repo = process.env.GITHUB_REPO || "ArchiSHOTS/invertedcomma";
  if (!token || Date.now() - lastDispatch < 60_000) return;
  lastDispatch = Date.now();
  waitUntil(fetch(`https://api.github.com/repos/${repo}/actions/workflows/deploy-worker.yml/dispatches`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "invertedcomma-worker",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ref: "main" }),
  }).then(async (r) => {
    if (!r.ok) console.warn(`[worker] redeploy request failed ${r.status}: ${(await r.text()).slice(0, 200)}`);
    else console.log("[worker] content changed — redeploy requested");
  }).catch((e) => console.warn("[worker] redeploy request error:", e?.message)));
});

let assets: Env["ASSETS"] | null = null;
startWorkerApp((path) => {
  if (!assets) throw new Error("ASSETS binding not ready");
  return assets.fetch(new Request(`https://assets.invalid${path}`));
});

const handler = httpServerHandler({ port: 3000 }) as { fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> };

// ── Edge cache in front of Express ───────────────────────────────────────────
// Public pages, API lists and images are answered from Cloudflare's cache when
// possible, so repeat visits and crawler bursts cost almost no Worker CPU. Only
// anonymous GETs on these paths, and only responses the app marks public.
// (The Cache API is a no-op on *.workers.dev; it works on the real domain.)
const CACHEABLE = /^\/(q|author|tag)\/|^\/api\/(og\/|quotes(\?|\/|$)|tags$|authors$|author\/)/;
function cacheable(req: Request): boolean {
  if (req.method !== "GET" || req.headers.has("Authorization") || req.headers.has("Cookie")) return false;
  const u = new URL(req.url);
  return CACHEABLE.test(u.pathname + (u.search ? "?" : ""));
}
function storable(res: Response): boolean {
  const cc = res.headers.get("Cache-Control") || "";
  return res.status === 200 && /public/.test(cc) && /(s-)?max-age=[1-9]/.test(cc) && !/no-store|private/.test(cc) && !res.headers.has("Set-Cookie");
}
const edgeCache = () => (globalThis as any).caches?.default as Cache | undefined;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    assets ??= env.ASSETS;
    // One canonical host: the bare domain redirects to www (SITE_URL).
    const url = new URL(request.url);
    if (url.hostname === "invertedcomma.com") {
      url.hostname = "www.invertedcomma.com";
      return Response.redirect(url.toString(), 301);
    }
    const useCache = cacheable(request) && !!edgeCache();
    if (useCache) {
      const hit = await edgeCache()!.match(request);
      if (hit) {
        const r = new Response(hit.body, hit);
        r.headers.set("X-Edge-Cache", "HIT");
        return r;
      }
    }
    const res = await runWithRequestPool(async () => {
      await ensureWorkerInit();
      return handler.fetch(request, env, ctx);
    }, env.HYPERDRIVE?.connectionString);
    if (useCache && storable(res)) ctx.waitUntil(edgeCache()!.put(request, res.clone()));
    return res;
  },

  // Cron Trigger (wrangler.jsonc → triggers.crons): one AI batch item per tick.
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runWithRequestPool(async () => {
      await ensureWorkerInit();
      await aiBatchTick();
    }, env.HYPERDRIVE?.connectionString));
  },
};
