import type { AuthorProfile, Quote } from "../types";

/** What the server embeds in a page (page-content.ts → initialDataTag). */
interface InitialData {
  quote?: Quote;
  author?: { slug: string; profile: AuthorProfile; quotes: Quote[] };
}

let parsed: InitialData | null = null;
function read(): InitialData {
  if (parsed) return parsed;
  try {
    parsed = JSON.parse(document.getElementById("initial-data")?.textContent || "{}") as InitialData;
  } catch {
    parsed = {};
  }
  return parsed;
}

/** The embedded quote, if this page was loaded for that slug. */
export function initialQuote(slug?: string): Quote | null {
  const q = read().quote;
  return q && q.slug === slug ? q : null;
}

/** The embedded author and quotes, if this page was loaded for that slug. */
export function initialAuthor(slug?: string) {
  const a = read().author;
  return a && a.slug === slug ? a : null;
}
