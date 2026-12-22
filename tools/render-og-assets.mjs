// Pre-renders every OG / social-card PNG into dist-worker/assets/og/ so the
// Cloudflare Worker can serve them as static files (Workers can't run the
// native canvas module, and the free plan's 10 ms CPU limit rules out drawing
// on request).
//
// How: start the normal Node server (dist/server.mjs, which still draws with
// @napi-rs/canvas), walk its sitemaps for quotes, authors and tags, and save
// each /api/og/* response under the path og-asset-path.ts expects.
//
// Incremental: quote images are skipped when the quote is unchanged since the
// last run (hash in og-manifest.json). Keep dist-worker/assets/og between CI
// runs (actions/cache) to benefit.
//
// Social cards (/api/og/card/...) are rendered for quotes that have a saved
// social bundle, in the formats/themes listed in OG_CARD_FORMATS / OG_CARD_THEMES.
//
// Needs DATABASE_URL (same as `npm run build`). Run after `npm run build`.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import dotenv from "dotenv";
import pg from "pg";
import { ogAssetPath } from "../og-asset-path.ts";

dotenv.config();

const OUT = path.resolve("dist-worker/assets");
const MANIFEST = path.resolve("dist-worker/og-manifest.json");
const PORT = Number(process.env.OG_RENDER_PORT || 3911);
const BASE = `http://127.0.0.1:${PORT}`;
const CONCURRENCY = Number(process.env.OG_RENDER_CONCURRENCY || 4);
// Workers Static Assets allow 20,000 files per version; leave room for the app.
const MAX_FILES = Number(process.env.OG_MAX_FILES || 19_000);
const CARD_FORMATS = (process.env.OG_CARD_FORMATS || "square,story,instagram45,twitter,linkedin").split(",").filter(Boolean);
const CARD_THEMES = (process.env.OG_CARD_THEMES || "green,dark,cream,minimal").split(",").filter(Boolean);
const CARD_TYPES = ["quote", "context", "author", "counterpoint"];

const sha = (s) => crypto.createHash("sha1").update(s).digest("hex").slice(0, 16);

async function waitForServer(child) {
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw new Error(`server exited (${child.exitCode})`);
    try { if ((await fetch(`${BASE}/api/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("server did not start");
}

async function locs(sitemapPath) {
  const r = await fetch(BASE + sitemapPath);
  if (!r.ok) return [];
  const xml = await r.text();
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
}

// One image failing (e.g. a Neon hiccup) must not fail the deploy: retry, then
// keep whatever file the last run left (or the default-image fallback).
let failures = 0;
async function save(url, assetPath) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetch(BASE + url, { signal: AbortSignal.timeout(30_000) });
      if (!r.ok) { if (r.status === 404) { console.warn(`[og] ${url} → 404`); return false; } throw new Error(`HTTP ${r.status}`); }
      const file = path.join(OUT, assetPath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
      return true;
    } catch (e) {
      if (attempt === 3) { failures++; console.warn(`[og] ${url} failed: ${e.message}`); return false; }
      await new Promise((r) => setTimeout(r, 2_000 * attempt));
    }
  }
}

async function pool(items, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (i < items.length) { const item = items[i++]; await fn(item); }
  }));
}

async function main() {
  const manifest = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, "utf8")) : {};
  const snapshotFile = path.resolve("dist/data/published-quotes.json.gz");
  const quotes = fs.existsSync(snapshotFile)
    ? JSON.parse(zlib.gunzipSync(fs.readFileSync(snapshotFile)).toString("utf8")).quotes
    : [];
  const quoteHash = new Map(quotes.map((q) => [q.slug, sha(JSON.stringify([q.text, q.author, q.source, q.year, q.category, q.tags, q.context]))]));

  const child = spawn(process.execPath, ["dist/server.mjs"], {
    env: { ...process.env, PORT: String(PORT), NODE_ENV: "production", AI_BATCH_PER_DAY: "0", RATE_LIMITS_OFF: "1" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  let files = 0;
  try {
    await waitForServer(child);

    const index = await locs("/sitemap.xml");
    const pages = (await Promise.all(index.map(locs))).flat();
    const quoteSlugs = pages.filter((p) => p.startsWith("/q/")).map((p) => decodeURIComponent(p.slice(3)));
    const authorSlugs = pages.filter((p) => p.startsWith("/author/")).map((p) => decodeURIComponent(p.slice(8)));
    const tags = pages.filter((p) => p.startsWith("/tag/")).map((p) => decodeURIComponent(p.slice(5)));

    // Sitemaps as static files too: served without running the Worker at all.
    // They live in dist-worker/sitemaps and are copied in by build-worker-assets.
    const SITEMAP_DIR = path.resolve("dist-worker/sitemaps");
    fs.rmSync(SITEMAP_DIR, { recursive: true, force: true });
    fs.mkdirSync(SITEMAP_DIR, { recursive: true });
    for (const p of ["/sitemap.xml", ...index]) {
      const r = await fetch(BASE + p);
      if (r.ok) { fs.writeFileSync(path.join(SITEMAP_DIR, path.basename(p)), await r.text()); files++; }
      else console.warn(`[og] sitemap ${p} → ${r.status}`);
    }
    console.log(`[og] sitemaps: ${1 + index.length}`);

    await save("/api/og/default", ogAssetPath("default")); files++;

    let rendered = 0, skipped = 0;
    await pool(quoteSlugs, async (slug) => {
      if (++files > MAX_FILES) return;
      const ap = ogAssetPath("quote", slug);
      const h = quoteHash.get(slug) ?? "?";
      if (manifest[ap] === h && fs.existsSync(path.join(OUT, ap))) { skipped++; return; }
      if (await save(`/api/og/quote/${encodeURIComponent(slug)}`, ap)) { manifest[ap] = h; rendered++; }
    });
    console.log(`[og] quotes: ${rendered} rendered, ${skipped} unchanged`);

    // Author cards show the author's quote count: redraw only when it changed.
    const authorCounts = new Map();
    for (const q of quotes) {
      const slug = (q.author || "").toLowerCase().replace(/[^a-z0-9]+/g, "-");
      authorCounts.set(slug, (authorCounts.get(slug) || 0) + 1);
    }
    let authorsDrawn = 0;
    await pool(authorSlugs, async (slug) => {
      if (++files > MAX_FILES) return;
      const ap = ogAssetPath("author", slug);
      const h = `n${authorCounts.get(slug) || 0}`;
      if (manifest[ap] === h && fs.existsSync(path.join(OUT, ap))) return;
      if (await save(`/api/og/author/${encodeURIComponent(slug)}`, ap)) { manifest[ap] = h; authorsDrawn++; }
    });
    await pool(tags, async (tag) => {
      if (++files > MAX_FILES) return;
      await save(`/api/og/tag/${encodeURIComponent(tag)}`, ogAssetPath("tag", tag));
    });
    console.log(`[og] authors: ${authorSlugs.length} (${authorsDrawn} redrawn), tags: ${tags.length}`);

    // Social cards: only quotes with a saved social bundle (what Buffer posts use).
    let cardQuotes = [];
    try {
      const db = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || "") ? false : { rejectUnauthorized: false } });
      await db.connect();
      const { rows } = await db.query(
        `SELECT q.slug, s.updated_at FROM social_content s JOIN runtime_quotes q ON q.id = s.quote_id WHERE q.status = 'published'`);
      await db.end();
      cardQuotes = rows;
    } catch (e) { console.warn("[og] social bundles not read:", e.message); }
    const jobs = [];
    for (const { slug, updated_at } of cardQuotes) {
      for (const card of CARD_TYPES) for (const format of CARD_FORMATS) for (const theme of CARD_THEMES) {
        jobs.push({ slug, card, format, theme, h: `${quoteHash.get(slug)}:${new Date(updated_at).toISOString()}` });
      }
    }
    let cards = 0;
    await pool(jobs, async ({ slug, card, format, theme, h }) => {
      if (++files > MAX_FILES) return;
      const ap = ogAssetPath("card", slug, card, format, theme);
      if (manifest[ap] === h && fs.existsSync(path.join(OUT, ap))) return;
      if (await save(`/api/og/card/${encodeURIComponent(slug)}?card=${card}&format=${format}&theme=${theme}`, ap)) { manifest[ap] = h; cards++; }
    });
    console.log(`[og] social cards: ${cards} rendered for ${cardQuotes.length} quotes`);
    if (failures) console.warn(`[og] ${failures} image(s) failed after retries — previous files kept`);
    if (files > MAX_FILES) console.warn(`[og] hit the ${MAX_FILES}-file cap — the rest fall back to the default image`);

    fs.mkdirSync(path.dirname(MANIFEST), { recursive: true });
    fs.writeFileSync(MANIFEST, JSON.stringify(manifest));
  } finally {
    child.kill();
  }
}

main().catch((e) => { console.error("[og] failed:", e); process.exit(1); });
