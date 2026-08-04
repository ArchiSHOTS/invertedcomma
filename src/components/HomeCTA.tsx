import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { useUser } from "../context/UserContext";

const STEPS = [
  { n: "01", title: "Save what strikes you", body: "One tap bookmarks any quote to your library." },
  { n: "02", title: "Shelve & organise",     body: "Group quotes into collections by theme, mood or project." },
  { n: "03", title: "Pin your favourites",   body: "Choose five that define you — they lead your public profile." },
];

/**
 * Closing conversion band. Adapts for signed-in users, who don't need a
 * "create an account" pitch — they get pointed at their library instead.
 */
export default function HomeCTA() {
  const { isLoggedIn, user } = useUser();

  return (
    <section className="relative overflow-hidden bg-gradient-to-br from-[#0F1F10] via-[#1E3320] to-[#3D5A3E] mt-16 md:mt-24">
      <span
        aria-hidden
        className="pointer-events-none select-none absolute -top-16 -left-8 font-serif font-bold text-white leading-none"
        style={{ fontSize: "22rem", opacity: 0.04 }}
      >
        &ldquo;
      </span>
      <div className="pointer-events-none absolute -top-32 -right-32 w-[28rem] h-[28rem] rounded-full bg-emerald-400/10 blur-3xl" />
      <div className="pointer-events-none absolute -bottom-20 -left-20 w-80 h-80 rounded-full bg-emerald-600/10 blur-2xl" />

      <div className="relative max-w-6xl mx-auto px-4 md:px-8 py-20 md:py-24 text-center">
        <span className="font-mono text-[11px] font-semibold uppercase tracking-[0.22em] text-[#90C29A]">
          Your collection
        </span>

        <h2
          className="font-serif font-bold text-white leading-[1.15] mt-4 mb-4 mx-auto max-w-2xl"
          style={{ fontSize: "clamp(1.9rem, 4.4vw, 3rem)" }}
        >
          Some lines deserve more than a <em className="italic text-[#A9CBAA]">screenshot.</em>
        </h2>

        <p className="mx-auto max-w-xl text-white/65 text-[0.98rem]">
          Build a living collection of the words that shaped you — organised, searchable,
          and always within reach. Free for readers.
        </p>

        <div className="flex flex-wrap justify-center gap-3 mt-8">
          {isLoggedIn ? (
            <>
              <Link
                to="/me"
                className="group inline-flex items-center gap-2 rounded-full bg-white px-6 py-3 text-sm font-semibold text-[#1E3320] shadow-lg shadow-black/25 transition-all hover:bg-emerald-50 hover:-translate-y-0.5"
              >
                Go to your library
                <ArrowRight className="w-4 h-4 transition-transform group-hover:translate-x-0.5" />
              </Link>
              {user?.handle && (
                <Link
                  to={`/u/${user.handle}`}
                  className="inline-flex items-center gap-2 rounded-full border border-white/30 px-6 py-3 text-sm font-semibold text-white transition-all hover:border-white/60 hover:bg-white/8 hover:-translate-y-0.5"
                >
                  View your public profile
                </Link>
              )}
            </>
          ) : (
            <>
              <Link
                to="/auth/signup"
                className="group inline-flex items-center gap-2 rounded-full bg-white px-6 py-3 text-sm font-semibold text-[#1E3320] shadow-lg shadow-black/25 transition-all hover:bg-emerald-50 hover:-translate-y-0.5"
              >
                Start your collection — it&rsquo;s free
                <ArrowRight className="w-4 h-4 transition-transform group-hover:translate-x-0.5" />
              </Link>
              <Link
                to="/explore"
                className="inline-flex items-center gap-2 rounded-full border border-white/30 px-6 py-3 text-sm font-semibold text-white transition-all hover:border-white/60 hover:bg-white/8 hover:-translate-y-0.5"
              >
                Browse first
              </Link>
            </>
          )}
        </div>

        <div className="grid gap-3 sm:grid-cols-3 max-w-3xl mx-auto mt-12 text-left">
          {STEPS.map(s => (
            <div
              key={s.n}
              className="rounded-2xl border border-white/15 p-5 transition-all hover:-translate-y-1 hover:border-[#A9CBAA]/55 hover:bg-white/5"
            >
              <span className="font-mono font-semibold text-[1.05rem] text-[#90C29A]">{s.n}</span>
              <h3 className="text-white text-[0.9rem] font-semibold mt-1.5">{s.title}</h3>
              <p className="text-white/55 text-[0.78rem] mt-1 leading-relaxed">{s.body}</p>
            </div>
          ))}
        </div>

        <p className="mt-8 font-mono text-[0.66rem] tracking-wide text-white/45">
          No credit card · Bookmarks private by default · Your library stays yours
        </p>
      </div>
    </section>
  );
}
