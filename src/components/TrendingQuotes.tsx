import { Link } from "react-router-dom";
import { Heart, Bookmark, ArrowRight } from "lucide-react";
import { Quote } from "../types";

interface TrendingQuotesProps {
  quotes: Quote[];
}

/**
 * Most-engaged quotes, ranked by likes then bookmarks. Deliberately labelled
 * "most loved" rather than "trending this week" — engagement counts here are
 * all-time, and there's no time-series to back a weekly claim.
 */
export default function TrendingQuotes({ quotes }: TrendingQuotesProps) {
  const top = [...quotes]
    .sort((a, b) => ((b.likes ?? 0) - (a.likes ?? 0)) || ((b.bookmarks ?? 0) - (a.bookmarks ?? 0)))
    .slice(0, 6);

  if (top.length === 0) return null;

  return (
    <section className="max-w-6xl w-full mx-auto px-4 md:px-8 pt-16 md:pt-24">
      <div className="max-w-xl mb-8">
        <span className="block font-mono text-[11px] font-semibold uppercase tracking-[0.22em] text-[#3D5A3E] mb-3">
          Most loved
        </span>
        <h2 className="font-serif font-bold text-stone-900 leading-tight" style={{ fontSize: "clamp(1.6rem, 3.2vw, 2.3rem)" }}>
          What readers keep coming back to
        </h2>
        <p className="mt-3 text-stone-500 text-[0.95rem]">
          The most liked and saved lines in the archive.
        </p>
      </div>

      {/* Masonry via CSS columns — cards keep their natural height. */}
      <div className="[column-gap:1rem] columns-1 sm:columns-2 lg:columns-3">
        {top.map(q => (
          <Link
            key={q.id}
            to={`/q/${q.slug}`}
            className="group relative mb-4 block break-inside-avoid overflow-hidden rounded-2xl border border-stone-200 bg-white p-6 shadow-sm transition-all hover:-translate-y-1 hover:shadow-lg"
          >
            {/* top rule draws in on hover */}
            <span
              aria-hidden
              className="absolute inset-x-0 top-0 h-[3px] origin-left scale-x-0 bg-gradient-to-r from-[#3D5A3E] to-[#0F1F10] transition-transform duration-500 group-hover:scale-x-100"
            />

            <span aria-hidden className="block font-serif text-4xl leading-[0.7] text-[#3D5A3E] opacity-25 mb-3 select-none">
              &ldquo;
            </span>

            <blockquote className="font-serif text-stone-900 leading-relaxed" style={{ fontSize: "1.02rem" }}>
              {q.text}
            </blockquote>

            <p className="mt-3 text-[0.82rem] text-stone-500">— {q.author}</p>

            {q.tags?.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {q.tags.slice(0, 2).map(t => (
                  <span
                    key={t}
                    className="rounded-full bg-[#EBF1EB] px-2.5 py-0.5 font-mono text-[0.62rem] tracking-wide text-[#3D5A3E]"
                  >
                    {t}
                  </span>
                ))}
              </div>
            )}

            <div className="mt-4 flex items-center gap-4 border-t border-stone-100 pt-3 text-xs text-stone-400">
              <span className="inline-flex items-center gap-1.5">
                <Heart className="w-3.5 h-3.5" />{(q.likes ?? 0).toLocaleString()}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Bookmark className="w-3.5 h-3.5" />{(q.bookmarks ?? 0).toLocaleString()}
              </span>
            </div>
          </Link>
        ))}
      </div>

      <div className="flex justify-center mt-8">
        <Link
          to="/explore"
          className="group inline-flex items-center gap-2 rounded-full border border-stone-200 bg-white px-6 py-3 text-sm font-semibold text-stone-700 transition-all hover:-translate-y-0.5 hover:border-[#3D5A3E] hover:shadow-sm"
        >
          See all quotes
          <ArrowRight className="w-4 h-4 transition-transform group-hover:translate-x-0.5" />
        </Link>
      </div>
    </section>
  );
}
