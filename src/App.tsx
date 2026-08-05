import React, { useState, useEffect } from "react";
import { BrowserRouter, Routes, Route, useLocation, useNavigate } from "react-router-dom";
import { Quote } from "./types";
import { fetchQuotesList, fetchTagsIndex } from "./hooks/useQuotesList";
import { useBookmarks } from "./hooks/useBookmarks";

import SiteHeader from "./components/SiteHeader";
import HeroSection from "./components/HeroSection";
import TopicMosaic from "./components/TopicMosaic";
import TrendingQuotes from "./components/TrendingQuotes";
import HomeCTA from "./components/HomeCTA";
import SiteFooter from "./components/SiteFooter";
import SEO from "./components/SEO";
import ShareCardModal from "./components/ShareCardModal";

import QuotePage from "./pages/QuotePage";
import TagPage from "./pages/TagPage";
import ControlPage from "./pages/ControlPage";
import ExplorePage from "./pages/ExplorePage";
import MePage from "./pages/MePage";
import UserProfilePage from "./pages/UserProfilePage";
import AuthorPage from "./pages/AuthorPage";
import LoginPage from "./pages/auth/LoginPage";
import SignupPage from "./pages/auth/SignupPage";
import ForgotPasswordPage from "./pages/auth/ForgotPasswordPage";
import VerifyEmailPage from "./pages/auth/VerifyEmailPage";
import UnsubscribePage from "./pages/UnsubscribePage";
import AboutPage from "./pages/AboutPage";
import TermsPage from "./pages/TermsPage";
import PrivacyPage from "./pages/PrivacyPage";
import { UserProvider, useUser } from "./context/UserContext";
import CookieConsent from "./components/CookieConsent";

// ── HomePage ──────────────────────────────────────────────────────────────
function HomePage() {
  const [quotes, setQuotes] = useState<Quote[]>([]);
  const [tags, setTags] = useState<{ name: string; count: number }[]>([]);
  // Real archive size for the hero — never a hardcoded figure.
  const [totalQuotes, setTotalQuotes] = useState(0);

  const { savedIds: savedQuoteIds, toggle: handleToggleBookmark } = useBookmarks();
  const [shareCardQuote, setShareCardQuote] = useState<Quote | null>(null);

  // Searching, tag filtering and the deck/grid browser now live on /explore —
  // the homepage is a landing page, so it only needs enough quotes to feed the
  // hero, the topic tiles and the most-loved list.
  useEffect(() => {
    (async () => {
      try {
        const [qRes, tagList] = await Promise.all([fetchQuotesList({ limit: 100 }), fetchTagsIndex()]);
        setQuotes(qRes.quotes || []);
        setTags(tagList);
        if (typeof qRes.total === "number") setTotalQuotes(qRes.total);
      } catch (e) {
        console.error("Failed to load data:", e);
      }
    })();
  }, []);

  const topTags = [...tags].sort((a, b) => b.count - a.count).filter((t) => t.count > 0);

  return (
    <>
    <SEO
      title="Inverted Comma — Quotes worth thinking about"
      description="Curating high-contrast quotes, counterpoints & conversations — from books, films, speeches, art and beyond. Browse, bookmark and deep dive."
      path="/"
    />
    <div className="min-h-screen bg-[#FBF9F6] flex flex-col">
      <SiteHeader />
      <HeroSection
        quotes={quotes}
        totalQuotes={totalQuotes}
        totalTopics={topTags.length}
        savedQuoteIds={savedQuoteIds}
        onToggleBookmark={handleToggleBookmark}
        onShareCard={(q) => setShareCardQuote(q)}
      />

      {/* Discovery by topic */}
      <TopicMosaic tags={tags} quotes={quotes} />

      {/* Most-loved quotes + closing CTA */}
      <TrendingQuotes quotes={quotes} />
      <HomeCTA />

      <SiteFooter />

      {/* Share card modal */}
      {shareCardQuote && (
        <ShareCardModal
          quote={shareCardQuote}
          onClose={() => setShareCardQuote(null)}
        />
      )}
    </div>
    </>
  );
}

// ── ScrollToTop — instant scroll to top on every route change ─────────────
function ScrollToTop() {
  const { pathname } = useLocation();
  useEffect(() => { window.scrollTo(0, 0); }, [pathname]);
  return null;
}

// ── Root ──────────────────────────────────────────────────────────────────
export default function App() {
  return (
    <UserProvider>
      <BrowserRouter>
        <ScrollToTop />
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/q/:slug" element={<QuotePage />} />
          <Route path="/tag/:tag" element={<TagPage />} />
          <Route path="/explore" element={<ExplorePage />} />
          <Route path="/control" element={<ControlPage />} />
          <Route path="/auth/login" element={<LoginPage />} />
          <Route path="/auth/signup" element={<SignupPage />} />
          <Route path="/auth/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/auth/verify" element={<VerifyEmailPage />} />
          <Route path="/unsubscribe" element={<UnsubscribePage />} />
          <Route path="/me" element={<MePage />} />
          <Route path="/u/:handle" element={<UserProfilePage />} />
          <Route path="/author/:slug" element={<AuthorPage />} />
          <Route path="/about"   element={<AboutPage />} />
          <Route path="/terms"   element={<TermsPage />} />
          <Route path="/privacy" element={<PrivacyPage />} />
          <Route path="*" element={<HomePage />} />
        </Routes>
        <CookieConsent />
      </BrowserRouter>
    </UserProvider>
  );
}
