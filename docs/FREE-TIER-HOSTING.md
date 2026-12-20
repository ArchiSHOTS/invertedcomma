# Staying inside free tiers

In December 2026, Render suspended the site after the Hobby workspace used its
5 GB of monthly outbound bandwidth. Normal traffic is close to zero. The cap was
used up by bursts of about 120 MB/hour lasting hours (17–18 Dec), which is
crawler behaviour: bots walking every `/q/<slug>` page and its 54–90 KB PNG
preview.

## Setup: Cloudflare free in front of Render

Cloudflare Free allows commercial use and has no bandwidth cap. Render stays as
the origin.

| Layer | Free limit | Expected use after this change |
|---|---|---|
| Render outbound | 5 GB/mo | ≈0.5–1.5 GB/mo, mostly CDN cache misses |
| Neon transfer | 5 GB/mo | ≈0.1–0.5 GB/mo (deploy export + admin writes) |
| Cloudflare | no bandwidth cap | all public traffic |

### What the app already does (code)

- **Card/preview PNGs** (`/api/og/*`): `s-maxage=31536000` plus
  `Cache-Tag: q-<slug>`. They are purged per quote on edit, delete or
  social-bundle save (`cdn-purge.ts`). URLs are unchanged.
- **`/q`, `/author`, `/tag` HTML**: CDN-cacheable for a day. Errors are `no-store`.
- **Hashed JS/CSS**: cached for 1 year, `immutable`.
- **Rate limits**: keyed on `CF-Connecting-IP`. Pages and images allow 60/min per IP.
- **Sitemaps**: 5k URLs per file with `<lastmod>`, gzip via `compression`.
- **Deep Dive saves**: no longer trigger a full Neon snapshot re-read.
- **Usage alarm** (`usage-monitor.ts`): emails `ADMIN_EMAIL` at 50% and 80%
  of 5 GB for origin bytes and for Neon. It needs `RESEND_API_KEY`. It is also
  shown in `/api/admin/egress-stats` → `freeTierUsage`.

### One-time Cloudflare steps (dashboard)

1. Add `invertedcomma.com` on the **Free** plan, then switch the nameservers at
   the registrar. ⚠ This is a DNS change, so the owner does it.
2. DNS: proxy (orange cloud) the `www` and apex records that point at Render.
   Keep MX/TXT records exactly as imported.
3. SSL/TLS → **Full (strict)**.
4. Caching → Cache Rules → one rule: *hostname is www.invertedcomma.com AND
   (URI path starts with `/q/`, `/author/`, `/tag/`, `/api/og/`, `/sitemap`)* →
   **Eligible for cache**, Edge TTL **use origin cache-control**. Without this,
   Cloudflare won't cache HTML. Images and sitemaps would cache anyway.
5. Caching → Tiered Cache → **Smart Tiered Cache** (free). This cuts origin misses.
6. Security → WAF → Rate limiting rule (Free includes one):
   *URI path starts with `/api/og/` or `/q/`*, 40 requests / 10 s per IP → Block 10 s.
7. Create an API token (Zone → Cache Purge → Purge, this zone only). Set
   `CLOUDFLARE_ZONE_ID` and `CLOUDFLARE_API_TOKEN` on Render.
8. AI crawlers stay allowed (owner's decision, 20 Dec 2026). Leave "Block AI
   bots" off. robots.txt asks them for `Crawl-delay: 10`.

### Alerts

- Built in: the usage email above (50% and 80%).
- Render: Billing page shows the month's bandwidth. There's no native alert on Hobby.
- Neon: Console → Billing/Usage. Check after each big import.
