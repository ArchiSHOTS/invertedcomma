// Cloudflare cache purge (free plan supports purge by tag and prefix).
//
// Card and preview images are served with a 1-year edge TTL plus a
// `Cache-Tag: q-<slug>` header, so Cloudflare keeps them and the origin
// renders each one once. When a quote changes, we purge its tag so the next
// request re-renders it. Without CLOUDFLARE_ZONE_ID / CLOUDFLARE_API_TOKEN this
// is a no-op (local dev, or before the CDN is set up).

const ZONE  = process.env.CLOUDFLARE_ZONE_ID || "";
const TOKEN = process.env.CLOUDFLARE_API_TOKEN || "";

export const quoteCacheTag = (slug: string) => `q-${String(slug).toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 120)}`;

async function purge(body: Record<string, string[]>): Promise<void> {
  if (!ZONE || !TOKEN) return;
  try {
    const r = await fetch(`https://api.cloudflare.com/client/v4/zones/${ZONE}/purge_cache`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!r.ok) console.warn(`[cdn] purge failed ${r.status}: ${(await r.text()).slice(0, 200)}`);
  } catch (e: any) {
    console.warn("[cdn] purge error:", e?.message);
  }
}

/** Purge every cached card / preview / page for these quote slugs. */
export function purgeQuotes(slugs: string[]): void {
  const tags = Array.from(new Set(slugs.filter(Boolean).map(quoteCacheTag)));
  // Cloudflare accepts up to 30 tags per request on non-Enterprise plans.
  for (let i = 0; i < tags.length; i += 30) void purge({ tags: tags.slice(i, i + 30) });
}

/** Purge every OG image (used after bulk edits where slugs aren't known). */
export function purgeAllCards(siteHost: string): void {
  void purge({ prefixes: [`${siteHost}/api/og/`] });
}
