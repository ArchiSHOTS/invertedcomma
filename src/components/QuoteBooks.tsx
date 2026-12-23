import { useState } from "react";
import { BookOpen, ExternalLink } from "lucide-react";
import type { QuoteBook } from "../types";

const BRAND = "#3D5A3E";

function label(book: QuoteBook, quoteAuthor: string): string {
  switch (book.kind) {
    case "source":  return "Where this quote is from";
    case "by":      return `More by ${quoteAuthor}`;
    case "about":   return `About ${quoteAuthor}`;
    case "basis":   return "The book behind the film";
    default:        return "Related reading";
  }
}

// gtag only exists once the visitor has accepted cookies (src/lib/consent.ts).
function trackClick(book: QuoteBook) {
  (window as any).gtag?.("event", "affiliate_click", {
    book_title: book.title,
    book_kind: book.kind,
    retailer: "amazon.in",
  });
}

/** Decorative: the title is right next to it. Falls back to an icon. */
function BookCover({ url }: { url?: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <div
      className="w-14 h-20 rounded-md flex-shrink-0 flex items-center justify-center overflow-hidden"
      style={{ background: `${BRAND}18` }}
      aria-hidden="true"
    >
      {url && !failed ? (
        <img
          src={url}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          className="w-full h-full object-contain"
          onError={() => setFailed(true)}
        />
      ) : (
        <BookOpen className="w-5 h-5" style={{ color: BRAND }} />
      )}
    </div>
  );
}

/** Books for a quote, linking to Amazon.in with our affiliate tag. */
export default function QuoteBooks({ books, quoteAuthor }: { books: QuoteBook[]; quoteAuthor: string }) {
  return (
    <section aria-label="Books" className="rounded-2xl border border-stone-200 bg-white overflow-hidden">
      <ul className="divide-y divide-stone-100">
        {books.map((book) => (
          <li key={book.url} className="flex items-center gap-4 p-4 sm:px-5">
            <BookCover url={book.coverUrl} />
            <div className="flex-1 min-w-0">
              <p className="text-[11px] text-stone-500">{label(book, quoteAuthor)}</p>
              <p className="font-serif font-semibold text-sm sm:text-base text-stone-900 leading-tight">{book.title}</p>
              <p className="text-xs text-stone-500 mt-0.5">{book.author}</p>
            </div>
            <a
              href={book.url}
              target="_blank"
              rel="sponsored nofollow noopener"
              onClick={() => trackClick(book)}
              aria-label={`Find ${book.title} on Amazon.in`}
              className="flex-shrink-0 inline-flex items-center gap-1.5 h-9 px-4 rounded-full text-xs font-bold text-white transition-opacity hover:opacity-90"
              style={{ background: BRAND }}
            >
              Amazon.in <ExternalLink className="w-3 h-3" />
            </a>
          </li>
        ))}
      </ul>
      <p className="px-4 sm:px-5 py-2.5 border-t border-stone-100 bg-stone-50 text-[11px] text-stone-500">
        Affiliate links. As an Amazon Associate we earn from qualifying purchases.
        {books.some((b) => b.coverUrl) && (
          <>
            {" "}Covers from{" "}
            <a href="https://openlibrary.org" target="_blank" rel="noopener noreferrer" className="underline hover:text-stone-700">
              Open Library
            </a>.
          </>
        )}
      </p>
    </section>
  );
}
