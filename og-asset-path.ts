/**
 * og-asset-path.ts — where a pre-rendered OG/card PNG lives among the static
 * files. Shared by the Workers server (to look a file up) and by
 * tools/render-og-assets.mjs (to write it), so the two always agree.
 *
 *   /api/og/default                           → /og/default.png
 *   /api/og/quote/<slug>                      → /og/quote/<slug>.png
 *   /api/og/author/<slug>                     → /og/author/<slug>.png
 *   /api/og/tag/<tag>                         → /og/tag/<safe tag>.png
 *   /api/og/card/<slug>?card=&format=&theme=  → /og/card/<slug>/<card>-<format>-<theme>.png
 */

/** File-name-safe form of any string (slugs and tags may hold spaces/unicode). */
export function safeName(s: string): string {
  return encodeURIComponent(s).replace(/[%!'()*~.]/g, (c) => (c === "%" ? "_" : `_${c.charCodeAt(0).toString(16)}`));
}

export function ogAssetPath(kind: string, id?: string, card = "quote", format = "square", theme = "green"): string | null {
  switch (kind) {
    case "default": return "/og/default.png";
    case "quote":   return id ? `/og/quote/${safeName(id)}.png` : null;
    case "author":  return id ? `/og/author/${safeName(id)}.png` : null;
    case "tag":     return id ? `/og/tag/${safeName(id)}.png` : null;
    case "card":    return id ? `/og/card/${safeName(id)}/${safeName(card)}-${safeName(format)}-${safeName(theme)}.png` : null;
    default:        return null;
  }
}
