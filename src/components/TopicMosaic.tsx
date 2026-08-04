import { Link } from "react-router-dom";
import { ArrowUpRight } from "lucide-react";
import { Quote } from "../types";

interface TopicMosaicProps {
  tags: { name: string; count: number }[];
  /** Used to pull a real sample line for the two wide tiles. */
  quotes: Quote[];
}

// Greens from the brand ramp, cycled so tiles differ without inventing a
// per-topic colour system that would need maintaining as tags change.
const TILE_COLORS = [
  "#1E3320", "#3D5A3E", "#5B7F5C", "#34502F",
  "#2E5D4B", "#173A2A", "#4C6B4D", "#22482F",
];

export default function TopicMosaic({ tags, quotes }: TopicMosaicProps) {
  const top = [...tags].filter(t => t.count > 0).sort((a, b) => b.count - a.count).slice(0, 9);
  if (top.length === 0) return null;

  // Wide tiles carry a real quote from that tag — falls back to a plain tile
  // if nothing matches, rather than showing placeholder copy.
  const sampleFor = (tag: string) =>
    quotes.find(q => q.tags?.includes(tag) && q.text.length <= 90)?.text ?? null;

  return (
    <section id="topics" className="max-w-6xl w-full mx-auto px-4 md:px-8 pt-16 md:pt-24 scroll-mt-20">
      <div className="max-w-xl mb-8">
        <span className="block font-mono text-[11px] font-semibold uppercase tracking-[0.22em] text-[#3D5A3E] mb-3">
          Topics
        </span>
        <h2 className="font-serif font-bold text-stone-900 leading-tight" style={{ fontSize: "clamp(1.6rem, 3.2vw, 2.3rem)" }}>
          Wander through centuries of thought
        </h2>
        <p className="mt-3 text-stone-500 text-[0.95rem]">
          From Stoic philosophy to modern leadership — every topic is a doorway. Pick one and follow the thread.
        </p>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
        {top.map((t, i) => {
          const color = TILE_COLORS[i % TILE_COLORS.length];
          // First and seventh tiles run double-width for rhythm.
          const wide = i === 0 || i === 6;
          const sample = wide ? sampleFor(t.name) : null;

          return (
            <Link
              key={t.name}
              to={`/tag/${encodeURIComponent(t.name)}`}
              className={`group relative overflow-hidden rounded-2xl border border-stone-200 bg-white p-5 flex flex-col gap-1 transition-all hover:-translate-y-1 hover:shadow-lg ${
                wide ? "col-span-2 min-h-[9rem]" : "min-h-[8.2rem]"
              }`}
              style={{ ["--tc" as string]: color }}
            >
              {/* corner glow */}
              <span
                aria-hidden
                className="pointer-events-none absolute -top-12 -right-12 w-32 h-32 rounded-full opacity-[0.12] transition-transform duration-500 group-hover:scale-150"
                style={{ background: `radial-gradient(circle at 30% 30%, ${color}, transparent 70%)` }}
              />
              <ArrowUpRight
                className="absolute top-4 right-4 w-4 h-4 opacity-0 -translate-x-1 translate-y-1 transition-all group-hover:opacity-100 group-hover:translate-x-0 group-hover:translate-y-0"
                style={{ color }}
              />

              <span className="font-serif font-bold leading-none" style={{ color, fontSize: wide ? "2.4rem" : "1.8rem" }}>
                &ldquo;
              </span>

              {sample && (
                <p className="font-serif italic text-[0.85rem] text-stone-500 leading-snug max-w-[16rem] mt-1">
                  {sample}
                </p>
              )}

              <span className="mt-auto font-semibold text-[0.95rem] text-stone-900 capitalize">{t.name}</span>
              <span className="font-mono text-[0.68rem] tracking-wide text-stone-400">
                {t.count.toLocaleString()} quote{t.count !== 1 ? "s" : ""}
              </span>
            </Link>
          );
        })}
      </div>
    </section>
  );
}
