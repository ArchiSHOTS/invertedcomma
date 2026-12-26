/**
 * Cookie consent + gated Google Analytics loading.
 *
 * GA4 is not loaded until the visitor explicitly accepts. Declining loads
 * nothing at all, so no analytics cookies are ever set. The tag used to sit
 * unconditionally in index.html — it's injected from here instead so consent
 * can actually gate it.
 */

const CONSENT_KEY = "cookie_consent";
const GA_MEASUREMENT_ID = "G-WGPPWF1L88";

/** Fired when consent changes, so the banner can react from anywhere. */
export const CONSENT_EVENT = "ic:consent-changed";
/** Fired by the footer's "Cookie settings" link to re-open the banner. */
export const OPEN_CONSENT_EVENT = "ic:open-cookie-settings";

export type ConsentState = "accepted" | "declined" | null;

export function getConsent(): ConsentState {
  try {
    const v = localStorage.getItem(CONSENT_KEY);
    return v === "accepted" || v === "declined" ? v : null;
  } catch {
    return null; // private mode / storage blocked — treat as undecided, load nothing
  }
}

export function setConsent(value: "accepted" | "declined"): void {
  try { localStorage.setItem(CONSENT_KEY, value); } catch { /* non-fatal */ }
  if (value === "accepted") loadAnalytics();
  else disableAnalytics();
  window.dispatchEvent(new CustomEvent(CONSENT_EVENT, { detail: value }));
}

// Analytics stays off anywhere that isn't the live site, so local dev and
// preview deploys never pollute the property.
export function isTrackableHost(): boolean {
  const h = window.location.hostname;
  return h === "invertedcomma.com" || h === "www.invertedcomma.com";
}

let scriptInjected = false;

export function loadAnalytics(): void {
  if (scriptInjected || !isTrackableHost()) return;
  scriptInjected = true;

  (window as any).dataLayer = (window as any).dataLayer || [];
  // gtag.js only processes the native `arguments` object — pushing a plain
  // array (e.g. from ...args) is silently ignored, so no hits were ever sent.
  // eslint-disable-next-line prefer-rest-params
  function gtag(..._args: any[]) { (window as any).dataLayer.push(arguments); }
  (window as any).gtag = gtag;

  const s = document.createElement("script");
  s.async = true;
  s.src = `https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`;
  document.head.appendChild(s);

  gtag("js", new Date());
  gtag("config", GA_MEASUREMENT_ID);
}

/**
 * Stop further tracking. The script can't be unloaded once injected, so this
 * sets GA's documented kill switch and clears the cookies it already wrote —
 * hits already sent can't be recalled, but nothing further is collected.
 */
export function disableAnalytics(): void {
  (window as any)[`ga-disable-${GA_MEASUREMENT_ID}`] = true;
  clearAnalyticsCookies();
}

function clearAnalyticsCookies(): void {
  const host = window.location.hostname;
  // Cookies were set on the registrable domain, so expire them there too.
  const domains = [host, `.${host}`, `.${host.split(".").slice(-2).join(".")}`];
  for (const cookie of document.cookie.split(";")) {
    const name = cookie.split("=")[0]?.trim();
    if (!name || !(name.startsWith("_ga") || name.startsWith("_gid"))) continue;
    for (const d of domains) {
      document.cookie = `${name}=; Path=/; Domain=${d}; Expires=Thu, 01 Jan 1970 00:00:01 GMT`;
    }
    document.cookie = `${name}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:01 GMT`;
  }
}

/** Call once on app mount — restores a previously accepted decision. */
export function initAnalytics(): void {
  if (getConsent() === "accepted") loadAnalytics();
}
