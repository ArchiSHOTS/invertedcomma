# Running on Cloudflare Workers (free plan)

The whole site (React app, API, `/control`, sitemaps, OG images) runs as one
Cloudflare Worker. Neon stays the database. Render is no longer needed.

## How it fits together

| Piece | Where it runs |
|---|---|
| React build, icons, pre-rendered OG/card PNGs | Workers Static Assets (free, unmetered) |
| Express app (`server.ts`) | The Worker, via `cloudflare:node` `httpServerHandler` (`worker/index.ts`) |
| Published-quotes snapshot | Built at deploy, bundled into the Worker |
| OG and card images | Drawn at deploy by GitHub Actions (`tools/render-og-assets.mjs`) with the Node server and `@napi-rs/canvas` |
| AI batch (one quote / 20 min) | Cron Trigger → `aiBatchTick()` |
| DB migrations | Run by the Node server during the deploy build |

Free-plan limits that shaped this: 100,000 requests/day, **10 ms CPU per
request**, 5 Cron Triggers, 20,000 static files per deploy. Native modules
(`@napi-rs/canvas`, `bcrypt`) can't run on Workers.

## Differences from the Node server

- **Passwords**: new hashes are PBKDF2-SHA256 (Web Crypto, `password.ts`). Old
  bcrypt hashes still verify (bcryptjs) and are upgraded on the next login.
- **Google sign-in**: ID tokens are verified with `jose` against Google's keys.
- **OG images**: served from `/og/...png` static files (`og-asset-path.ts`).
  An image not rendered yet gets the default preview, cached for 5 minutes.
  Social cards (`/api/og/card/...`) are rendered for quotes with a saved social
  bundle, in the formats/themes set by `OG_CARD_FORMATS` / `OG_CARD_THEMES`.
- **New or edited quotes**: the Worker asks GitHub Actions to redeploy
  (a `workflow_dispatch` run, needs `DEPLOY_TRIGGER_TOKEN`: a fine-grained token for this repo only with "Actions: Read and write"). Until it finishes (a few
  minutes), quote pages read the new quote straight from Neon; list pages and
  images catch up after the deploy.
- **Rate limits**: in-memory per isolate only. Use Cloudflare's free WAF
  rate-limit rule as the real guard (see FREE-TIER-HOSTING.md step 6).
- Long admin jobs (Wikiquote import, quote audit) run inside one request and
  may be cut short on Workers. Run big imports locally with `npm run dev`.

## One-time setup

1. Cloudflare dashboard → **Workers & Pages** (opening it creates your
   `*.workers.dev` subdomain). Copy the **Account ID** from the right sidebar.
2. **My Profile → API Tokens → Create Token → "Edit Cloudflare Workers"**
   template → Account: yours, Zone: invertedcomma.com → Create. Copy it.
3. GitHub → this repo → **Settings → Secrets and variables → Actions → New
   repository secret**. Add `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
   and every variable from Render's Environment tab under the same name
   (at least `DATABASE_URL`, `JWT_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`).
   Keep `JWT_SECRET` the same as Render's so people stay logged in.
4. Push to the Worker branch, or (once merged) run **Actions → Deploy to Cloudflare Workers → Run workflow**. The log ends
   with the test URL and a smoke test.

To move the domain later: Worker → Settings → Domains & Routes → add
`www.invertedcomma.com` (and the apex), then remove the old DNS records.

## Local run

```
npm run build:worker   # needs DATABASE_URL in .env
npx wrangler dev       # secrets for local runs go in .dev.vars
```
