import { Link } from "react-router-dom";
import SiteHeader from "../components/SiteHeader";
import SiteFooter from "../components/SiteFooter";
import SEO from "../components/SEO";

export default function NotFoundPage({
  title = "Page not found",
  message = "This page doesn't exist, or it has been removed.",
}: { title?: string; message?: string }) {
  return (
    <>
      <SEO title={title} noIndex />
      <div className="min-h-screen bg-[#FBF9F6] flex flex-col">
        <SiteHeader />
        <main className="flex-1 max-w-2xl mx-auto px-4 py-24 text-center">
          <h1 className="font-serif italic font-bold text-3xl text-stone-800 mb-3">{title}</h1>
          <p className="text-stone-500 text-sm mb-6">{message}</p>
          <Link to="/explore" className="text-sm text-[#3D5A3E] hover:underline">Explore all quotes →</Link>
        </main>
        <SiteFooter />
      </div>
    </>
  );
}
