/**
 * Plain-HTML page content, placed inside <div id="root"> by the server.
 *
 * Crawlers that don't run JavaScript (most AI search bots) and link previews
 * read this. React replaces it as soon as it starts. The same quote/author
 * data is also embedded as JSON (see src/lib/initialData.ts), so those pages
 * render without calling /api/, which robots.txt blocks for the most part.
 */
import type { AuthorProfile, Quote } from "./src/types.ts";
import { authorSlug } from "./published-snapshot.ts";

/** Longest quote list put into one page. The sitemap covers the rest. */
export const PAGE_LIST_LIMIT = 100;

export function escapeHtml(str: string): string {
  return String(str).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!
  ));
}

const quoteHref  = (q: Quote) => `/q/${encodeURIComponent(q.slug)}`;
const authorHref = (name: string) => `/author/${encodeURIComponent(authorSlug(name))}`;
const tagHref    = (tag: string) => `/tag/${encodeURIComponent(tag)}`;
const link = (href: string, text: string) => `<a href="${escapeHtml(href)}">${escapeHtml(text)}</a>`;

function yearLabel(year?: number): string {
  if (!year) return "";
  return year < 0 ? `${Math.abs(year)} BC` : String(year);
}

function quoteList(quotes: Quote[]): string {
  return `<ul>${quotes.map((q) =>
    `<li>${link(quoteHref(q), `“${q.text}”`)} — ${link(authorHref(q.author), q.author)}</li>`
  ).join("")}</ul>`;
}

function linkList(items: { href: string; text: string }[]): string {
  return `<ul>${items.map((i) => `<li>${link(i.href, i.text)}</li>`).join("")}</ul>`;
}

function page(body: string): string {
  return `<div style="max-width:48rem;margin:0 auto;padding:2rem 1rem;font-family:Georgia,serif;line-height:1.6;color:#292524">` +
    `<nav>${link("/", "Inverted Comma")} · ${link("/explore", "Explore quotes")}</nav>` +
    `<main>${body}</main></div>`;
}

export function quotePageHtml(q: Quote, moreByAuthor: Quote[]): string {
  const source = [q.source, yearLabel(q.year)].filter(Boolean).join(", ");
  return page(
    `<h1>“${escapeHtml(q.text)}”</h1>` +
    `<p>— ${link(authorHref(q.author), q.author)}${source ? `, <cite>${escapeHtml(source)}</cite>` : ""}</p>` +
    (q.context ? `<h2>Context</h2><p>${escapeHtml(q.context)}</p>` : "") +
    (q.tags.length ? `<h2>Topics</h2>${linkList(q.tags.map((t) => ({ href: tagHref(t), text: `#${t}` })))}` : "") +
    (moreByAuthor.length ? `<h2>More quotes by ${escapeHtml(q.author)}</h2>${quoteList(moreByAuthor)}` : "")
  );
}

export function authorPageHtml(name: string, author: AuthorProfile | null, quotes: Quote[]): string {
  return page(
    `<h1>${escapeHtml(name)} quotes</h1>` +
    (author?.knownFor ? `<p>${escapeHtml(author.knownFor)}</p>` : "") +
    (author?.bio ? `<p>${escapeHtml(author.bio)}</p>` : "") +
    quoteList(quotes.slice(0, PAGE_LIST_LIMIT))
  );
}

export function tagPageHtml(tag: string, quotes: Quote[]): string {
  return page(`<h1>Quotes about ${escapeHtml(tag)}</h1>${quoteList(quotes.slice(0, PAGE_LIST_LIMIT))}`);
}

/** Homepage and /explore: a way into every section for crawlers. */
export function indexPageHtml(
  title: string,
  description: string,
  tags: { name: string; count: number }[],
  authors: { name: string; count: number }[],
  quotes: Quote[],
): string {
  return page(
    `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p>` +
    `<h2>Quotes</h2>${quoteList(quotes)}` +
    `<h2>Topics</h2>${linkList(tags.map((t) => ({ href: tagHref(t.name), text: `${t.name} quotes` })))}` +
    `<h2>Authors</h2>${linkList(authors.map((a) => ({ href: authorHref(a.name), text: `${a.name} quotes` })))}`
  );
}

/** JSON for src/lib/initialData.ts. "<" is escaped so a quote can't close the tag. */
export function initialDataTag(data: unknown): string {
  return `<script type="application/json" id="initial-data">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>`;
}
