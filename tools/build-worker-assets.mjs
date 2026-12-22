// Copies the Vite build into dist-worker/assets for Workers Static Assets:
//   - drops the Node server bundle and the raw snapshot (bundled into the Worker instead)
//   - renames index.html → shell.html so "/" is handled by the Worker (meta tags)
//   - writes _headers with the same cache rules Express used
import fs from "node:fs";
import path from "node:path";

const src = path.resolve("dist");
const out = path.resolve("dist-worker/assets");
const keepOg = fs.existsSync(path.join(out, "og"));
const ogTmp = path.resolve("dist-worker/og-keep");
if (keepOg) { fs.rmSync(ogTmp, { recursive: true, force: true }); fs.renameSync(path.join(out, "og"), ogTmp); }
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

const skip = new Set(["server.mjs", "server.mjs.map", "data", "index.html"]);
for (const name of fs.readdirSync(src)) {
  if (skip.has(name)) continue;
  fs.cpSync(path.join(src, name), path.join(out, name), { recursive: true });
}
fs.copyFileSync(path.join(src, "index.html"), path.join(out, "shell.html"));
if (keepOg) fs.renameSync(ogTmp, path.join(out, "og"));
// Pre-rendered sitemaps (tools/render-og-assets.mjs) → site root.
const sitemaps = path.resolve("dist-worker/sitemaps");
if (fs.existsSync(sitemaps)) for (const f of fs.readdirSync(sitemaps)) fs.copyFileSync(path.join(sitemaps, f), path.join(out, f));

fs.writeFileSync(path.join(out, "_headers"), [
  "/assets/*",
  "  Cache-Control: public, max-age=31536000, immutable",
  "/og/*",
  "  Cache-Control: public, max-age=86400, s-maxage=31536000",
  "/sitemap*",
  "  Cache-Control: public, max-age=3600",
  "/shell.html",
  "  Cache-Control: no-store",
  "",
].join("\n"));

const count = (dir) => fs.readdirSync(dir, { withFileTypes: true })
  .reduce((n, e) => n + (e.isDirectory() ? count(path.join(dir, e.name)) : 1), 0);
console.log(`[worker-assets] ${count(out)} files → ${path.relative(process.cwd(), out)}`);
