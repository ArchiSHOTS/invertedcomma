import { useState, useEffect, useMemo } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, Bookmark, Share2 } from "lucide-react";
import { Quote } from "../types";

interface HeroSectionProps {
  quotes: Quote[];
  /** Total published quotes — shown as real social proof, never a made-up figure. */
  totalQuotes?: number;
  /** Number of topics/categories, from the same facets call. */
  totalTopics?: number;
  savedQuoteIds?: string[];
  onToggleBookmark?: (id: string) => void;
  onShareCard?: (quote: Quote) => void;
}

const ROTATE_MS = 7000;

export default function HeroSection({
  quotes, totalQuotes, totalTopics, savedQuoteIds = [], onToggleBookmark, onShareCard,
}: HeroSectionProps) {
  const [idx, setIdx] = useState(0);
  const [paused, setPaused] = useState(false);

  // Rotate through the best-liked quotes rather than one random pick, so the
  // hero has movement without needing fabricated "quote of the day" logic.
  const featuredSet = useMemo(() => {
    if (!quotes.length) return [];
    return [...quotes]
      .filter(q => q.text.length <= 190)      // long quotes break the card layout
      .sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0))
      .slice(0, 12)
      .sort(() => Math.random() - 0.5)
      .slice(0, 3);
  }, [quotes.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (paused || featuredSet.length < 2) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const t = setInterval(() => setIdx(i => (i + 1) % featuredSet.length), ROTATE_MS);
    return () => clearInterval(t);
  }, [paused, featuredSet.length]);

  const featured = featuredSet[idx];
  const isSaved = featured ? savedQuoteIds.includes(featured.id) : false;

  return (
    <section className="relative overflow-hidden bg-gradient-to-br from-[#0F1F10] via-[#1E3320] to-[#3D5A3E]">
      {/* Oversized quotation mark */}
      <span
        aria-hidden
        className="pointer-events-none select-none absolute font-serif text-white leading-none"
        style={{ top: "-0.18em", left: "50%", transform: "translateX(-125%)", fontSize: "clamp(18rem, 40vw, 34rem)", opacity: 0.045 }}
      >
        &ldquo;
      </span>

      {/* Soft glow orbs */}
      <div className="pointer-events-none absolute -top-32 -right-32 w-[28rem] h-[28rem] rounded-full bg-emerald-400/10 blur-3xl" />
      <div className="pointer-events-none absolute -bottom-20 -left-20 w-80 h-80 rounded-full bg-emerald-600/10 blur-2xl" />

      <div className="relative max-w-6xl mx-auto px-4 md:px-8 py-16 md:py-24 grid gap-12 lg:gap-16 lg:grid-cols-[1.05fr_1fr] items-center">
        {/* ── Copy ── */}
        <div>
          <span className="inline-flex items-center gap-2 rounded-full border border-white/12 bg-white/10 px-4 py-1.5 font-mono text-[10px] uppercase tracking-[0.22em] text-emerald-300/90">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
            A home for the lines that linger
          </span>

          <h1 className="font-serif font-bold text-white mt-6 mb-4 leading-[1.12] tracking-tight" style={{ fontSize: "clamp(2.2rem, 5.2vw, 3.75rem)" }}>
            There&rsquo;s much more to a quote{" "}
            <em className="italic text-[#A9CBAA] relative whitespace-nowrap">
              than words.
              <span aria-hidden className="absolute left-0 right-0 bottom-[0.04em] h-[0.08em] rounded-full bg-[#A9CBAA] opacity-35" />
            </em>
          </h1>

          <p className="text-white/65 leading-relaxed max-w-xl" style={{ fontSize: "1.02rem" }}>
            Behind every great line is a mind, a moment, and a story worth exploring.
            Trace where the words came from, read the counterpoint, and keep the ones
            that change how you think.
          </p>

          <div className="flex flex-wrap gap-3 mt-8">
            <Link
              to="/explore"
              className="group inline-flex items-center gap-2 rounded-full bg-white px-6 py-3 text-sm font-semibold text-[#1E3320] shadow-lg shadow-black/25 transition-all hover:bg-emerald-50 hover:-translate-y-0.5"
            >
              Explore the archive
              <ArrowRight className="w-4 h-4 transition-transform group-hover:translate-x-0.5" />
            </Link>
            <button
              onClick={() => document.getElementById("topics")?.scrollIntoView({ behavior: "smooth" })}
              className="inline-flex items-center gap-2 rounded-full border border-white/30 px-6 py-3 text-sm font-semibold text-white transition-all hover:border-white/60 hover:bg-white/8 hover:-translate-y-0.5"
            >
              Browse by topic
            </button>
          </div>

          {/* Real counts only — no invented member numbers. */}
          {!!totalQuotes && (
            <p className="mt-8 text-xs text-white/50">
              <strong className="text-white/85 font-semibold">{totalQuotes.toLocaleString()}</strong> quotes
              {!!totalTopics && <> across <strong className="text-white/85 font-semibold">{totalTopics}</strong> topics</>}
              {" "}· with context, counterpoints &amp; sources
            </p>
          )}
        </div>

        {/* ── Featured quote card ── */}
        <div className="relative">
          {/* overflow-hidden so the accent rule clips to the card's radius —
              without it the bar rounds its own corners over a square edge and
              reads as a stray line. */}
          <div
            className="relative overflow-hidden rounded-3xl border border-stone-200 bg-white p-7 sm:p-8 shadow-2xl shadow-black/25"
            onMouseEnter={() => setPaused(true)}
            onMouseLeave={() => setPaused(false)}
          >
            <span aria-hidden className="absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-[#3D5A3E] to-[#0F1F10]" />

            <span className="inline-flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.22em] text-[#3D5A3E] mb-5">
              <span className="w-1.5 h-1.5 rounded-full bg-[#3D5A3E] animate-pulse" />
              Featured
            </span>

            {featured ? (
              <>
                <div className="min-h-[9.5rem] sm:min-h-[10.5rem]">
                  <blockquote className="font-serif italic text-stone-900 leading-snug" style={{ fontSize: "clamp(1.2rem, 2.3vw, 1.5rem)" }}>
                    <span className="text-[#3D5A3E]">&ldquo;</span>
                    {featured.text}
                    <span className="text-[#3D5A3E]">&rdquo;</span>
                  </blockquote>
                  <p className="mt-4 text-[0.78rem] font-semibold uppercase tracking-[0.16em] text-stone-600">
                    — {featured.author}
                  </p>
                  {(featured.source || featured.year) && (
                    <p className="mt-0.5 text-xs text-stone-400">
                      {[featured.source, featured.year].filter(Boolean).join(" · ")}
                    </p>
                  )}
                </div>

                <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-stone-200 pt-4">
                  <div className="flex flex-wrap gap-1.5">
                    <Link
                      to={`/q/${featured.slug}`}
                      className="group inline-flex items-center gap-1.5 rounded-full bg-[#3D5A3E] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#334d34]"
                    >
                      Deep dive
                      <ArrowRight className="w-3 h-3 transition-transform group-hover:translate-x-0.5" />
                    </Link>
                    {onToggleBookmark && (
                      <button
                        onClick={() => onToggleBookmark(featured.id)}
                        className={`inline-flex items-center gap-1.5 rounded-full border px-3.5 py-2 text-xs font-semibold transition-colors ${
                          isSaved
                            ? "border-[#3D5A3E] bg-[#EBF1EB] text-[#3D5A3E]"
                            : "border-stone-200 text-stone-600 hover:border-[#3D5A3E] hover:text-[#3D5A3E]"
                        }`}
                      >
                        <Bookmark className={`w-3 h-3 ${isSaved ? "fill-current" : ""}`} />
                        {isSaved ? "Saved" : "Save"}
                      </button>
                    )}
                    {onShareCard && (
                      <button
                        onClick={() => onShareCard(featured)}
                        className="inline-flex items-center gap-1.5 rounded-full border border-stone-200 px-3.5 py-2 text-xs font-semibold text-stone-600 transition-colors hover:border-[#3D5A3E] hover:text-[#3D5A3E]"
                      >
                        <Share2 className="w-3 h-3" /> Share
                      </button>
                    )}
                  </div>

                  {featuredSet.length > 1 && (
                    <div className="flex gap-1.5" role="tablist" aria-label="Featured quotes">
                      {featuredSet.map((q, i) => (
                        <button
                          key={q.id}
                          role="tab"
                          aria-selected={i === idx}
                          aria-label={`Show featured quote ${i + 1}`}
                          onClick={() => setIdx(i)}
                          className={`h-1.5 rounded-full transition-all ${
                            i === idx ? "w-4 bg-[#3D5A3E]" : "w-1.5 bg-stone-300 hover:bg-stone-400"
                          }`}
                        />
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : (
              /* Skeleton while quotes load — keeps the card from collapsing */
              <div className="min-h-[9.5rem] sm:min-h-[10.5rem] space-y-3 animate-pulse">
                <div className="h-5 w-11/12 rounded bg-stone-100" />
                <div className="h-5 w-9/12 rounded bg-stone-100" />
                <div className="h-4 w-1/3 rounded bg-stone-100 mt-6" />
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
