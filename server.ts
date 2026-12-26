import express from "express";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import helmet from "helmet";
import compression from "compression";
import cors from "cors";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { z, ZodSchema } from "zod";

// @napi-rs/canvas — server-side PNG generation for OG images
let createCanvas: any = null;
let loadImage: any = null;
let GlobalFonts: any = null;
try {
  if (typeof navigator !== "undefined" && (navigator as any).userAgent === "Cloudflare-Workers") throw new Error("no native canvas on Workers");
  const canvasMod = await import("@napi-rs/canvas");
  createCanvas  = canvasMod.createCanvas;
  loadImage     = canvasMod.loadImage;
  GlobalFonts   = canvasMod.GlobalFonts;
  console.log("[og] @napi-rs/canvas loaded");
  // Server has no Georgia / Helvetica / Arial (Linux). Register metric-compatible
  // open fonts under those names so server-rendered cards match the browser ones:
  // Gelasio ≈ Georgia, Arimo ≈ Arial / Helvetica Neue.
  const fontDir = path.resolve(process.cwd(), "server-assets/fonts");
  const reg = (file: string, family: string) => {
    try { GlobalFonts.registerFromPath(path.join(fontDir, file), family); }
    catch (e) { console.warn(`[og] font ${file} not registered`, e); }
  };
  for (const fam of ["Georgia", "Times New Roman", "serif"]) {
    for (const f of ["gelasio-latin-400-normal", "gelasio-latin-400-italic", "gelasio-latin-700-normal", "gelasio-latin-700-italic"]) reg(`${f}.woff2`, fam);
  }
  for (const fam of ["Helvetica Neue", "Arial", "sans-serif"]) {
    for (const f of ["arimo-latin-400-normal", "arimo-latin-700-normal"]) reg(`${f}.woff2`, fam);
  }
  // logo.svg sets its wordmark in Avenir; Nunito Sans is the closest open match.
  for (const fam of ["Avenir", "Avenir-Roman"]) reg("nunito-sans-latin-400-normal.woff2", fam);
} catch { console.warn("[og] @napi-rs/canvas not available — OG images come from pre-rendered files"); }

import {
  drawQuoteCard, drawTextCard, setCanvasFactory, setRenderScale, type TextCardContent,
  FORMATS as CARD_FORMATS, THEMES as CARD_THEMES,
  type Format as CardFormat, type Theme as CardTheme,
} from "./src/lib/quoteCard";
import { GoogleGenAI } from "@google/genai";
import OpenAI from "openai";
import { getEnrichedQuotes, AVAILABLE_TAGS } from "./src/data/quotes.ts";
import { DiscussionStore, Comment } from "./src/types.ts";

// Auth: PBKDF2 (Web Crypto) password hashes + jwt
import { hashPassword, verifyPassword, needsRehash } from "./password.ts";
let jwt: any = null;
try { jwt = (await import("jsonwebtoken")).default; } catch { console.warn("[auth] jsonwebtoken not installed — run: npm install jsonwebtoken @types/jsonwebtoken"); }

// Google OAuth — server-side ID token verification against Google's public keys
// (jose works on Node and on Cloudflare Workers; google-auth-library does not).
import { createRemoteJWKSet, jwtVerify } from "jose";
const GOOGLE_JWKS = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
async function verifyGoogleIdToken(idToken: string, audience: string): Promise<any> {
  const { payload } = await jwtVerify(idToken, GOOGLE_JWKS, {
    audience,
    issuer: ["https://accounts.google.com", "accounts.google.com"],
  });
  return payload;
}

/** True inside a Cloudflare Worker (workerd), false on Node. */
export const IS_WORKER = typeof navigator !== "undefined" && (navigator as any).userAgent === "Cloudflare-Workers";

dotenv.config();

// ── Database ──────────────────────────────────────────────────────────────────
import {
  testConnection, runMigrations,
  getUserById, getUserByEmail, getUserByHandle, getAllUsers,
  createUser, updateUser, deleteUser, toggleBookmark, addSubmittedQuoteId,
  getAuthorBySlug, getAllAuthors, upsertAuthor,
  getAllRuntimeQuotesPaginated, getRuntimeQuoteStatusCounts,
  getRuntimeQuoteBySlug, getRuntimeQuoteEnrichment, createRuntimeQuote,
  updateRuntimeQuote, deleteRuntimeQuote, bulkSetRuntimeQuoteStatus, bulkEditRuntimeQuotes,
  deletePendingWikiquoteQuotes, countUserSubmissionsSince, getRuntimeQuotesBySubmitter,
  findSimilarQuote, getFavorites, setFavorites, getRuntimeQuotesByIds,
  incrementQuoteView, getTopViewedQuotes,
  getAdPlacements, createAdPlacement, updateAdPlacement, deleteAdPlacement,
  getActiveAdForQuote, incrementAdImpression, recordAdClick, type DbAdPlacement,
  getQuotesToAudit, countQuotesToAudit, upsertAuditFlag, getAuditFlags,
  getAuditFlagCounts, getAuditFlag, setAuditFlagStatus, clearQuoteAiFlag,
  getCollections, getPublicCollections, getCollectionById, getPublicCollectionById, createCollection,
  updateCollection, deleteCollection, addQuoteToCollection, removeQuoteFromCollection,
  type DbCollection,
  getComments, createComment, likeComment, deleteComment, getAllComments,
  addSubscriber, getAllSubscribers, setSubscriberStatus,
  getUserCount, getSubscriberCount, getUserCountByRole,
  getInsight, setInsight, getAICoverage,
  getAnatomy, upsertAnatomy, getAnatomyQuoteIds,
  toggleQuoteLike,
  upsertSocialContent, getSocialContent, listSocialContent, deleteSocialContent,
  getAIConfig, upsertAIConfig,
} from "./db.ts";
import { sendVerificationEmail, sendWelcomeEmail, sendSubscriberWelcomeEmail, type WelcomeQuote } from "./email.ts";
import { importWikiquote, importStatus } from "./wikiquote.ts";
import {
  getPublishedSnapshot,
  getPublishedTagsIndex,
  getPublishedQuotesByAuthorSlug,
  getPublishedQuotesByTag,
  getTopAuthors,
  authorSlug,
  resolvePublishedQuote,
  paginateQuotesList,
  normalizeDbRow,
  buildTagsIndex,
  type QuotesQueryParams,
} from "./published-snapshot.ts";
import {
  escapeHtml, quotePageHtml, authorPageHtml, tagPageHtml, indexPageHtml, initialDataTag, PAGE_LIST_LIMIT,
} from "./page-content.ts";
import { booksForQuote } from "./quote-books.ts";
import { getEgressMetrics, recordEndpointDbRead } from "./egress-metrics.ts";
import { purgeQuotes, quoteCacheTag } from "./cdn-purge.ts";
import { ogAssetPath } from "./og-asset-path.ts";
import { usageCounter, startUsageMonitor, getUsage } from "./usage-monitor.ts";

const app = express();
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const IS_PROD = process.env.NODE_ENV === "production";
// Render (and any CDN in front of it) are reverse proxies. Without this every
// visitor shares the proxy's IP, so rate limits act globally and
// express-rate-limit logs ERR_ERL_UNEXPECTED_X_FORWARDED_FOR.
app.set("trust proxy", Number(process.env.TRUST_PROXY_HOPS ?? 1));

// ── Compression: gzip/brotli all responses — JSON quote payloads shrink ~70-80%,
// the single biggest lever on Neon egress short of paginating /api/quotes.
// Counts bytes actually sent (post-compression) for the free-tier usage alarm.
app.use(usageCounter());
// On Workers, Cloudflare compresses at the edge; doing it here would only burn
// the 10 ms CPU budget.
if (!IS_WORKER) app.use(compression());

// ── Security: HTTP headers ────────────────────────────────────────────────────
app.use(helmet({
  contentSecurityPolicy: IS_PROD ? {
    directives: {
      defaultSrc:     ["'self'"],
      // Google Identity Services: script + iframe + xhr + button styles
      // Cloudflare Turnstile: bot/spam protection on forms
      // Google Analytics (gtag.js): script from googletagmanager, hits sent to
      // google-analytics — the regional subdomains (region1.google-analytics.com
      // etc.) are why those two entries are wildcarded.
      // Cloudflare Web Analytics: script from static.cloudflareinsights.com, hits
      // sent to cloudflareinsights.com (src/lib/visitCount.ts).
      scriptSrc:      ["'self'", "'unsafe-inline'", "https://accounts.google.com", "https://challenges.cloudflare.com", "https://www.googletagmanager.com", "https://static.cloudflareinsights.com"],
      styleSrc:       ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://accounts.google.com"],
      fontSrc:        ["'self'", "https://fonts.gstatic.com", "data:"],
      imgSrc:         ["'self'", "data:", "https:"],
      connectSrc:     ["'self'", "https://generativelanguage.googleapis.com", "https://accounts.google.com", "https://challenges.cloudflare.com", "https://www.googletagmanager.com", "https://www.google-analytics.com", "https://*.google-analytics.com", "https://*.analytics.google.com", "https://cloudflareinsights.com"],
      frameSrc:       ["'self'", "https://accounts.google.com", "https://challenges.cloudflare.com"],
      objectSrc:      ["'none'"],
      upgradeInsecureRequests: [],
    },
  } : false, // relax CSP in dev so Vite HMR works
  // Helmet's default (no-referrer) strips the Referer header, and Cloudflare Web
  // Analytics rejects hits without one. Other sites see only our domain.
  referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  crossOriginEmbedderPolicy: false, // needed for @napi-rs/canvas
  // Google sign-in opens a popup that must postMessage the credential back via
  // window.opener — the default COOP "same-origin" severs that link (blank popup).
  crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
  // Allow OG images (/api/og/*) to be fetched cross-origin by social crawlers
  // (Twitter, Facebook, LinkedIn) and let static assets load without CORS friction.
  crossOriginResourcePolicy: { policy: "cross-origin" },
}));

// ── Security: CORS ────────────────────────────────────────────────────────────
// EXTRA_ALLOWED_ORIGINS (comma-separated, exact origins) adds hosts such as the
// Cloudflare test copy (*.workers.dev). Set in wrangler.jsonc → vars.
const EXTRA_ALLOWED_ORIGINS = (process.env.EXTRA_ALLOWED_ORIGINS || "")
  .split(",").map((o) => o.trim().replace(/\/+$/, "")).filter(Boolean);
const ALLOWED_ORIGINS = [
  ...(IS_PROD
    ? [
        "https://www.invertedcomma.com",
        "https://invertedcomma.com",
      ]
    : ["http://localhost:3000", "http://localhost:5173"]),
  ...EXTRA_ALLOWED_ORIGINS,
];

// IMPORTANT: CORS is scoped to /api only. The static frontend (HTML, JS, CSS,
// fonts) must never be gated by the API origin allowlist — otherwise asset
// requests from the serving origin get 403'd and the app renders blank.
app.use("/api", cors({
  origin(origin, cb) {
    // Allow requests with no origin (curl, mobile apps, same-origin subresources)
    if (!origin) return cb(null, true);
    if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    cb(new Error(`CORS: origin '${origin}' not allowed`));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
}));

// CORS error handler — scoped to /api, must follow the cors() middleware
app.use("/api", (err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err?.message?.startsWith("CORS:")) {
    return res.status(403).json({ error: "Forbidden — cross-origin request not allowed" });
  }
  next(err);
});

// ── Security: Rate limiting ───────────────────────────────────────────────────
// Behind Cloudflare, req.ip is a Cloudflare edge IP shared by many visitors;
// CF-Connecting-IP carries the real one. (Spoofing it only lets a client dodge
// its own limit, which changing IP does anyway.)
const clientKey = (req: express.Request) =>
  ipKeyGenerator(String(req.headers["cf-connecting-ip"] || req.ip || ""));
// Generic: 120 req / minute per IP
// express-rate-limit's MemoryStore starts a timer when created, which Workers
// forbid outside a request. This store does the same counting without timers.
// (Per isolate only; Cloudflare's own rate-limit rule is the real guard there.)
class TimerlessMemoryStore {
  localKeys = true;
  private windowMs = 60_000;
  private hits = new Map<string, { count: number; resetTime: Date }>();
  init(options: { windowMs: number }) { this.windowMs = options.windowMs; }
  private entry(key: string) {
    const now = Date.now();
    let e = this.hits.get(key);
    if (!e || e.resetTime.getTime() <= now) {
      if (this.hits.size > 10_000) {
        for (const [k, v] of this.hits) if (v.resetTime.getTime() <= now) this.hits.delete(k);
      }
      e = { count: 0, resetTime: new Date(now + this.windowMs) };
      this.hits.set(key, e);
    }
    return e;
  }
  async get(key: string) { const e = this.hits.get(key); return e ? { totalHits: e.count, resetTime: e.resetTime } : undefined; }
  async increment(key: string) { const e = this.entry(key); e.count++; return { totalHits: e.count, resetTime: e.resetTime }; }
  async decrement(key: string) { const e = this.hits.get(key); if (e && e.count > 0) e.count--; }
  async resetKey(key: string) { this.hits.delete(key); }
  async resetAll() { this.hits.clear(); }
}
// RATE_LIMITS_OFF=1 is only for the local OG pre-render run (tools/render-og-assets.mjs).
const limiterStore = () => ({
  ...(IS_WORKER ? { store: new TimerlessMemoryStore() } : {}),
  ...(process.env.RATE_LIMITS_OFF === "1" ? { skip: () => true } : {}),
});

const generalLimiter = rateLimit({
  ...limiterStore(),
  windowMs: 60_000,
  max: 120,
  standardHeaders: "draft-7",
  keyGenerator: clientKey,
  legacyHeaders: false,
  message: { error: "Too many requests — please slow down." },
});

// Auth routes: 10 attempts / 15 minutes per IP (brute-force protection)
const authLimiter = rateLimit({
  ...limiterStore(),
  windowMs: 15 * 60_000,
  max: 10,
  standardHeaders: "draft-7",
  keyGenerator: clientKey,
  legacyHeaders: false,
  message: { error: "Too many login attempts — please try again in 15 minutes." },
});

// AI routes: expensive, limit to 30 / 10 minutes per IP
const aiLimiter = rateLimit({
  ...limiterStore(),
  windowMs: 10 * 60_000,
  max: 30,
  standardHeaders: "draft-7",
  keyGenerator: clientKey,
  legacyHeaders: false,
  message: { error: "AI rate limit reached — please wait a few minutes." },
});

// Public quote submissions: IP-level guard layered on top of the per-user
// daily cap enforced in the route handler itself.
const submitLimiter = rateLimit({
  ...limiterStore(),
  windowMs: 10 * 60_000,
  max: 10,
  standardHeaders: "draft-7",
  keyGenerator: clientKey,
  legacyHeaders: false,
  message: { error: "Too many submissions — please slow down." },
});

// Public pages and preview images: generous for people, but stops one crawler
// IP from walking all ~7.7k quotes (and their images) in minutes.
const crawlLimiter = rateLimit({
  ...limiterStore(),
  windowMs: 60_000,
  max: Number(process.env.CRAWL_LIMIT_PER_MIN ?? 60),
  standardHeaders: "draft-7",
  keyGenerator: clientKey,
  legacyHeaders: false,
  message: "Too many requests — please slow down.",
});
app.use(["/q/", "/author/", "/tag/", "/api/og/"], crawlLimiter);

// Rate-limit only the API — never throttle static asset delivery.
app.use("/api", generalLimiter);
app.use("/api/auth/login",           authLimiter);
app.use("/api/auth/register",        authLimiter);
app.use("/api/auth/forgot-password", authLimiter);
app.use("/api/auth/change-password", authLimiter);
app.use("/api/auth/verify-email",        authLimiter);
app.use("/api/auth/resend-verification", authLimiter);
app.use("/api/quotes/submit",        submitLimiter);
app.use("/api/quotes/:id/insights",  aiLimiter);
app.use("/api/discussions/:id/ai-counterpoint", aiLimiter);
app.use("/api/admin/extract-youtube", aiLimiter);
app.use("/api/admin/extract-text",    aiLimiter);
app.use("/api/admin/attribute-quote", aiLimiter);

// ── Body size limit ───────────────────────────────────────────────────────────
app.use(express.json({ limit: "512kb" }));

// ── Input validation helpers (Zod) ───────────────────────────────────────────
/** Middleware factory: validates req.body against a Zod schema */
function validate<T>(schema: ZodSchema<T>) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      const msg = result.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ");
      return res.status(400).json({ error: msg });
    }
    (req as any).validated = result.data;
    next();
  };
}

// Schemas
const RegisterSchema = z.object({
  displayName: z.string().min(2).max(60).trim(),
  email:       z.string().email().max(254).toLowerCase(),
  password:    z.string().min(8).max(128),
  interests:   z.array(z.string().max(40)).max(20).optional().default([]),
  turnstileToken: z.string().optional(),
});

const LoginSchema = z.object({
  email:    z.string().email().toLowerCase(),
  password: z.string().min(1).max(128),
});

const ForgotPasswordSchema = z.object({
  email: z.string().email().toLowerCase(),
});

const ChangePasswordSchema = z.object({
  currentPassword: z.string().max(128).optional().default(""),
  newPassword:     z.string().min(8).max(128),
});

const InterestsSchema = z.object({
  interests: z.array(z.string().max(40)).max(20),
});

const ProfileSchema = z.object({
  displayName: z.string().min(2).max(60).trim().optional(),
  bio:         z.string().max(160).optional(),
  anonymous:   z.boolean().optional(),
  interests:   z.array(z.string().max(40)).max(20).optional(),
  isSubscribed:z.boolean().optional(),
  bookmarksPublic: z.boolean().optional(),
});

const SubscribeSchema = z.object({
  email:  z.string().email().toLowerCase(),
  name:   z.string().max(120).trim().optional(),
  source: z.string().max(40).optional().default("footer"),
  turnstileToken: z.string().optional(),
});

const CommentSchema = z.object({
  username:      z.string().min(1).max(80).trim(),
  text:          z.string().min(1).max(2000).trim(),
  avatar:        z.string().url().optional(),
  isCounterpoint:z.boolean().optional().default(false),
  isAdmin:       z.boolean().optional().default(false),
  turnstileToken: z.string().optional(),
});

const QuoteCreateSchema = z.object({
  text:       z.string().min(3).max(2000).trim(),
  author:     z.string().min(1).max(200).trim(),
  source:     z.string().max(200).optional().default(""),
  sourceUrl:  z.string().url().optional().or(z.literal("")).optional(),
  year:       z.number().int().min(-3000).max(2100).optional(),
  category:   z.string().min(1).max(100),
  context:    z.string().max(1000).optional().default(""),
  tags:       z.array(z.string().max(40)).max(20).optional().default([]),
  sourceType: z.string().max(40).optional().default("unknown"),
});

const QuoteSubmitSchema = z.object({
  text:       z.string().min(10).max(1000).trim(),
  author:     z.string().min(1).max(200).trim(),
  source:     z.string().max(200).optional().default(""),
  sourceUrl:  z.string().url().optional().or(z.literal("")).optional(),
  year:       z.number().int().min(-3000).max(2100).optional(),
  context:    z.string().max(1000).optional().default(""),
  tags:       z.array(z.string().max(40)).max(20).optional().default([]),
  turnstileToken: z.string().optional(),
});

const AdSchema = z.object({
  type:         z.enum(["sponsored_card", "banner", "affiliate", "newsletter_ad"]),
  status:       z.enum(["active", "paused", "draft"]).optional().default("draft"),
  label:        z.string().max(120).optional().default(""),
  sponsorName:  z.string().max(120).optional().default(""),
  sponsorUrl:   z.string().url().max(2000).optional().or(z.literal("")).default(""),
  sponsorLabel: z.string().max(60).optional().default(""),
  headline:     z.string().max(200).optional().default(""),
  body:         z.string().max(1000).optional().default(""),
  ctaText:      z.string().max(60).optional().default(""),
  imageUrl:     z.string().url().max(2000).optional().or(z.literal("")).default(""),
  placement:    z.string().max(60).optional().default(""),
  // "" from an empty date input means "no bound", same as omitting it.
  startDate:    z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal("")).default(""),
  endDate:      z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal("")).default(""),
  notes:        z.string().max(2000).optional().default(""),
  quoteIds:     z.array(z.string().min(1)).max(200).optional(),
});

function adToClient(a: DbAdPlacement) {
  return {
    id: a.id, type: a.type, status: a.status, label: a.label,
    sponsorName: a.sponsor_name, sponsorUrl: a.sponsor_url, sponsorLabel: a.sponsor_label,
    headline: a.headline, body: a.body, ctaText: a.cta_text, imageUrl: a.image_url,
    placement: a.placement,
    // DATE comes back as a Date object; slice to the YYYY-MM-DD an <input type="date"> expects.
    startDate: a.start_date ? String(a.start_date).slice(0, 10) : "",
    endDate:   a.end_date   ? String(a.end_date).slice(0, 10)   : "",
    impressions: a.impressions, clicks: a.clicks, notes: a.notes,
    createdAt: a.created_at, quoteIds: a.quote_ids || [],
  };
}

const MAX_FAVORITES = 5;

const FavoriteAddSchema = z.union([
  z.object({ quoteId: z.string().min(1) }),
  z.object({
    text:   z.string().min(10).max(1000).trim(),
    author: z.string().min(1).max(200).trim(),
    source: z.string().max(200).optional(),
    year:   z.number().int().min(-3000).max(2100).optional(),
  }),
]);

const FavoriteOrderSchema = z.object({
  quoteIds: z.array(z.string().min(1)).max(MAX_FAVORITES),
});

const CollectionCreateSchema = z.object({
  name:        z.string().min(1).max(100).trim(),
  description: z.string().max(300).optional().default(""),
  isPublic:    z.boolean().optional().default(false),
});

const CollectionUpdateSchema = z.object({
  name:        z.string().min(1).max(100).trim().optional(),
  description: z.string().max(300).optional(),
  isPublic:    z.boolean().optional(),
});

const CollectionQuoteSchema = z.object({ quoteId: z.string().min(1) });

const CollectionImportSchema = z.object({
  collections: z.array(z.object({
    name:        z.string().min(1).max(100).trim(),
    description: z.string().max(300).optional(),
    quoteIds:    z.array(z.string()).max(500).optional().default([]),
  })).max(200),
});

function collectionToClient(c: DbCollection) {
  return {
    id:          c.id,
    name:        c.name,
    description: c.description || undefined,
    quoteIds:    c.quote_ids || [],
    isPublic:    c.is_public,
    userId:      c.user_id,
    createdAt:   c.created_at,
  };
}

// ── JWT secret safety check ───────────────────────────────────────────────────
if (IS_PROD && process.env.JWT_SECRET === "ic-dev-secret-change-in-production") {
  console.error("[security] FATAL: JWT_SECRET is still the default dev value. Set a real secret in production env vars.");
  process.exit(1);
}

// ── AI providers (Gemini / OpenAI) ────────────────────────────────────────────
// The active provider + API keys live in the `ai_config` DB row (admin-set from
// the dashboard) and override the env-var defaults. Both can be rotated at
// runtime via rebuildAIClients() — no redeploy needed.
type AIProvider = "gemini" | "openai" | "groq";
const AI_PROVIDERS: AIProvider[] = ["gemini", "groq", "openai"]; // fallback order
// Newest cost-efficient models first; 2.5 kept as a last fallback.
// Cheapest first: 3.1 Flash-Lite is the lowest-cost Gemini 3 model.
const GEMINI_MODELS = ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite", "gemini-2.5-flash-lite"];
const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";
// Groq: free tier, OpenAI-compatible API. No web search, so no source links.
const DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b";
const GROQ_BASE_URL = "https://api.groq.com/openai/v1";

const aiConfig = {
  provider:    "gemini" as AIProvider,
  geminiKey:   process.env.GEMINI_API_KEY || "",
  openaiKey:   process.env.OPENAI_API_KEY || "",
  geminiModel: "",                       // "" → use the GEMINI_MODELS fallback chain
  openaiModel: DEFAULT_OPENAI_MODEL,
  groqKey:     process.env.GROQ_API_KEY || "",
  groqModel:   DEFAULT_GROQ_MODEL,
};

let geminiClient: GoogleGenAI | null = null;
let openaiClient: OpenAI | null = null;
let groqClient: OpenAI | null = null;

// Clients are created on first use: building three SDK clients costs CPU that
// most requests (which never call AI) shouldn't pay — on Workers that's the
// 10 ms budget of whichever request first touches the AI config.
function lazyClient<T extends object>(make: () => T): T {
  let real: T | null = null;
  return new Proxy({} as T, {
    get(_t, prop) {
      real ??= make();
      const v = (real as any)[prop];
      return typeof v === "function" ? v.bind(real) : v;
    },
  });
}
function rebuildAIClients() {
  const { geminiKey, openaiKey, groqKey } = aiConfig;
  geminiClient = geminiKey ? lazyClient(() => new GoogleGenAI({ apiKey: geminiKey })) : null;
  openaiClient = openaiKey ? lazyClient(() => new OpenAI({ apiKey: openaiKey })) : null;
  groqClient   = groqKey   ? lazyClient(() => new OpenAI({ apiKey: groqKey, baseURL: GROQ_BASE_URL })) : null;
}
function providerReady(p: AIProvider): boolean {
  return p === "openai" ? !!openaiClient : p === "groq" ? !!groqClient : !!geminiClient;
}
rebuildAIClients();

// Is the *currently selected* provider usable?
function aiReady(): boolean {
  return providerReady(aiConfig.provider);
}

// Load persisted config from the DB (overrides env) at startup, and whenever
// the admin saves new settings.
async function loadAIConfig() {
  try {
    const row = await getAIConfig();
    if (row) {
      if (row.provider === "gemini" || row.provider === "openai" || row.provider === "groq") aiConfig.provider = row.provider;
      if (row.groq_key)     aiConfig.groqKey     = row.groq_key;
      if (row.groq_model)   aiConfig.groqModel   = row.groq_model;
      if (row.gemini_key)   aiConfig.geminiKey   = row.gemini_key;
      if (row.openai_key)   aiConfig.openaiKey   = row.openai_key;
      if (row.gemini_model) aiConfig.geminiModel = row.gemini_model;
      if (row.openai_model) aiConfig.openaiModel = row.openai_model;
      rebuildAIClients();
    }
  } catch (e: any) {
    console.warn("[ai] config load failed (using env defaults):", e?.message);
  }
  console.log(`[ai] provider=${aiConfig.provider} · gemini=${geminiClient ? "✓" : "✗"} · openai=${openaiClient ? "✓" : "✗"} · groq=${groqClient ? "✓" : "✗"}`);
}

// Unified generate. Returns a normalised object with `.text` and `.candidates`
// so every existing caller (which reads response.text / groundingChunks) works
// against either provider. OpenAI has no built-in web grounding, so its
// candidates are empty (no sources) — callers degrade to model-supplied links.
// ── Cost routing ──────────────────────────────────────────────────────────────
// Gemini is paid (prepaid credit) but can search the web, so it's reserved for
// FACT work (Deep Dives, author bios, attribution, anatomy). Plain TEXT work
// (counterpoints, proofreading, extraction) goes to Groq (free) first.
// A daily Gemini call cap keeps spend predictable; past it, fact work falls
// back to Groq too. GEMINI_DAILY_CAP=0 disables the cap.
type AITask = "facts" | "text";
const GEMINI_DAILY_CAP = Math.max(0, Number(process.env.GEMINI_DAILY_CAP ?? 15));
const geminiUsage = { day: "", count: -1 };
async function geminiUsedToday(): Promise<number> {
  const day = new Date().toISOString().slice(0, 10);
  if (geminiUsage.day !== day || geminiUsage.count < 0) {
    geminiUsage.day = day;
    geminiUsage.count = (await getInsight(`aiusage:gemini:${day}`).catch(() => null))?.count ?? 0;
  }
  return geminiUsage.count;
}
async function countGeminiCall() {
  const n = (await geminiUsedToday()) + 1;
  geminiUsage.count = n;
  setInsight(`aiusage:gemini:${geminiUsage.day}`, { count: n }).catch(() => {});
}
async function geminiBudgetLeft(reserve = 0): Promise<boolean> {
  if (!GEMINI_DAILY_CAP) return true;
  return (await geminiUsedToday()) < GEMINI_DAILY_CAP - reserve;
}

async function generateWithFallback(
  contents: string | any[],
  config: Record<string, any> = {},
  task: AITask = "facts",
): Promise<any> {
  let primary: AIProvider = aiConfig.provider;
  if (primary === "gemini") {
    if (task === "text" && providerReady("groq")) primary = "groq";
    else if (!(await geminiBudgetLeft()) && providerReady("groq")) {
      console.log("[ai] Gemini daily cap reached — using Groq");
      primary = "groq";
    }
  }
  try {
    return await runProvider(primary, contents, config);
  } catch (err: any) {
    // If the selected provider is out of quota, its key is rejected, or Google
    // blocks the server's region, try the other configured providers in turn
    // instead of failing every Deep Dive / counterpoint on the site.
    if (!(isQuotaError(err) || isAuthError(err) || isLocationError(err))) throw err;
    for (const other of AI_PROVIDERS) {
      if (other === primary || !providerReady(other)) continue;
      console.warn(`[ai] ${primary} failed (${aiError(err).message}) — falling back to ${other}`);
      try { return await runProvider(other, contents, config); }
      catch (err2: any) { console.warn(`[ai] fallback ${other} also failed:`, err2?.message); }
    }
    throw err;
  }
}

function runProvider(p: AIProvider, contents: string | any[], config: Record<string, any>) {
  if (p === "gemini") { countGeminiCall(); return generateGemini(contents, config); }
  return generateOpenAI(contents, config, p);
}

function isLocationError(err: any): boolean {
  return /User location is not supported/i.test(err?.message || "");
}

function isAuthError(err: any): boolean {
  const raw = err?.message || "";
  let code: number | undefined;
  try { code = JSON.parse(raw).error?.code; } catch {}
  return err?.status === 401 || code === 401 || /invalid_api_key|API key not valid|API_KEY_INVALID/i.test(raw);
}

async function generateGemini(contents: string | any[], config: Record<string, any>): Promise<any> {
  if (!geminiClient) throw new Error("No Gemini client");
  // Gemini rejects JSON response mode combined with googleSearch grounding —
  // drop responseMimeType when tools are present (the prompt still requests JSON).
  let geminiConfig = config;
  if (config.tools && config.responseMimeType) {
    const { responseMimeType, ...rest } = config;
    geminiConfig = rest;
  }
  // Try the pinned model first, then the rest of the default chain as fallbacks
  // (deduped). Pinning a model in the dashboard must not disable resilience: a
  // transient 503/429 on the selected model should still fall back rather than
  // hard-fail (heavy grounded calls like Anatomy are the first to be shed under load).
  const models = aiConfig.geminiModel
    ? [aiConfig.geminiModel, ...GEMINI_MODELS.filter(m => m !== aiConfig.geminiModel)]
    : [...GEMINI_MODELS];
  let lastErr: any;
  for (const model of models) {
    // One in-place retry on a transient 503 (high-demand shedding) before moving
    // on — these clear in ~1s. A 429 is not retried on the same model (it would
    // just burn the same quota); we fall straight through to the next model.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await geminiClient.models.generateContent({ model, contents, config: geminiConfig });
        if (models.indexOf(model) > 0 || attempt > 0) console.log(`[Gemini] Succeeded on ${model} (attempt ${attempt + 1})`);
        return res;
      } catch (err: any) {
        let status: number | undefined;
        try { status = JSON.parse(err.message || "{}").error?.code; } catch {}
        lastErr = err;
        if (status === 503 && attempt === 0) {
          console.warn(`[Gemini] ${model} overloaded (503), retrying once...`);
          await new Promise(r => setTimeout(r, 900));
          continue; // retry same model
        }
        if (status === 503 || status === 429) {
          console.warn(`[Gemini] ${model} unavailable (${status}), trying next model...`);
          break; // move to next model in the chain
        }
        throw err; // non-transient (bad key, quota-exhausted, etc.) — surface immediately
      }
    }
  }
  throw lastErr;
}

async function generateOpenAI(contents: string | any[], config: Record<string, any>, which: "openai" | "groq" = "openai"): Promise<any> {
  const client = which === "groq" ? groqClient : openaiClient;
  if (!client) throw new Error(`No ${which} client`);
  let prompt = Array.isArray(contents)
    ? contents.map((c: any) => (typeof c === "string" ? c : c?.text || "")).join("\n")
    : String(contents);
  const wantJson = config.responseMimeType === "application/json";
  // OpenAI's JSON mode requires the word "json" somewhere in the messages.
  if (wantJson && !/json/i.test(prompt)) prompt += "\n\nRespond with a single JSON object.";
  try {
    const resp = await client.chat.completions.create({
      model: which === "groq" ? (aiConfig.groqModel || DEFAULT_GROQ_MODEL) : (aiConfig.openaiModel || DEFAULT_OPENAI_MODEL),
      messages: [{ role: "user", content: prompt }],
      temperature: typeof config.temperature === "number" ? config.temperature : 0.7,
      ...(wantJson ? { response_format: { type: "json_object" } } : {}),
    });
    return { text: resp.choices?.[0]?.message?.content || "", candidates: [] };
  } catch (err: any) {
    // Normalise OpenAI's status onto the shape isQuotaError()/aiError() parse,
    // so quota/rate-limit handling is identical across providers.
    const code = err?.status || err?.code;
    // 429 "insufficient_quota" = the OpenAI account has no credit left (billing),
    // which is NOT a temporary rate limit — keep that distinction for the admin.
    const errType = err?.code || err?.error?.code || err?.type || err?.error?.type;
    if (code === 429 && /insufficient_quota/i.test(String(errType) + " " + (err?.message || ""))) {
      throw new Error(JSON.stringify({ error: { code: 429, status: "INSUFFICIENT_QUOTA", provider: "openai" } }));
    }
    if (code === 429 || code === 503) {
      throw new Error(JSON.stringify({ error: { code: Number(code) || 429 } }));
    }
    throw err;
  }
}

// True when a Gemini error is a quota / rate-limit exhaustion (free-tier daily
// cap, etc). Retrying these immediately just burns more of the same quota.
function isQuotaError(err: any): boolean {
  const raw = err?.message || "";
  let code: number | undefined;
  try { code = JSON.parse(raw).error?.code; } catch {}
  return code === 429 || /RESOURCE_EXHAUSTED|quota/i.test(raw);
}

// Map a raw Gemini SDK error to a clean, user-facing message + HTTP status,
// so we never leak the provider's error JSON to the client.
function aiError(err: any): { status: number; message: string } {
  const raw = err?.message || "";
  let code: number | undefined;
  try { code = JSON.parse(raw).error?.code; } catch {}
  if (/INSUFFICIENT_QUOTA/.test(raw)) {
    return { status: 429, message: "The OpenAI account is out of credit. Add billing at platform.openai.com, or switch the AI provider to Gemini." };
  }
  if (isQuotaError(err)) {
    return { status: 429, message: "Our AI has reached today's usage limit. Please try again later." };
  }
  // Bad/rejected API key (OpenAI throws status 401; Gemini reports 400 INVALID_ARGUMENT).
  if (err?.status === 401 || code === 401 || /invalid_api_key|API key not valid|API_KEY_INVALID/i.test(raw)) {
    return { status: 401, message: "The API key was rejected. Check the key for the selected provider." };
  }
  if (code === 503 || /UNAVAILABLE|overloaded/i.test(raw)) {
    return { status: 503, message: "The AI service is busy right now. Please try again in a moment." };
  }
  return { status: 502, message: "Couldn't generate this right now. Please try again." };
}

// ── Auth constants ────────────────────────────────────────────────────────────
const JWT_SECRET = process.env.JWT_SECRET || "ic-dev-secret-change-in-production";
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";

// ── Cloudflare Turnstile (bot/spam protection) ────────────────────────────────
// Degrades gracefully: if TURNSTILE_SECRET_KEY is unset, verification is skipped
// (so forms keep working before the Cloudflare keys are configured).
const TURNSTILE_SECRET_KEY = process.env.TURNSTILE_SECRET_KEY || "";
async function verifyTurnstile(token: string | undefined, ip?: string): Promise<boolean> {
  if (!TURNSTILE_SECRET_KEY) return true;
  if (!token) return false;
  try {
    const body = new URLSearchParams({ secret: TURNSTILE_SECRET_KEY, response: token });
    if (ip) body.set("remoteip", ip);
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    const data: any = await res.json();
    return !!data.success;
  } catch (e: any) {
    console.warn("[turnstile] verification request failed:", e?.message);
    return false;
  }
}

// Admin bootstrap (env-driven — never hardcode the real password in the repo)
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "").toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const ADMIN_PASSWORD_RESET = process.env.ADMIN_PASSWORD_RESET === "true";
const LEGACY_ADMIN_EMAIL = "admin@invertedcomma.com";

// Custom tags added at runtime (admin-only, in-memory is fine — low-churn)
const customTags: string[] = [];

// ── AI enrichment ─────────────────────────────────────────────────────────────
interface QuoteEnrichment {
  authorBio: string;
  quoteMeaning: string;
  historicalContext: string;
  relatedWorks: { title: string; author: string; description: string }[];
  webReferences: { title: string; url: string }[];
  enrichedAt: string;
}

async function enrichQuoteWithAI(quote: any): Promise<QuoteEnrichment | null> {
  if (!aiReady()) return null;
  const sourceInfo = quote.source ? `\nSource: "${quote.source}"` : "";
  const yearInfo   = quote.year   ? `\nYear: ${quote.year}` : "";

  const prompt = `You are a literary and intellectual research assistant. Provide a rich, deeply researched profile for the following quote.

Quote: "${quote.text}"
Author: ${quote.author}${yearInfo}${sourceInfo}

Return a JSON object with EXACTLY these fields:
{
  "authorBio": "A rich 4-5 sentence biography of the author — their life, background, key ideas, major works, intellectual legacy, and historical importance. Write with depth and warmth.",
  "quoteMeaning": "2-3 sentences explaining the precise meaning and significance of this specific quote.",
  "historicalContext": "2-3 sentences on the historical or biographical context in which this quote was written or spoken.",
  "relatedWorks": [
    { "title": "Work title", "author": "Author", "description": "One sentence on relevance" }
  ],
  "webReferences": [
    { "title": "Reference title", "url": "https://..." }
  ]
}

Rules:
- relatedWorks: 3-5 entries.
- webReferences: 3-6 credible links.
- All text in British English.
- Return ONLY the JSON object, no markdown fences, no commentary.`;

  try {
    let response: any;
    let webReferences: { title: string; url: string }[] = [];
    try {
      response = await generateWithFallback(prompt, { tools: [{ googleSearch: {} }], temperature: 0.4, responseMimeType: "application/json" });
      const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
      const groundedRefs = chunks
        .map((c: any) => ({ title: c.web?.title || "", url: c.web?.uri || "" }))
        .filter((r: any) => r.title && r.url)
        .slice(0, 6);
      if (groundedRefs.length > 0) webReferences = groundedRefs;
    } catch {
      response = await generateWithFallback(prompt, { temperature: 0.4, responseMimeType: "application/json" });
    }
    // Tolerant parse — handles fences/prose some models wrap around the JSON.
    const parsed  = extractJsonObject(response.text?.trim() || "");
    if (!parsed.authorBio) return null;
    return {
      authorBio:        parsed.authorBio        || "",
      quoteMeaning:     parsed.quoteMeaning     || "",
      historicalContext:parsed.historicalContext || "",
      relatedWorks:     Array.isArray(parsed.relatedWorks)    ? parsed.relatedWorks.slice(0, 5) : [],
      webReferences:    webReferences.length > 0 ? webReferences :
                        (Array.isArray(parsed.webReferences) ? parsed.webReferences.slice(0, 6) : []),
      enrichedAt:       new Date().toISOString(),
    };
  } catch (err: any) {
    console.error("[AI enrichment] Failed for quote", quote.id, ":", err.message);
    return null;
  }
}

// ── Proofreading ──────────────────────────────────────────────────────────────
// Deliberately conservative. A quote is primary-source text: archaic spelling,
// dialect, non-standard punctuation and odd grammar are usually the author's,
// not errors. Only unambiguous typos and OCR/transcription damage should flag,
// and anything uncertain must come back clean — a false positive here invites
// an admin to "correct" a real quotation.
const PROOFREAD_RULES = `Check ONLY for typos, spelling errors, and obvious OCR/transcription mistakes.
Do NOT correct grammar style, archaic spelling, dialect, regional spelling (e.g. British vs American),
poetic or unconventional punctuation, capitalisation choices, or anything that could plausibly be an
intentional stylistic choice by the original author. Do not rephrase, modernise, shorten or improve.
If you are not certain it is a mistake, return hasIssue false.`;

interface ProofreadResult { id: string; hasIssue: boolean; suggestedText: string; reason: string; }

/** Runs one batch through the model. Throws on AI failure — callers decide. */
async function proofreadBatch(items: { id: string; text: string }[]): Promise<ProofreadResult[]> {
  const prompt = `You are proofreading quotations for a quote archive.

${PROOFREAD_RULES}

Quotes:
${JSON.stringify(items.map(q => ({ id: q.id, text: q.text })), null, 1)}

Return ONLY a JSON array, one object per quote, no commentary:
[{"id":"<the id>","hasIssue":true|false,"suggestedText":"<full corrected text, or the original unchanged>","reason":"<short reason, empty if no issue>"}]`;

  const res = await generateWithFallback(prompt, { temperature: 0, responseMimeType: "application/json" }, "text");
  const parsed = extractJsonArray((res.text || "").trim());

  return parsed
    .filter((p: any) => p && typeof p.id === "string")
    .map((p: any) => ({
      id: p.id,
      hasIssue: !!p.hasIssue,
      suggestedText: typeof p.suggestedText === "string" ? p.suggestedText : "",
      reason: typeof p.reason === "string" ? p.reason.slice(0, 500) : "",
    }));
}

// ── Bulk audit job ────────────────────────────────────────────────────────────
// Long-running and manually triggered, so it follows the Wikiquote import
// pattern: fire-and-forget with a polled status object rather than a request
// that hangs for minutes.
const AUDIT_BATCH_SIZE = 20;

const auditStatus = {
  running: false,
  processed: 0,
  flagged: 0,
  total: 0,
  failedBatches: 0,
  startedAt: null as string | null,
  finishedAt: null as string | null,
  lastError: "" as string,
};

async function runQuoteAudit(opts: { limit: number; sourceType?: string }) {
  auditStatus.running = true;
  auditStatus.processed = 0;
  auditStatus.flagged = 0;
  auditStatus.failedBatches = 0;
  auditStatus.startedAt = new Date().toISOString();
  auditStatus.finishedAt = null;
  auditStatus.lastError = "";

  try {
    const pending = await countQuotesToAudit(opts.sourceType);
    auditStatus.total = Math.min(opts.limit, pending);

    while (auditStatus.processed < auditStatus.total) {
      const remaining = auditStatus.total - auditStatus.processed;
      const batch = await getQuotesToAudit(Math.min(AUDIT_BATCH_SIZE, remaining), opts.sourceType);
      if (!batch.length) break;

      try {
        const results = await proofreadBatch(batch);
        const byId = new Map(results.map(r => [r.id, r]));

        for (const q of batch) {
          const r = byId.get(q.id);
          // A genuine issue needs a suggestion that actually differs. Anything
          // else is recorded as clean so a re-run skips it.
          const changed = !!r?.hasIssue && !!r.suggestedText && r.suggestedText.trim() !== q.text.trim();
          await upsertAuditFlag({
            quoteId: q.id,
            originalText: q.text,
            suggestedText: changed ? r!.suggestedText.trim() : q.text,
            reason: changed ? r!.reason : "",
          });
          if (changed) auditStatus.flagged++;
        }
      } catch (e: any) {
        // One bad batch must not kill the run. The rows stay unaudited and get
        // picked up by the next pass rather than being marked clean.
        auditStatus.failedBatches++;
        auditStatus.lastError = e?.message || "batch failed";
        console.warn("[audit] batch failed:", e?.message);
      }

      auditStatus.processed += batch.length;
    }
  } catch (e: any) {
    auditStatus.lastError = e?.message || "audit failed";
    console.error("[audit] run failed:", e?.message);
  } finally {
    auditStatus.running = false;
    auditStatus.finishedAt = new Date().toISOString();
    console.log(`[audit] done — ${auditStatus.processed} checked, ${auditStatus.flagged} flagged, ${auditStatus.failedBatches} failed batches`);
  }
}

// ── Author AI generation ──────────────────────────────────────────────────────
async function generateAuthorProfile(name: string): Promise<any | null> {
  if (!aiReady()) return null;
  const prompt = `You are a biographical research assistant. Generate a concise but rich profile for the person: "${name}".

Return ONLY a JSON object:
{
  "fullName": "Full legal name",
  "bio": "4-5 sentence biography.",
  "born": "Year as string, e.g. '1929'",
  "died": "Year as string, or omit if living",
  "nationality": "Country / cultural identity",
  "knownFor": "One sentence: primary field and contribution"
}

Return ONLY the JSON. No markdown, no commentary.`;
  try {
    const res  = await generateWithFallback(prompt, { temperature: 0.3, responseMimeType: "application/json" });
    const p    = extractJsonObject((res.text || "").trim());
    return {
      slug:         authorSlug(name),
      name,
      fullName:     p.fullName  || name,
      bio:          p.bio       || "",
      born:         p.born,
      died:         p.died,
      nationality:  p.nationality,
      knownFor:     p.knownFor,
      autoGenerated:true,
      enrichedAt:   new Date().toISOString(),
    };
  } catch (err: any) {
    console.error("[authors] Failed to generate profile for", name, ":", err.message);
    return null;
  }
}

// ── Auth helpers ──────────────────────────────────────────────────────────────
function generateHandle(displayName: string, id: string): string {
  return displayName.toLowerCase().replace(/[^a-z0-9]/g, "_").slice(0, 16) + "_" + id.slice(-4);
}

function sanitiseUser(u: any) {
  return {
    id:               u.id,
    name:             u.anonymous ? "Anonymous" : (u.displayName || u.name),
    handle:           u.handle,
    email:            u.email,
    avatar:           u.avatar,
    bio:              u.bio || "",
    anonymous:        u.anonymous || false,
    role:             u.role as "user" | "moderator" | "admin",
    joinedAt:         u.createdAt,
    savedQuoteIds:    u.savedQuoteIds || [],
    submittedQuoteIds:u.submittedQuoteIds || [],
    isSubscribed:     u.isSubscribed || false,
    emailVerified:    u.emailVerified || false,
    interests:        u.interests || [],
    bookmarksPublic:  u.bookmarksPublic || false,
  };
}

function signToken(userId: string, tokenVersion = 0): string {
  if (!jwt) throw new Error("jsonwebtoken not installed");
  return jwt.sign({ sub: userId, tv: tokenVersion }, JWT_SECRET, { expiresIn: "30d" });
}

function verifyToken(token: string): { sub: string; tv?: number } | null {
  if (!jwt) return null;
  try { return jwt.verify(token, JWT_SECRET) as { sub: string; tv?: number }; } catch { return null; }
}

// Short-lived, single-purpose token for email verification links.
const SITE_URL = process.env.SITE_URL || "https://www.invertedcomma.com";
function signVerifyToken(userId: string): string {
  return jwt.sign({ sub: userId, purpose: "verify" }, JWT_SECRET, { expiresIn: "24h" });
}
function verifyVerifyToken(token: string): string | null {
  try {
    const p = jwt.verify(token, JWT_SECRET) as { sub: string; purpose?: string };
    return p.purpose === "verify" ? p.sub : null;
  } catch { return null; }
}

// Long-lived, single-purpose token for newsletter unsubscribe links.
function signUnsubscribeToken(email: string): string {
  return jwt.sign({ sub: email.toLowerCase(), purpose: "unsubscribe" }, JWT_SECRET, { expiresIn: "1y" });
}
function verifyUnsubscribeToken(token: string): string | null {
  try {
    const p = jwt.verify(token, JWT_SECRET) as { sub: string; purpose?: string };
    return p.purpose === "unsubscribe" ? p.sub : null;
  } catch { return null; }
}
/** Fire-and-forget: email a verification link to the user. */
function dispatchVerification(user: { id: string; email: string; displayName?: string; name?: string }) {
  const url = `${SITE_URL}/auth/verify?token=${signVerifyToken(user.id)}`;
  sendVerificationEmail(user.email, user.displayName || user.name || "there", url)
    .catch(e => console.warn("[email] verification dispatch failed:", e?.message));
}

/** Pick a published quote matching one of the user's interests (random fallback). */
async function pickWelcomeQuote(interests: string[] = []): Promise<WelcomeQuote | null> {
  const all = await getPublishedSnapshot();
  if (!all.length) return null;

  const set = new Set((interests || []).map(s => s.toLowerCase()));
  let pool = all;
  if (set.size) {
    const matches = all.filter((q: any) =>
      (q.tags || []).some((t: string) => set.has(String(t).toLowerCase())) ||
      set.has(String(q.category || "").toLowerCase())
    );
    if (matches.length) pool = matches;
  }

  const q = pool[Math.floor(Math.random() * pool.length)];
  if (!q) return null;

  const matchedTag = set.size
    ? ((q.tags || []).find((t: string) => set.has(String(t).toLowerCase()))
        || (set.has(String(q.category || "").toLowerCase()) ? q.category : undefined))
    : undefined;

  return {
    text: q.text,
    author: q.author,
    context: q.context || "",
    tag: matchedTag,
    url: `${SITE_URL}/q/${q.slug}`,
  };
}

/** Fire-and-forget: email the welcome note with a personalised quote. */
async function dispatchWelcome(user: { email: string; displayName?: string; name?: string; interests?: string[] }) {
  try {
    const quote = await pickWelcomeQuote(user.interests);
    await sendWelcomeEmail(user.email, user.displayName || user.name || "there", quote);
  } catch (e: any) {
    console.warn("[email] welcome dispatch failed:", e?.message);
  }
}

// Reject a token whose embedded version no longer matches the user's current
// token_version (bumped on password change → invalidates older/stolen sessions).
function tokenVersionStale(payload: { tv?: number }, user: { tokenVersion?: number }) {
  return (payload.tv ?? 0) !== (user.tokenVersion ?? 0);
}

async function authMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
  const token = (req.headers.authorization || "").replace("Bearer ", "").trim();
  if (!token) return res.status(401).json({ error: "Unauthorized" });
  const payload = verifyToken(token);
  if (!payload) return res.status(401).json({ error: "Invalid token" });
  const user = await getUserById(payload.sub);
  if (!user || tokenVersionStale(payload, user)) {
    return res.status(401).json({ error: "Session expired — please sign in again" });
  }
  (req as any).userId = payload.sub;
  next();
}

// ── Visitor generation quota ──────────────────────────────────────────────────
// Reading a saved Deep Dive / counterpoint is free for everyone. GENERATING a
// new one (an AI call) needs an account, and each member can generate for up to
// VISITOR_MONTHLY_GENERATIONS quotes per calendar month (UTC). Deep Dive +
// counterpoint on the same quote count once. Admins/moderators are unlimited.
const VISITOR_MONTHLY_GENERATIONS = Math.max(0, Number(process.env.VISITOR_MONTHLY_GENERATIONS ?? 10));

async function optionalUser(req: express.Request) {
  const token = (req.headers.authorization || "").replace("Bearer ", "").trim();
  if (!token) return null;
  const payload = verifyToken(token);
  if (!payload) return null;
  const user = await getUserById(payload.sub);
  if (!user || tokenVersionStale(payload, user)) return null;
  return user;
}

function quotaKey(userId: string) {
  return `genquota:${userId}:${new Date().toISOString().slice(0, 7)}`;
}
function nextMonthStart() {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}

type QuotaCheck =
  | { ok: true; userId: string | null; unlimited: boolean; used: number }
  | { ok: false; status: number; body: Record<string, any> };

async function checkGenerationQuota(req: express.Request, quoteId: string): Promise<QuotaCheck> {
  const user: any = await optionalUser(req);
  if (!user) {
    return { ok: false, status: 401, body: { code: "login_required", error: "Please sign in to generate a Deep Dive or counterpoint." } };
  }
  if (user.role === "admin" || user.role === "moderator") return { ok: true, userId: user.id, unlimited: true, used: 0 };
  const rec = (await getInsight(quotaKey(user.id)).catch(() => null)) || { ids: [] };
  const ids: string[] = Array.isArray(rec.ids) ? rec.ids : [];
  if (ids.includes(quoteId)) return { ok: true, userId: user.id, unlimited: false, used: ids.length };
  if (ids.length >= VISITOR_MONTHLY_GENERATIONS) {
    return { ok: false, status: 429, body: {
      code: "limit_reached", limit: VISITOR_MONTHLY_GENERATIONS, resetsOn: nextMonthStart(),
      error: `You've used all ${VISITOR_MONTHLY_GENERATIONS} AI generations for this month. They reset on ${nextMonthStart()}.`,
    } };
  }
  return { ok: true, userId: user.id, unlimited: false, used: ids.length };
}

async function recordGeneration(q: QuotaCheck, quoteId: string) {
  if (!q.ok || q.unlimited || !q.userId) return;
  const key = quotaKey(q.userId);
  const rec = (await getInsight(key).catch(() => null)) || { ids: [] };
  const ids: string[] = Array.isArray(rec.ids) ? rec.ids : [];
  if (!ids.includes(quoteId)) { ids.push(quoteId); await setInsight(key, { ids }); }
}

async function adminMiddlewareFn(req: express.Request, res: express.Response, next: express.NextFunction) {
  const token = (req.headers.authorization || "").replace("Bearer ", "").trim();
  if (!token) return res.status(401).json({ error: "Unauthorized" });
  const payload = verifyToken(token);
  if (!payload) return res.status(401).json({ error: "Invalid token" });
  const user = await getUserById(payload.sub);
  if (!user || tokenVersionStale(payload, user)) {
    return res.status(401).json({ error: "Session expired — please sign in again" });
  }
  if (user.role !== "admin" && user.role !== "moderator") {
    return res.status(403).json({ error: "Forbidden — admin or moderator role required" });
  }
  (req as any).userId   = payload.sub;
  (req as any).userRole = user.role;
  next();
}
const adminMiddleware = (req: express.Request, res: express.Response, next: express.NextFunction) =>
  adminMiddlewareFn(req, res, next);

async function superAdminMiddlewareFn(req: express.Request, res: express.Response, next: express.NextFunction) {
  const token = (req.headers.authorization || "").replace("Bearer ", "").trim();
  if (!token) return res.status(401).json({ error: "Unauthorized" });
  const payload = verifyToken(token);
  if (!payload) return res.status(401).json({ error: "Invalid token" });
  const user = await getUserById(payload.sub);
  if (!user || tokenVersionStale(payload, user)) {
    return res.status(401).json({ error: "Session expired — please sign in again" });
  }
  if (user.role !== "admin") {
    return res.status(403).json({ error: "Forbidden — admin role required" });
  }
  (req as any).userId   = payload.sub;
  (req as any).userRole = user.role;
  next();
}
const superAdminMiddleware = (req: express.Request, res: express.Response, next: express.NextFunction) =>
  superAdminMiddlewareFn(req, res, next);

// ── Helpers ───────────────────────────────────────────────────────────────────
function extractYouTubeId(url: string): string | null {
  const patterns = [
    /(?:youtube\.com\/watch\?v=|youtu\.be\/)([^&\n?#]+)/,
    /youtube\.com\/embed\/([^&\n?#]+)/,
    /youtube\.com\/v\/([^&\n?#]+)/,
  ];
  for (const p of patterns) { const m = url.match(p); if (m) return m[1]; }
  return null;
}

// Gemini responses (especially with googleSearch grounding) sometimes wrap the JSON
// array in markdown fences and/or trailing commentary/citations. Pull out just the
// outermost [...] array before parsing.
function extractJsonArray(raw: string): any[] {
  const stripped = raw.trim().replace(/^```(?:json)?\n?/, "").replace(/\n?```$/, "").trim();
  const start = stripped.indexOf("[");
  if (start === -1) return [];

  // Walk from the first '[' tracking bracket depth (ignoring brackets inside
  // string literals) to find its *matching* close. A naive first-to-last-bracket
  // slice breaks when the model appends grounding citations like "[1]" after the
  // array — the trailing text then trips JSON.parse with "non-whitespace after JSON".
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < stripped.length; i++) {
    const ch = stripped[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === "[") depth++;
    else if (ch === "]" && --depth === 0) {
      try { return JSON.parse(stripped.slice(start, i + 1)); }
      catch { return []; }
    }
  }
  return [];
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n/g, " ")
    .trim();
}

// Fetches the video's title, channel name, and timestamped transcript by scraping
// the public watch page for caption track URLs. Returns null if no captions exist.
async function fetchYouTubeTranscript(videoId: string): Promise<{ title: string; author: string; transcript: string } | null> {
  const pageRes = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
    headers: {
      "Accept-Language": "en-US,en;q=0.9",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
    },
  });
  if (!pageRes.ok) return null;
  const html = await pageRes.text();

  const titleMatch  = html.match(/"title":"((?:[^"\\]|\\.)*)"/);
  const authorMatch = html.match(/"author":"((?:[^"\\]|\\.)*)"/);
  const title  = titleMatch  ? JSON.parse(`"${titleMatch[1]}"`)  : "";
  const author = authorMatch ? JSON.parse(`"${authorMatch[1]}"`) : "";

  const captionsMatch = html.match(/"captionTracks":(\[.*?\])/);
  if (!captionsMatch) return null;

  let tracks: any[];
  try { tracks = JSON.parse(captionsMatch[1]); } catch { return null; }
  if (!tracks.length) return null;

  const track = tracks.find(t => t.languageCode?.startsWith("en")) || tracks[0];
  const baseUrl = track.baseUrl?.replace(/\\u0026/g, "&");
  if (!baseUrl) return null;

  const capRes = await fetch(baseUrl);
  if (!capRes.ok) return null;
  const xml = await capRes.text();

  const transcript = [...xml.matchAll(/<text start="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g)]
    .map(m => `[${Math.round(parseFloat(m[1]))}s] ${decodeHtmlEntities(m[2])}`)
    .join("\n");

  if (!transcript.trim()) return null;
  return { title, author, transcript };
}

// Lightweight, reliable metadata lookup (title + uploading channel) via YouTube's public oEmbed endpoint.
async function fetchYouTubeOEmbed(videoId: string): Promise<{ title: string; author: string } | null> {
  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`;
    const res = await fetch(oembedUrl);
    if (!res.ok) return null;
    const data: any = await res.json();
    return { title: data.title || "", author: data.author_name || "" };
  } catch {
    return null;
  }
}

function slugify(text: string, author: string): string {
  return `${text.slice(0, 40)} ${author}`.toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .trim() + "-" + Math.random().toString(36).slice(2, 6);
}

// ── Health check (for splash page to detect when server is ready) ──────────────
app.get("/api/health", (_req, res) => {
  res.status(200).json({ ok: true });
});

// ── Auth endpoints ────────────────────────────────────────────────────────────

app.post("/api/auth/register", validate(RegisterSchema), async (req: any, res) => {
  if (!jwt) return res.status(503).json({ error: "Auth packages not installed." });
  const { displayName, email, password, interests, turnstileToken } = req.validated as z.infer<typeof RegisterSchema>;

  if (!(await verifyTurnstile(turnstileToken, req.ip))) {
    return res.status(400).json({ error: "Verification failed. Please try again." });
  }

  const existing = await getUserByEmail(email);
  if (existing) return res.status(409).json({ error: "An account with this email already exists" });

  const id           = "user_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
  const handle       = generateHandle(displayName, id);
  const passwordHash = await hashPassword(password);
  const avatar       = `https://ui-avatars.com/api/?name=${encodeURIComponent(displayName)}&background=3D5A3E&color=fff&size=100`;

  const newUser = await createUser({ id, email, passwordHash, displayName, handle, avatar, interests });
  const token   = signToken(id, newUser.tokenVersion);
  // Soft gate: log in immediately, but email a verification link.
  dispatchVerification(newUser);
  res.status(201).json({ token, user: sanitiseUser(newUser) });
});

app.post("/api/auth/login", validate(LoginSchema), async (req: any, res) => {
  if (!jwt) return res.status(503).json({ error: "Auth packages not installed." });
  const { email, password } = req.validated as z.infer<typeof LoginSchema>;

  const user = await getUserByEmail(email);
  if (!user) return res.status(401).json({ error: "Invalid email or password" });

  const match = await verifyPassword(password, user.passwordHash);
  if (!match) return res.status(401).json({ error: "Invalid email or password" });
  // Upgrade old bcrypt hashes to PBKDF2 (bcrypt can't run on Workers' CPU budget).
  if (needsRehash(user.passwordHash)) {
    try { await updateUser(user.id, { passwordHash: await hashPassword(password) }); }
    catch (e: any) { console.warn("[auth] rehash failed:", e?.message); }
  }

  res.json({ token: signToken(user.id, user.tokenVersion), user: sanitiseUser(user) });
});

app.get("/api/auth/me", async (req, res) => {
  const token = (req.headers.authorization || "").replace("Bearer ", "").trim();
  if (!token) return res.status(401).json({ error: "Unauthorized" });
  const payload = verifyToken(token);
  if (!payload) return res.status(401).json({ error: "Invalid or expired token" });
  const user = await getUserById(payload.sub);
  if (!user || tokenVersionStale(payload, user)) {
    return res.status(401).json({ error: "Session expired — please sign in again" });
  }
  res.json({ user: sanitiseUser(user) });
});

app.post("/api/auth/forgot-password", validate(ForgotPasswordSchema), async (req: any, res) => {
  const { email } = req.validated as z.infer<typeof ForgotPasswordSchema>;
  const user = await getUserByEmail(email);
  if (user) console.log(`[auth] Password reset requested for ${email} — send reset link in production`);
  res.json({ message: "If an account exists for this email, a reset link has been sent." });
});

// Change password for the logged-in user. Bumps token_version (invalidating
// other sessions) and returns a fresh token so the current session stays valid.
app.post("/api/auth/change-password", authMiddleware, validate(ChangePasswordSchema), async (req: any, res) => {
  if (!jwt) return res.status(503).json({ error: "Auth packages not installed." });
  const { currentPassword, newPassword } = req.validated as z.infer<typeof ChangePasswordSchema>;

  const user = await getUserById(req.userId);
  if (!user) return res.status(404).json({ error: "User not found" });

  // Accounts created via Google have an empty password hash — they may set a
  // password without supplying a current one. Everyone else must verify it.
  const hasPassword = !!user.passwordHash;
  if (hasPassword) {
    const match = await verifyPassword(currentPassword, user.passwordHash);
    if (!match) return res.status(401).json({ error: "Current password is incorrect" });
  }

  const passwordHash = await hashPassword(newPassword);
  const nextVersion  = (user.tokenVersion ?? 0) + 1;
  await updateUser(user.id, { passwordHash, tokenVersion: nextVersion });

  // Re-issue a token at the new version so this session is not logged out.
  res.json({ token: signToken(user.id, nextVersion), message: "Password updated" });
});

// Confirm an email-verification link. Idempotent; sends the welcome email once.
app.post("/api/auth/verify-email", async (req, res) => {
  const { token } = req.body || {};
  if (!token) return res.status(400).json({ error: "Verification token required" });
  const userId = verifyVerifyToken(token);
  if (!userId) return res.status(400).json({ error: "This verification link is invalid or has expired." });

  const user = await getUserById(userId);
  if (!user) return res.status(404).json({ error: "Account not found" });

  if (!user.emailVerified) {
    await updateUser(user.id, { emailVerified: true });
    dispatchWelcome(user); // personalised quote based on their interests
  }
  res.json({ ok: true, alreadyVerified: user.emailVerified });
});

// Resend the verification email to the logged-in user.
app.post("/api/auth/resend-verification", authMiddleware, async (req: any, res) => {
  const user = await getUserById(req.userId);
  if (!user) return res.status(404).json({ error: "Account not found" });
  if (user.emailVerified) return res.json({ ok: true, alreadyVerified: true });
  dispatchVerification(user);
  res.json({ ok: true });
});

app.post("/api/auth/google", async (req, res) => {
  if (!jwt) return res.status(503).json({ error: "Auth packages not installed." });
  if (!GOOGLE_CLIENT_ID) {
    return res.status(503).json({ error: "Google sign-in is not configured on the server." });
  }
  const { credential } = req.body;
  if (!credential) return res.status(400).json({ error: "Google credential required" });

  try {
    // Cryptographically verify the ID token: checks Google's signature, that the
    // token was issued for OUR client (audience), the issuer, and expiry.
    const payload = await verifyGoogleIdToken(credential, GOOGLE_CLIENT_ID);
    if (!payload || !payload.email) {
      return res.status(400).json({ error: "Could not verify Google account" });
    }
    if (payload.email_verified === false) {
      return res.status(403).json({ error: "Your Google email is not verified" });
    }

    const { sub: googleId, email, name, picture } = payload;
    let user = await getUserByEmail(email);
    if (!user) {
      const id = "user_google_" + googleId;
      // Google has already verified this email — mark verified and welcome them.
      user = await createUser({
        id, email, passwordHash: "", displayName: name || email,
        handle: generateHandle(name || email, id),
        avatar: picture || `https://ui-avatars.com/api/?name=${encodeURIComponent(name || "User")}&background=3D5A3E&color=fff&size=100`,
        interests: [], emailVerified: true,
      });
      dispatchWelcome(user); // Google users have no interests yet → random quote
    }
    res.json({ token: signToken(user.id, user.tokenVersion), user: sanitiseUser(user) });
  } catch (err: any) {
    console.warn("[auth] Google verification failed:", err.message);
    res.status(401).json({ error: "Invalid or expired Google credential" });
  }
});

app.put("/api/auth/interests", validate(InterestsSchema), async (req: any, res) => {
  const token = (req.headers.authorization || "").replace("Bearer ", "").trim();
  if (!token) return res.status(401).json({ error: "Unauthorized" });
  const payload = verifyToken(token);
  if (!payload) return res.status(401).json({ error: "Invalid token" });
  const { interests } = req.validated as z.infer<typeof InterestsSchema>;
  const user = await updateUser(payload.sub, { interests });
  if (!user) return res.status(404).json({ error: "User not found" });
  res.json({ user: sanitiseUser(user) });
});

app.put("/api/auth/profile", validate(ProfileSchema), async (req: any, res) => {
  const token = (req.headers.authorization || "").replace("Bearer ", "").trim();
  if (!token) return res.status(401).json({ error: "Unauthorized" });
  const payload = verifyToken(token);
  if (!payload) return res.status(401).json({ error: "Invalid token" });
  const existing = await getUserById(payload.sub);
  if (!existing) return res.status(404).json({ error: "User not found" });

  const { displayName, bio, anonymous, interests, isSubscribed, bookmarksPublic } = req.validated as z.infer<typeof ProfileSchema>;
  const fields: any = {};

  if (displayName && typeof displayName === "string") {
    fields.displayName = displayName.trim().slice(0, 60);
    if (!anonymous) {
      fields.avatar = `https://ui-avatars.com/api/?name=${encodeURIComponent(fields.displayName)}&background=3D5A3E&color=fff&size=100`;
    }
  }
  if (typeof bio          === "string")  fields.bio         = bio.trim().slice(0, 160);
  if (typeof anonymous    === "boolean") {
    fields.anonymous = anonymous;
    const n = fields.displayName || existing.displayName;
    fields.avatar = anonymous
      ? `https://ui-avatars.com/api/?name=Anonymous&background=888&color=fff&size=100`
      : `https://ui-avatars.com/api/?name=${encodeURIComponent(n)}&background=3D5A3E&color=fff&size=100`;
  }
  if (Array.isArray(interests))           fields.interests   = interests;
  if (typeof isSubscribed === "boolean")  fields.isSubscribed = isSubscribed;
  if (typeof bookmarksPublic === "boolean") fields.bookmarksPublic = bookmarksPublic;

  const user = await updateUser(payload.sub, fields);
  res.json({ user: sanitiseUser(user!) });
});

app.post("/api/quotes/:id/bookmark", async (req, res) => {
  const token = (req.headers.authorization || "").replace("Bearer ", "").trim();
  if (!token) return res.status(401).json({ error: "Unauthorized" });
  const payload = verifyToken(token);
  if (!payload) return res.status(401).json({ error: "Invalid token" });

  const user = await toggleBookmark(payload.sub, req.params.id);
  if (!user) return res.status(404).json({ error: "User not found" });
  const bookmarked = user.savedQuoteIds.includes(req.params.id);
  res.json({ bookmarked, savedQuoteIds: user.savedQuoteIds });
});

// Users submit quotes for moderation — mirrors the admin create path but
// forces status:'pending' and runs dedup against the whole runtime_quotes table
// (not just published) so two users can't both queue the same quote.
const MAX_SUBMISSIONS_PER_DAY = 10;

app.post("/api/quotes/submit", authMiddleware, validate(QuoteSubmitSchema), async (req: any, res) => {
  const { text, author, source, sourceUrl, year, context, tags, turnstileToken } =
    req.validated as z.infer<typeof QuoteSubmitSchema>;

  if (!(await verifyTurnstile(turnstileToken, req.ip))) {
    return res.status(400).json({ error: "Verification failed. Please try again." });
  }

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const recentCount = await countUserSubmissionsSince(req.userId, since);
  if (recentCount >= MAX_SUBMISSIONS_PER_DAY) {
    return res.status(429).json({
      error: `You've reached the daily limit of ${MAX_SUBMISSIONS_PER_DAY} submissions. Try again tomorrow.`,
    });
  }

  const dup = await findSimilarQuote(text);
  if (dup) {
    return res.status(409).json({
      error: "This quote is already on the site.",
      existing: { slug: dup.slug, text: dup.text, author: dup.author },
    });
  }

  // Advisory typo check. Never blocks the submission: if the AI is unconfigured,
  // slow or erroring, the quote is created without a flag and the admin reviews
  // it as normal. A user's submission must not fail because a check failed.
  let aiFlagSuggestion: string | null = null;
  let aiFlagReason: string | null = null;
  if (aiReady()) {
    try {
      const [r] = await proofreadBatch([{ id: "submitted", text }]);
      if (r?.hasIssue && r.suggestedText && r.suggestedText.trim() !== text.trim()) {
        aiFlagSuggestion = r.suggestedText.trim();
        aiFlagReason = r.reason;
      }
    } catch (e: any) {
      console.warn("[proofread] submission check failed (continuing):", e?.message);
    }
  }

  const newQuote = await createRuntimeQuote({
    id:         `q_${Date.now()}`,
    slug:       slugify(text, author),
    text, author,
    source:     source || "",
    sourceUrl:  sourceUrl || null,
    year:       year ? Number(year) : null,
    category:   "Uncategorized",
    context:    context || "",
    tags,
    sourceType: "unknown",
    status:     "pending",
    submittedBy:req.userId,
    aiFlagSuggestion,
    aiFlagReason,
  });
  await addSubmittedQuoteId(req.userId, newQuote.id);

  res.status(201).json({ ok: true, quote: normalizeDbRow(newQuote) });
});

// Owner's own submissions, all statuses (pending/published/rejected) — the
// public profile filters this down to published-only itself.
app.get("/api/quotes/mine", authMiddleware, async (req: any, res) => {
  const rows = await getRuntimeQuotesBySubmitter(req.userId);
  res.json({ quotes: rows.map(normalizeDbRow) });
});

// ── Favorites (up to 5 per user, ordered) ─────────────────────────────────────

// Resolves a user's ordered favourite rows to full quote objects (any status,
// so a user's own pending pin still resolves — the caller badges by status).
// Silently drops ids that no longer resolve to a quote (e.g. deleted).
async function resolveFavorites(userId: string) {
  const favs = await getFavorites(userId);
  const quotes = await getRuntimeQuotesByIds(favs.map(f => f.quote_id));
  const byId = new Map(quotes.map((q: any) => [q.id, q]));
  return favs.map(f => byId.get(f.quote_id)).filter(Boolean).map(normalizeDbRow);
}

app.get("/api/user/:handle/favorites", async (req, res) => {
  const user = await getUserByHandle(req.params.handle);
  if (!user) return res.status(404).json({ error: "User not found" });
  res.json({ favorites: await resolveFavorites(user.id) });
});

app.post("/api/favorites", authMiddleware, validate(FavoriteAddSchema), async (req: any, res) => {
  const body = req.validated as z.infer<typeof FavoriteAddSchema>;
  const existing = await getFavorites(req.userId);
  if (existing.length >= MAX_FAVORITES) {
    return res.status(400).json({ error: `You can only pin up to ${MAX_FAVORITES} favourites.` });
  }

  let quoteId: string;
  let matchedExisting = false;

  if ("quoteId" in body) {
    const q = await getRuntimeQuoteBySlug(body.quoteId);
    if (!q) return res.status(404).json({ error: "Quote not found" });
    quoteId = q.id;
  } else {
    const dup = await findSimilarQuote(body.text);
    if (dup) {
      quoteId = dup.id;
      matchedExisting = true;
    } else {
      const created = await createRuntimeQuote({
        id:         `q_${Date.now()}`,
        slug:       slugify(body.text, body.author),
        text:       body.text,
        author:     body.author,
        source:     body.source || "",
        year:       body.year ?? null,
        category:   "Uncategorized",
        sourceType: "unknown",
        status:     "pending",
        submittedBy:req.userId,
      });
      await addSubmittedQuoteId(req.userId, created.id);
      quoteId = created.id;
    }
  }

  if (existing.some(f => f.quote_id === quoteId)) {
    return res.status(409).json({ error: "Already in your favourites." });
  }

  await setFavorites(req.userId, [...existing.map(f => f.quote_id), quoteId]);
  res.status(201).json({ ok: true, matchedExisting, favorites: await resolveFavorites(req.userId) });
});

app.delete("/api/favorites/:quoteId", authMiddleware, async (req: any, res) => {
  const existing = await getFavorites(req.userId);
  const next = existing.filter(f => f.quote_id !== req.params.quoteId).map(f => f.quote_id);
  await setFavorites(req.userId, next);
  res.json({ ok: true, favorites: await resolveFavorites(req.userId) });
});

app.put("/api/favorites/order", authMiddleware, validate(FavoriteOrderSchema), async (req: any, res) => {
  const { quoteIds } = req.validated as z.infer<typeof FavoriteOrderSchema>;
  const existing = await getFavorites(req.userId);
  const existingIds = new Set(existing.map(f => f.quote_id));
  if (quoteIds.length !== existing.length || !quoteIds.every(id => existingIds.has(id))) {
    return res.status(400).json({ error: "quoteIds must match your current favourites exactly." });
  }
  await setFavorites(req.userId, quoteIds);
  res.json({ ok: true, favorites: await resolveFavorites(req.userId) });
});

// ── Collections (user-owned, per-collection is_public — default private) ────

app.get("/api/collections", authMiddleware, async (req: any, res) => {
  const cols = await getCollections(req.userId);
  res.json({ collections: cols.map(collectionToClient) });
});

app.post("/api/collections", authMiddleware, validate(CollectionCreateSchema), async (req: any, res) => {
  const { name, description, isPublic } = req.validated as z.infer<typeof CollectionCreateSchema>;
  const created = await createCollection({
    id: `col_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    userId: req.userId, name, description, isPublic,
  });
  res.status(201).json({ ok: true, collection: collectionToClient(created) });
});

app.put("/api/collections/:id", authMiddleware, validate(CollectionUpdateSchema), async (req: any, res) => {
  const fields = req.validated as z.infer<typeof CollectionUpdateSchema>;
  const updated = await updateCollection(req.params.id, req.userId, fields);
  if (!updated) return res.status(404).json({ error: "Collection not found" });
  res.json({ ok: true, collection: collectionToClient(updated) });
});

app.delete("/api/collections/:id", authMiddleware, async (req: any, res) => {
  const deleted = await deleteCollection(req.params.id, req.userId);
  if (!deleted) return res.status(404).json({ error: "Collection not found" });
  res.json({ ok: true });
});

app.post("/api/collections/:id/quotes", authMiddleware, validate(CollectionQuoteSchema), async (req: any, res) => {
  const { quoteId } = req.validated as z.infer<typeof CollectionQuoteSchema>;
  const owned = await getCollectionById(req.params.id, req.userId);
  if (!owned) return res.status(404).json({ error: "Collection not found" });
  await addQuoteToCollection(req.params.id, quoteId);
  res.json({ ok: true, collection: collectionToClient((await getCollectionById(req.params.id, req.userId))!) });
});

app.delete("/api/collections/:id/quotes/:quoteId", authMiddleware, async (req: any, res) => {
  const owned = await getCollectionById(req.params.id, req.userId);
  if (!owned) return res.status(404).json({ error: "Collection not found" });
  await removeQuoteFromCollection(req.params.id, req.params.quoteId);
  res.json({ ok: true, collection: collectionToClient((await getCollectionById(req.params.id, req.userId))!) });
});

// One-time localStorage → server migration. Server-side idempotency guard:
// skips the import if the user already has server-side collections (from an
// earlier import, or another device), so a stray retry never double-imports.
app.post("/api/collections/import", authMiddleware, validate(CollectionImportSchema), async (req: any, res) => {
  const { collections: incoming } = req.validated as z.infer<typeof CollectionImportSchema>;
  const existing = await getCollections(req.userId);
  if (existing.length > 0) {
    return res.json({ ok: true, imported: 0, collections: existing.map(collectionToClient) });
  }
  for (let i = 0; i < incoming.length; i++) {
    const c = incoming[i];
    const col = await createCollection({
      id: `col_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      userId: req.userId, name: c.name, description: c.description || "", isPublic: false, position: i,
    });
    for (const quoteId of c.quoteIds) await addQuoteToCollection(col.id, quoteId);
  }
  const final = await getCollections(req.userId);
  res.status(201).json({ ok: true, imported: incoming.length, collections: final.map(collectionToClient) });
});

app.get("/api/user/:handle/collections", async (req, res) => {
  const user = await getUserByHandle(req.params.handle);
  if (!user) return res.status(404).json({ error: "User not found" });
  const cols = await getPublicCollections(user.id);
  res.json({ collections: cols.map(collectionToClient) });
});

// Lazily resolves one public collection's quotes — the profile page only
// calls this when the user expands a collection, not for every collection
// on page load.
app.get("/api/collections/:id/quotes", async (req, res) => {
  const col = await getPublicCollectionById(req.params.id);
  if (!col) return res.status(404).json({ error: "Collection not found" });
  const resolved = await getRuntimeQuotesByIds(col.quote_ids);
  const byId = new Map(resolved.map((q: any) => [q.id, q]));
  const ordered = col.quote_ids.map(id => byId.get(id)).filter(Boolean).map(normalizeDbRow);
  res.json({ collection: collectionToClient(col), quotes: ordered });
});

// Published-only submissions for the public profile (the owner's /me sees
// all statuses via /api/quotes/mine).
app.get("/api/user/:handle/submissions", async (req, res) => {
  const user = await getUserByHandle(req.params.handle);
  if (!user) return res.status(404).json({ error: "User not found" });
  const rows = await getRuntimeQuotesBySubmitter(user.id);
  res.json({ quotes: rows.filter((r: any) => r.status === "published").map(normalizeDbRow) });
});

app.get("/api/user/:handle", async (req, res) => {
  const user = await getUserByHandle(req.params.handle);
  if (!user) return res.status(404).json({ error: "User not found" });
  res.json({
    id: user.id, name: user.anonymous ? "Anonymous" : user.displayName,
    handle: user.handle, avatar: user.avatar, bio: user.bio || "",
    joinedAt: user.createdAt, anonymous: user.anonymous || false,
    bookmarksPublic: user.bookmarksPublic || false,
    // Bookmarks are private by default — never leak them unless the owner opted in.
    savedQuoteIds: user.bookmarksPublic ? user.savedQuoteIds : [],
    submittedQuoteIds: user.submittedQuoteIds || [],
  });
});

app.get("/api/user/:handle/quotes", async (req, res) => {
  const user = await getUserByHandle(req.params.handle);
  if (!user) return res.status(404).json({ error: "User not found" });

  // The owner can always see their own bookmarks from /me regardless of the
  // public-visibility setting; everyone else is gated by bookmarksPublic.
  const token = (req.headers.authorization || "").replace("Bearer ", "").trim();
  const payload = token ? verifyToken(token) : null;
  const isOwner = !!payload && payload.sub === user.id;

  if (!user.bookmarksPublic && !isOwner) {
    return res.status(403).json({ error: "This user's bookmarks are private" });
  }
  const allQuotes = await getPublishedSnapshot();
  const saved = allQuotes.filter(q => (user.savedQuoteIds || []).includes(q.id));
  res.json({ quotes: saved });
});

// ── Author endpoints ──────────────────────────────────────────────────────────

app.get("/api/authors", async (req, res) => {
  const allQuotes = await getPublishedSnapshot();
  // One pass over the quotes and a map lookup per author (was authors × quotes,
  // ~6.5M comparisons — 100-200 ms of CPU, far over the Workers 10 ms budget).
  const counts = new Map<string, number>();
  for (const q of allQuotes) counts.set(q.author, (counts.get(q.author) || 0) + 1);
  const names = Array.from(counts.keys()).sort();
  const dbAuthors = await getAllAuthors();
  const bySlug = new Map(dbAuthors.map((a) => [a.slug, a]));
  const result = names.map(name => {
    const slug     = authorSlug(name);
    const existing = bySlug.get(slug);
    const quoteCount = counts.get(name) || 0;
    return existing
      ? { ...existing, quoteCount }
      : { id: slug, slug, name, bio: "", quoteCount, autoGenerated: false };
  });
  res.json({ authors: result });
});

app.get("/api/author/:slug", async (req, res) => {
  const { slug } = req.params;
  let profile    = await getAuthorBySlug(slug);
  const allQuotes = await getPublishedSnapshot();

  const authorName = profile?.name || allQuotes.find((q) => authorSlug(q.author) === slug)?.author;
  if (!authorName) return res.status(404).json({ error: "Author not found" });

  if (!profile || !profile.bio) {
    const generated = await generateAuthorProfile(authorName);
    if (generated) {
      await upsertAuthor(generated);
      profile = generated;
    }
  }

  const quotes = allQuotes.filter((q) => q.author === authorName);
  res.json({ author: profile || { id: slug, slug, name: authorName, bio: "" }, quotes });
});

app.put("/api/author/:slug", adminMiddleware, async (req: any, res) => {
  const { slug } = req.params;
  const updates  = req.body;
  const allQuotes = await getPublishedSnapshot();
  const name     = updates.name || allQuotes.find((q) => authorSlug(q.author) === slug)?.author || slug;
  const saved    = await upsertAuthor({ slug, name, ...updates, autoGenerated: false });
  res.json({ author: saved });
});

app.post("/api/author/:slug/regenerate", adminMiddleware, async (req: any, res) => {
  const { slug } = req.params;
  const existing = await getAuthorBySlug(slug);
  const allQuotes = await getPublishedSnapshot();
  const authorName = existing?.name || allQuotes.find((q) => authorSlug(q.author) === slug)?.author;
  if (!authorName) return res.status(404).json({ error: "Author not found" });
  res.json({ status: "generating" });
  generateAuthorProfile(authorName).then(async generated => {
    if (generated) await upsertAuthor(generated);
  });
});

// ── Quotes endpoints ──────────────────────────────────────────────────────────

const facetsCache = new WeakMap<object, any>();
app.get("/api/quotes/facets", async (_req, res) => {
  recordEndpointDbRead("/api/quotes/facets");
  try {
    const all = await getPublishedSnapshot();
    // Same answer until the snapshot changes — compute once per snapshot.
    let facets = facetsCache.get(all);
    if (!facets) {
      const sourceTypeCounts: Record<string, number> = {};
      const categoryCounts: Record<string, number> = {};
      for (const q of all) {
        const st = q.sourceType ?? "book";
        sourceTypeCounts[st] = (sourceTypeCounts[st] || 0) + 1;
        categoryCounts[q.category] = (categoryCounts[q.category] || 0) + 1;
      }
      const topTags = (await getPublishedTagsIndex()).slice(0, 30);
      facets = { sourceTypeCounts, categoryCounts, topTags, total: all.length };
      facetsCache.set(all, facets);
    }
    res.setHeader("Cache-Control", "public, max-age=300, stale-while-revalidate=3600");
    res.json(facets);
  } catch (e: any) {
    console.error("[facets] snapshot read failed:", e?.message);
    res.status(500).json({ error: "Failed to load facets" });
  }
});

app.get("/api/quotes", async (req, res) => {
  recordEndpointDbRead("/api/quotes");
  try {
    const params: QuotesQueryParams = {
      page: req.query.page ? Number(req.query.page) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
      tag: typeof req.query.tag === "string" ? req.query.tag : undefined,
      category: typeof req.query.category === "string" ? req.query.category : undefined,
      sourceType: typeof req.query.sourceType === "string" ? req.query.sourceType : undefined,
      author: typeof req.query.author === "string" ? req.query.author : undefined,
      search: typeof req.query.search === "string" ? req.query.search : undefined,
      slim: req.query.slim === "0" ? false : true,
    };
    const all = await getPublishedSnapshot();
    const hasPagination =
      params.page !== undefined ||
      params.limit !== undefined ||
      params.tag ||
      params.category ||
      params.sourceType ||
      params.author ||
      params.search;

    if (hasPagination) {
      const result = paginateQuotesList(all, {
        ...params,
        page: params.page ?? 1,
        limit: params.limit ?? 24,
      });
      res.setHeader("Cache-Control", "public, max-age=300, stale-while-revalidate=3600");
      return res.json(result);
    }

    // No query params: default to first page (avoids shipping the full catalog).
    const result = paginateQuotesList(all, { page: 1, limit: 24 });
    res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
    return res.json(result);
  } catch (e: any) {
    console.error("[quotes] snapshot read failed, serving seed quotes only:", e?.message);
    const seeds = getEnrichedQuotes();
    res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
    res.json({ quotes: seeds, total: seeds.length, page: 1, limit: seeds.length, totalPages: 1 });
  }
});

app.get("/api/tags", async (req, res) => {
  recordEndpointDbRead("/api/tags");
  try {
    const tags = await getPublishedTagsIndex();
    res.setHeader("Cache-Control", "public, max-age=300, stale-while-revalidate=3600");
    res.json({ tags });
  } catch (e: any) {
    console.error("[tags] snapshot read failed:", e?.message);
    const quotes = getEnrichedQuotes();
    const tagCounts: Record<string, number> = {};
    quotes.forEach((q) => q.tags.forEach((tag) => { tagCounts[tag] = (tagCounts[tag] || 0) + 1; }));
    AVAILABLE_TAGS.forEach((tag) => { if (!tagCounts[tag]) tagCounts[tag] = 0; });
    res.setHeader("Cache-Control", "public, max-age=300, stale-while-revalidate=3600");
    res.json({ tags: Object.entries(tagCounts).map(([name, count]) => ({ name, count })) });
  }
});

// ── Quote view counter ────────────────────────────────────────────────────────
// Internal counter, independent of GA4. Dedup is in-memory rather than
// session/cookie-backed: there's no session infra for anonymous visitors, and a
// DB-backed dedup table would cost a write per view to save a write per view.
// The map resets on deploy, which lets a repeat viewer be counted twice right
// after a restart — a harmless overcount, not worth persisting state for.
const recentViews = new Map<string, number>(); // `${ip}:${quoteId}` -> expiry ms
const VIEW_DEDUP_WINDOW_MS = 30 * 60_000;

function shouldCountView(ip: string, quoteId: string): boolean {
  const key = `${ip}:${quoteId}`;
  const now = Date.now();
  const expiry = recentViews.get(key);
  if (expiry && expiry > now) return false;
  if (IS_WORKER && recentViews.size > 5000) pruneRecentViews();
  recentViews.set(key, now + VIEW_DEDUP_WINDOW_MS);
  return true;
}

// Sweep expired keys so the map can't grow unbounded on a long-lived process.
// unref() so this timer never keeps the process alive on shutdown.
// Workers forbid timers outside a request; there the map is pruned lazily.
function pruneRecentViews() {
  const now = Date.now();
  for (const [key, expiry] of recentViews) {
    if (expiry <= now) recentViews.delete(key);
  }
}
if (!IS_WORKER) setInterval(pruneRecentViews, 10 * 60_000).unref();

app.get("/api/quotes/:slugOrId", async (req, res) => {
  const { slugOrId } = req.params;
  recordEndpointDbRead("/api/quotes/:slugOrId");
  const seedQ = getEnrichedQuotes().find((q) => q.slug === slugOrId || q.id === slugOrId);
  const quote = seedQ ?? await resolvePublishedQuote(slugOrId);
  if (!quote) return res.status(404).json({ error: "Quote not found" });

  // Fire-and-forget — the response must not wait on the counter write.
  if (shouldCountView(req.ip || "unknown", quote.id)) {
    incrementQuoteView(quote.id)
      .catch(e => console.warn("[views] increment failed:", e?.message));
  }

  // Any active ad targeting this quote. newsletter_ad is reserved for the email
  // digest, so it's never served to a quote page.
  let sponsorAd: ReturnType<typeof adToClient> | null = null;
  try {
    const ad = await getActiveAdForQuote(quote.id);
    if (ad && ad.type !== "newsletter_ad") {
      sponsorAd = adToClient(ad);
      // Counted on serve, fire-and-forget like the view counter above.
      incrementAdImpression(ad.id)
        .catch(e => console.warn("[ads] impression increment failed:", e?.message));
    }
  } catch (e: any) {
    // An ad lookup failure must never take down the quote page.
    console.warn("[ads] lookup failed:", e?.message);
  }

  res.json({ quote, sponsorAd, books: booksForQuote(quote) });
});

// ── Newsletter ────────────────────────────────────────────────────────────────

app.post("/api/subscribe", validate(SubscribeSchema), async (req: any, res) => {
  const { email, name, source, turnstileToken } = req.validated as z.infer<typeof SubscribeSchema>;

  if (!(await verifyTurnstile(turnstileToken, req.ip))) {
    return res.status(400).json({ error: "Verification failed. Please try again." });
  }

  const sub = await addSubscriber(email, name, source);
  if (!sub) return res.status(500).json({ error: "Could not subscribe — please try again." });

  const unsubscribeUrl = `${SITE_URL}/unsubscribe?token=${signUnsubscribeToken(email)}`;
  sendSubscriberWelcomeEmail(email, name || "", unsubscribeUrl)
    .catch(e => console.warn("[email] subscriber welcome dispatch failed:", e?.message));

  res.json({ ok: true, message: "Subscribed!" });
});

app.get("/api/unsubscribe", async (req, res) => {
  const token = String(req.query.token || "");
  const email = verifyUnsubscribeToken(token);
  if (!email) return res.status(400).json({ error: "Invalid or expired link." });
  await setSubscriberStatus(email, "unsubscribed");
  res.json({ ok: true, email });
});

app.get("/api/admin/subscribers", adminMiddleware, async (req, res) => {
  const subs = await getAllSubscribers();
  res.json({ subscribers: subs, total: subs.length });
});

app.patch("/api/admin/subscribers/:id/status", adminMiddleware, async (req, res) => {
  const { status } = req.body as { status?: string };
  if (!["subscribed", "unsubscribed", "spam"].includes(status || "")) {
    return res.status(400).json({ error: "Invalid status" });
  }
  const sub = await setSubscriberStatus(req.params.id, status as any);
  if (!sub) return res.status(404).json({ error: "Subscriber not found" });
  res.json({ subscriber: sub });
});

// ── Admin: Tags ───────────────────────────────────────────────────────────────

app.post("/api/admin/tags", adminMiddleware, (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: "Tag name required" });
  const normalized = name.toLowerCase().trim().replace(/\s+/g, "-");
  if (!customTags.includes(normalized)) customTags.push(normalized);
  res.json({ ok: true, tags: customTags });
});

app.delete("/api/admin/tags/:name", adminMiddleware, (req, res) => {
  const idx = customTags.indexOf(req.params.name);
  if (idx !== -1) customTags.splice(idx, 1);
  res.json({ ok: true, tags: customTags });
});

// ── Admin: Quotes ─────────────────────────────────────────────────────────────

app.post("/api/admin/quotes", adminMiddleware, validate(QuoteCreateSchema), async (req: any, res) => {
  const { text, author, source, year, category, context, tags, sourceType, sourceUrl } = req.validated as z.infer<typeof QuoteCreateSchema>;

  const newQuote = await createRuntimeQuote({
    id:         `q_${Date.now()}`,
    slug:       slugify(text, author),
    text, author,
    source:     source || "",
    sourceUrl:  sourceUrl || null,
    year:       year ? Number(year) : null,
    category,
    context:    context || "",
    tags:       tags,
    sourceType: sourceType || "unknown",
    status:     "published",
    submittedBy:req.userId,
  });
  res.status(201).json({ ok: true, quote: newQuote });

  enrichQuoteWithAI(newQuote).then(async (enrichment) => {
    if (enrichment) {
      await updateRuntimeQuote(newQuote.id, { enrichment });
      console.log(`[AI] Enriched quote by ${newQuote.author} (${newQuote.id})`);
    }
  });
});

app.post("/api/admin/quotes/bulk", adminMiddleware, async (req: any, res) => {
  const { quotes } = req.body;
  if (!Array.isArray(quotes) || quotes.length === 0) return res.status(400).json({ error: "quotes[] array required" });

  const created: any[] = [];
  for (const q of quotes) {
    if (!q.text || !q.author) continue;
    const newQ = await createRuntimeQuote({
      id:         `q_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      slug:       slugify(q.text, q.author),
      text:       q.text,
      author:     q.author || "Unknown",
      source:     q.source || (q.youtubeId ? `youtube:${q.youtubeId}` : ""),
      sourceUrl:  q.sourceUrl || (q.youtubeId ? `https://www.youtube.com/watch?v=${q.youtubeId}` : null),
      year:       q.year ? Number(q.year) : null,
      category:   q.category || "Uncategorized",
      context:    q.context || "",
      tags:       Array.isArray(q.tags) ? q.tags : (Array.isArray(q.suggestedTags) ? q.suggestedTags : []),
      status:     q.status || "published",
      submittedBy:req.userId,
    });
    created.push(newQ);
  }
  res.status(201).json({ ok: true, created: created.length, quotes: created });

  for (const q of created) {
    enrichQuoteWithAI(q).then(async (enrichment) => {
      if (enrichment) await updateRuntimeQuote(q.id, { enrichment });
    });
  }
});

// Kick off a Wikiquote import (runs in the background; quotes land as 'pending').
app.post("/api/admin/import-wikiquote", adminMiddleware, async (req: any, res) => {
  if (importStatus.running) {
    return res.status(409).json({ error: "An import is already running.", status: importStatus });
  }
  const maxPerAuthor = Math.min(Math.max(Number(req.body?.max) || 40, 5), 120);
  const targetCount  = Math.min(Math.max(Number(req.body?.target) || 5000, 100), 20000);
  const maxDepth     = Math.min(Math.max(Number(req.body?.depth) || 2, 0), 3);
  // Fire and forget — the admin UI polls /status. A full category crawl can take
  // 15–40 min, so we never await it here.
  importWikiquote({ maxPerAuthor, targetCount, maxDepth })
    .catch(e => console.error("[wikiquote] import failed:", e?.message));
  res.status(202).json({ started: true });
});

// Poll import progress.
app.get("/api/admin/import-wikiquote/status", adminMiddleware, (_req, res) => {
  res.json(importStatus);
});

// Bulk approve/reject quotes — by explicit IDs, or by a status/sourceType filter
// (e.g. "approve all pending"). Single SQL UPDATE, so 2,000+ rows is instant.
// IMPORTANT: these /bulk/ routes MUST be registered BEFORE the /:id/ routes
// below — otherwise Express matches "bulk" as the :id param and the bulk
// handler is never reached (returns a spurious 404 "Quote not found").
const BulkSchema = z.object({
  ids: z.array(z.string()).optional(),
  status: z.enum(["pending", "published", "rejected"]).optional(),
  sourceType: z.string().optional(),
  category: z.string().optional(),
});

async function bulkSetStatus(req: any, res: any, newStatus: string) {
  const parsed = BulkSchema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: "Invalid request" });
  const { ids, status, sourceType, category } = parsed.data;
  if ((!ids || ids.length === 0) && !status && !sourceType && !category) {
    return res.status(400).json({ error: "Provide ids[] or a status/sourceType/category filter" });
  }
  const updated = await bulkSetRuntimeQuoteStatus(newStatus, {
    ids, whereStatus: status, whereSourceType: sourceType, whereCategory: category,
  });
  res.json({ updated });
}

app.post("/api/admin/quotes/bulk/approve", adminMiddleware, (req, res) => bulkSetStatus(req, res, "published"));
app.post("/api/admin/quotes/bulk/reject",  adminMiddleware, (req, res) => bulkSetStatus(req, res, "rejected"));

// Bulk-edit shared attributes (category, source, source URL, tags) across many quotes at once —
// e.g. select all "mindset" results and tag/categorise them together.
const BulkEditSchema = z.object({
  ids:       z.array(z.string()).min(1),
  category:  z.string().max(100).optional(),
  source:    z.string().max(200).optional(),
  sourceUrl: z.string().url().optional().or(z.literal("")),
  year:      z.number().int().min(-3000).max(new Date().getFullYear() + 1).optional(),
  addTags:   z.array(z.string().max(40)).max(20).optional(),
});

app.post("/api/admin/quotes/bulk/edit", adminMiddleware, async (req, res) => {
  const parsed = BulkEditSchema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: "Invalid request" });
  const { ids, category, source, sourceUrl, year, addTags } = parsed.data;
  const updated = await bulkEditRuntimeQuotes(ids, { category, source, sourceUrl: sourceUrl || undefined, year, addTags });
  res.json({ updated });
});

app.post("/api/admin/quotes/:id/approve", adminMiddleware, async (req, res) => {
  const q = await updateRuntimeQuote(req.params.id, { status: "published" });
  if (!q) return res.status(404).json({ error: "Quote not found" });
  res.json({ ok: true, quote: q });
});

app.post("/api/admin/quotes/:id/reject", adminMiddleware, async (req, res) => {
  const q = await updateRuntimeQuote(req.params.id, { status: "rejected" });
  if (!q) return res.status(404).json({ error: "Quote not found" });
  res.json({ ok: true, quote: q });
});

app.get("/api/admin/quotes", adminMiddleware, async (req, res) => {
  recordEndpointDbRead("/api/admin/quotes");
  const page = req.query.page ? Number(req.query.page) : 1;
  const limit = req.query.limit ? Number(req.query.limit) : 50;
  const status = typeof req.query.status === "string" ? req.query.status : undefined;
  const sourceType = typeof req.query.sourceType === "string" ? req.query.sourceType : undefined;
  const category = typeof req.query.category === "string" ? req.query.category : undefined;
  const search = typeof req.query.search === "string" ? req.query.search : undefined;
  const result = await getAllRuntimeQuotesPaginated({
    page, limit, status, sourceType, category, search,
  });
  res.json({
    // normalizeDbRow returns a fixed public shape, so the moderation-only
    // proofreading flags are re-attached here rather than being dropped.
    quotes: result.quotes.map((r: any) => ({
      ...normalizeDbRow(r),
      ai_flag_suggestion: r.ai_flag_suggestion ?? null,
      ai_flag_reason: r.ai_flag_reason ?? null,
    })),
    total: result.total,
    page: result.page,
    limit: result.limit,
    totalPages: result.totalPages,
  });
});

app.post("/api/admin/quotes/bulk/delete-pending-wikiquote", adminMiddleware, async (_req, res) => {
  const deleted = await deletePendingWikiquoteQuotes();
  res.json({ ok: true, deleted });
});

// Most-viewed quotes, by our own counter. Rows whose quote_id belongs to a
// static seed quote come back from the DB with null quote fields, so they're
// filled in here from the seed array (which the SQL join can't reach).
app.get("/api/admin/quotes/top", adminMiddleware, async (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 50));
  const rows = await getTopViewedQuotes(limit);
  const seeds = getEnrichedQuotes();

  const quotes = rows.map((r) => {
    const seed = r.slug ? null : seeds.find((s) => s.id === r.quote_id);
    return {
      id:        r.quote_id,
      slug:      r.slug      ?? seed?.slug   ?? null,
      text:      r.text      ?? seed?.text   ?? "(quote no longer available)",
      author:    r.author    ?? seed?.author ?? "Unknown",
      likes:     r.likes     ?? seed?.likes     ?? 0,
      bookmarks: r.bookmarks ?? seed?.bookmarks ?? 0,
      viewCount: r.view_count,
      lastViewedAt: r.updated_at,
    };
  });

  res.json({ quotes, total: quotes.length });
});

// ── Admin: Proofreading ──────────────────────────────────────────────────────

app.post("/api/admin/quotes/audit", adminMiddleware, async (req: any, res) => {
  if (!aiReady()) return res.status(503).json({ error: "No AI provider configured." });
  if (auditStatus.running) return res.status(409).json({ error: "An audit is already running.", status: auditStatus });

  const limit = Math.min(20000, Math.max(1, Number(req.body?.limit) || 200));
  const sourceType = typeof req.body?.sourceType === "string" && req.body.sourceType
    ? req.body.sourceType : undefined;

  // Fire and forget — the admin UI polls /audit/status.
  runQuoteAudit({ limit, sourceType })
    .catch(e => console.error("[audit] unhandled:", e?.message));

  res.status(202).json({ started: true, limit, sourceType: sourceType ?? null });
});

app.get("/api/admin/quotes/audit/status", adminMiddleware, async (_req, res) => {
  const [counts, remaining] = await Promise.all([getAuditFlagCounts(), countQuotesToAudit()]);
  res.json({ ...auditStatus, counts, unaudited: remaining });
});

app.get("/api/admin/quotes/audit/flags", adminMiddleware, async (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status : "pending";
  const flags = await getAuditFlags(status);
  res.json({
    flags: flags.map(f => ({
      quoteId: f.quote_id,
      originalText: f.original_text,
      suggestedText: f.suggested_text,
      reason: f.reason,
      status: f.status,
      createdAt: f.created_at,
      slug: f.slug,
      author: f.author,
      quoteStatus: f.quote_status,
    })),
  });
});

// Accepting is the only path that mutates a quote — never the audit itself.
app.post("/api/admin/quotes/audit/flags/:quoteId/accept", adminMiddleware, async (req, res) => {
  const flag = await getAuditFlag(req.params.quoteId);
  if (!flag) return res.status(404).json({ error: "Flag not found" });

  const updated = await updateRuntimeQuote(req.params.quoteId, { text: flag.suggested_text });
  if (!updated) return res.status(404).json({ error: "Quote not found" });

  await setAuditFlagStatus(req.params.quoteId, "accepted");
  res.json({ ok: true, quote: normalizeDbRow(updated) });
});

app.post("/api/admin/quotes/audit/flags/:quoteId/dismiss", adminMiddleware, async (req, res) => {
  const ok = await setAuditFlagStatus(req.params.quoteId, "dismissed");
  if (!ok) return res.status(404).json({ error: "Flag not found" });
  res.json({ ok: true });
});

// Submission-time flag on a single quote — accept the suggestion, or clear it.
app.post("/api/admin/quotes/:id/ai-flag/accept", adminMiddleware, async (req, res) => {
  const q = await getRuntimeQuoteBySlug(req.params.id);
  if (!q) return res.status(404).json({ error: "Quote not found" });
  if (!q.ai_flag_suggestion) return res.status(400).json({ error: "No suggestion on this quote" });

  const updated = await updateRuntimeQuote(q.id, { text: q.ai_flag_suggestion });
  await clearQuoteAiFlag(q.id);
  res.json({ ok: true, quote: updated ? normalizeDbRow(updated) : null });
});

app.post("/api/admin/quotes/:id/ai-flag/dismiss", adminMiddleware, async (req, res) => {
  const q = await getRuntimeQuoteBySlug(req.params.id);
  if (!q) return res.status(404).json({ error: "Quote not found" });
  await clearQuoteAiFlag(q.id);
  res.json({ ok: true });
});

// ── Admin: Monetisation (ad placements) ──────────────────────────────────────

app.get("/api/admin/ads", adminMiddleware, async (_req, res) => {
  const ads = await getAdPlacements();
  res.json({ ads: ads.map(adToClient) });
});

app.post("/api/admin/ads", adminMiddleware, validate(AdSchema), async (req: any, res) => {
  const { quoteIds, ...fields } = req.validated as z.infer<typeof AdSchema>;
  const created = await createAdPlacement(
    `ad_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    fields,
    quoteIds ?? []
  );
  res.status(201).json({ ok: true, ad: adToClient(created) });
});

app.put("/api/admin/ads/:id", adminMiddleware, validate(AdSchema), async (req: any, res) => {
  const { quoteIds, ...fields } = req.validated as z.infer<typeof AdSchema>;
  const updated = await updateAdPlacement(req.params.id, fields, quoteIds);
  if (!updated) return res.status(404).json({ error: "Placement not found" });
  res.json({ ok: true, ad: adToClient(updated) });
});

app.delete("/api/admin/ads/:id", adminMiddleware, async (req, res) => {
  const deleted = await deleteAdPlacement(req.params.id);
  if (!deleted) return res.status(404).json({ error: "Placement not found" });
  res.json({ ok: true });
});

// Click tracker. The frontend links here rather than straight to sponsor_url —
// linking direct is exactly why clicks were untrackable before.
app.get("/api/ads/:id/go", async (req, res) => {
  const url = await recordAdClick(req.params.id);
  if (!url) return res.status(404).type("text/plain").send("Unknown placement");
  // Only ever redirect to an absolute http(s) target, so a stored value can't
  // be used to bounce visitors to javascript:/data: or a same-origin path.
  if (!/^https?:\/\//i.test(url)) {
    console.warn("[ads] refusing non-http redirect target for", req.params.id);
    return res.status(400).type("text/plain").send("Invalid destination");
  }
  res.redirect(302, url);
});

app.get("/api/admin/egress-stats", adminMiddleware, async (_req, res) => {
  const statusCounts = await getRuntimeQuoteStatusCounts();
  res.json({
    ...getEgressMetrics(),
    freeTierUsage: getUsage(),
    quoteStatusCounts: statusCounts,
    verificationGuide: "See EGRESS-VERIFICATION.md",
  });
});

app.delete("/api/admin/quotes/:id", adminMiddleware, async (req, res) => {
  const q = await getRuntimeQuoteBySlug(req.params.id);
  if (!q) return res.status(404).json({ error: "Quote not found" });
  await deleteRuntimeQuote(req.params.id);
  res.json({ ok: true, quote: q });
});

app.put("/api/admin/quotes/:id", adminMiddleware, async (req, res) => {
  const { text, author, source, sourceUrl, year, category, context, tags, sourceType } = req.body;
  const fields: any = {};
  if (text       !== undefined) fields.text       = text;
  if (author     !== undefined) fields.author     = author;
  if (source     !== undefined) fields.source     = source;
  if (sourceUrl  !== undefined) fields.sourceUrl  = sourceUrl || null;
  if (year       !== undefined) fields.year       = year ? Number(year) : null;
  if (category   !== undefined) fields.category   = category;
  if (context    !== undefined) fields.context    = context;
  if (tags       !== undefined) fields.tags       = Array.isArray(tags) ? tags : tags.split(",").map((t: string) => t.trim()).filter(Boolean);
  if (sourceType !== undefined) fields.sourceType = sourceType;
  const q = await updateRuntimeQuote(req.params.id, fields);
  if (!q) return res.status(404).json({ error: "Quote not found" });
  res.json({ ok: true, quote: q });
});

// ── Admin: Users ──────────────────────────────────────────────────────────────

app.get("/api/admin/users", adminMiddleware, async (req, res) => {
  const users = await getAllUsers();
  res.json({ users: users.map(sanitiseUser), total: users.length });
});

app.put("/api/admin/users/:id/role", superAdminMiddleware, async (req, res) => {
  const user = await getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: "User not found" });
  const { role } = req.body;
  if (!["user", "moderator", "admin"].includes(role)) return res.status(400).json({ error: "Invalid role" });
  if (user.role === "admin" && role !== "admin") {
    const allUsers   = await getAllUsers();
    const adminCount = allUsers.filter(u => u.role === "admin").length;
    if (adminCount <= 1) return res.status(400).json({ error: "Cannot remove the last admin" });
  }
  const updated = await updateUser(req.params.id, { role });
  res.json({ ok: true, user: sanitiseUser(updated!) });
});

app.delete("/api/admin/users/:id", superAdminMiddleware, async (req: any, res) => {
  const caller = await getUserById(req.userId);
  const target = await getUserById(req.params.id);
  if (!target) return res.status(404).json({ error: "User not found" });
  if (target.id === caller?.id)      return res.status(400).json({ error: "Cannot delete your own account" });
  if (target.role === "admin")       return res.status(400).json({ error: "Cannot delete another admin" });
  await deleteUser(req.params.id);
  res.json({ ok: true });
});

app.get("/api/admin/stats", adminMiddleware, async (req, res) => {
  const allSeed   = getEnrichedQuotes();
  // Count by status with a GROUP BY instead of transferring every row to count them.
  const counts    = await getRuntimeQuoteStatusCounts();
  const pending   = counts.pending || 0;
  const published = allSeed.length + (counts.published || 0);

  // Use lightweight COUNT queries instead of fetching all records just to count them.
  // This saves significant bandwidth on stats lookups.
  const totalUsers       = await getUserCount();
  const totalSubscribers = await getSubscriberCount();
  const admins           = await getUserCountByRole("admin");
  const moderators       = await getUserCountByRole("moderator");

  res.json({
    totalQuotes:      published,
    pendingQuotes:    pending,
    totalUsers,
    totalSubscribers,
    admins,
    moderators,
  });
});

// ── Discussions ───────────────────────────────────────────────────────────────

app.get("/api/admin/discussions", adminMiddleware, async (req, res) => {
  const comments = await getAllComments();
  // Group by quote_id
  const byQuote: Record<string, any[]> = {};
  for (const c of comments) {
    if (!byQuote[c.quote_id]) byQuote[c.quote_id] = [];
    byQuote[c.quote_id].push(c);
  }
  const summary = Object.entries(byQuote).map(([quoteId, cmts]) => ({
    quoteId, commentCount: cmts.length, latestComment: cmts[cmts.length - 1] || null,
  }));
  res.json({ discussions: summary, total: summary.length });
});

app.delete("/api/admin/discussions/:quoteId/comments/:commentId", adminMiddleware, async (req, res) => {
  await deleteComment(req.params.commentId);
  res.json({ ok: true });
});

app.get("/api/discussions/:quoteId", async (req, res) => {
  const { quoteId } = req.params;
  const comments = await getComments(quoteId);
  // Surface the already-generated counterpoint (cached) so every visitor sees
  // it without re-triggering generation.
  const cp = await getInsight(`cp:${quoteId}`);
  res.json({
    quoteId,
    comments,
    aiCounterpoint: cp?.aiCounterpoint || null,
    aiSources:      cp?.sources || [],
  });
});

app.post("/api/discussions/:quoteId", validate(CommentSchema), async (req: any, res) => {
  const { quoteId }                              = req.params;
  const { username, avatar, text, isCounterpoint, isAdmin, turnstileToken } = req.validated as z.infer<typeof CommentSchema>;

  if (!(await verifyTurnstile(turnstileToken, req.ip))) {
    return res.status(400).json({ error: "Verification failed. Please try again." });
  }

  const comment = await createComment({
    id:          `c_${Date.now()}`,
    quoteId,
    displayName: username,
    avatar:      avatar || "https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&q=80&w=100",
    text,
    anonymous:   false,
  });
  const comments = await getComments(quoteId);
  res.json({ quoteId, comments });
});

// Generate + save a counterpoint (shared by the public endpoint and the
// background batch). Throws on AI failure — nothing is saved in that case.
async function generateAndSaveCounterpoint(quoteId: string, quoteText: string, author: string) {
  const prompt = `You are a critical thinker and philosopher. A user is reading this quote:
"${quoteText}" — ${author}

Search the web for scholarly critiques, philosophical objections, or documented counterarguments to this quote or its underlying ideas. Write a concise, intellectually sharp counterpoint (2–3 sentences). Tone: sophisticated, respectful, engaging.`;

  let response: any;
  let sources: { title: string; url: string }[] = [];
  try {
    response = await generateWithFallback(prompt, { tools: [{ googleSearch: {} }], temperature: 0.7 }, "text");
    const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
    sources = chunks.map((c: any) => ({ title: c.web?.title || "", url: c.web?.uri || "" }))
      .filter((s: any) => s.title && s.url).slice(0, 4);
  } catch (gErr: any) {
    // Grounded search can fail for non-quota reasons — retry once without tools.
    // But on a quota/rate-limit error, retrying just wastes more quota: bail.
    if (isQuotaError(gErr)) throw gErr;
    response = await generateWithFallback(prompt, { temperature: 0.7 }, "text");
  }
  const aiCounterpoint = response.text?.trim();
  if (!aiCounterpoint) throw new Error("Empty counterpoint from AI");
  const data = { aiCounterpoint, sources };
  await setInsight(`cp:${quoteId}`, data);
  return data;
}

app.post("/api/discussions/:quoteId/ai-counterpoint", async (req, res) => {
  const { quoteId }          = req.params;
  const { quoteText, author } = req.body;
  if (!quoteText || !author) return res.status(400).json({ error: "Quote details are required" });

  // Return cached counterpoint if available
  const cached = await getInsight(`cp:${quoteId}`);
  if (cached) return res.json(cached);

  if (!aiReady()) {
    // Don't persist a placeholder — it would block real generation later.
    return res.status(503).json({ error: "AI isn't configured right now. Please try again later." });
  }

  const quota = await checkGenerationQuota(req, quoteId);
  if (quota.ok === false) return res.status(quota.status).json(quota.body);

  try {
    const data = await generateAndSaveCounterpoint(quoteId, quoteText, author);
    await recordGeneration(quota, quoteId);
    res.json(data);
  } catch (err: any) {
    console.error("[ai] Counterpoint error:", err.message);
    const { status, message } = aiError(err);
    res.status(status).json({ error: message });
  }
});

// ── Social Content (saved 4-card bundles) ──────────────────────────────────────
const SocialContentSchema = z.object({
  context:      z.string().max(4000).optional().default(""),
  authorLine:   z.string().max(200).optional().default(""),
  authorBio:    z.string().max(4000).optional().default(""),
  counterpoint: z.string().max(4000).optional().default(""),
});

// List saved bundles for the dashboard.
app.get("/api/admin/social-content", adminMiddleware, async (_req, res) => {
  res.json({ items: await listSocialContent() });
});

// Fetch one saved bundle (to know whether a quote already has content).
app.get("/api/admin/social-content/:quoteId", adminMiddleware, async (req, res) => {
  const row = await getSocialContent(req.params.quoteId);
  if (!row) return res.status(404).json({ error: "No saved social content for this quote" });
  res.json({ item: row });
});

// Create/update a saved bundle. The client renders card images locally; we only
// persist the lightweight text snapshots so re-downloads never re-call the AI.
app.post("/api/admin/social-content/:quoteId", adminMiddleware, validate(SocialContentSchema), async (req: any, res) => {
  const { context, authorLine, authorBio, counterpoint } = req.validated as z.infer<typeof SocialContentSchema>;
  const row = await upsertSocialContent(req.params.quoteId, { context, authorLine, authorBio, counterpoint });
  // Cards 2–4 are drawn from this bundle — drop the CDN's old copies.
  const q: any = await resolvePublishedQuote(req.params.quoteId).catch(() => null);
  if (q?.slug) purgeQuotes([q.slug]);
  res.status(201).json({ item: row });
});

app.delete("/api/admin/social-content/:quoteId", adminMiddleware, async (req, res) => {
  const ok = await deleteSocialContent(req.params.quoteId);
  if (!ok) return res.status(404).json({ error: "No saved social content for this quote" });
  res.json({ ok: true });
});

// ── Admin: YouTube extraction ─────────────────────────────────────────────────

app.post("/api/admin/extract-youtube", adminMiddleware, async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: "YouTube URL required" });
  const videoId = extractYouTubeId(url);
  if (!videoId) return res.status(400).json({ error: "Could not parse YouTube video ID from URL" });
  if (!aiReady()) return res.status(503).json({ error: "AI is not configured. Set a provider + API key in the dashboard AI tab." });

  try {
    // oEmbed gives us a reliable title + uploading channel for grounding, regardless of
    // whether we can pull a full transcript.
    const oembed = await fetchYouTubeOEmbed(videoId);
    const videoTitle  = oembed?.title  || "";
    const channelName = oembed?.author || "";

    if (!videoTitle && !channelName) {
      return res.status(422).json({ error: "Could not find this video. Double-check the URL." });
    }

    // Best case: pull the real timestamped transcript so extraction is grounded in
    // what was actually said — not a guess based on title/channel alone.
    const transcriptMeta = await fetchYouTubeTranscript(videoId);

    let extracted: any[] = [];

    if (transcriptMeta?.transcript) {
      const speakerName = transcriptMeta.author || channelName;
      const truncated = transcriptMeta.transcript.length > 40000
        ? transcriptMeta.transcript.slice(0, 40000) + "\n[...transcript truncated]"
        : transcriptMeta.transcript;

      const prompt = `You are a quote extraction expert. Below is the actual timestamped transcript of a YouTube video.

Video title: "${transcriptMeta.title || videoTitle}"
Channel/Speaker: "${speakerName}"

Transcript:
"""
${truncated}
"""

Extract the most insightful, thought-provoking, or memorable quotes spoken in THIS transcript — verbatim, lightly cleaned up for filler words/false starts only. The "speaker" field must be "${speakerName}" unless the transcript clearly shows a different named guest speaking. Use the "[Ns]" markers in the transcript to determine accurate startSeconds/endSeconds for each quote. For each quote provide the exact text, speaker name, start/end timestamps (seconds), brief context, and 2-4 relevant topic tags.

Return a valid JSON array:
[
  {
    "text": "exact quote text",
    "speaker": "Speaker Name",
    "startSeconds": 120,
    "endSeconds": 145,
    "context": "Brief context",
    "suggestedTags": ["tag1", "tag2"],
    "youtubeId": "${videoId}"
  }
]

Extract 3-10 quotes. Return ONLY the JSON array.`;

      const response = await generateWithFallback(prompt, { temperature: 0.3, responseMimeType: "application/json" }, "text");
      extracted = extractJsonArray(response.text || "[]");
      if (extracted.length === 0) {
        console.warn(`[extract-youtube] transcript path returned 0 quotes for ${videoId}, raw length=${(response.text || "").length}`);
      }
    }

    // No transcript (common — YouTube's caption CDN blocks datacenter IPs), or the
    // transcript path came back empty. Fall back to web-grounded search using the
    // verified title/channel so the model researches the actual speaker instead of guessing.
    if (extracted.length === 0) {
      const prompt = `You are a quote extraction expert researching a specific YouTube video.

Video title: "${videoTitle}"
Uploaded by channel: "${channelName}"
URL: https://www.youtube.com/watch?v=${videoId}

Step 1: Identify the actual speaker. Use the title to figure out who is speaking (the uploading channel may just be a re-poster, not the speaker) — e.g. "Simon Sinek" for a video titled "... TED Talk from Simon Sinek". If the channel name itself looks like a real person's name and the title doesn't suggest otherwise, the channel owner is the speaker.

Step 2: Search the web for a transcript, article, or reliable coverage of THIS video, OR — if that's not findable — for well-documented quotes by the identified speaker on the same topic as this video's title (e.g. official transcripts on ted.com, interview transcripts, articles quoting them on this subject).

Step 3: Extract the most insightful, thought-provoking, or memorable quotes, attributed to the speaker identified in Step 1. Only return an empty array if you cannot confidently identify who the speaker even is — do NOT substitute a different person as the speaker.

Return a valid JSON array (no markdown fences):
[
  {
    "text": "exact quote text",
    "speaker": "Speaker Name",
    "startSeconds": 0,
    "endSeconds": 0,
    "context": "Brief context",
    "suggestedTags": ["tag1", "tag2"],
    "youtubeId": "${videoId}"
  }
]

Extract up to 10 quotes. Use 0 for startSeconds/endSeconds if timestamps are unknown. Return ONLY the JSON array.`;

      const response = await generateWithFallback(prompt, { tools: [{ googleSearch: {} }], temperature: 0.3 });
      extracted = extractJsonArray(response.text || "[]");
      if (extracted.length === 0) {
        console.warn(`[extract-youtube] search-grounded path returned 0 quotes for ${videoId}, raw length=${(response.text || "").length}, raw="${(response.text || "").slice(0, 300)}"`);
      }
    }

    if (!Array.isArray(extracted)) return res.status(500).json({ error: "AI returned unexpected format" });
    if (extracted.length === 0) {
      return res.status(422).json({ error: "Couldn't find quotable content for this video. Try the 'Paste text' option with a transcript instead." });
    }

    res.json({
      ok: true, videoId, videoTitle, channelName,
      videoUrl:     `https://www.youtube.com/watch?v=${videoId}`,
      thumbnailUrl: `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`,
      quotes: extracted, count: extracted.length,
    });
  } catch (error: any) {
    console.error("YouTube extraction error:", error);
    res.status(500).json({ error: "Extraction failed: " + error.message });
  }
});

app.post("/api/admin/extract-text", adminMiddleware, async (req, res) => {
  const { text } = req.body;
  if (!text || text.trim().length < 50) return res.status(400).json({ error: "Paste at least 50 characters of text" });
  if (!aiReady()) return res.status(503).json({ error: "AI is not configured. Set a provider + API key in the dashboard AI tab." });

  try {
    const prompt = `You are a quote extraction expert. Extract all notable, insightful, or memorable quotes from the following text.

Source text:
---
${text.slice(0, 8000)}
---

For each quote, return: exact text, speaker/author, brief context, 2-4 tags, and category.

Return ONLY a valid JSON array:
[
  {
    "text": "quote text",
    "author": "Speaker/Author (if identifiable from the text, else empty string)",
    "category": "Category Name",
    "context": "Brief context",
    "suggestedTags": ["tag1", "tag2"]
  }
]

Extract 3-15 quotes. Return ONLY the JSON array.`;

    const response  = await generateWithFallback(prompt, { temperature: 0.2, responseMimeType: "application/json" }, "text");
    const extracted = extractJsonArray(response.text || "[]");
    res.json({ ok: true, quotes: extracted, count: extracted.length });
  } catch (error: any) {
    console.error("Text extraction error:", error);
    res.status(500).json({ error: "Extraction failed: " + error.message });
  }
});

// AI auto-fill: given just the quote text, infer author + metadata for the admin
// Add-quote form. Fills-then-review — the admin confirms before saving. The model
// is told never to invent a source/year (returns null/low-confidence instead).
app.post("/api/admin/attribute-quote", adminMiddleware, async (req, res) => {
  const { text, categories, sourceTypes } = req.body || {};
  if (!text || typeof text !== "string" || text.trim().length < 3) {
    return res.status(400).json({ error: "Provide the quote text first." });
  }
  if (!aiReady()) {
    return res.status(503).json({ error: "AI is not configured. Set a provider + API key in the dashboard AI tab." });
  }

  const cats = Array.isArray(categories) && categories.length ? categories.filter((c: any) => typeof c === "string") : [];
  const types = Array.isArray(sourceTypes) && sourceTypes.length
    ? sourceTypes.filter((t: any) => typeof t === "string")
    : ["book", "movie", "speech", "essay", "poetry", "article", "interview", "song", "other"];

  const prompt = `You are a quote attribution expert. Identify the metadata for this quote.

Quote: "${text.trim().slice(0, 1000)}"

Return ONLY a JSON object with exactly these keys:
{
  "author": "best-known name of who said or wrote it; empty string if genuinely unknown",
  "year": <integer year it was first said or published (negative for BCE), or null if unsure>,
  "category": ${cats.length ? `"pick exactly one of: ${cats.join(" | ")}"` : `"a short topical category"`},
  "sourceType": "one of: ${types.join(", ")}",
  "sourceName": "the work it's from (book, film, speech, essay, or interview title), or empty string",
  "context": "1-2 sentences: who said it, when/where, and why it matters",
  "tags": ["3 to 5 lowercase single-word topical tags"],
  "confidence": { "author": "high|medium|low", "year": "high|medium|low", "source": "high|medium|low" }
}

Be accurate. NEVER invent a source or a year — use null / empty string and "low" confidence when you are not sure.`;

  try {
    const response = await generateWithFallback(prompt, { temperature: 0.2, responseMimeType: "application/json" });
    const attribution = extractJsonObject(response.text || "{}");
    res.json({ ok: true, attribution });
  } catch (err: any) {
    const { status, message } = aiError(err);
    console.error("[attribute-quote] error:", err?.message);
    res.status(status).json({ error: message });
  }
});

// ── Debug ─────────────────────────────────────────────────────────────────────
app.get("/api/debug/ai", async (_req, res) => {
  if (!aiReady()) return res.json({ ok: false, reason: `No API key for active provider (${aiConfig.provider})` });
  try {
    const r = await generateWithFallback("Say 'AI is working' in exactly 4 words.", { temperature: 0 });
    res.json({ ok: true, provider: aiConfig.provider, response: r.text?.trim() });
  } catch (err: any) {
    res.json({ ok: false, provider: aiConfig.provider, reason: aiError(err).message });
  }
});

// How many AI generations the signed-in member has left this month.
app.get("/api/me/generations", async (req, res) => {
  const user: any = await optionalUser(req);
  if (!user) return res.json({ loggedIn: false, limit: VISITOR_MONTHLY_GENERATIONS });
  if (user.role === "admin" || user.role === "moderator") return res.json({ loggedIn: true, unlimited: true });
  const rec = (await getInsight(quotaKey(user.id)).catch(() => null)) || { ids: [] };
  const used = Array.isArray(rec.ids) ? rec.ids.length : 0;
  res.json({ loggedIn: true, limit: VISITOR_MONTHLY_GENERATIONS, used, remaining: Math.max(0, VISITOR_MONTHLY_GENERATIONS - used), resetsOn: nextMonthStart() });
});

// ── Admin: AI provider configuration ──────────────────────────────────────────
// API keys are never returned to the client — only a masked "set + last 4".
function maskKey(k: string) {
  return k ? { set: true, last4: k.slice(-4) } : { set: false, last4: "" };
}

app.get("/api/admin/ai-config", adminMiddleware, (_req, res) => {
  res.json({
    provider:    aiConfig.provider,
    geminiModel: aiConfig.geminiModel || "",
    openaiModel: aiConfig.openaiModel || DEFAULT_OPENAI_MODEL,
    gemini:      maskKey(aiConfig.geminiKey),
    openai:      maskKey(aiConfig.openaiKey),
    groq:        maskKey(aiConfig.groqKey),
    groqModel:   aiConfig.groqModel || DEFAULT_GROQ_MODEL,
    defaultGroqModel: DEFAULT_GROQ_MODEL,
    ready:       aiReady(),
    geminiModels:       GEMINI_MODELS,
    defaultOpenaiModel: DEFAULT_OPENAI_MODEL,
  });
});

const AIConfigSchema = z.object({
  provider:    z.enum(["gemini", "openai", "groq"]).optional(),
  groqKey:     z.string().trim().max(200).optional(),
  groqModel:   z.string().trim().max(80).optional(),
  geminiKey:   z.string().trim().max(200).optional(),
  openaiKey:   z.string().trim().max(200).optional(),
  geminiModel: z.string().trim().max(80).optional(),
  openaiModel: z.string().trim().max(80).optional(),
});

app.put("/api/admin/ai-config", adminMiddleware, validate(AIConfigSchema), async (req: any, res) => {
  const body = req.validated as z.infer<typeof AIConfigSchema>;
  // Blank key fields mean "leave unchanged" (the UI never echoes the saved key
  // back, so an untouched field arrives empty). Model fields may be cleared.
  const fields: Parameters<typeof upsertAIConfig>[0] = {};
  if (body.provider)               fields.provider    = body.provider;
  if (body.geminiKey)              fields.geminiKey   = body.geminiKey;
  if (body.openaiKey)              fields.openaiKey   = body.openaiKey;
  if (body.groqKey)                fields.groqKey     = body.groqKey;
  if (body.groqModel !== undefined) fields.groqModel  = body.groqModel;
  if (body.geminiModel !== undefined) fields.geminiModel = body.geminiModel;
  if (body.openaiModel !== undefined) fields.openaiModel = body.openaiModel;

  try {
    await upsertAIConfig(fields);
  } catch (e: any) {
    return res.status(500).json({ error: "Could not save AI config: " + e?.message });
  }

  // Apply live so the change takes effect without a restart.
  if (fields.provider)    aiConfig.provider    = fields.provider as AIProvider;
  if (fields.geminiKey)   aiConfig.geminiKey   = fields.geminiKey;
  if (fields.openaiKey)   aiConfig.openaiKey   = fields.openaiKey;
  if (fields.geminiModel !== undefined) aiConfig.geminiModel = fields.geminiModel;
  if (fields.openaiModel !== undefined) aiConfig.openaiModel = fields.openaiModel;
  if (fields.groqKey)     aiConfig.groqKey     = fields.groqKey;
  if (fields.groqModel !== undefined) aiConfig.groqModel = fields.groqModel || DEFAULT_GROQ_MODEL;
  rebuildAIClients();

  res.json({ ok: true, provider: aiConfig.provider, ready: aiReady() });
});

// Test the active provider end-to-end (a tiny live call).
app.post("/api/admin/ai-config/test", adminMiddleware, async (_req, res) => {
  if (!aiReady()) return res.json({ ok: false, provider: aiConfig.provider, reason: `No API key set for ${aiConfig.provider}.` });
  try {
    // Test the SELECTED provider only (no cross-provider fallback), so the admin
    // sees whether this provider/key actually works.
    const r = await runProvider(aiConfig.provider, "Reply with exactly: OK", { temperature: 0 });
    res.json({ ok: true, provider: aiConfig.provider, response: (r.text || "").trim().slice(0, 80) });
  } catch (err: any) {
    // Admin-only: include the provider's own error (key redacted) so problems
    // like a bad key, missing billing link or retired model are diagnosable.
    const raw = String(err?.message || err || "").replace(/AIza[0-9A-Za-z_\-]{20,}|sk-[0-9A-Za-z_\-]{20,}|gsk_[0-9A-Za-z]{20,}/g, "[key]");
    res.json({ ok: false, provider: aiConfig.provider, model: aiConfig.geminiModel || "auto", reason: aiError(err).message, detail: raw.slice(0, 500) });
  }
});

// Generate + save a Deep Dive (shared by the endpoint and the background batch).
async function generateAndSaveInsights(quote: any, isRuntime: boolean) {
  const enrichment = await enrichQuoteWithAI(quote);
  if (!enrichment) return null;
  if (isRuntime) await updateRuntimeQuote(quote.id, { enrichment });
  else await setInsight(quote.id, enrichment);
  return enrichment;
}

// ── Background AI batch ───────────────────────────────────────────────────────
// Pre-generates Deep Dives + counterpoints a few quotes at a time (most-viewed
// first), so visitors read saved copies instead of spending AI quota on clicks.
// Budget is counted in AI-generated QUOTES per day (each = up to 2 AI calls) and
// stored in the DB so restarts/cold starts don't reset it. Stops for the day on
// the first quota error. Set AI_BATCH_PER_DAY=0 to turn it off.
const AI_BATCH_PER_DAY   = Math.max(0, Number(process.env.AI_BATCH_PER_DAY ?? 30));
// Gemini calls kept back each day for visitors' Deep Dive clicks and admin work.
const BATCH_GEMINI_RESERVE = 5;
const AI_BATCH_TICK_MS   = 20 * 60 * 1000;   // one quote every 20 min while the server is awake
const batchState = { running: false, lastRun: "", lastResult: "", stoppedForDay: "" };

const todayKey = () => new Date().toISOString().slice(0, 10);
async function batchUsedToday(): Promise<number> {
  return (await getInsight(`batch:${todayKey()}`))?.count ?? 0;
}

async function quotesNeedingAI(limit: number, { cpOnly = false } = {}) {
  const seeds = getEnrichedQuotes();
  const all: any[] = await getPublishedSnapshot();
  const byId = new Map<string, any>();
  for (const q of all) byId.set(q.id, q);
  for (const q of seeds) if (!byId.has(q.id)) byId.set(q.id, q);
  // Most-viewed first, then everything else.
  const top = (await getTopViewedQuotes(500).catch(() => [])).map((r) => r.quote_id);
  const order = [...top, ...byId.keys()].filter((id, i, a) => a.indexOf(id) === i && byId.has(id));

  const seedIds = new Set(seeds.map((sq: any) => sq.id));
  const { insightIds, cpIds } = await getAICoverage();
  const out: { quote: any; isRuntime: boolean; needInsights: boolean; needCp: boolean }[] = [];
  for (const id of order) {
    if (out.length >= limit) break;
    const quote = byId.get(id);
    const isRuntime = !seedIds.has(id);
    const hasInsights = insightIds.has(id);
    const hasCp = cpIds.has(id);
    if (cpOnly ? !hasCp : (!hasInsights || !hasCp)) out.push({ quote, isRuntime, needInsights: !hasInsights, needCp: !hasCp });
  }
  return out;
}

async function runAIBatch(maxQuotes: number, { ignoreDailyBudget = false } = {}) {
  if (batchState.running) return { ok: false, reason: "A batch is already running." };
  if (!aiReady()) return { ok: false, reason: "No AI provider configured." };
  const day = todayKey();
  if (!ignoreDailyBudget && batchState.stoppedForDay === day) return { ok: false, reason: "AI quota hit earlier today — resuming tomorrow." };
  batchState.running = true;
  let done = 0; const errors: string[] = [];
  try {
    const used = await batchUsedToday();
    const allowance = ignoreDailyBudget ? maxQuotes : Math.min(maxQuotes, AI_BATCH_PER_DAY - used);
    if (allowance <= 0) return { ok: true, done: 0, reason: "Daily batch budget used." };
    // Deep Dives use Gemini (paid, web-grounded). When today's Gemini budget is
    // spent, keep going with counterpoints only (Groq, free) and leave Deep
    // Dives for a later day rather than writing them without web checks.
    const deepDivesAllowed = providerReady("groq") ? await geminiBudgetLeft(BATCH_GEMINI_RESERVE) : true;
    const todo = await quotesNeedingAI(allowance, { cpOnly: !deepDivesAllowed });
    for (const t of todo) {
      try {
        if (t.needInsights && deepDivesAllowed && (await geminiBudgetLeft(BATCH_GEMINI_RESERVE)))
          await generateAndSaveInsights(t.quote, t.isRuntime);
        if (t.needCp) await generateAndSaveCounterpoint(t.quote.id, t.quote.text, t.quote.author);
        done++;
        await setInsight(`batch:${day}`, { count: (await batchUsedToday()) + 1 });
      } catch (e: any) {
        errors.push(`${t.quote.slug || t.quote.id}: ${aiError(e).message}`);
        if (isQuotaError(e)) { batchState.stoppedForDay = day; break; }
      }
    }
    return { ok: errors.length === 0, done, remainingToday: Math.max(0, AI_BATCH_PER_DAY - (await batchUsedToday())), errors };
  } finally {
    batchState.running = false;
    batchState.lastRun = new Date().toISOString();
  }
}

/** One AI batch tick. Node runs it on a timer; Workers run it from a Cron Trigger. */
export async function aiBatchTick() {
  if (AI_BATCH_PER_DAY <= 0) return;
  try {
    const r: any = await runAIBatch(1);
    batchState.lastResult = JSON.stringify(r);
    if (r.done) console.log(`[ai-batch] generated ${r.done}`);
  } catch (e: any) { console.warn("[ai-batch] error:", e?.message); }
}

if (AI_BATCH_PER_DAY > 0 && !IS_WORKER) {
  setInterval(() => { aiBatchTick(); }, AI_BATCH_TICK_MS).unref?.();
}

// Status + manual run from the admin (or a scheduled ping).
app.get("/api/admin/ai-batch", adminMiddleware, async (_req, res) => {
  res.json({ perDay: AI_BATCH_PER_DAY, usedToday: await batchUsedToday(), geminiCap: GEMINI_DAILY_CAP, geminiUsedToday: await geminiUsedToday(), ...batchState });
});
app.post("/api/admin/ai-batch/run", adminMiddleware, async (req, res) => {
  const count = Math.min(50, Math.max(1, Number(req.query.count) || 5));
  res.json(await runAIBatch(count, { ignoreDailyBudget: req.query.force === "1" }));
});

// ── Quote Insights ────────────────────────────────────────────────────────────
app.get("/api/quotes/:quoteId/insights", async (req, res) => {
  const { quoteId } = req.params;
  const allSeed     = getEnrichedQuotes();
  const seedQ       = allSeed.find((q: any) => q.id === quoteId);
  // Resolve runtime quotes from the cached list (no enrichment) to avoid a
  // SELECT * on every insights request/poll.
  const runtimeQ    = seedQ ? null : await resolvePublishedQuote(quoteId);
  const quote       = seedQ ?? runtimeQ;
  if (!quote) return res.status(404).json({ error: "Quote not found" });

  // Runtime quote: return inline enrichment if available. Pull ONLY the
  // enrichment column (not the whole row) so repeated polls stay cheap.
  if (runtimeQ) {
    const enrichment = await getRuntimeQuoteEnrichment(quote.id);
    if (enrichment) return res.json(enrichment);
  }

  // DB insights cache
  const cached = await getInsight(quoteId);
  if (cached) return res.json(cached);

  // cacheOnly: caller (the Deep Dive tab opening) just wants existing insights —
  // never spend an AI request on a page view. Signal "needs generation" instead.
  if (req.query.cacheOnly === "1") {
    return res.json({ available: false });
  }

  if (!aiReady()) {
    return res.json({ authorBio: null, quoteMeaning: null, historicalContext: null, relatedWorks: [], webReferences: [] });
  }

  const quota = await checkGenerationQuota(req, quote.id);
  if (quota.ok === false) return res.status(quota.status).json(quota.body);

  try {
    const enrichment = await generateAndSaveInsights(quote, !!runtimeQ);
    if (!enrichment) {
      return res.json({ authorBio: null, quoteMeaning: null, historicalContext: null, relatedWorks: [], webReferences: [] });
    }
    await recordGeneration(quota, quote.id);
    res.json(enrichment);
  } catch (err: any) {
    console.error("[Gemini] Insights error:", err.message);
    const { status, message } = aiError(err);
    res.status(status).json({ error: message });
  }
});

// ── Anatomy (admin-curated deep context) ──────────────────────────────────────

const ANATOMY_SECTIONS = ["context", "makers", "discussions", "relevance", "evolution", "further_reading"] as const;
type AnatomySectionKey = typeof ANATOMY_SECTIONS[number];

// Per-section drafting instructions, used both for full generation and single-section regeneration.
const ANATOMY_SECTION_PROMPTS: Record<AnatomySectionKey, string> = {
  context:         "The real-world circumstances and background: when, where, and why the quote was first said or written, and what was happening around it.",
  makers:          "The makers and origin: who authored or voiced it, their background, and how the line came to be attributed, adapted, or popularised over time.",
  discussions:     "Scholarly discussions: how philosophers, critics, and scholars across traditions interpret, support, or complicate the idea. Note key debates.",
  relevance:       "Modern relevance: how the idea reads and applies in today's world — culture, work, technology, daily life.",
  evolution:       "Evolution over time: how the phrasing and meaning of the idea have shifted across eras, cultures, and re-voicings.",
  further_reading: "Further reading: a short curated list of books, essays, talks, or films that deepen the idea. Return each as a bullet line starting with '- ' (title — author/source, one-line why).",
};

// Robustly pull the first balanced JSON object from a model response (tolerates fences / trailing prose / citations).
function extractJsonObject(raw: string): any {
  const stripped = raw.trim().replace(/^```(?:json)?\n?/, "").replace(/\n?```$/, "").trim();
  const start = stripped.indexOf("{");
  if (start === -1) return {};
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < stripped.length; i++) {
    const ch = stripped[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      try { return JSON.parse(stripped.slice(start, i + 1)); }
      catch { return {}; }
    }
  }
  return {};
}

// Resolve a quote by id-or-slug across seed + runtime, mirroring the insights endpoint.
async function resolveQuoteForAnatomy(quoteId: string) {
  const allSeed  = getEnrichedQuotes();
  const runtimeQ = await getRuntimeQuoteBySlug(quoteId);
  return allSeed.find((q: any) => q.id === quoteId) ?? runtimeQ ?? null;
}

function anatomyQuoteContext(q: any): string {
  return `Quote: "${q.text}"\nAttributed to: ${q.author}${q.source ? `\nSource: ${q.source}` : ""}${q.year ? `\nYear: ${q.year}` : ""}`;
}

// Public: enabled anatomy with only its enabled sections (visitors).
app.get("/api/quotes/:quoteId/anatomy", async (req, res) => {
  const row = await getAnatomy(req.params.quoteId);
  if (!row || !row.enabled) return res.json({ enabled: false });
  const all = row.data?.sections || {};
  const sections: Record<string, { body: string }> = {};
  for (const key of ANATOMY_SECTIONS) {
    if (all[key]?.enabled && all[key]?.body?.trim()) sections[key] = { body: all[key].body };
  }
  res.json({ enabled: true, sections });
});

// Admin: full anatomy incl. disabled sections + flags, for the editor.
app.get("/api/admin/quotes/:quoteId/anatomy", adminMiddleware, async (req, res) => {
  const row = await getAnatomy(req.params.quoteId);
  if (!row) return res.json({ exists: false });
  res.json({ exists: true, enabled: row.enabled, sections: row.data?.sections || {} });
});

// Admin: generate all six sections from scratch (grounded), enable everything, persist.
app.post("/api/admin/quotes/:quoteId/anatomy/generate", adminMiddleware, async (req, res) => {
  if (!aiReady()) return res.status(503).json({ error: "AI is not configured. Set a provider + API key in the dashboard AI tab." });
  const quote = await resolveQuoteForAnatomy(req.params.quoteId);
  if (!quote) return res.status(404).json({ error: "Quote not found" });

  const sectionSpec = ANATOMY_SECTIONS.map(k => `"${k}": ${ANATOMY_SECTION_PROMPTS[k]}`).join("\n");
  const prompt = `You are an editorial researcher writing a deep "anatomy" of a quote for a thoughtful general audience.

${anatomyQuoteContext(quote)}

Write six sections. Each value is 2-4 short paragraphs of grounded, accurate prose (you may use "- " bullet lines where a list fits). Be specific and factual; do not invent sources.

Sections (key: what to cover):
${sectionSpec}

Return ONLY a JSON object with exactly these keys: ${ANATOMY_SECTIONS.join(", ")}. Each value is the section's prose as a single string.`;

  try {
    const response = await generateWithFallback(prompt, { tools: [{ googleSearch: {} }], temperature: 0.4 });
    const parsed   = extractJsonObject(response.text || "{}");
    const sections: Record<string, { body: string; enabled: boolean }> = {};
    for (const key of ANATOMY_SECTIONS) {
      sections[key] = { body: typeof parsed[key] === "string" ? parsed[key].trim() : "", enabled: true };
    }
    const data = { sections, model: "gemini", generatedAt: new Date().toISOString(), editedAt: new Date().toISOString() };
    await upsertAnatomy(req.params.quoteId, data, true);
    res.json({ enabled: true, sections });
  } catch (err: any) {
    console.error("[anatomy] generate error:", err.message);
    res.status(500).json({ error: "Anatomy generation failed: " + err.message });
  }
});

// Admin: regenerate a single section's prose — returns the draft WITHOUT saving.
app.post("/api/admin/quotes/:quoteId/anatomy/regenerate-section", adminMiddleware, async (req, res) => {
  if (!aiReady()) return res.status(503).json({ error: "AI is not configured. Set a provider + API key in the dashboard AI tab." });
  const section = req.body?.section as AnatomySectionKey;
  if (!ANATOMY_SECTIONS.includes(section)) return res.status(400).json({ error: "Invalid section" });
  const quote = await resolveQuoteForAnatomy(req.params.quoteId);
  if (!quote) return res.status(404).json({ error: "Quote not found" });

  const prompt = `You are an editorial researcher writing one section of a quote's deep "anatomy" for a thoughtful general audience.

${anatomyQuoteContext(quote)}

Write ONLY this section: ${ANATOMY_SECTION_PROMPTS[section]}

Return 2-4 short paragraphs of grounded, accurate prose (you may use "- " bullet lines where a list fits). Do not invent sources. Return ONLY the prose — no headings, no JSON, no preamble.`;

  try {
    const response = await generateWithFallback(prompt, { tools: [{ googleSearch: {} }], temperature: 0.4 });
    res.json({ body: (response.text || "").trim() });
  } catch (err: any) {
    console.error("[anatomy] regenerate error:", err.message);
    res.status(500).json({ error: "Section regeneration failed: " + err.message });
  }
});

// Admin: save the whole anatomy (Save All) — bodies + per-section flags + top-level enabled.
const AnatomySectionSchema = z.object({ body: z.string().max(8000), enabled: z.boolean() });
const AnatomySaveSchema = z.object({
  enabled:  z.boolean(),
  sections: z.record(z.enum(ANATOMY_SECTIONS), AnatomySectionSchema),
});

app.put("/api/admin/quotes/:quoteId/anatomy", adminMiddleware, async (req, res) => {
  const parsed = AnatomySaveSchema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: "Invalid anatomy payload" });
  const existing = await getAnatomy(req.params.quoteId);
  const sections: Record<string, { body: string; enabled: boolean }> = {};
  for (const key of ANATOMY_SECTIONS) {
    const incoming = parsed.data.sections[key];
    sections[key] = incoming
      ? { body: incoming.body.trim(), enabled: incoming.enabled }
      : (existing?.data?.sections?.[key] ?? { body: "", enabled: false });
  }
  const data = {
    sections,
    model:       existing?.data?.model ?? "gemini",
    generatedAt: existing?.data?.generatedAt ?? new Date().toISOString(),
    editedAt:    new Date().toISOString(),
  };
  await upsertAnatomy(req.params.quoteId, data, parsed.data.enabled);
  res.json({ ok: true, enabled: parsed.data.enabled, sections });
});

// Public: ids of quotes that have an enabled anatomy — powers the "has anatomy" badge on cards.
app.get("/api/anatomies/ids", async (_req, res) => {
  try {
    res.json({ ids: await getAnatomyQuoteIds() });
    return;
  } catch (e: any) {
    console.error("[anatomies/ids] DB read failed, returning empty set:", e?.message);
    res.json({ ids: [] });
  }
});

// ── OG Image generation ───────────────────────────────────────────────────────
const OG_W = 1200; const OG_H = 630;
const OG_BG_DARK = "#0F1F10"; const OG_BG_CREAM = "#FBF9F6";
const OG_GREEN = "#3D5A3E"; const OG_ACCENT = "#7FAF82"; const OG_STONE = "#9A948C";
// Bounded LRU. It used to be an unbounded Map: a bot walking every quote's
// preview image (7.7k × ~55 KB ≈ 420 MB) could push a 512 MB instance into OOM.
// The CDN is the real cache now; this only absorbs bursts between edge misses.
const OG_CACHE_MAX = Number(process.env.OG_CACHE_MAX ?? 200);
class LruBuffers extends Map<string, Buffer> {
  get(k: string) {
    const v = super.get(k);
    if (v !== undefined) { super.delete(k); super.set(k, v); }
    return v;
  }
  set(k: string, v: Buffer) {
    super.delete(k); super.set(k, v);
    while (this.size > OG_CACHE_MAX) this.delete(this.keys().next().value as string);
    return this;
  }
}
const ogCache = new LruBuffers();

function ogWrap(ctx: any, text: string, maxW: number): string[] {
  const words = text.split(" "); const lines: string[] = []; let line = "";
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (ctx.measureText(test).width > maxW && line) { lines.push(line); line = w; } else line = test;
  }
  if (line) lines.push(line); return lines;
}

function ogFitText(ctx: any, text: string, maxW: number, maxH: number, maxPt = 56, minPt = 22, bold = false) {
  const weight = bold ? "bold " : "";
  for (let pt = maxPt; pt >= minPt; pt -= 2) {
    ctx.font = `italic ${weight}${pt}px Georgia, serif`;
    const lines = ogWrap(ctx, text, maxW);
    if (lines.length * pt * 1.4 <= maxH) return { pt, lines };
  }
  ctx.font = `italic ${weight}${minPt}px Georgia, serif`;
  return { pt: minPt, lines: ogWrap(ctx, text, maxW) };
}

function ogFooter(ctx: any, dark: boolean) {
  const y = OG_H - 44;
  ctx.font = "bold 22px Arial, sans-serif";
  ctx.fillStyle = dark ? OG_ACCENT : OG_GREEN;
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.fillText("Deep Dive with Inverted Comma  ·  www.invertedcomma.com", OG_W / 2, y);
}

function ogGhost(ctx: any, dark: boolean) {
  ctx.save(); ctx.font = `italic bold 520px Georgia, serif`;
  ctx.fillStyle = dark ? "#FFFFFF" : "#000000"; ctx.globalAlpha = 0.04;
  ctx.textBaseline = "alphabetic"; ctx.fillText("“", 28, 520); ctx.restore();
}

function ogDivider(ctx: any, dark: boolean, y: number) {
  ctx.strokeStyle = dark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.10)";
  ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(60, y); ctx.lineTo(OG_W - 60, y); ctx.stroke();
}

// ── Server-side social-preview meta injection ────────────────────────────────
// Crawlers (Facebook, Twitter/X, LinkedIn, Slack, WhatsApp, etc.) don't run JS,
// so the react-helmet-async tags set client-side in <SEO> are invisible to
// them — they only ever see the static index.html shell. These routes inject
// the same og:/twitter: tags server-side before sending the HTML.
const SITE_NAME_META  = "Inverted Comma";
const TWITTER_ID_META = "@invertedcomma";
const DEFAULT_DESC_META = "Curating high-contrast quotes, counterpoints & conversations — from books, films, speeches and beyond.";

// ── robots.txt + sitemap ─────────────────────────────────────────────────────
// Both are built from the in-memory published snapshot, never from Neon, so a
// crawler hammering these costs no database egress.
//
// Deliberately NOT listed: /u/:handle. Profiles with public content are still
// indexable (and linked from the content itself); an empty one already serves
// noindex. Enumerating every user handle in a machine-readable file is a
// privacy call that shouldn't be made by default.

// Small files (~5k URLs, ~100 KB gzip) so a crawler re-checking one doesn't
// pull the whole catalogue. File names stay /sitemap-quotes-<n>.xml.
const SITEMAP_CHUNK = 5_000;
const SITEMAP_CACHE_TTL_MS = 3_600_000;

const STATIC_SITEMAP_PATHS = ["/", "/explore", "/about", "/terms", "/privacy"];

let sitemapCache: { xml: Map<string, string>; expiresAt: number } | null = null;

type SitemapEntry = string | { loc: string; lastmod?: string };
function urlSet(entries: SitemapEntry[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    entries.map(e => {
      const { loc, lastmod } = typeof e === "string" ? { loc: e, lastmod: undefined } : e;
      return `  <url><loc>${escapeHtml(loc)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ""}</url>`;
    }).join("\n") +
    `\n</urlset>\n`;
}

// Builds every sitemap file in one pass over the snapshot and memoises them
// together — a crawler fetches the index then each child in quick succession,
// so building them individually would re-walk 7k+ quotes per request.
async function buildSitemaps(): Promise<Map<string, string>> {
  if (sitemapCache && sitemapCache.expiresAt >= Date.now()) return sitemapCache.xml;

  const quotes = await getPublishedSnapshot();
  const tags   = await getPublishedTagsIndex();

  const files = new Map<string, string>();

  files.set("/sitemap-pages.xml", urlSet(STATIC_SITEMAP_PATHS.map(p => `${SITE_URL}${p}`)));

  const quoteChunks: SitemapEntry[][] = [];
  const chunkLastmod: string[] = [];
  for (let i = 0; i < quotes.length; i += SITEMAP_CHUNK) {
    const slice = quotes.slice(i, i + SITEMAP_CHUNK);
    quoteChunks.push(slice.map((q: any) => ({ loc: `${SITE_URL}/q/${encodeURIComponent(q.slug)}`, lastmod: q.createdAt })));
    chunkLastmod.push(slice.reduce((m: string, q: any) => (q.createdAt && q.createdAt > m ? q.createdAt : m), ""));
  }
  // Always emit at least one quotes file so the index never points at nothing.
  if (!quoteChunks.length) quoteChunks.push([]);
  quoteChunks.forEach((chunk, i) => files.set(`/sitemap-quotes-${i}.xml`, urlSet(chunk)));

  const authorSlugs = Array.from(new Set(quotes.map(q => authorSlug(q.author)))).filter(Boolean);
  files.set("/sitemap-authors.xml", urlSet(authorSlugs.map(s => `${SITE_URL}/author/${encodeURIComponent(s)}`)));

  files.set("/sitemap-tags.xml", urlSet(tags.filter(t => t.count > 0).map(t => `${SITE_URL}/tag/${encodeURIComponent(t.name)}`)));

  const childPaths = [
    "/sitemap-pages.xml",
    ...quoteChunks.map((_, i) => `/sitemap-quotes-${i}.xml`),
    "/sitemap-authors.xml",
    "/sitemap-tags.xml",
  ];
  files.set("/sitemap.xml",
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    childPaths.map(p => {
      const m = /^\/sitemap-quotes-(\d+)\.xml$/.exec(p);
      const lm = m ? chunkLastmod[Number(m[1])] : "";
      return `  <sitemap><loc>${escapeHtml(SITE_URL + p)}</loc>${lm ? `<lastmod>${lm}</lastmod>` : ""}</sitemap>`;
    }).join("\n") +
    `\n</sitemapindex>\n`
  );

  sitemapCache = { xml: files, expiresAt: Date.now() + SITEMAP_CACHE_TTL_MS };
  return files;
}

app.get(/^\/sitemap(?:-[a-z]+(?:-\d+)?)?\.xml$/, async (req, res) => {
  try {
    const files = await buildSitemaps();
    const xml = files.get(req.path);
    if (!xml) return res.status(404).type("text/plain").send("Not found");
    res.type("application/xml");
    res.setHeader("Cache-Control", "public, max-age=3600, s-maxage=86400");
    res.send(xml);
  } catch (e: any) {
    console.error("[sitemap] build failed:", e?.message);
    res.status(500).type("text/plain").send("Sitemap unavailable");
  }
});

// Allowed (owner's call), but asked to crawl slowly.
const AI_CRAWLERS = [
  "GPTBot", "ChatGPT-User", "OAI-SearchBot", "ClaudeBot", "Claude-Web", "anthropic-ai",
  "CCBot", "Google-Extended", "Applebot-Extended", "PerplexityBot", "Bytespider",
  "Amazonbot", "meta-externalagent", "FacebookBot", "cohere-ai", "Diffbot",
  "ImagesiftBot", "Omgilibot", "Timpibot", "YouBot",
];

// Google obeys robots.txt for the data a page loads too, so the lists behind
// the homepage, /explore and topic pages must be reachable. Quote and author
// pages carry their data in the HTML instead: their endpoints count views and
// can start AI generation, so crawlers stay out of them.
const API_RULES = [
  "Disallow: /api/",
  "Allow: /api/og/",
  "Allow: /api/quotes$",
  "Allow: /api/quotes?",
  "Allow: /api/quotes/facets",
  "Allow: /api/tags$",
];

app.get("/robots.txt", (_req, res) => {
  res.type("text/plain");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.send([
    "# AI crawlers are welcome, but slowly: bursts of ~120 MB/hour exhausted",
    "# the free hosting bandwidth in Dec 2026. (Not all bots honour Crawl-delay;",
    "# the CDN cache and a per-IP rate limit back this up.)",
    ...AI_CRAWLERS.map((ua) => `User-agent: ${ua}`),
    "Crawl-delay: 10",
    "Allow: /",
    "Disallow: /control",
    "Disallow: /me",
    ...API_RULES,
    "",
    "User-agent: *",
    "Allow: /",
    "",
    "# Private / authenticated areas — nothing here is useful to a crawler.",
    "Disallow: /control",
    "Disallow: /me",
    "Disallow: /auth/",
    "Disallow: /unsubscribe",
    "",
    "# Most JSON endpoints waste crawl budget. Preview images and the public",
    "# quote lists that pages load must stay reachable. The longer Allow wins.",
    ...API_RULES,
    "",
    `Sitemap: ${SITE_URL}/sitemap.xml`,
    "",
  ].join("\n"));
});

interface MetaTags {
  title: string;
  description?: string;
  image?: string;
  url: string;
  type?: "website" | "article";
  noindex?: boolean;
}

function renderMetaTagsHtml({ title, description, image, url, type = "website", noindex = false }: MetaTags): string {
  const desc = description || DEFAULT_DESC_META;
  const img  = image || `${SITE_URL}/api/og/default`;
  return [
    `<title>${escapeHtml(title)}</title>`,
    noindex ? `<meta name="robots" content="noindex, follow" />` : "",
    `<meta name="description" content="${escapeHtml(desc)}" />`,
    `<link rel="canonical" href="${escapeHtml(url)}" />`,
    `<meta property="og:site_name" content="${SITE_NAME_META}" />`,
    `<meta property="og:type" content="${type}" />`,
    `<meta property="og:url" content="${escapeHtml(url)}" />`,
    `<meta property="og:title" content="${escapeHtml(title)}" />`,
    `<meta property="og:description" content="${escapeHtml(desc)}" />`,
    `<meta property="og:image" content="${escapeHtml(img)}" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta property="og:image:type" content="image/png" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:site" content="${TWITTER_ID_META}" />`,
    `<meta name="twitter:creator" content="${TWITTER_ID_META}" />`,
    `<meta name="twitter:title" content="${escapeHtml(title)}" />`,
    `<meta name="twitter:description" content="${escapeHtml(desc)}" />`,
    `<meta name="twitter:image" content="${escapeHtml(img)}" />`,
  ].filter(Boolean).join("\n    ");
}

// Strips the <title> the static shell ships with and inserts our tags right
// before </head> so they win over (and don't duplicate) the static defaults.
// Replacements are functions because quote text may contain "$&"-style patterns.
function injectMetaTags(html: string, meta: MetaTags): string {
  const withoutTitle = html.replace(/<title>[^<]*<\/title>/, "");
  return withoutTitle.replace("</head>", () => `${renderMetaTagsHtml(meta)}\n  </head>`);
}

// Puts readable content (and optional JSON for React's first render) in the shell.
function injectContent(html: string, content: string, initialData?: unknown): string {
  return html.replace('<div id="root"></div>', () =>
    `<div id="root">${content}</div>${initialData ? `\n    ${initialDataTag(initialData)}` : ""}`);
}

// Registers routes that serve the SPA shell with route-specific OG/Twitter
// meta tags baked in server-side, for /q/:slug, /author/:slug and /tag/:tag.
// Must be registered before the SPA's catch-all (express.static fallback /
// vite's "spa" middleware) so they take priority for these paths.
// Public HTML is the same shell for everyone (personalisation happens client-
// side), so a CDN may keep it for a day. Purged per quote via Cache-Tag.
const PUBLIC_HTML_CACHE = "public, max-age=300, s-maxage=86400, stale-while-revalidate=604800";

function registerSocialMetaRoutes(renderShell: (url: string) => Promise<string>) {
  app.get("/q/:slug", async (req, res, next) => {
    try {
      const quote = await resolvePublishedQuote(req.params.slug);
      if (!quote) return next();
      res.setHeader("Cache-Control", PUBLIC_HTML_CACHE);
      res.setHeader("Cache-Tag", quoteCacheTag(quote.slug));
      const shortText = quote.text.length > 120 ? quote.text.slice(0, 118) + "…" : quote.text;
      const moreByAuthor = (await getPublishedQuotesByAuthorSlug(authorSlug(quote.author)))
        .filter((q) => q.id !== quote.id).slice(0, 6);
      const html = injectContent(await renderShell(req.originalUrl), quotePageHtml(quote, moreByAuthor), { quote });
      res.send(injectMetaTags(html, {
        title: `"${shortText}" — ${quote.author} — Deep Dive with ${SITE_NAME_META}`,
        description: quote.context || quote.text,
        image: `${SITE_URL}/api/og/quote/${quote.slug}`,
        url: `${SITE_URL}/q/${quote.slug}`,
        type: "article",
      }));
    } catch (err) { next(err); }
  });

  app.get("/author/:slug", async (req, res, next) => {
    try {
      const slug   = req.params.slug;
      const [author, quotes] = await Promise.all([getAuthorBySlug(slug), getPublishedQuotesByAuthorSlug(slug)]);
      if (!author && !quotes.length) return next();
      res.setHeader("Cache-Control", PUBLIC_HTML_CACHE);
      const quoteCount = quotes.length;
      const name = author?.name || quotes[0].author;
      const html = injectContent(await renderShell(req.originalUrl), authorPageHtml(name, author, quotes), {
        author: { slug, profile: author ?? { id: slug, slug, name, bio: "" }, quotes: quotes.slice(0, PAGE_LIST_LIMIT) },
      });
      res.send(injectMetaTags(html, {
        title: `${name} — Quotes — ${SITE_NAME_META}`,
        description: author?.bio || `Explore ${quoteCount} quote${quoteCount === 1 ? "" : "s"} from ${name} on Inverted Comma.`,
        image: `${SITE_URL}/api/og/author/${slug}`,
        url: `${SITE_URL}/author/${slug}`,
        noindex: !quoteCount,
      }));
    } catch (err) { next(err); }
  });

  app.get("/tag/:tag", async (req, res, next) => {
    try {
      const tag = decodeURIComponent(req.params.tag);
      const quotes = await getPublishedQuotesByTag(tag);
      if (!quotes.length) return next();
      res.setHeader("Cache-Control", PUBLIC_HTML_CACHE);
      const html = injectContent(await renderShell(req.originalUrl), tagPageHtml(tag, quotes));
      res.send(injectMetaTags(html, {
        title: `#${tag} — ${SITE_NAME_META}`,
        description: `Browse, read and deep dive into quotes about ${tag} on Inverted Comma.`,
        image: `${SITE_URL}/api/og/tag/${encodeURIComponent(tag)}`,
        url: `${SITE_URL}/tag/${encodeURIComponent(tag)}`,
      }));
    } catch (err) { next(err); }
  });

  app.get("/u/:handle", async (req, res, next) => {
    try {
      const user = await getUserByHandle(req.params.handle);
      if (!user) return next();
      const [favs, cols, submissions] = await Promise.all([
        getFavorites(user.id),
        getPublicCollections(user.id),
        getRuntimeQuotesBySubmitter(user.id),
      ]);
      const publishedSubmissions = submissions.filter((s: any) => s.status === "published");
      const hasBookmarks = user.bookmarksPublic && (user.savedQuoteIds || []).length > 0;
      const hasContent = favs.length > 0 || cols.length > 0 || publishedSubmissions.length > 0 || hasBookmarks;
      const displayName = user.anonymous ? "Anonymous" : user.displayName;
      const html = await renderShell(req.originalUrl);
      res.send(injectMetaTags(html, {
        title: `${displayName} (@${user.handle}) — ${SITE_NAME_META}`,
        description: user.bio || `${displayName}'s favourite quotes and collections on Inverted Comma.`,
        url: `${SITE_URL}/u/${user.handle}`,
        noindex: !hasContent,
      }));
    } catch (err) { next(err); }
  });
}

// ── Social cards: the same design as the Share button, rendered server-side ───
// Public URL: /api/og/card/:slug?format=square&theme=green  (defaults shown)
// Used for posting via Buffer (needs a public image URL) and for og:image.
let ogLogo: any = null; let ogLogoTried = false;
async function getOgLogo() {
  if (ogLogoTried) return ogLogo;
  ogLogoTried = true;
  // logo-outlined.svg = public/logo.svg with the "INVERTED" wordmark converted to
  // outlines. SVG <text> can't use our registered fonts (the SVG renderer only
  // sees system fonts, and the server has none), so the live text fell back to
  // a serif and overlapped.
  try { ogLogo = await loadImage(path.resolve(process.cwd(), "server-assets/logo-outlined.svg")); }
  catch {}
  if (ogLogo) return ogLogo;
  try { ogLogo = await loadImage(path.resolve(process.cwd(), "public/logo.svg")); }
  catch (e) { console.warn("[og] logo not loaded — using text fallback", e); }
  return ogLogo;
}
if (createCanvas) { setCanvasFactory((w, h) => createCanvas(w, h)); setRenderScale(1); }

async function buildQuoteCardPng(quote: any, format: CardFormat, theme: CardTheme): Promise<Buffer> {
  if (!createCanvas) return Buffer.alloc(0);
  const cfg = CARD_FORMATS[format];
  const canvas = createCanvas(cfg.w, cfg.h);
  const q = { ...quote, tags: quote.tags || [] };
  drawQuoteCard(canvas, q, format, theme, await getOgLogo());
  return canvas.toBuffer("image/png");
}

async function buildTextCardPng(content: TextCardContent, format: CardFormat, theme: CardTheme): Promise<Buffer> {
  if (!createCanvas) return Buffer.alloc(0);
  const cfg = CARD_FORMATS[format];
  const canvas = createCanvas(cfg.w, cfg.h);
  drawTextCard(canvas, content, format, theme, await getOgLogo());
  return canvas.toBuffer("image/png");
}

// Legacy cream link-preview card (kept as a fallback; og:image now uses the dark card).
function buildQuoteOg(quote: { text: string; author: string; year?: number; tags?: string[]; category?: string }): Buffer {
  if (!createCanvas) return Buffer.alloc(0);
  const canvas = createCanvas(OG_W, OG_H); const ctx = canvas.getContext("2d");
  ctx.fillStyle = OG_BG_CREAM; ctx.fillRect(0, 0, OG_W, OG_H);
  ogGhost(ctx, false);
  const tag = (quote.tags?.[0] || quote.category || "quote").toUpperCase();
  ctx.font = "bold 20px Arial, sans-serif";
  const tagW = ctx.measureText(`#${tag}`).width + 32;
  ctx.fillStyle = OG_GREEN; ctx.beginPath(); ctx.roundRect(60, 52, tagW, 36, 18); ctx.fill();
  ctx.fillStyle = "#FFFFFF"; ctx.textAlign = "left"; ctx.textBaseline = "middle"; ctx.fillText(`#${tag}`, 76, 70);
  const PAD = 60; const INNER = OG_W - PAD * 2;
  const rawText = quote.text.length > 200 ? quote.text.slice(0, 198) + "…" : quote.text;
  const { pt, lines } = ogFitText(ctx, `"${rawText}"`, INNER, 320);
  ctx.fillStyle = OG_GREEN; ctx.textAlign = "left"; ctx.textBaseline = "alphabetic";
  let ty = 148 + pt;
  for (const line of lines) { ctx.fillText(line, PAD, ty); ty += pt * 1.4; }
  const authorText = `— ${quote.author.toUpperCase()}` + (quote.year ? `  ·  ${quote.year < 0 ? `${Math.abs(quote.year)} BC` : quote.year}` : "");
  ctx.font = `italic bold 24px Georgia, serif`; ctx.fillStyle = OG_GREEN; ctx.textAlign = "left";
  ctx.fillText(authorText, PAD, ty + 24);
  ogDivider(ctx, false, OG_H - 80); ogFooter(ctx, false);
  return canvas.toBuffer("image/png");
}

function buildTagOg(tag: string): Buffer {
  if (!createCanvas) return Buffer.alloc(0);
  const canvas = createCanvas(OG_W, OG_H); const ctx = canvas.getContext("2d");
  ctx.fillStyle = OG_BG_DARK; ctx.fillRect(0, 0, OG_W, OG_H);
  ctx.save(); ctx.font = "bold 480px Arial, sans-serif"; ctx.fillStyle = "#FFFFFF"; ctx.globalAlpha = 0.04;
  ctx.textBaseline = "alphabetic"; ctx.fillText("#", 36, 520); ctx.restore();
  ctx.font = "bold 16px Arial, sans-serif"; ctx.fillStyle = "rgba(255,255,255,0.4)";
  ctx.textAlign = "left"; ctx.textBaseline = "alphabetic"; ctx.fillText("EXPLORE TAG", 60, 100);
  const displayTag = `#${tag}`; let tagFontPt = 148;
  ctx.font = `italic bold ${tagFontPt}px Georgia, serif`;
  while (ctx.measureText(displayTag).width > OG_W - 120 && tagFontPt > 60) {
    tagFontPt -= 6; ctx.font = `italic bold ${tagFontPt}px Georgia, serif`;
  }
  ctx.fillStyle = "#FFFFFF"; ctx.textBaseline = "alphabetic"; ctx.fillText(displayTag, 60, 280);
  ctx.font = "24px Arial, sans-serif"; ctx.fillStyle = OG_ACCENT; ctx.textBaseline = "alphabetic";
  ctx.fillText(`Browse, read and deep dive into quotes about ${tag.charAt(0).toUpperCase() + tag.slice(1)} →`, 60, 330);
  ogDivider(ctx, true, OG_H - 80); ogFooter(ctx, true);
  return canvas.toBuffer("image/png");
}

function buildAuthorOg(authorData: { name: string; bio?: string; knownFor?: string; nationality?: string; quoteCount?: number }): Buffer {
  if (!createCanvas) return Buffer.alloc(0);
  const canvas = createCanvas(OG_W, OG_H); const ctx = canvas.getContext("2d");
  ctx.fillStyle = OG_BG_DARK; ctx.fillRect(0, 0, OG_W, OG_H); ogGhost(ctx, true);
  ctx.font = "bold 16px Arial, sans-serif"; ctx.fillStyle = "rgba(255,255,255,0.4)";
  ctx.textAlign = "left"; ctx.textBaseline = "alphabetic"; ctx.fillText("AUTHOR", 60, 100);
  const name = authorData.name; let namePt = 108;
  ctx.font = `italic bold ${namePt}px Georgia, serif`;
  while (ctx.measureText(name).width > OG_W - 120 && namePt > 44) {
    namePt -= 4; ctx.font = `italic bold ${namePt}px Georgia, serif`;
  }
  ctx.fillStyle = "#FFFFFF"; ctx.textBaseline = "alphabetic"; ctx.fillText(name, 60, 240);
  if (authorData.knownFor || authorData.nationality) {
    ctx.font = "26px Arial, sans-serif"; ctx.fillStyle = OG_ACCENT;
    const sub = [authorData.knownFor, authorData.nationality].filter(Boolean).join("  ·  ");
    ctx.fillText(sub, 60, 284);
  }
  if (authorData.bio) {
    const snippet = authorData.bio.slice(0, 160) + (authorData.bio.length > 160 ? "…" : "");
    ctx.font = "22px Arial, sans-serif"; ctx.fillStyle = "rgba(255,255,255,0.55)";
    const bioLines = ogWrap(ctx, snippet, OG_W - 120); let by = 334;
    for (const l of bioLines.slice(0, 3)) { ctx.fillText(l, 60, by); by += 34; }
  }
  if (authorData.quoteCount !== undefined) {
    ctx.font = "bold 19px Arial, sans-serif"; ctx.fillStyle = OG_ACCENT;
    ctx.fillText(`${authorData.quoteCount} quotes on Inverted Comma`, 60, OG_H - 100);
  }
  ogDivider(ctx, true, OG_H - 80); ogFooter(ctx, true);
  return canvas.toBuffer("image/png");
}

function buildDefaultOg(): Buffer {
  if (!createCanvas) return Buffer.alloc(0);
  const canvas = createCanvas(OG_W, OG_H); const ctx = canvas.getContext("2d");
  ctx.fillStyle = OG_BG_CREAM; ctx.fillRect(0, 0, OG_W, OG_H);
  ctx.save(); ctx.font = `italic bold 500px Georgia, serif`; ctx.fillStyle = OG_GREEN;
  ctx.globalAlpha = 0.06; ctx.textBaseline = "alphabetic"; ctx.fillText("“", 28, 520); ctx.restore();
  ctx.font = "bold 16px Arial, sans-serif"; ctx.fillStyle = OG_GREEN;
  ctx.textAlign = "left"; ctx.textBaseline = "alphabetic"; ctx.fillText("INVERTED COMMA", 60, 110);
  ctx.font = `italic bold 90px Georgia, serif`; ctx.fillStyle = "#1A1A1A";
  ctx.fillText("Quotes worth", 60, 250); ctx.fillText("thinking about.", 60, 356);
  ctx.font = "26px Arial, sans-serif"; ctx.fillStyle = OG_STONE;
  ctx.fillText("Books  ·  Films  ·  Speeches  ·  Art  ·  Essays", 60, 420);
  ogDivider(ctx, false, OG_H - 80); ogFooter(ctx, false);
  return canvas.toBuffer("image/png");
}

// Browsers keep an image for a day; the CDN (s-maxage) keeps it for a year and
// is purged by Cache-Tag when the quote changes (see cdn-purge.ts), so each
// card is rendered roughly once instead of on every crawler hit.
const OG_CACHE_CONTROL = "public, max-age=86400, s-maxage=31536000, stale-while-revalidate=86400";
function sendPng(res: any, buf: Buffer, cacheTag?: string) {
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Cache-Control", OG_CACHE_CONTROL);
  if (cacheTag) res.setHeader("Cache-Tag", cacheTag);
  res.send(buf);
}
function sendOg(res: any, buf: Buffer, cacheKey: string, cacheTag?: string) {
  if (!buf.length) return res.status(404).json({ error: "Canvas not available" });
  ogCache.set(cacheKey, buf);
  sendPng(res, buf, cacheTag);
}

// ── Workers: serve pre-rendered PNGs ─────────────────────────────────────────
// @napi-rs/canvas is native and can't run on Workers, and drawing a card would
// blow the free plan's 10 ms CPU budget anyway. The deploy job renders every
// image with the code below (on Node) into static files; here we just look
// them up. Unknown images fall back to the default preview with a short TTL.
let workerFetchAsset: ((path: string) => Promise<Response>) | null = null;
if (IS_WORKER) {
  app.get("/api/og/:kind/:id?", async (req, res, next) => {
    if (createCanvas || !workerFetchAsset) return next();
    const kind = req.params.kind;
    const id = req.params.id;
    let assetPath: string | null;
    if (kind === "card") {
      const format = String(req.query.format || "square");
      const theme  = String(req.query.theme  || "green");
      const card   = String(req.query.card   || "quote");
      if (!(format in CARD_FORMATS) || !(theme in CARD_THEMES) || !["quote", "context", "author", "counterpoint"].includes(card)) return next();
      assetPath = ogAssetPath("card", id, card, format, theme);
    } else {
      assetPath = ogAssetPath(kind, id);
    }
    if (!assetPath) return next();
    const tag = kind === "quote" || kind === "card" ? quoteCacheTag(id!) : undefined;
    let r = await workerFetchAsset(assetPath);
    if (r.ok) {
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Cache-Control", OG_CACHE_CONTROL);
      if (tag) res.setHeader("Cache-Tag", tag);
      return res.send(Buffer.from(await r.arrayBuffer()));
    }
    // Not rendered yet (new quote since the last deploy, or a card combination
    // that hasn't been requested before). Show the site preview for now.
    r = await workerFetchAsset("/og/default.png");
    if (!r.ok) return res.status(404).json({ error: "Image not rendered yet" });
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("X-OG-Fallback", "1");
    return res.send(Buffer.from(await r.arrayBuffer()));
  });
}

app.get("/api/og/quote/:slug", async (req, res) => {
  const cacheKey = `quote:${req.params.slug}`;
  const tag = quoteCacheTag(req.params.slug);
  const hit = ogCache.get(cacheKey);
  if (hit) return sendPng(res, hit, tag);
  const quote = await resolvePublishedQuote(req.params.slug);
  if (!quote) return res.status(404).json({ error: "Quote not found" });
  try { sendOg(res, await buildQuoteCardPng(quote, "og", "green"), cacheKey, tag); } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Square / story / portrait social cards, e.g.
//   /api/og/card/<slug>                      → 1080×1080, green (dark)
//   /api/og/card/<slug>?format=story&theme=dark
app.get("/api/og/card/:slug", async (req, res) => {
  const format = String(req.query.format || "square") as CardFormat;
  const theme  = String(req.query.theme  || "green")  as CardTheme;
  if (!(format in CARD_FORMATS)) return res.status(400).json({ error: `format must be one of: ${Object.keys(CARD_FORMATS).join(", ")}` });
  if (!(theme in CARD_THEMES))   return res.status(400).json({ error: `theme must be one of: ${Object.keys(CARD_THEMES).join(", ")}` });
  const card = String(req.query.card || "quote");
  if (!["quote", "context", "author", "counterpoint"].includes(card)) {
    return res.status(400).json({ error: "card must be one of: quote, context, author, counterpoint" });
  }
  const quote: any = await resolvePublishedQuote(req.params.slug);
  if (!quote) return res.status(404).json({ error: "Quote not found" });

  // Cards 2–4 use the bundle saved from the admin "Social Content" generator,
  // so posting never re-calls the AI. Cache key includes its updated_at so a
  // regenerated bundle shows up immediately.
  let bundle: any = null;
  if (card !== "quote") {
    bundle = await getSocialContent(quote.id).catch(() => null);
    if (!bundle && card !== "context") {
      return res.status(404).json({ error: "No saved social bundle for this quote — generate it in Control panel → Quotes first." });
    }
  }
  const cacheKey = `card:${req.params.slug}:${card}:${format}:${theme}:${bundle?.updated_at || ""}`;
  const tag = quoteCacheTag(quote.slug);
  const hit = ogCache.get(cacheKey);
  if (hit) return sendPng(res, hit, tag);
  try {
    if (card === "quote") return sendOg(res, await buildQuoteCardPng(quote, format, theme), cacheKey, tag);
    let content: TextCardContent | null = null;
    if (card === "context") {
      const ctx = (bundle?.context || quote.context || "").trim();
      if (ctx) content = { kicker: "CONTEXT", body: ctx, bodyStyle: "serif" };
    } else if (card === "author") {
      content = { kicker: "ABOUT THE AUTHOR", heading: quote.author, subheading: bundle.author_line || "", body: bundle.author_bio || "", bodyStyle: "sans" };
    } else {
      const cp = (bundle.counterpoint || "").trim();
      if (cp) content = { kicker: "COUNTERPOINT", body: cp, bodyStyle: "serif", bodyItalic: true };
    }
    if (!content) return res.status(404).json({ error: `This quote has no ${card} text yet.` });
    sendOg(res, await buildTextCardPng(content, format, theme), cacheKey, tag);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

app.get("/api/og/tag/:tag", (req, res) => {
  const tag = decodeURIComponent(req.params.tag);
  const cacheKey = `tag:${tag}`;
  const hit = ogCache.get(cacheKey);
  if (hit) return sendPng(res, hit);
  try { sendOg(res, buildTagOg(tag), cacheKey); } catch (e: any) { res.status(500).json({ error: e.message }); }
});

app.get("/api/og/author/:slug", async (req, res) => {
  const slug     = req.params.slug;
  const cacheKey = `author:${slug}`;
  const hit = ogCache.get(cacheKey);
  if (hit) return sendPng(res, hit);
  const author = await getAuthorBySlug(slug);
  const all    = await getPublishedSnapshot();
  const quoteCount = all.filter((q) =>
    (q.author || "").toLowerCase().replace(/[^a-z0-9]+/g, "-") === slug
  ).length;
  const authorData = author
    ? { name: author.name, bio: author.bio, knownFor: author.knownFor, nationality: author.nationality, quoteCount }
    : { name: slug.replace(/-/g, " ").replace(/\b\w/g, (c: string) => c.toUpperCase()), quoteCount };
  try { sendOg(res, buildAuthorOg(authorData), cacheKey); } catch (e: any) { res.status(500).json({ error: e.message }); }
});

app.get("/api/og/default", (_req, res) => {
  const cacheKey = "default";
  const hit = ogCache.get(cacheKey);
  if (hit) return sendPng(res, hit);
  try { sendOg(res, buildDefaultOg(), cacheKey); } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// ── Admin bootstrap ───────────────────────────────────────────────────────────
// Idempotent. Creates/migrates the admin from ADMIN_EMAIL/ADMIN_PASSWORD (env).
// Never resets an existing admin's password on a normal boot (so in-dashboard
// password changes stick) — except when ADMIN_PASSWORD_RESET=true (break-glass).
async function ensureAdmin() {
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    console.warn("[auth] ADMIN_EMAIL / ADMIN_PASSWORD not set — skipping admin bootstrap.");
    return;
  }

  const existing = await getUserByEmail(ADMIN_EMAIL);
  if (existing) {
    const updates: any = {};
    if (existing.role !== "admin") updates.role = "admin";
    if (ADMIN_PASSWORD_RESET) {
      updates.passwordHash = await hashPassword(ADMIN_PASSWORD);
      updates.tokenVersion = (existing.tokenVersion ?? 0) + 1;
    }
    if (Object.keys(updates).length) {
      await updateUser(existing.id, updates);
      console.log(`[auth] Admin ${ADMIN_EMAIL} ${ADMIN_PASSWORD_RESET ? "password reset" : "role ensured"}.`);
    } else {
      console.log(`[auth] Admin ${ADMIN_EMAIL} present.`);
    }
    return;
  }

  const hash = await hashPassword(ADMIN_PASSWORD);

  // Migrate the legacy seeded admin (admin@invertedcomma.com) if present.
  const legacy = await getUserByEmail(LEGACY_ADMIN_EMAIL);
  if (legacy) {
    await updateUser(legacy.id, {
      email: ADMIN_EMAIL,
      passwordHash: hash,
      role: "admin",
      tokenVersion: (legacy.tokenVersion ?? 0) + 1,
    });
    console.log(`[auth] Migrated legacy admin → ${ADMIN_EMAIL}.`);
    return;
  }

  // Fresh install.
  const id = "user_admin_001";
  await createUser({
    id,
    email:        ADMIN_EMAIL,
    passwordHash: hash,
    displayName:  "Admin",
    handle:       "ic_admin",
    avatar:       "https://ui-avatars.com/api/?name=Admin&background=3D5A3E&color=fff&size=100",
    interests:    [],
    role:         "admin",
  });
  console.log(`[auth] Created admin ${ADMIN_EMAIL}.`);
}

// ── Crash safety net ──────────────────────────────────────────────────────────
// Express 4 doesn't catch rejections from async route handlers, so a single
// failed DB query would otherwise take the whole process down. Log loudly and
// stay alive — one bad request must never kill the server for everyone.
if (!IS_WORKER) {
  process.on("unhandledRejection", (reason: any) => {
    console.error("[unhandledRejection]", reason?.message || reason);
  });
}

// Pages in src/App.tsx that have no server route of their own. Any other path
// that gets this far (an unknown page, quote, author, tag or user) is a 404.
const APP_PAGES = new Set([
  "/", "/explore", "/control", "/me", "/unsubscribe", "/about", "/terms", "/privacy",
  "/auth/login", "/auth/signup", "/auth/forgot-password", "/auth/verify",
]);

// Links into every section, built once per snapshot.
const indexContentCache = new WeakMap<object, string>();
async function indexContent(): Promise<string> {
  const all = await getPublishedSnapshot();
  let html = indexContentCache.get(all);
  if (!html) {
    const tags = (await getPublishedTagsIndex()).filter((t) => t.count > 0).slice(0, 60);
    html = indexPageHtml("Quotes worth thinking about", DEFAULT_DESC_META, tags, await getTopAuthors(60), all.slice(0, 24));
    indexContentCache.set(all, html);
  }
  return html;
}

function registerShellCatchAll(renderShell: (url: string) => Promise<string>) {
  app.get("*", async (req, res, next) => {
    try {
      const page = req.path.replace(/(.)\/+$/, "$1");
      const found = APP_PAGES.has(page);
      let html = await renderShell(req.originalUrl);
      if (page === "/" || page === "/explore") html = injectContent(html, await indexContent());
      if (!found) res.status(404).setHeader("Cache-Control", "no-store");
      res.send(injectMetaTags(html, {
        title: found ? `${SITE_NAME_META} — Curated Quotes & Dialectics` : `Page not found — ${SITE_NAME_META}`,
        url: `${SITE_URL}${page}`,
        noindex: !found,
      }));
    } catch (err) { next(err); }
  });
}

function registerErrorHandler() {
  // ── Global error handler — must be last ──────────────────────────────────
  app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status  = err.status || err.statusCode || 500;
    const message = IS_PROD ? "Internal server error" : (err.message || "Unknown error");
    res.setHeader("Cache-Control", "no-store"); // never let a CDN keep an error
    console.error(`[error] ${req.method} ${req.path} →`, err.message);
    res.status(status).json({ error: message });
  });
}

// ── Cloudflare Workers startup ────────────────────────────────────────────────
// No I/O is allowed outside a request on Workers, so DB setup happens lazily on
// the first request each isolate serves. Migrations are NOT run here (they run
// once per deploy from the build step: tools/migrate.mjs).
let workerInitDone = false;
let workerInitRunning = false;
async function workerInit() {
  if (workerInitDone || workerInitRunning) return;
  workerInitRunning = true;
  try {
    // The deploy build runs the Node server, which already ensures the admin
    // account; only a break-glass password reset needs it here.
    if (ADMIN_PASSWORD_RESET) await ensureAdmin();
    await loadAIConfig();
    workerInitDone = true;
  } catch (e: any) {
    console.error("[worker] init failed:", e?.message);
  } finally {
    workerInitRunning = false;
  }
}

/** Mount the SPA shell + listen, for the Workers entry (worker/index.ts). */
export function startWorkerApp(fetchAsset: (path: string) => Promise<Response>) {
  workerFetchAsset = fetchAsset;
  let shellHtml: string | null = null;
  const renderShell = async () => {
    if (shellHtml === null) {
      const r = await fetchAsset("/shell.html");
      if (!r.ok) throw new Error(`shell.html missing (${r.status})`);
      shellHtml = await r.text();
    }
    return shellHtml;
  };
  registerSocialMetaRoutes(renderShell);
  registerShellCatchAll(renderShell);
  registerErrorHandler();
  app.listen(3000);
}

/** Wrap a request so the isolate's one-time init runs first. */
export async function ensureWorkerInit() { await workerInit(); }

// ── Server startup (Node) ─────────────────────────────────────────────────────
async function startServer() {
  // Connect to database + apply idempotent migrations. In production this must
  // succeed; in dev we tolerate an unreachable DB so the SPA and code-backed
  // endpoints (e.g. seed quotes) still serve for frontend work without Neon.
  try {
    await testConnection();
    await runMigrations();
    // Ensure the admin account from env (ADMIN_EMAIL / ADMIN_PASSWORD).
    await ensureAdmin();
    // Load the admin-set AI provider/keys (overrides env defaults).
    await loadAIConfig();
    startUsageMonitor(ADMIN_EMAIL);
  } catch (err: any) {
    if (IS_PROD) throw err;
    console.warn(`[db] Unavailable — starting in DB-less dev mode. DB-backed routes will fail. (${err?.message})`);
  }

  let renderShell: (url: string) => Promise<string>;

  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: "spa" });
    renderShell = async (url) => {
      const raw = fs.readFileSync(path.join(process.cwd(), "index.html"), "utf-8");
      return vite.transformIndexHtml(url, raw);
    };
    // Routes below are registered first so they win over vite's SPA fallback.
    registerSocialMetaRoutes(renderShell);
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    const shellHtml = fs.readFileSync(path.join(distPath, "index.html"), "utf-8");
    renderShell = async () => shellHtml;
    registerSocialMetaRoutes(renderShell);
    // index: false — let the catch-all below inject meta tags into "/" too,
    // instead of express.static serving dist/index.html as-is.
    app.use(express.static(distPath, {
      index: false,
      // Vite's /assets/* files are content-hashed, so they can be cached
      // forever. Everything else (favicons, brand PNGs) gets a day. Before
      // this, all of it was max-age=0 and revalidated on every page view.
      setHeaders(res, filePath) {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        } else {
          res.setHeader("Cache-Control", "public, max-age=86400");
        }
      },
    }));
    registerShellCatchAll(renderShell);
  }

  registerErrorHandler();

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[invertedcomma] server running on http://localhost:${PORT}`);
  });
}

if (!IS_WORKER) startServer();
