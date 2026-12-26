/**
 * Cloudflare Web Analytics: a visit count that sets no cookies and stores
 * nothing in the browser, so it runs without waiting for the cookie banner.
 * Google Analytics stays behind consent (see consent.ts).
 *
 * Cloudflare drops query strings, so utm_* link tags show up only in Google
 * Analytics. Cloudflare still reports the referring site.
 */
import { isTrackableHost } from "./consent";

// From the Cloudflare dashboard → Web Analytics → Manage site → JS snippet.
// Not a secret: it is visible in the page of every site that uses it.
// Empty = nothing loads.
const CF_BEACON_TOKEN = "";

export function startVisitCount(): void {
  // Admin visits are not readers.
  if (!CF_BEACON_TOKEN || !isTrackableHost() || window.location.pathname.startsWith("/control")) return;
  const s = document.createElement("script");
  s.defer = true;
  s.src = "https://static.cloudflareinsights.com/beacon.min.js";
  s.setAttribute("data-cf-beacon", JSON.stringify({ token: CF_BEACON_TOKEN }));
  document.head.appendChild(s);
}
