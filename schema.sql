-- Inverted Comma — full schema
-- Safe to re-run: all statements use IF NOT EXISTS / ON CONFLICT DO NOTHING

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ── Users ────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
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
  bookmarks_public    BOOLEAN NOT NULL DEFAULT false,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Migration for existing databases (idempotent):
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS bookmarks_public BOOLEAN NOT NULL DEFAULT false;

-- ── Authors ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS authors (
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
);

-- ── Runtime quotes (admin-added + user-submitted) ─────────────────────────────
CREATE TABLE IF NOT EXISTS runtime_quotes (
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
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  text_normalized TEXT
);
-- Migration for existing databases (idempotent):
ALTER TABLE runtime_quotes ADD COLUMN IF NOT EXISTS text_normalized TEXT;
-- Submission-time proofreading flags, surfaced during approve/reject review:
ALTER TABLE runtime_quotes ADD COLUMN IF NOT EXISTS ai_flag_suggestion TEXT;
ALTER TABLE runtime_quotes ADD COLUMN IF NOT EXISTS ai_flag_reason TEXT;
CREATE INDEX IF NOT EXISTS runtime_quotes_text_trgm_idx
  ON runtime_quotes USING gin (text_normalized gin_trgm_ops);

-- ── Comments ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS comments (
  id           TEXT PRIMARY KEY,
  quote_id     TEXT NOT NULL,
  user_id      TEXT REFERENCES users(id) ON DELETE SET NULL,
  display_name TEXT NOT NULL,
  avatar       TEXT,
  text         TEXT NOT NULL,
  anonymous    BOOLEAN NOT NULL DEFAULT false,
  likes        INTEGER NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS comments_quote_id_idx ON comments(quote_id);

-- ── Subscribers ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS subscribers (
  id               SERIAL PRIMARY KEY,
  email            TEXT NOT NULL UNIQUE,
  name             TEXT,
  source           TEXT NOT NULL DEFAULT 'footer',
  status           TEXT NOT NULL DEFAULT 'subscribed',
  subscribed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  unsubscribed_at  TIMESTAMPTZ
);

-- ── Insights / AI cache ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS insights_cache (
  quote_id   TEXT PRIMARY KEY,
  data       JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── Quote likes (one per user per quote) ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS quote_likes (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  quote_id   TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, quote_id)
);

-- ── Anatomy (admin-curated deep context per quote) ───────────────────────────
CREATE TABLE IF NOT EXISTS anatomies (
  quote_id   TEXT PRIMARY KEY,
  data       JSONB   NOT NULL,
  enabled    BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── Favorites (up to 5 per user, ordered) ────────────────────────────────────
-- quote_id has no FK — it may reference a runtime_quotes row or a static seed
-- quote from src/data/quotes.ts (same convention as quote_likes/comments).
CREATE TABLE IF NOT EXISTS user_favorites (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  quote_id   TEXT NOT NULL,
  position   INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, quote_id)
);
CREATE INDEX IF NOT EXISTS user_favorites_user_idx ON user_favorites(user_id, position);

-- ── Collections (user-owned, per-collection is_public — default private) ────
CREATE TABLE IF NOT EXISTS collections (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_public   BOOLEAN NOT NULL DEFAULT false,
  position    INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS collections_user_idx ON collections(user_id);

CREATE TABLE IF NOT EXISTS collection_quotes (
  collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  quote_id      TEXT NOT NULL,
  position      INTEGER NOT NULL DEFAULT 0,
  added_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (collection_id, quote_id)
);

-- ── Proofreading flags ───────────────────────────────────────────────────────
-- Advisory only: nothing is applied to a quote without an admin accepting it.
CREATE TABLE IF NOT EXISTS quote_audit_flags (
  quote_id       TEXT PRIMARY KEY,
  original_text  TEXT NOT NULL,
  suggested_text TEXT NOT NULL,
  reason         TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'pending',  -- 'pending' | 'accepted' | 'dismissed'
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS quote_audit_flags_status_idx ON quote_audit_flags(status);

-- ── Quote views (internal counter, separate from GA4) ────────────────────────
-- quote_id has no FK — it may reference a runtime_quotes row or a static seed
-- quote (same convention as quote_likes / user_favorites).
CREATE TABLE IF NOT EXISTS quote_views (
  quote_id   TEXT PRIMARY KEY,
  view_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── Monetisation ─────────────────────────────────────────────────────────────
-- An ad is either generic (placement set, no ad_placement_quotes rows) or
-- quote-targeted (rows present, placement empty). One table serves both.
CREATE TABLE IF NOT EXISTS ad_placements (
  id            TEXT PRIMARY KEY,
  type          TEXT NOT NULL,   -- 'sponsored_card' | 'banner' | 'affiliate' | 'newsletter_ad'
  status        TEXT NOT NULL DEFAULT 'draft',  -- 'active' | 'paused' | 'draft'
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
);

-- quote_id has no FK — may be a seed quote or a runtime_quotes row.
CREATE TABLE IF NOT EXISTS ad_placement_quotes (
  ad_id    TEXT NOT NULL REFERENCES ad_placements(id) ON DELETE CASCADE,
  quote_id TEXT NOT NULL,
  PRIMARY KEY (ad_id, quote_id)
);
CREATE INDEX IF NOT EXISTS ad_placement_quotes_quote_idx ON ad_placement_quotes(quote_id);
