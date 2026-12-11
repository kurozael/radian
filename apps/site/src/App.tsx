import { useEffect, useRef, useState } from "preact/hooks";
import { brand } from "./brand.ts";
import { ArchitecturePipeline } from "./components/ArchitecturePipeline.tsx";
import { CommunityFooter } from "./components/CommunityFooter.tsx";
import { DOC_PAGES, DocsPortal, type DocSlug } from "./components/DocsPortal.tsx";
import { EditorWorkbench } from "./components/EditorWorkbench.tsx";
import { FeatureTabs } from "./components/FeatureTabs.tsx";
import { Hero } from "./components/Hero.tsx";
import { Navbar } from "./components/Navbar.tsx";
import { ProductionShowcase } from "./components/ProductionShowcase.tsx";

function parseRoute(pathname: string): { view: "home" } | { view: "docs"; slug: DocSlug } {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (clean === "/docs" || clean.startsWith("/docs/")) {
    const seg = clean.slice("/docs".length).replace(/^\/+/, "");
    const match = DOC_PAGES.find((p) => p.slug === seg);
    return { view: "docs", slug: match ? match.slug : "quickstart" };
  }
  return { view: "home" };
}

export function App() {
  const cliRef = useRef<HTMLDivElement | null>(null);
  const [pathname, setPathname] = useState(() => window.location.pathname);
  const route = parseRoute(pathname);

  useEffect(() => {
    const onPop = () => setPathname(window.location.pathname);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    if (route.view === "docs") {
      const page = DOC_PAGES.find((p) => p.slug === route.slug);
      document.title = `${page?.title ?? "Docs"} — ${brand.name} Docs`;
    } else {
      document.title = `${brand.name} — Open-Source TypeScript & WebGPU 3D Engine`;
    }
  }, [route.view, route.view === "docs" ? route.slug : ""]);

  const navigate = (target: string) => {
    if (target.startsWith("#")) {
      if (route.view !== "home") {
        window.history.pushState({}, "", `/${target}`);
        setPathname("/");
        window.setTimeout(() => {
          document.querySelector(target)?.scrollIntoView({ behavior: "smooth" });
        }, 40);
      } else {
        document.querySelector(target)?.scrollIntoView({ behavior: "smooth" });
      }
      return;
    }

    if (window.location.pathname !== target) {
      window.history.pushState({}, "", target);
      setPathname(target);
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleGetStarted = () => {
    void navigator.clipboard?.writeText(brand.cliCommand).catch(() => {});
    if (route.view !== "home") {
      navigate("/docs");
      return;
    }
    cliRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    cliRef.current?.animate(
      [
        { borderColor: "rgba(229, 163, 64, 0.85)", boxShadow: "0 0 0 3px rgba(229, 163, 64, 0.24)" },
        { borderColor: "rgba(255, 255, 255, 0.13)", boxShadow: "inset 0 1px 3px rgba(0, 0, 0, 0.45), 0 2px 8px rgba(0, 0, 0, 0.36)" },
      ],
      { duration: 900, easing: "ease-out" },
    );
  };

  return (
    <>
      <div class="bg-grid-overlay" aria-hidden="true" />
      <div class="site-shell">
        <Navbar activeView={route.view} onNavigate={navigate} onGetStarted={handleGetStarted} />
        <main>
          {route.view === "docs" ? (
            <DocsPortal activeSlug={route.slug} onNavigate={navigate} />
          ) : (
            <>
              <Hero cliRef={cliRef} onOpenDocs={() => navigate("/docs")} />
              <FeatureTabs />
              <EditorWorkbench />
              <ProductionShowcase />
              <ArchitecturePipeline />
              <CommunityFooter onGetStarted={handleGetStarted} onOpenDocs={() => navigate("/docs")} />
            </>
          )}
        </main>
      </div>
    </>
  );
}
