# Inverted Comma

Curated high-contrast quotes, counterpoints and conversations — from books, films,
speeches, essays and beyond. A React frontend and an Express API served as a single
Node service, backed by Neon PostgreSQL.

Live at [invertedcomma.com](https://www.invertedcomma.com).

## Stack

| Layer | What |
| --- | --- |
| Frontend | React 19, React Router 7, Tailwind 4, Vite 6 |
| Backend | Express 4 (`server.ts`), bundled with esbuild |
| Database | Neon PostgreSQL via `pg` (all queries live in `db.ts`) |
| Auth | JWT + bcrypt, optional Google Sign-In |
| AI | Gemini or OpenAI, provider switchable at runtime from the dashboard |
| Deploy | Render (see `render.yaml`) |

## Run locally

**Prerequisites:** Node.js 22.x, and a Neon PostgreSQL connection string.

```bash
npm install
cp .env.example .env   # then fill in DATABASE_URL
npm run dev
```

The app runs at http://localhost:3000 — Express serves the API and Vite handles
the frontend with HMR in the same process.

`DATABASE_URL` is the only variable required to boot. Everything else degrades
gracefully: without `RESEND_API_KEY` no emails are sent, without the Turnstile
keys forms skip bot verification, without `ADMIN_EMAIL`/`ADMIN_PASSWORD` the
admin bootstrap is skipped. See `.env.example` for the full annotated list.

`JWT_SECRET` falls back to a dev value locally, but the server refuses to start
in production if that default is still set.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Express + Vite dev server with HMR |
| `npm run build` | Builds the frontend, bundles the server, exports the published-quote snapshot |
| `npm start` | Runs the production bundle from `dist/` |
| `npm run lint` | `tsc --noEmit` type check |

## Architecture notes

**Schema migrations run on boot.** `runMigrations()` in `db.ts` is idempotent —
`CREATE TABLE IF NOT EXISTS` / `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`. Mirror
every change into `schema.sql` so a fresh database bootstraps identically.

**The public feed is served from a snapshot, not Neon.** `published-snapshot.ts`
keeps published quotes in memory and on disk (`data/published-quotes.json.gz`),
rebuilt on deploy and on every admin write. This keeps Neon egress near zero for
page views, social crawlers and OG image generation. The snapshot files are
generated artifacts and are not committed.

**Quote IDs are not foreign keys.** `quote_id` columns (`quote_likes`, `comments`,
`user_favorites`, `collection_quotes`) deliberately have no FK constraint — an ID
may reference either a `runtime_quotes` row or a static seed quote. Keep new
tables consistent with that convention.

**Deduplication is shared.** `normalizeQuoteText()` and `findSimilarQuote()` in
`db.ts` back both quote submissions and free-text favourites. Matching is exact on
`text_normalized` first, then `pg_trgm` trigram similarity above `0.85`. If
`pg_trgm` is unavailable the helper falls back to exact-match only rather than
failing to boot.

**Crawler-facing routes are generated, not static.** `/robots.txt` and
`/sitemap.xml` are Express routes built from the published snapshot, so crawling
them costs no Neon egress. `/sitemap.xml` is a sitemap index pointing at
`sitemap-pages`, `sitemap-quotes-N`, `sitemap-authors` and `sitemap-tags`; quotes
are chunked at 25,000 URLs per file to stay under the 50,000 spec limit as the
corpus grows. Both use `SITE_URL` for absolute URLs, and the sitemap is only as
fresh as the snapshot it's built from.

User profiles are deliberately absent from the sitemap — a profile with public
content is still indexable and linked from its content, an empty one serves
`noindex`, and enumerating every handle in a machine-readable file isn't a
default worth taking. `robots.txt` disallows `/api/` but re-allows `/api/og/`,
which social crawlers need for preview images.

## User profiles

Signed-in users get a dashboard at `/me` and a public profile at `/u/:handle`.

- **Favourites** — up to 5 pinned quotes, ordered. Pin an existing site quote, or
  add free text: if it matches something already on the site it pins that instead
  of creating a duplicate, otherwise it's created as `pending` and shown badged
  "Awaiting review".
- **Collections** — user-owned folders, stored in Postgres. Each has its own
  visibility toggle and is **private by default**. Collections that predate this
  (stored in `localStorage` under `ic_collections_v2`) are imported to the server
  once on first sign-in; the local key is renamed to `ic_collections_v2_migrated`
  rather than deleted, so nothing is lost if the import fails.
- **Submissions** — `POST /api/quotes/submit` is rate limited, Turnstile-aware and
  capped per user per day. Duplicates return `409` with a link to the existing
  quote. The owner sees pending / published / rejected on `/me`; the public
  profile shows published only.
- **Bookmarks** — **private by default**, controlled by an account-level toggle in
  `/me` → Settings. `GET /api/user/:handle` returns an empty `savedQuoteIds` and
  `GET /api/user/:handle/quotes` returns `403` unless the owner has opted in (the
  owner themselves can always read their own).

Profiles with no public content are served `noindex`.

## Deploying

Render builds from `main` using `render.yaml`. `DATABASE_URL` and `GEMINI_API_KEY`
are set manually in the dashboard; `JWT_SECRET` is generated by Render.

The free web service spins down after ~15 minutes idle, so an external scheduler
pings `/api/health` every 10 minutes to keep it warm.
