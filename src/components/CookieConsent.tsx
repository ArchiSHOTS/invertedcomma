import { useState, useEffect } from "react";
import { Link } from "react-router-dom";
import { Cookie, X } from "lucide-react";
import { getConsent, setConsent, initAnalytics, OPEN_CONSENT_EVENT } from "../lib/consent";

const BRAND = "#3D5A3E";

/**
 * Accept/decline cookie banner gating GA4. Deliberately not a full CMP —
 * there's exactly one non-essential cookie category here (analytics), so a
 * two-button choice is proportionate.
 *
 * Accept and Decline are given equal visual weight: no pre-selection, no
 * "Decline" hidden behind a second screen.
 */
export default function CookieConsent() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    // Restore a prior "accepted" decision before deciding whether to prompt.
    initAnalytics();
    if (getConsent() === null) setVisible(true);

    const reopen = () => setVisible(true);
    window.addEventListener(OPEN_CONSENT_EVENT, reopen);
    return () => window.removeEventListener(OPEN_CONSENT_EVENT, reopen);
  }, []);

  if (!visible) return null;

  const choose = (value: "accepted" | "declined") => {
    setConsent(value);
    setVisible(false);
  };

  const current = getConsent();

  return (
    // z-40 keeps this under modals/drawers (z-50+) while staying above page
    // content. Bottom-anchored and non-modal, so the rest of the page stays
    // fully usable while the choice is pending.
    <div
      role="region"
      aria-label="Cookie consent"
      className="fixed bottom-0 inset-x-0 z-40 p-3 sm:p-4 pointer-events-none"
    >
      <div className="pointer-events-auto max-w-3xl mx-auto bg-white border border-stone-200 rounded-2xl shadow-xl p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <div
            className="w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0 mt-0.5"
            style={{ background: `${BRAND}14` }}
          >
            <Cookie className="w-4 h-4" style={{ color: BRAND }} />
          </div>

          <div className="flex-1 min-w-0">
            <p className="text-sm text-stone-700 leading-relaxed">
              We use Google Analytics cookies to understand site traffic. They are only set if you accept.
            </p>
            <p className="text-[11px] text-stone-400 mt-1">
              See our <Link to="/privacy" className="underline hover:text-stone-600 transition-colors">privacy policy</Link>.
              You can change this any time from the footer.
            </p>

            <div className="flex flex-wrap items-center gap-2 mt-3.5">
              <button
                onClick={() => choose("accepted")}
                className="h-9 px-5 rounded-full text-xs font-bold text-white transition-opacity hover:opacity-90"
                style={{ background: BRAND }}
              >
                Accept
              </button>
              <button
                onClick={() => choose("declined")}
                className="h-9 px-5 rounded-full text-xs font-bold text-stone-600 border border-stone-300 hover:bg-stone-50 transition-colors"
              >
                Decline
              </button>
              {current && (
                <span className="text-[11px] text-stone-400 ml-1">
                  Currently: {current === "accepted" ? "accepted" : "declined"}
                </span>
              )}
            </div>
          </div>

          {/* Only offered once a decision exists — dismissing an undecided
              banner would otherwise imply consent, which it must not. */}
          {current && (
            <button
              onClick={() => setVisible(false)}
              aria-label="Close"
              className="w-7 h-7 rounded-full flex items-center justify-center text-stone-300 hover:text-stone-600 hover:bg-stone-100 transition-colors flex-shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
