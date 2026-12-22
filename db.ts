/**
 * db.ts — all database operations for Inverted Comma
 * Single Pool, all queries in one place. server.ts imports from here.
 */
import pg from "pg";
import { AsyncLocalStorage } from "node:async_hooks";
import dotenv from "dotenv";
import {
  recordRuntimeQuotesCacheHit,
  recordRuntimeQuotesCacheMiss,
  approxJsonBytes,
} from "./egress-metrics.ts";
dotenv.config();

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL environment variable is not set — add it to .env");
}

const isLocalDb = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL);
const IS_WORKER = typeof navigator !== "undefined" && (navigator as any).userAgent === "Cloudflare-Workers";

function makePool(connectionString = process.env.DATABASE_URL!, opts: Partial<pg.PoolConfig> = {}): pg.Pool {
  const p = new Pool({
    connectionString,
    // Hyperdrive's local endpoint speaks plain TCP inside Cloudflare; it does
    // the TLS to Neon itself.
    ssl: isLocalDb || /sslmode=disable|\.hyperdrive\.local/.test(connectionString) ? false : { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    ...opts,
  });
  p.on("error", (err) => {
    console.error("[db] Unexpected pool error:", err.message);
  });
  return p;
}

// On Workers a socket opened in one request can't be used by another, so each
// request gets its own small pool (via AsyncLocalStorage). On Node there's one
// shared pool, as before.
const requestPools = IS_WORKER ? new AsyncLocalStorage<pg.Pool>() : null;
let workerConnectionString: string | undefined;

/** Workers only: run fn with a fresh pool bound to this request. */
export function runWithRequestPool<T>(fn: () => T, connectionString?: string): T {
  if (connectionString) workerConnectionString = connectionString;
  const p = makePool(workerConnectionString, { max: 3, idleTimeoutMillis: 2_000 });
  return requestPools!.run(p, fn);
}

const nodePool: pg.Pool | null = IS_WORKER ? null : makePool();

function currentPool(): pg.Pool {
  if (nodePool) return nodePool;
  const p = requestPools!.getStore();
  if (!p) throw new Error("[db] no request pool — wrap the handler in runWithRequestPool()");
  return p;
}

export const pool: pg.Pool = (nodePool ?? new Proxy({} as pg.Pool, {
  get(_t, prop) {
    const p: any = currentPool();
    const v = p[prop];
    return typeof v === "function" ? v.bind(p) : v;
  },
}));

/** Run at startup — verifies connection is working */
export async function testConnection() {
  const client = await pool.connect();
  try {
    await client.query("SELECT 1");
    console.log("[db] Connected to Neon PostgreSQL ✓");
  } finally {
    client.release();
  }
}

// Whether pg_trgm was successfully enabled on this DB — findSimilarQuote() falls
// back to exact-match-only dedup when it's not (older Neon plans/branches may
// not have the extension available).
let pgTrgmEnabled = false;

/** Idempotent schema migrations — safe to run on every boot. */
export async function runMigrations() {
  // Base tables — bootstraps a brand-new (empty) database; no-ops on existing ones.
  await pool.query(`CREATE TABLE IF NOT EXISTS users (
    id                  TEXT PRIMARY KEY,
    email               TEXT NOT NULL UNIQUE,
    password_hash       TEXT NOT NULL DEFAULT '',
    display_name        TEXT NOT NULL,
    handle              TEXT NOT NULL UNIQUE,
    avatar              TEXT,
    bio                 TEXT NOT NULL DEFAULT '',
    role                TEXT NOT NULL DEFAULT 'user',
    interests           TEXT[]  NOT NULL DEFAULT '{}',
    saved_quote_ids     TEXT[]  NOT NULL DEFAULT '{}',
    submitted_quote_ids TEXT[]  NOT NULL DEFAULT '{}',
    is_subscribed       BOOLEAN NOT NULL DEFAULT false,
    anonymous           BOOLEAN NOT NULL DEFAULT false,
    email_verified      BOOLEAN NOT NULL DEFAULT false,
    token_version       INTEGER NOT NULL DEFAULT 0,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS authors (
    slug          TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    full_name     TEXT,
    bio           TEXT,
    image_url     TEXT,
    born          TEXT,
    died          TEXT,
    nationality   TEXT,
    known_for     TEXT,
    auto_generated BOOLEAN NOT NULL DEFAULT false,
    enriched_at   TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS runtime_quotes (
    id           TEXT PRIMARY KEY,
    slug         TEXT NOT NULL UNIQUE,
    text         TEXT NOT NULL,
    author       TEXT NOT NULL,
    source       TEXT,
    source_url   TEXT,
    year         INTEGER,
    category     TEXT,
    context      TEXT,
    tags         TEXT[]  NOT NULL DEFAULT '{}',
    source_type  TEXT    NOT NULL DEFAULT 'book',
    status       TEXT    NOT NULL DEFAULT 'pending',
    submitted_by TEXT    REFERENCES users(id) ON DELETE SET NULL,
    enrichment   JSONB,
    likes        INTEGER NOT NULL DEFAULT 0,
    bookmarks    INTEGER NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS comments (
    id           TEXT PRIMARY KEY,
    quote_id     TEXT NOT NULL,
    user_id      TEXT REFERENCES users(id) ON DELETE SET NULL,
    display_name TEXT NOT NULL,
    avatar       TEXT,
    text         TEXT NOT NULL,
    anonymous    BOOLEAN NOT NULL DEFAULT false,
    likes        INTEGER NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query(
    "CREATE INDEX IF NOT EXISTS comments_quote_id_idx ON comments(quote_id)"
  );
  await pool.query(
    "CREATE INDEX IF NOT EXISTS runtime_quotes_status_idx ON runtime_quotes(status)"
  );
  await pool.query(
    "CREATE INDEX IF NOT EXISTS runtime_quotes_slug_published_idx ON runtime_quotes(slug) WHERE status = 'published'"
  );
  await pool.query(
    "CREATE INDEX IF NOT EXISTS runtime_quotes_author_published_idx ON runtime_quotes(author) WHERE status = 'published'"
  );
  await pool.query(
    "CREATE INDEX IF NOT EXISTS runtime_quotes_tags_gin ON runtime_quotes USING GIN(tags)"
  );
  await pool.query(`CREATE TABLE IF NOT EXISTS subscribers (
    id               SERIAL PRIMARY KEY,
    email            TEXT NOT NULL UNIQUE,
    name             TEXT,
    source           TEXT NOT NULL DEFAULT 'footer',
    status           TEXT NOT NULL DEFAULT 'subscribed',
    subscribed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    unsubscribed_at  TIMESTAMPTZ
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS insights_cache (
    quote_id   TEXT PRIMARY KEY,
    data       JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS quote_likes (
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    quote_id   TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, quote_id)
  )`);

  await pool.query(
    "ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT false"
  );
  await pool.query(
    "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS name TEXT"
  );
  await pool.query(
    "ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'subscribed'"
  );
  // Backfill status for existing rows based on unsubscribed_at
  await pool.query(
    "UPDATE subscribers SET status='unsubscribed' WHERE unsubscribed_at IS NOT NULL AND status='subscribed'"
  );
  // Anatomy: detailed AI-drafted + human-edited deep context for select quotes.
  await pool.query(
    `CREATE TABLE IF NOT EXISTS anatomies (
       quote_id   TEXT PRIMARY KEY,
       data       JSONB   NOT NULL,
       enabled    BOOLEAN NOT NULL DEFAULT true,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`
  );
  // Social Content: a saved 4-card bundle per quote (admin-generated). Stores only
  // lightweight text snapshots; the card images re-render client-side on demand, so
  // re-downloading never re-calls the AI (counterpoint is captured here).
  await pool.query(
    `CREATE TABLE IF NOT EXISTS social_content (
       quote_id     TEXT PRIMARY KEY,
       context      TEXT,
       author_line  TEXT,
       author_bio   TEXT,
       counterpoint TEXT,
       created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
     )`
  );
  // Added after initial release — backfills existing social_content rows.
  await pool.query("ALTER TABLE social_content ADD COLUMN IF NOT EXISTS author_bio TEXT");
  // AI provider configuration — a single row (id=1) the admin sets from the
  // dashboard. Lets us switch provider (Gemini/OpenAI) and rotate API keys at
  // runtime, overriding the env-var defaults, without a redeploy.
  await pool.query(
    `CREATE TABLE IF NOT EXISTS ai_config (
       id           INTEGER PRIMARY KEY DEFAULT 1,
       provider     TEXT NOT NULL DEFAULT 'gemini',
       gemini_key   TEXT,
       openai_key   TEXT,
       gemini_model TEXT,
       openai_model TEXT,
       updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
       CONSTRAINT ai_config_singleton CHECK (id = 1)
     )`
  );
  // Groq (free OpenAI-compatible API) — added later, so migrate in place.
  await pool.query("ALTER TABLE ai_config ADD COLUMN IF NOT EXISTS groq_key TEXT");
  await pool.query("ALTER TABLE ai_config ADD COLUMN IF NOT EXISTS groq_model TEXT");
  // pg_trgm powers fuzzy dedup matching (findSimilarQuote). Not all Neon
  // branches/plans have it available — degrade to exact-match dedup rather
  // than failing boot.
  try {
    await pool.query("CREATE EXTENSION IF NOT EXISTS pg_trgm");
    pgTrgmEnabled = true;
  } catch (e: any) {
    pgTrgmEnabled = false;
    console.warn("[db] pg_trgm extension unavailable — dedup will use exact-match only:", e?.message);
  }

  // Bookmark visibility (account-level, default private) + free-text/quote
  // favourites (up to 5, ordered) + user-owned collections.
  await pool.query(
    "ALTER TABLE users ADD COLUMN IF NOT EXISTS bookmarks_public BOOLEAN NOT NULL DEFAULT false"
  );
  await pool.query(`CREATE TABLE IF NOT EXISTS user_favorites (
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    quote_id   TEXT NOT NULL,
    position   INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, quote_id)
  )`);
  await pool.query(
    "CREATE INDEX IF NOT EXISTS user_favorites_user_idx ON user_favorites(user_id, position)"
  );
  await pool.query(`CREATE TABLE IF NOT EXISTS collections (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    is_public   BOOLEAN NOT NULL DEFAULT false,
    position    INTEGER NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query(
    "CREATE INDEX IF NOT EXISTS collections_user_idx ON collections(user_id)"
  );
  await pool.query(`CREATE TABLE IF NOT EXISTS collection_quotes (
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    quote_id      TEXT NOT NULL,
    position      INTEGER NOT NULL DEFAULT 0,
    added_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (collection_id, quote_id)
  )`);

  // Internal view counter — separate from GA4, keyed by quote id so the admin
  // "Top quotes" list works for static seed quotes and runtime_quotes alike.
  // No FK on quote_id, same convention as quote_likes.
  await pool.query(`CREATE TABLE IF NOT EXISTS quote_views (
    quote_id   TEXT PRIMARY KEY,
    view_count INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);

  // Monetisation. An ad is either generic (placement set, no ad_placement_quotes
  // rows) or quote-targeted (rows present, placement empty) — one table for both.
  await pool.query(`CREATE TABLE IF NOT EXISTS ad_placements (
    id            TEXT PRIMARY KEY,
    type          TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'draft',
    label         TEXT NOT NULL DEFAULT '',
    sponsor_name  TEXT NOT NULL DEFAULT '',
    sponsor_url   TEXT NOT NULL DEFAULT '',
    sponsor_label TEXT NOT NULL DEFAULT '',
    headline      TEXT NOT NULL DEFAULT '',
    body          TEXT NOT NULL DEFAULT '',
    cta_text      TEXT NOT NULL DEFAULT '',
    image_url     TEXT NOT NULL DEFAULT '',
    placement     TEXT NOT NULL DEFAULT '',
    start_date    DATE,
    end_date      DATE,
    impressions   INTEGER NOT NULL DEFAULT 0,
    clicks        INTEGER NOT NULL DEFAULT 0,
    notes         TEXT NOT NULL DEFAULT '',
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  // No FK on quote_id — may reference a seed quote or a runtime_quotes row.
  await pool.query(`CREATE TABLE IF NOT EXISTS ad_placement_quotes (
    ad_id    TEXT NOT NULL REFERENCES ad_placements(id) ON DELETE CASCADE,
    quote_id TEXT NOT NULL,
    PRIMARY KEY (ad_id, quote_id)
  )`);
  await pool.query(
    "CREATE INDEX IF NOT EXISTS ad_placement_quotes_quote_idx ON ad_placement_quotes(quote_id)"
  );

  // Proofreading. Flags are advisory only — nothing is applied to a quote
  // without an admin accepting it, because a real author's phrasing can easily
  // look "wrong" to a model.
  await pool.query(`CREATE TABLE IF NOT EXISTS quote_audit_flags (
    quote_id       TEXT PRIMARY KEY,
    original_text  TEXT NOT NULL,
    suggested_text TEXT NOT NULL,
    reason         TEXT NOT NULL DEFAULT '',
    status         TEXT NOT NULL DEFAULT 'pending',
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query(
    "CREATE INDEX IF NOT EXISTS quote_audit_flags_status_idx ON quote_audit_flags(status)"
  );
  // Submission-time typo check — kept on the quote row so it shows up in the
  // existing approve/reject review rather than a separate queue.
  await pool.query("ALTER TABLE runtime_quotes ADD COLUMN IF NOT EXISTS ai_flag_suggestion TEXT");
  await pool.query("ALTER TABLE runtime_quotes ADD COLUMN IF NOT EXISTS ai_flag_reason TEXT");

  // Dedup support for free-text favourites and submissions.
  await pool.query(
    "ALTER TABLE runtime_quotes ADD COLUMN IF NOT EXISTS text_normalized TEXT"
  );
  if (pgTrgmEnabled) {
    await pool.query(
      "CREATE INDEX IF NOT EXISTS runtime_quotes_text_trgm_idx ON runtime_quotes USING gin (text_normalized gin_trgm_ops)"
    );
  }
  await backfillTextNormalized();

  console.log("[db] Migrations applied ✓");
}

// Backfills text_normalized for rows written before this column existed. Uses
// the same normalizeQuoteText() as the insert/update path so backfilled and
// newly-written rows are always comparable.
async function backfillTextNormalized() {
  const { rows } = await pool.query<{ id: string; text: string }>(
    "SELECT id, text FROM runtime_quotes WHERE text_normalized IS NULL"
  );
  if (!rows.length) return;
  const BATCH = 500;
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    await pool.query(
      `UPDATE runtime_quotes AS rq SET text_normalized = data.norm
       FROM (SELECT unnest($1::text[]) AS id, unnest($2::text[]) AS norm) AS data
       WHERE rq.id = data.id`,
      [chunk.map(r => r.id), chunk.map(r => normalizeQuoteText(r.text))]
    );
  }
  console.log(`[db] Backfilled text_normalized for ${rows.length} runtime_quotes`);
}

// ─────────────────────────────────────────────────────────────────────────────
// DEDUP — shared by quote submissions and free-text favourites
// ─────────────────────────────────────────────────────────────────────────────

/** lowercase, decompose + strip diacritics/smart punctuation, collapse whitespace */
export function normalizeQuoteText(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")                    // combining diacritics (post-NFKD)
    .toLowerCase()
    .replace(/[‘’‚‛′]/g, "'")   // smart single quotes/prime
    .replace(/[“”„‟″]/g, '"')   // smart double quotes
    .replace(/[–—]/g, "-")                     // en/em dash
    .replace(/…/g, "...")                           // ellipsis char
    .replace(/[^a-z0-9\s]/g, "")                         // remaining punctuation
    .replace(/\s+/g, " ")
    .trim();
}

export interface SimilarQuoteMatch {
  id: string;
  slug: string;
  text: string;
  author: string;
  status: string;
  similarity?: number;
}

// 1. exact match on text_normalized. 2. otherwise, pg_trgm similarity > 0.85
// (best match, published rows preferred over pending/rejected on ties). Falls
// back to exact-match-only when pg_trgm isn't available on this DB.
// Threshold 0.85 is a starting point — tune against real data before shipping.
const SIMILARITY_THRESHOLD = 0.85;

export async function findSimilarQuote(text: string): Promise<SimilarQuoteMatch | null> {
  const normalized = normalizeQuoteText(text);
  if (!normalized) return null;

  const exact = await pool.query<SimilarQuoteMatch>(
    `SELECT id, slug, text, author, status FROM runtime_quotes
     WHERE text_normalized = $1
     ORDER BY (status = 'published') DESC, created_at ASC
     LIMIT 1`,
    [normalized]
  );
  if (exact.rows[0]) return exact.rows[0];

  if (!pgTrgmEnabled) return null;
  try {
    const { rows } = await pool.query<SimilarQuoteMatch>(
      `SELECT id, slug, text, author, status, similarity(text_normalized, $1) AS similarity
       FROM runtime_quotes
       WHERE text_normalized % $1 AND similarity(text_normalized, $1) > $2
       ORDER BY (status = 'published') DESC, similarity DESC
       LIMIT 1`,
      [normalized, SIMILARITY_THRESHOLD]
    );
    return rows[0] ?? null;
  } catch (e: any) {
    console.error("[dedup] pg_trgm similarity query failed, treating as no match:", e?.message);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// USERS
// ─────────────────────────────────────────────────────────────────────────────

export interface DbUser {
  id: string;
  email: string;
  password_hash: string;
  display_name: string;
  handle: string;
  avatar: string | null;
  bio: string;
  role: string;
  interests: string[];
  saved_quote_ids: string[];
  submitted_quote_ids: string[];
  is_subscribed: boolean;
  anonymous: boolean;
  email_verified: boolean;
  token_version: number;
  bookmarks_public: boolean;
  created_at: string;
}

/** Convert DB row to the shape the rest of server.ts expects */
export function rowToUser(r: DbUser) {
  return {
    id: r.id,
    email: r.email,
    passwordHash: r.password_hash,
    displayName: r.display_name,
    handle: r.handle,
    avatar: r.avatar ?? "",
    bio: r.bio ?? "",
    role: r.role,
    interests: r.interests ?? [],
    savedQuoteIds: r.saved_quote_ids ?? [],
    submittedQuoteIds: r.submitted_quote_ids ?? [],
    isSubscribed: r.is_subscribed ?? false,
    anonymous: r.anonymous ?? false,
    emailVerified: r.email_verified ?? false,
    tokenVersion: r.token_version ?? 0,
    bookmarksPublic: r.bookmarks_public ?? false,
    createdAt: r.created_at,
  };
}

export async function getUserById(id: string) {
  const { rows } = await pool.query<DbUser>("SELECT * FROM users WHERE id = $1", [id]);
  return rows[0] ? rowToUser(rows[0]) : null;
}

export async function getUserByEmail(email: string) {
  const { rows } = await pool.query<DbUser>(
    "SELECT * FROM users WHERE LOWER(email) = LOWER($1)", [email]
  );
  return rows[0] ? rowToUser(rows[0]) : null;
}

export async function getUserByHandle(handle: string) {
  const { rows } = await pool.query<DbUser>(
    "SELECT * FROM users WHERE handle = $1", [handle]
  );
  return rows[0] ? rowToUser(rows[0]) : null;
}

export async function getAllUsers() {
  const { rows } = await pool.query<DbUser>("SELECT * FROM users ORDER BY created_at DESC");
  return rows.map(rowToUser);
}

export async function getUserCount() {
  const { rows } = await pool.query<{ count: string }>("SELECT COUNT(*) FROM users");
  return parseInt(rows[0].count, 10) || 0;
}

export async function createUser(u: {
  id: string; email: string; passwordHash: string; displayName: string;
  handle: string; avatar: string; interests: string[]; role?: string;
  emailVerified?: boolean;
}) {
  const { rows } = await pool.query<DbUser>(
    `INSERT INTO users (id, email, password_hash, display_name, handle, avatar, interests, role, email_verified)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [u.id, u.email.toLowerCase(), u.passwordHash, u.displayName,
     u.handle, u.avatar, u.interests, u.role ?? "user", u.emailVerified ?? false]
  );
  return rowToUser(rows[0]);
}

export async function updateUser(id: string, fields: Partial<{
  email: string; passwordHash: string;
  displayName: string; handle: string; avatar: string; bio: string;
  anonymous: boolean; interests: string[]; isSubscribed: boolean;
  emailVerified: boolean;
  role: string; savedQuoteIds: string[]; tokenVersion: number;
  bookmarksPublic: boolean;
}>) {
  const sets: string[] = [];
  const vals: any[] = [];
  let i = 1;
  if (fields.email         !== undefined) { sets.push(`email=$${i++}`);               vals.push(fields.email.toLowerCase()); }
  if (fields.passwordHash  !== undefined) { sets.push(`password_hash=$${i++}`);       vals.push(fields.passwordHash); }
  if (fields.displayName   !== undefined) { sets.push(`display_name=$${i++}`);       vals.push(fields.displayName); }
  if (fields.handle        !== undefined) { sets.push(`handle=$${i++}`);              vals.push(fields.handle); }
  if (fields.avatar        !== undefined) { sets.push(`avatar=$${i++}`);              vals.push(fields.avatar); }
  if (fields.bio           !== undefined) { sets.push(`bio=$${i++}`);                 vals.push(fields.bio); }
  if (fields.anonymous     !== undefined) { sets.push(`anonymous=$${i++}`);           vals.push(fields.anonymous); }
  if (fields.interests     !== undefined) { sets.push(`interests=$${i++}`);           vals.push(fields.interests); }
  if (fields.isSubscribed  !== undefined) { sets.push(`is_subscribed=$${i++}`);       vals.push(fields.isSubscribed); }
  if (fields.emailVerified !== undefined) { sets.push(`email_verified=$${i++}`);       vals.push(fields.emailVerified); }
  if (fields.role          !== undefined) { sets.push(`role=$${i++}`);                vals.push(fields.role); }
  if (fields.savedQuoteIds !== undefined) { sets.push(`saved_quote_ids=$${i++}`);     vals.push(fields.savedQuoteIds); }
  if (fields.tokenVersion  !== undefined) { sets.push(`token_version=$${i++}`);       vals.push(fields.tokenVersion); }
  if (fields.bookmarksPublic !== undefined) { sets.push(`bookmarks_public=$${i++}`);  vals.push(fields.bookmarksPublic); }
  if (sets.length === 0) return getUserById(id);
  vals.push(id);
  const { rows } = await pool.query<DbUser>(
    `UPDATE users SET ${sets.join(", ")} WHERE id=$${i} RETURNING *`, vals
  );
  return rows[0] ? rowToUser(rows[0]) : null;
}

export async function deleteUser(id: string) {
  await pool.query("DELETE FROM users WHERE id = $1", [id]);
}

export async function toggleBookmark(userId: string, quoteId: string) {
  const user = await getUserById(userId);
  if (!user) return null;
  const ids = user.savedQuoteIds ?? [];
  const next = ids.includes(quoteId) ? ids.filter(x => x !== quoteId) : [...ids, quoteId];
  return updateUser(userId, { savedQuoteIds: next });
}

// Single atomic UPDATE (dedup via DISTINCT unnest, same pattern as the tag-merge
// in bulkEditRuntimeQuotes) — avoids a read-modify-write race with concurrent submits.
export async function addSubmittedQuoteId(userId: string, quoteId: string): Promise<void> {
  await pool.query(
    `UPDATE users SET submitted_quote_ids =
       (SELECT ARRAY(SELECT DISTINCT unnest(submitted_quote_ids || ARRAY[$2]::text[])))
     WHERE id=$1`,
    [userId, quoteId]
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// AUTHORS
// ─────────────────────────────────────────────────────────────────────────────

export interface DbAuthor {
  slug: string; name: string; full_name: string | null;
  bio: string | null; image_url: string | null;
  born: string | null; died: string | null;
  nationality: string | null; known_for: string | null;
  auto_generated: boolean; enriched_at: string | null;
  created_at: string;
}

export function rowToAuthor(r: DbAuthor) {
  return {
    id: r.slug, slug: r.slug, name: r.name,
    fullName: r.full_name ?? undefined,
    bio: r.bio ?? undefined,
    imageUrl: r.image_url ?? undefined,
    born: r.born ?? undefined, died: r.died ?? undefined,
    nationality: r.nationality ?? undefined,
    knownFor: r.known_for ?? undefined,
    autoGenerated: r.auto_generated,
    enrichedAt: r.enriched_at ?? undefined,
  };
}

export async function getAuthorBySlug(slug: string) {
  const { rows } = await pool.query<DbAuthor>("SELECT * FROM authors WHERE slug=$1", [slug]);
  return rows[0] ? rowToAuthor(rows[0]) : null;
}

export async function getAllAuthors() {
  const { rows } = await pool.query<DbAuthor>("SELECT * FROM authors ORDER BY name");
  return rows.map(rowToAuthor);
}

export async function upsertAuthor(a: {
  slug: string; name: string; fullName?: string; bio?: string; imageUrl?: string;
  born?: string; died?: string; nationality?: string; knownFor?: string;
  autoGenerated?: boolean; enrichedAt?: string;
}) {
  const { rows } = await pool.query<DbAuthor>(
    `INSERT INTO authors (slug, name, full_name, bio, image_url, born, died, nationality, known_for, auto_generated, enriched_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (slug) DO UPDATE SET
       name=EXCLUDED.name, full_name=EXCLUDED.full_name, bio=EXCLUDED.bio,
       image_url=EXCLUDED.image_url, born=EXCLUDED.born, died=EXCLUDED.died,
       nationality=EXCLUDED.nationality, known_for=EXCLUDED.known_for,
       auto_generated=EXCLUDED.auto_generated, enriched_at=EXCLUDED.enriched_at
     RETURNING *`,
    [a.slug, a.name, a.fullName ?? null, a.bio ?? null, a.imageUrl ?? null,
     a.born ?? null, a.died ?? null, a.nationality ?? null, a.knownFor ?? null,
     a.autoGenerated ?? false, a.enrichedAt ?? null]
  );
  return rowToAuthor(rows[0]);
}

// ─────────────────────────────────────────────────────────────────────────────
// RUNTIME QUOTES
// ─────────────────────────────────────────────────────────────────────────────

// In-memory cache for the PUBLISHED runtime_quotes (the public hot path: page
// views, social-preview crawlers, OG image generation). It deliberately does
// NOT load pending/rejected rows — unmoderated Wikiquote imports can number in
// the thousands and the public never sees them, yet they used to be transferred
// from Neon on every read. The admin moderation queue uses getAllRuntimeQuotes().
let runtimeQuotesCache: { rows: any[]; expiresAt: number } | null = null;
// 1 hour: every admin content write (create/update/bulk/delete) calls
// invalidateRuntimeQuotesCache(), so a long TTL stays accurate while cutting
// full-list reads to Neon ~12x vs the old 5-min TTL. (Like/bookmark counts in
// the list can lag up to the TTL — acceptable, and they were never real-time.)
const RUNTIME_QUOTES_CACHE_TTL_MS = 3_600_000;

// `slugs`: purge just these quotes' cached cards/pages at the CDN. Omitted →
// purge every OG image (bulk edits, where we don't know which quotes changed).
function invalidateRuntimeQuotesCache(slugs?: string[]) {
  runtimeQuotesCache = null;
  import("./cdn-purge.ts").then((c) => {
    if (slugs) c.purgeQuotes(slugs);
    else c.purgeAllCards(new URL(process.env.SITE_URL || "https://www.invertedcomma.com").host);
  }).catch(() => {});
  import("./published-snapshot.ts").then((m) => {
    m.invalidatePublishedSnapshot();
    m.scheduleSnapshotRebuild();
  }).catch((e) => console.error("[db] snapshot rebuild schedule failed:", e?.message));
}

// Columns needed for list/feed views. Deliberately EXCLUDES the large `enrichment`
// JSONB — no consumer of this list uses it (the quote-detail insights endpoint
// reads enrichment via getRuntimeQuoteBySlug instead). Selecting it here pulled
// several KB per quote on every page load / OG crawl — the main Neon bandwidth sink.
const LIST_COLS =
  "id, slug, text, author, source, source_url, year, category, context, " +
  "tags, source_type, status, submitted_by, likes, bookmarks, created_at";

// PUBLISHED quotes only — legacy cache; public routes should use published-snapshot.ts.
export async function getRuntimeQuotes() {
  if (runtimeQuotesCache && runtimeQuotesCache.expiresAt >= Date.now()) {
    recordRuntimeQuotesCacheHit();
    return runtimeQuotesCache.rows;
  }
  if (!runtimeQuotesCache || runtimeQuotesCache.expiresAt < Date.now()) {
    try {
      const { rows } = await pool.query(
        `SELECT ${LIST_COLS} FROM runtime_quotes WHERE status = 'published' ORDER BY created_at DESC`
      );
      const mapped = rows.map((r: any) => ({ ...r, tags: r.tags ?? [] }));
      recordRuntimeQuotesCacheMiss(mapped.length, approxJsonBytes(mapped));
      runtimeQuotesCache = {
        rows: mapped,
        expiresAt: Date.now() + RUNTIME_QUOTES_CACHE_TTL_MS,
      };
    } catch (e: any) {
      // DB unavailable — serve the stale cache if we have one, else an empty list,
      // so seed quotes / SSR / OG keep working through a Neon outage instead of
      // 500ing. Short negative-cache TTL avoids hammering a down database.
      console.error("[db] runtime_quotes read failed; serving cached/empty:", e?.message);
      runtimeQuotesCache = {
        rows: runtimeQuotesCache?.rows ?? [],
        expiresAt: Date.now() + 30_000,
      };
    }
  }
  return runtimeQuotesCache.rows;
}

// ALL statuses (incl. pending/rejected) — admin moderation queue only. Not
// cached: it's low-frequency and must reflect moderation actions immediately.
export async function getAllRuntimeQuotes() {
  const { rows } = await pool.query(
    `SELECT ${LIST_COLS} FROM runtime_quotes ORDER BY created_at DESC`
  );
  return rows.map((r: any) => ({ ...r, tags: r.tags ?? [] }));
}

export interface AdminQuotesQuery {
  status?: string;
  sourceType?: string;
  category?: string;
  search?: string;
  page?: number;
  limit?: number;
}

/** Paginated admin moderation queue — avoids loading 50k+ rows at once. */
export async function getAllRuntimeQuotesPaginated(opts: AdminQuotesQuery = {}) {
  const page = Math.max(1, opts.page ?? 1);
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const offset = (page - 1) * limit;
  const where: string[] = [];
  const params: any[] = [];
  let i = 1;

  if (opts.status && opts.status !== "all") {
    where.push(`status = $${i++}`);
    params.push(opts.status);
  }
  if (opts.sourceType) {
    where.push(`source_type = $${i++}`);
    params.push(opts.sourceType);
  }
  if (opts.category) {
    where.push(`category = $${i++}`);
    params.push(opts.category);
  }
  if (opts.search?.trim()) {
    where.push(`(text ILIKE $${i} OR author ILIKE $${i} OR source ILIKE $${i})`);
    params.push(`%${opts.search.trim()}%`);
    i++;
  }

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS n FROM runtime_quotes ${whereSql}`,
    params
  );
  const total = countRes.rows[0]?.n ?? 0;
  // ai_flag_* is added here rather than to LIST_COLS: the moderation queue needs
  // it, but LIST_COLS also feeds the public snapshot, where an internal
  // proofreading note has no business being served.
  const { rows } = await pool.query(
    `SELECT ${LIST_COLS}, ai_flag_suggestion, ai_flag_reason FROM runtime_quotes ${whereSql}
     ORDER BY created_at DESC LIMIT $${i++} OFFSET $${i++}`,
    [...params, limit, offset]
  );
  return {
    quotes: rows.map((r: any) => ({ ...r, tags: r.tags ?? [] })),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

/** Delete pending Wikiquote imports that were never published — cuts storage + admin load. */
export async function deletePendingWikiquoteQuotes(): Promise<number> {
  const { rowCount } = await pool.query(
    "DELETE FROM runtime_quotes WHERE status = 'pending' AND source_type = 'wikiquote'"
  );
  invalidateRuntimeQuotesCache([]); // pending quotes were never public
  return rowCount ?? 0;
}

// Counts per status — for admin stats, so we never fetch full rows just to count.
export async function getRuntimeQuoteStatusCounts(): Promise<Record<string, number>> {
  const { rows } = await pool.query<{ status: string; n: number }>(
    "SELECT status, COUNT(*)::int AS n FROM runtime_quotes GROUP BY status"
  );
  const out: Record<string, number> = {};
  for (const r of rows) out[r.status] = r.n;
  return out;
}

// Abuse guard for the public submit endpoint — caps submissions per user per day.
export async function countUserSubmissionsSince(userId: string, since: Date): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(
    "SELECT COUNT(*) FROM runtime_quotes WHERE submitted_by=$1 AND created_at >= $2",
    [userId, since]
  );
  return parseInt(rows[0].count, 10) || 0;
}

// ALL statuses (incl. pending/rejected) — the owner's own /me submissions list.
// The public profile filters this down to published-only itself.
export async function getRuntimeQuotesBySubmitter(userId: string) {
  const { rows } = await pool.query(
    `SELECT ${LIST_COLS} FROM runtime_quotes WHERE submitted_by=$1 ORDER BY created_at DESC`,
    [userId]
  );
  return rows.map((r: any) => ({ ...r, tags: r.tags ?? [] }));
}

export async function getRuntimeQuoteBySlug(slug: string) {
  const { rows } = await pool.query(
    "SELECT * FROM runtime_quotes WHERE slug=$1 OR id=$1", [slug]
  );
  return rows[0] ?? null;
}

// ANY status — used to resolve favourites/collection entries, which may point
// at a user's own pending quote as well as published ones.
export async function getRuntimeQuotesByIds(ids: string[]) {
  if (!ids.length) return [];
  const { rows } = await pool.query(
    `SELECT ${LIST_COLS} FROM runtime_quotes WHERE id = ANY($1::text[])`, [ids]
  );
  return rows.map((r: any) => ({ ...r, tags: r.tags ?? [] }));
}

// Fetch ONLY the enrichment JSONB for one quote. The insights endpoint is the
// sole consumer that needs enrichment; pulling just this column (instead of
// SELECT *) keeps repeated insight reads/polls off the Neon bandwidth budget.
export async function getRuntimeQuoteEnrichment(idOrSlug: string) {
  const { rows } = await pool.query(
    "SELECT enrichment FROM runtime_quotes WHERE slug=$1 OR id=$1", [idOrSlug]
  );
  return rows[0]?.enrichment ?? null;
}

export async function createRuntimeQuote(q: any) {
  const { rows } = await pool.query(
    `INSERT INTO runtime_quotes
     (id, slug, text, author, source, source_url, year, category, context, tags, source_type, status, submitted_by, text_normalized, ai_flag_suggestion, ai_flag_reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
    [q.id, q.slug, q.text, q.author, q.source ?? null, q.sourceUrl ?? null,
     q.year ?? null, q.category ?? null, q.context ?? null,
     q.tags ?? [], q.sourceType ?? "book", q.status ?? "pending", q.submittedBy ?? null,
     normalizeQuoteText(q.text), q.aiFlagSuggestion ?? null, q.aiFlagReason ?? null]
  );
  invalidateRuntimeQuotesCache([]); // brand-new quote: nothing cached at the CDN yet
  return rows[0];
}

export async function updateRuntimeQuote(id: string, fields: any) {
  const sets: string[] = [];
  const vals: any[] = [];
  let i = 1;
  const map: Record<string, string> = {
    text: "text", author: "author", source: "source", sourceUrl: "source_url",
    year: "year", category: "category", context: "context", tags: "tags",
    sourceType: "source_type", status: "status", enrichment: "enrichment",
    likes: "likes", bookmarks: "bookmarks",
  };
  for (const [k, col] of Object.entries(map)) {
    if (fields[k] !== undefined) { sets.push(`${col}=$${i++}`); vals.push(fields[k]); }
  }
  if (fields.text !== undefined) { sets.push(`text_normalized=$${i++}`); vals.push(normalizeQuoteText(fields.text)); }
  if (!sets.length) return getRuntimeQuoteBySlug(id);
  vals.push(id);
  const { rows } = await pool.query(
    `UPDATE runtime_quotes SET ${sets.join(",")} WHERE id=$${i} OR slug=$${i} RETURNING *`, vals
  );
  // `enrichment` (Deep Dive) is not part of the published snapshot (LIST_COLS),
  // so an enrichment-only save must not trigger a full ~4 MB snapshot re-read
  // from Neon. The AI batch saves one every 20 min, which did exactly that.
  const onlyEnrichment = Object.keys(fields).every((k) => k === "enrichment" || fields[k] === undefined);
  if (!onlyEnrichment) invalidateRuntimeQuotesCache(rows[0] ? [rows[0].slug] : []);
  return rows[0] ?? null;
}

export async function deleteRuntimeQuote(id: string) {
  const { rows } = await pool.query("DELETE FROM runtime_quotes WHERE id=$1 RETURNING slug", [id]);
  invalidateRuntimeQuotesCache(rows.map((r: any) => r.slug));
}

/** Apply shared attributes (category, source, sourceUrl, year, extra tags) to many runtime quotes at once. */
export async function bulkEditRuntimeQuotes(
  ids: string[],
  fields: { category?: string; source?: string; sourceUrl?: string; year?: number; addTags?: string[] }
): Promise<number> {
  if (!ids.length) return 0;
  const { category, source, sourceUrl, year, addTags } = fields;
  const { rowCount } = await pool.query(
    `UPDATE runtime_quotes SET
       category   = COALESCE($2, category),
       source     = COALESCE($3, source),
       source_url = COALESCE($4, source_url),
       year       = COALESCE($6, year),
       tags       = CASE WHEN $5::text[] IS NOT NULL
                          THEN (SELECT ARRAY(SELECT DISTINCT unnest(tags || $5::text[])))
                          ELSE tags END
     WHERE id = ANY($1::text[])`,
    [ids, category || null, source || null, sourceUrl || null, addTags && addTags.length ? addTags : null,
     typeof year === "number" ? year : null]
  );
  invalidateRuntimeQuotesCache();
  return rowCount ?? 0;
}

/** Set status on many runtime quotes in a single query (by id list or by current-status filter). */
export async function bulkSetRuntimeQuoteStatus(
  newStatus: string,
  opts: { ids?: string[]; whereStatus?: string; whereSourceType?: string; whereCategory?: string }
): Promise<number> {
  const where: string[] = [];
  const params: any[] = [newStatus];
  if (opts.ids && opts.ids.length) { params.push(opts.ids); where.push(`id = ANY($${params.length}::text[])`); }
  if (opts.whereStatus)     { params.push(opts.whereStatus);     where.push(`status = $${params.length}`); }
  if (opts.whereSourceType) { params.push(opts.whereSourceType); where.push(`source_type = $${params.length}`); }
  if (opts.whereCategory)   { params.push(opts.whereCategory);   where.push(`category = $${params.length}`); }
  if (where.length === 0) return 0;
  const { rowCount } = await pool.query(
    `UPDATE runtime_quotes SET status=$1 WHERE ${where.join(" AND ")}`, params
  );
  invalidateRuntimeQuotesCache();
  return rowCount ?? 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// COMMENTS / DISCUSSIONS
// ─────────────────────────────────────────────────────────────────────────────

export async function getComments(quoteId: string) {
  try {
    const { rows } = await pool.query(
      "SELECT * FROM comments WHERE quote_id=$1 ORDER BY created_at ASC", [quoteId]
    );
    return rows;
  } catch (e: any) {
    // A failed read shouldn't break the discussion view — return no comments.
    console.error("[db] comments read failed; returning none:", e?.message);
    return [];
  }
}

export async function createComment(c: {
  id: string; quoteId: string; userId?: string; displayName: string;
  avatar?: string; text: string; anonymous?: boolean;
}) {
  const { rows } = await pool.query(
    `INSERT INTO comments (id, quote_id, user_id, display_name, avatar, text, anonymous)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [c.id, c.quoteId, c.userId ?? null, c.displayName,
     c.avatar ?? null, c.text, c.anonymous ?? false]
  );
  return rows[0];
}

export async function likeComment(commentId: string) {
  const { rows } = await pool.query(
    "UPDATE comments SET likes = likes + 1 WHERE id=$1 RETURNING likes", [commentId]
  );
  return rows[0]?.likes ?? 0;
}

export async function deleteComment(commentId: string) {
  await pool.query("DELETE FROM comments WHERE id=$1", [commentId]);
}

export async function getAllComments() {
  const { rows } = await pool.query(
    "SELECT * FROM comments ORDER BY created_at DESC LIMIT 200"
  );
  return rows;
}

// ─────────────────────────────────────────────────────────────────────────────
// SUBSCRIBERS
// ─────────────────────────────────────────────────────────────────────────────

function mapSubscriber(row: any) {
  if (!row) return row;
  return {
    id: String(row.id),
    email: row.email,
    name: row.name || "Commarade",
    source: row.source,
    status: row.status,
    subscribedAt: row.subscribed_at,
    unsubscribedAt: row.unsubscribed_at,
  };
}

/** Inserts a new subscriber, or re-activates an existing one (resets status to 'subscribed'). */
export async function addSubscriber(email: string, name?: string, source = "footer") {
  try {
    const { rows } = await pool.query(
      `INSERT INTO subscribers (email, name, source, status)
       VALUES ($1,$2,$3,'subscribed')
       ON CONFLICT (email) DO UPDATE SET
         name=COALESCE(EXCLUDED.name, subscribers.name),
         status='subscribed', unsubscribed_at=NULL
       RETURNING *`,
      [email.toLowerCase(), name || null, source]
    );
    return mapSubscriber(rows[0]);
  } catch { return null; }
}

export async function getAllSubscribers() {
  const { rows } = await pool.query(
    "SELECT * FROM subscribers ORDER BY subscribed_at DESC"
  );
  return rows.map(mapSubscriber);
}

export async function getSubscriberCount() {
  const { rows } = await pool.query<{ count: string }>("SELECT COUNT(*) FROM subscribers");
  return parseInt(rows[0].count, 10) || 0;
}

export async function getUserCountByRole(role: string) {
  const { rows } = await pool.query<{ count: string }>(
    "SELECT COUNT(*) FROM users WHERE role = $1", [role]
  );
  return parseInt(rows[0].count, 10) || 0;
}

export async function getSubscriberByEmail(email: string) {
  const { rows } = await pool.query(
    "SELECT * FROM subscribers WHERE LOWER(email)=LOWER($1)", [email]
  );
  return mapSubscriber(rows[0]) ?? null;
}

export async function setSubscriberStatus(idOrEmail: string, status: "subscribed" | "unsubscribed" | "spam") {
  const { rows } = await pool.query(
    `UPDATE subscribers SET status=$1, unsubscribed_at=CASE WHEN $1='subscribed' THEN NULL ELSE now() END
     WHERE id::text=$2 OR LOWER(email)=LOWER($2) RETURNING *`,
    [status, idOrEmail]
  );
  return mapSubscriber(rows[0]) ?? null;
}

// ─────────────────────────────────────────────────────────────────────────────
// INSIGHTS CACHE
// ─────────────────────────────────────────────────────────────────────────────

export async function getInsight(quoteId: string) {
  try {
    const { rows } = await pool.query(
      "SELECT data FROM insights_cache WHERE quote_id=$1", [quoteId]
    );
    return rows[0]?.data ?? null;
  } catch (e: any) {
    // A failed cache read should behave as a cache miss, not hang/500 the request.
    console.error("[db] insights_cache read failed; treating as miss:", e?.message);
    return null;
  }
}

// Which quotes already have saved AI output — two cheap queries instead of one
// lookup per quote (used by the background AI batch).
export async function getAICoverage(): Promise<{ insightIds: Set<string>; cpIds: Set<string> }> {
  const [cache, rq] = await Promise.all([
    pool.query<{ quote_id: string }>("SELECT quote_id FROM insights_cache"),
    pool.query<{ id: string }>("SELECT id FROM runtime_quotes WHERE enrichment IS NOT NULL"),
  ]);
  const insightIds = new Set<string>(rq.rows.map((r) => r.id));
  const cpIds = new Set<string>();
  for (const { quote_id } of cache.rows) {
    if (quote_id.startsWith("cp:")) cpIds.add(quote_id.slice(3));
    else if (!quote_id.includes(":")) insightIds.add(quote_id);
  }
  return { insightIds, cpIds };
}

export async function setInsight(quoteId: string, data: object) {
  await pool.query(
    `INSERT INTO insights_cache (quote_id, data) VALUES ($1,$2)
     ON CONFLICT (quote_id) DO UPDATE SET data=EXCLUDED.data, created_at=now()`,
    [quoteId, JSON.stringify(data)]
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// AI CONFIG (admin-set provider + API keys; singleton row id=1)
// ─────────────────────────────────────────────────────────────────────────────

export interface AIConfigRow {
  provider: string;
  gemini_key: string | null;
  openai_key: string | null;
  gemini_model: string | null;
  openai_model: string | null;
  groq_key?: string | null;
  groq_model?: string | null;
  updated_at: string;
}

export async function getAIConfig(): Promise<AIConfigRow | null> {
  const { rows } = await pool.query<AIConfigRow>("SELECT * FROM ai_config WHERE id = 1");
  return rows[0] ?? null;
}

// Partial update — only the provided fields change (undefined = leave as-is),
// so rotating one key never wipes the other.
export async function upsertAIConfig(fields: {
  provider?: string;
  geminiKey?: string;
  openaiKey?: string;
  groqKey?: string;
  geminiModel?: string;
  openaiModel?: string;
  groqModel?: string;
}): Promise<AIConfigRow> {
  const { rows } = await pool.query<AIConfigRow>(
    `INSERT INTO ai_config (id, provider, gemini_key, openai_key, gemini_model, openai_model, groq_key, groq_model, updated_at)
     VALUES (1, COALESCE($1,'gemini'), $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (id) DO UPDATE SET
       provider     = COALESCE($1, ai_config.provider),
       gemini_key   = COALESCE($2, ai_config.gemini_key),
       openai_key   = COALESCE($3, ai_config.openai_key),
       gemini_model = COALESCE($4, ai_config.gemini_model),
       openai_model = COALESCE($5, ai_config.openai_model),
       groq_key     = COALESCE($6, ai_config.groq_key),
       groq_model   = COALESCE($7, ai_config.groq_model),
       updated_at   = now()
     RETURNING *`,
    [
      fields.provider ?? null,
      fields.geminiKey ?? null,
      fields.openaiKey ?? null,
      fields.geminiModel ?? null,
      fields.openaiModel ?? null,
      fields.groqKey ?? null,
      fields.groqModel ?? null,
    ],
  );
  return rows[0];
}

// ─────────────────────────────────────────────────────────────────────────────
// ANATOMY (admin-curated deep context per quote)
// ─────────────────────────────────────────────────────────────────────────────

// Cheap cached set of quote ids that have an enabled anatomy — drives the
// "has anatomy" badge on cards everywhere without bloating quote payloads.
let anatomyIdsCache: { ids: string[]; expiresAt: number } | null = null;
const ANATOMY_IDS_CACHE_TTL_MS = 30_000;

function invalidateAnatomyIdsCache() {
  anatomyIdsCache = null;
}

export async function getAnatomy(quoteId: string) {
  const { rows } = await pool.query(
    "SELECT data, enabled FROM anatomies WHERE quote_id=$1", [quoteId]
  );
  return rows[0] ?? null;
}

export async function upsertAnatomy(quoteId: string, data: object, enabled: boolean) {
  await pool.query(
    `INSERT INTO anatomies (quote_id, data, enabled) VALUES ($1,$2,$3)
     ON CONFLICT (quote_id) DO UPDATE SET data=EXCLUDED.data, enabled=EXCLUDED.enabled, updated_at=now()`,
    [quoteId, JSON.stringify(data), enabled]
  );
  invalidateAnatomyIdsCache();
}

export async function getAnatomyQuoteIds(): Promise<string[]> {
  if (!anatomyIdsCache || anatomyIdsCache.expiresAt < Date.now()) {
    const { rows } = await pool.query("SELECT quote_id FROM anatomies WHERE enabled=true");
    anatomyIdsCache = {
      ids: rows.map((r: any) => r.quote_id),
      expiresAt: Date.now() + ANATOMY_IDS_CACHE_TTL_MS,
    };
  }
  return anatomyIdsCache.ids;
}

// ─────────────────────────────────────────────────────────────────────────────
// QUOTE LIKES (prevents double-liking)
// ─────────────────────────────────────────────────────────────────────────────

export async function toggleQuoteLike(userId: string, quoteId: string): Promise<boolean> {
  const { rows } = await pool.query(
    "SELECT 1 FROM quote_likes WHERE user_id=$1 AND quote_id=$2", [userId, quoteId]
  );
  if (rows.length > 0) {
    await pool.query("DELETE FROM quote_likes WHERE user_id=$1 AND quote_id=$2", [userId, quoteId]);
    return false; // unliked
  } else {
    await pool.query("INSERT INTO quote_likes (user_id, quote_id) VALUES ($1,$2)", [userId, quoteId]);
    return true;  // liked
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// SOCIAL CONTENT (saved 4-card bundles, admin-generated)
// ─────────────────────────────────────────────────────────────────────────────

export interface SocialContentRow {
  quote_id: string;
  context: string | null;
  author_line: string | null;
  author_bio: string | null;
  counterpoint: string | null;
  created_at: string;
  updated_at: string;
}

export async function upsertSocialContent(
  quoteId: string,
  fields: { context?: string; authorLine?: string; authorBio?: string; counterpoint?: string },
) {
  const { rows } = await pool.query<SocialContentRow>(
    `INSERT INTO social_content (quote_id, context, author_line, author_bio, counterpoint)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (quote_id) DO UPDATE SET
       context      = EXCLUDED.context,
       author_line  = EXCLUDED.author_line,
       author_bio   = EXCLUDED.author_bio,
       counterpoint = EXCLUDED.counterpoint,
       updated_at   = now()
     RETURNING *`,
    [quoteId, fields.context ?? null, fields.authorLine ?? null, fields.authorBio ?? null, fields.counterpoint ?? null],
  );
  return rows[0];
}

export async function getSocialContent(quoteId: string): Promise<SocialContentRow | null> {
  const { rows } = await pool.query<SocialContentRow>(
    "SELECT * FROM social_content WHERE quote_id=$1", [quoteId],
  );
  return rows[0] ?? null;
}

// Lightweight list for the dashboard: join to runtime_quotes for the headline text,
// but seed quotes (not in runtime_quotes) keep just their id — the client fills the
// rest from the loaded quote list it already has.
export async function listSocialContent() {
  const { rows } = await pool.query(
    `SELECT sc.quote_id, sc.created_at, sc.updated_at,
            rq.text AS quote_text, rq.author AS quote_author, rq.slug AS quote_slug
       FROM social_content sc
       LEFT JOIN runtime_quotes rq ON rq.id = sc.quote_id
      ORDER BY sc.updated_at DESC`,
  );
  return rows;
}

export async function deleteSocialContent(quoteId: string): Promise<boolean> {
  const { rowCount } = await pool.query("DELETE FROM social_content WHERE quote_id=$1", [quoteId]);
  return (rowCount ?? 0) > 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// FAVORITES (up to 5 per user, ordered — quote_id may point at a runtime_quotes
// row or a static seed quote from src/data/quotes.ts, so deliberately no FK)
// ─────────────────────────────────────────────────────────────────────────────

export interface DbFavorite {
  user_id: string;
  quote_id: string;
  position: number;
  created_at: string;
}

export async function getFavorites(userId: string): Promise<DbFavorite[]> {
  const { rows } = await pool.query<DbFavorite>(
    "SELECT * FROM user_favorites WHERE user_id=$1 ORDER BY position ASC", [userId]
  );
  return rows;
}

// Replaces the user's full favourites list — quoteIds order becomes position
// order. Used for add/remove/reorder alike so there's one source of truth for
// list shape; callers enforce the max-of-5 before calling this.
export async function setFavorites(userId: string, quoteIds: string[]): Promise<DbFavorite[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM user_favorites WHERE user_id=$1", [userId]);
    for (let i = 0; i < quoteIds.length; i++) {
      await client.query(
        "INSERT INTO user_favorites (user_id, quote_id, position) VALUES ($1,$2,$3)",
        [userId, quoteIds[i], i]
      );
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
  return getFavorites(userId);
}

// ─────────────────────────────────────────────────────────────────────────────
// COLLECTIONS (user-owned, per-collection is_public — default private)
// ─────────────────────────────────────────────────────────────────────────────

export interface DbCollection {
  id: string;
  user_id: string;
  name: string;
  description: string;
  is_public: boolean;
  position: number;
  created_at: string;
  quote_ids: string[];
}

// Every consumer needs quote membership to render a collection, so quote_ids
// is aggregated in-query (one round trip) rather than N+1'd per collection.
const COLLECTION_QUOTE_IDS_SUBQUERY = `COALESCE(
  (SELECT array_agg(cq.quote_id ORDER BY cq.position) FROM collection_quotes cq WHERE cq.collection_id = c.id),
  '{}'
) AS quote_ids`;

export async function getCollections(userId: string): Promise<DbCollection[]> {
  const { rows } = await pool.query<DbCollection>(
    `SELECT c.*, ${COLLECTION_QUOTE_IDS_SUBQUERY} FROM collections c
     WHERE c.user_id=$1 ORDER BY c.position ASC, c.created_at ASC`,
    [userId]
  );
  return rows;
}

export async function getPublicCollections(userId: string): Promise<DbCollection[]> {
  const { rows } = await pool.query<DbCollection>(
    `SELECT c.*, ${COLLECTION_QUOTE_IDS_SUBQUERY} FROM collections c
     WHERE c.user_id=$1 AND c.is_public=true ORDER BY c.position ASC, c.created_at ASC`,
    [userId]
  );
  return rows;
}

export async function createCollection(c: {
  id: string; userId: string; name: string; description?: string;
  isPublic?: boolean; position?: number;
}): Promise<DbCollection> {
  const { rows } = await pool.query<Omit<DbCollection, "quote_ids">>(
    `INSERT INTO collections (id, user_id, name, description, is_public, position)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [c.id, c.userId, c.name, c.description ?? "", c.isPublic ?? false, c.position ?? 0]
  );
  return { ...rows[0], quote_ids: [] }; // brand new — can't have quotes yet
}

// Scoped by userId — doubles as the ownership check callers need before
// mutating a collection's quotes.
export async function getCollectionById(id: string, userId: string): Promise<DbCollection | null> {
  const { rows } = await pool.query<DbCollection>(
    `SELECT c.*, ${COLLECTION_QUOTE_IDS_SUBQUERY} FROM collections c WHERE c.id=$1 AND c.user_id=$2`,
    [id, userId]
  );
  return rows[0] ?? null;
}

// Unscoped by owner, but requires is_public=true — for the public profile's
// lazy per-collection quote fetch.
export async function getPublicCollectionById(id: string): Promise<DbCollection | null> {
  const { rows } = await pool.query<DbCollection>(
    `SELECT c.*, ${COLLECTION_QUOTE_IDS_SUBQUERY} FROM collections c WHERE c.id=$1 AND c.is_public=true`,
    [id]
  );
  return rows[0] ?? null;
}

export async function updateCollection(id: string, userId: string, fields: Partial<{
  name: string; description: string; isPublic: boolean; position: number;
}>): Promise<DbCollection | null> {
  const sets: string[] = [];
  const vals: any[] = [];
  let i = 1;
  if (fields.name        !== undefined) { sets.push(`name=$${i++}`);        vals.push(fields.name); }
  if (fields.description !== undefined) { sets.push(`description=$${i++}`); vals.push(fields.description); }
  if (fields.isPublic    !== undefined) { sets.push(`is_public=$${i++}`);   vals.push(fields.isPublic); }
  if (fields.position    !== undefined) { sets.push(`position=$${i++}`);    vals.push(fields.position); }
  if (sets.length) {
    vals.push(id, userId);
    await pool.query(
      `UPDATE collections SET ${sets.join(", ")} WHERE id=$${i++} AND user_id=$${i}`, vals
    );
  }
  return getCollectionById(id, userId);
}

export async function deleteCollection(id: string, userId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    "DELETE FROM collections WHERE id=$1 AND user_id=$2", [id, userId]
  );
  return (rowCount ?? 0) > 0;
}

export async function addQuoteToCollection(collectionId: string, quoteId: string): Promise<void> {
  const { rows } = await pool.query<{ max: number | null }>(
    "SELECT MAX(position) AS max FROM collection_quotes WHERE collection_id=$1", [collectionId]
  );
  const nextPosition = (rows[0]?.max ?? -1) + 1;
  await pool.query(
    `INSERT INTO collection_quotes (collection_id, quote_id, position)
     VALUES ($1,$2,$3) ON CONFLICT (collection_id, quote_id) DO NOTHING`,
    [collectionId, quoteId, nextPosition]
  );
}

export async function removeQuoteFromCollection(collectionId: string, quoteId: string): Promise<void> {
  await pool.query(
    "DELETE FROM collection_quotes WHERE collection_id=$1 AND quote_id=$2", [collectionId, quoteId]
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// QUOTE VIEWS (internal counter — see the dedup guard in server.ts)
// ─────────────────────────────────────────────────────────────────────────────

/** Upsert +1. Callers fire-and-forget this — it must never block a page render. */
export async function incrementQuoteView(quoteId: string): Promise<void> {
  await pool.query(
    `INSERT INTO quote_views (quote_id, view_count, updated_at)
     VALUES ($1, 1, now())
     ON CONFLICT (quote_id)
     DO UPDATE SET view_count = quote_views.view_count + 1, updated_at = now()`,
    [quoteId]
  );
}

export interface TopViewedRow {
  quote_id: string;
  view_count: number;
  updated_at: string;
  slug: string | null;
  text: string | null;
  author: string | null;
  likes: number | null;
  bookmarks: number | null;
  status: string | null;
}

// LEFT JOIN so rows whose quote_id belongs to a static seed quote still come
// back (with null quote columns) — the caller fills those in from the seed
// array, which lives outside the database.
// ─────────────────────────────────────────────────────────────────────────────
// PROOFREADING (advisory flags — never auto-applied)
// ─────────────────────────────────────────────────────────────────────────────

export interface DbAuditFlag {
  quote_id: string;
  original_text: string;
  suggested_text: string;
  reason: string;
  status: string;
  created_at: string;
}

/** Rows the audit still needs to look at, oldest first. */
export async function getQuotesToAudit(limit: number, sourceType?: string) {
  const params: any[] = [];
  const where: string[] = ["rq.status <> 'rejected'"];
  if (sourceType) { params.push(sourceType); where.push(`rq.source_type = $${params.length}`); }
  params.push(limit);
  const { rows } = await pool.query<{ id: string; text: string }>(
    `SELECT rq.id, rq.text FROM runtime_quotes rq
       LEFT JOIN quote_audit_flags f ON f.quote_id = rq.id
      WHERE ${where.join(" AND ")} AND f.quote_id IS NULL
      ORDER BY rq.created_at ASC
      LIMIT $${params.length}`,
    params
  );
  return rows;
}

/** Count of not-yet-audited quotes, for progress reporting. */
export async function countQuotesToAudit(sourceType?: string): Promise<number> {
  const params: any[] = [];
  const where: string[] = ["rq.status <> 'rejected'"];
  if (sourceType) { params.push(sourceType); where.push(`rq.source_type = $${params.length}`); }
  const { rows } = await pool.query<{ n: string }>(
    `SELECT COUNT(*) n FROM runtime_quotes rq
       LEFT JOIN quote_audit_flags f ON f.quote_id = rq.id
      WHERE ${where.join(" AND ")} AND f.quote_id IS NULL`,
    params
  );
  return parseInt(rows[0].n, 10) || 0;
}

/**
 * Records one flag. Clean quotes are stored too (suggested === original) so a
 * re-run doesn't re-spend tokens on text that's already been checked — the
 * review UI only ever surfaces rows where the two differ.
 */
export async function upsertAuditFlag(f: {
  quoteId: string; originalText: string; suggestedText: string; reason: string; status?: string;
}): Promise<void> {
  await pool.query(
    `INSERT INTO quote_audit_flags (quote_id, original_text, suggested_text, reason, status)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (quote_id) DO UPDATE SET
       original_text=EXCLUDED.original_text, suggested_text=EXCLUDED.suggested_text,
       reason=EXCLUDED.reason, status=EXCLUDED.status, created_at=now()`,
    [f.quoteId, f.originalText, f.suggestedText, f.reason, f.status ?? "pending"]
  );
}

/** Only rows where the model actually proposed a change. */
export async function getAuditFlags(status = "pending"): Promise<(DbAuditFlag & {
  slug: string | null; author: string | null; quote_status: string | null;
})[]> {
  const { rows } = await pool.query(
    `SELECT f.*, rq.slug, rq.author, rq.status AS quote_status
       FROM quote_audit_flags f
       LEFT JOIN runtime_quotes rq ON rq.id = f.quote_id
      WHERE f.status = $1 AND f.suggested_text <> f.original_text
      ORDER BY f.created_at DESC
      LIMIT 500`,
    [status]
  );
  return rows;
}

export async function getAuditFlagCounts(): Promise<Record<string, number>> {
  const { rows } = await pool.query<{ status: string; n: number }>(
    `SELECT status, COUNT(*)::int n FROM quote_audit_flags
      WHERE suggested_text <> original_text GROUP BY status`
  );
  const out: Record<string, number> = {};
  for (const r of rows) out[r.status] = r.n;
  return out;
}

export async function getAuditFlag(quoteId: string): Promise<DbAuditFlag | null> {
  const { rows } = await pool.query<DbAuditFlag>(
    "SELECT * FROM quote_audit_flags WHERE quote_id=$1", [quoteId]
  );
  return rows[0] ?? null;
}

export async function setAuditFlagStatus(quoteId: string, status: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    "UPDATE quote_audit_flags SET status=$2 WHERE quote_id=$1", [quoteId, status]
  );
  return (rowCount ?? 0) > 0;
}

/** Clears a submission-time flag once an admin has dealt with it. */
export async function clearQuoteAiFlag(quoteId: string): Promise<void> {
  await pool.query(
    "UPDATE runtime_quotes SET ai_flag_suggestion=NULL, ai_flag_reason=NULL WHERE id=$1",
    [quoteId]
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// AD PLACEMENTS (monetisation)
// ─────────────────────────────────────────────────────────────────────────────

export interface DbAdPlacement {
  id: string;
  type: string;
  status: string;
  label: string;
  sponsor_name: string;
  sponsor_url: string;
  sponsor_label: string;
  headline: string;
  body: string;
  cta_text: string;
  image_url: string;
  placement: string;
  start_date: string | null;
  end_date: string | null;
  impressions: number;
  clicks: number;
  notes: string;
  created_at: string;
  quote_ids: string[];
}

// Aggregated in-query so a list of ads costs one round trip, not one per ad.
const AD_QUOTE_IDS_SUBQUERY = `COALESCE(
  (SELECT array_agg(apq.quote_id) FROM ad_placement_quotes apq WHERE apq.ad_id = a.id),
  '{}'
) AS quote_ids`;

export async function getAdPlacements(): Promise<DbAdPlacement[]> {
  const { rows } = await pool.query<DbAdPlacement>(
    `SELECT a.*, ${AD_QUOTE_IDS_SUBQUERY} FROM ad_placements a ORDER BY a.created_at DESC`
  );
  return rows;
}

export async function getAdPlacementById(id: string): Promise<DbAdPlacement | null> {
  const { rows } = await pool.query<DbAdPlacement>(
    `SELECT a.*, ${AD_QUOTE_IDS_SUBQUERY} FROM ad_placements a WHERE a.id=$1`, [id]
  );
  return rows[0] ?? null;
}

export interface AdPlacementInput {
  type: string; status?: string; label?: string;
  sponsorName?: string; sponsorUrl?: string; sponsorLabel?: string;
  headline?: string; body?: string; ctaText?: string; imageUrl?: string;
  placement?: string; startDate?: string | null; endDate?: string | null; notes?: string;
}

const AD_COLUMNS = [
  "type", "status", "label", "sponsor_name", "sponsor_url", "sponsor_label",
  "headline", "body", "cta_text", "image_url", "placement",
  "start_date", "end_date", "notes",
] as const;

function adValues(a: AdPlacementInput) {
  return [
    a.type, a.status ?? "draft", a.label ?? "",
    a.sponsorName ?? "", a.sponsorUrl ?? "", a.sponsorLabel ?? "",
    a.headline ?? "", a.body ?? "", a.ctaText ?? "", a.imageUrl ?? "",
    a.placement ?? "", a.startDate || null, a.endDate || null, a.notes ?? "",
  ];
}

// quoteIds is replaced wholesale rather than diffed — the set is small and a
// delete+insert inside one transaction is easier to reason about than a diff.
async function replaceAdQuotes(client: pg.PoolClient, adId: string, quoteIds: string[]) {
  await client.query("DELETE FROM ad_placement_quotes WHERE ad_id=$1", [adId]);
  for (const quoteId of quoteIds) {
    await client.query(
      "INSERT INTO ad_placement_quotes (ad_id, quote_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
      [adId, quoteId]
    );
  }
}

export async function createAdPlacement(
  id: string, input: AdPlacementInput, quoteIds: string[] = []
): Promise<DbAdPlacement> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO ad_placements (id, ${AD_COLUMNS.join(", ")})
       VALUES ($1, ${AD_COLUMNS.map((_, i) => `$${i + 2}`).join(", ")})`,
      [id, ...adValues(input)]
    );
    await replaceAdQuotes(client, id, quoteIds);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
  return (await getAdPlacementById(id))!;
}

export async function updateAdPlacement(
  id: string, input: AdPlacementInput, quoteIds?: string[]
): Promise<DbAdPlacement | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rowCount } = await client.query(
      `UPDATE ad_placements SET ${AD_COLUMNS.map((c, i) => `${c}=$${i + 2}`).join(", ")} WHERE id=$1`,
      [id, ...adValues(input)]
    );
    if (!rowCount) { await client.query("ROLLBACK"); return null; }
    if (quoteIds) await replaceAdQuotes(client, id, quoteIds);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
  return getAdPlacementById(id);
}

export async function deleteAdPlacement(id: string): Promise<boolean> {
  const { rowCount } = await pool.query("DELETE FROM ad_placements WHERE id=$1", [id]);
  return (rowCount ?? 0) > 0;
}

/**
 * The active ad targeting a given quote, if any. Null start/end dates mean
 * unbounded on that side. Newest wins so only one ad ever renders per quote.
 */
export async function getActiveAdForQuote(quoteId: string): Promise<DbAdPlacement | null> {
  const { rows } = await pool.query<DbAdPlacement>(
    `SELECT a.*, ${AD_QUOTE_IDS_SUBQUERY} FROM ad_placements a
       JOIN ad_placement_quotes apq ON apq.ad_id = a.id
      WHERE apq.quote_id = $1
        AND a.status = 'active'
        AND (a.start_date IS NULL OR a.start_date <= CURRENT_DATE)
        AND (a.end_date   IS NULL OR a.end_date   >= CURRENT_DATE)
      ORDER BY a.created_at DESC
      LIMIT 1`,
    [quoteId]
  );
  return rows[0] ?? null;
}

/** Fire-and-forget from the request path, same as quote view counting. */
export async function incrementAdImpression(adId: string): Promise<void> {
  await pool.query("UPDATE ad_placements SET impressions = impressions + 1 WHERE id=$1", [adId]);
}

/** Returns the destination url so the click handler can redirect. */
export async function recordAdClick(adId: string): Promise<string | null> {
  const { rows } = await pool.query<{ sponsor_url: string }>(
    "UPDATE ad_placements SET clicks = clicks + 1 WHERE id=$1 RETURNING sponsor_url",
    [adId]
  );
  return rows[0]?.sponsor_url || null;
}

export async function getTopViewedQuotes(limit = 50): Promise<TopViewedRow[]> {
  const { rows } = await pool.query<TopViewedRow>(
    `SELECT v.quote_id, v.view_count, v.updated_at,
            rq.slug, rq.text, rq.author, rq.likes, rq.bookmarks, rq.status
       FROM quote_views v
       LEFT JOIN runtime_quotes rq ON rq.id = v.quote_id
      WHERE rq.id IS NULL OR rq.status = 'published'
      ORDER BY v.view_count DESC, v.updated_at DESC
      LIMIT $1`,
    [Math.min(500, Math.max(1, limit))]
  );
  return rows;
}
