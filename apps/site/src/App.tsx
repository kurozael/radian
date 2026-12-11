import { useEffect, useRef } from "preact/hooks";
import { brand } from "./brand.ts";
import { ArchitecturePipeline } from "./components/ArchitecturePipeline.tsx";
import { CommunityFooter } from "./components/CommunityFooter.tsx";
import { EditorWorkbench } from "./components/EditorWorkbench.tsx";
import { FeatureTabs } from "./components/FeatureTabs.tsx";
import { Hero } from "./components/Hero.tsx";
import { Navbar } from "./components/Navbar.tsx";
import { ProductionShowcase } from "./components/ProductionShowcase.tsx";

export function App() {
  const cliRef = useRef<HTMLDivElement | null>(null);

  // Sync page metadata with the central brand config so swapping ACTIVE_BRAND_ID updates <title> automatically.
  useEffect(() => {
    document.title = `${brand.name} — Open-Source TypeScript & WebGPU 3D Engine`;
  }, []);

  const handleGetStarted = () => {
    void navigator.clipboard?.writeText(brand.cliCommand).catch(() => {});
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
        <Navbar onGetStarted={handleGetStarted} />
        <main>
          <Hero cliRef={cliRef} />
          <FeatureTabs />
          <EditorWorkbench />
          <ProductionShowcase />
          <ArchitecturePipeline />
          <CommunityFooter onGetStarted={handleGetStarted} />
        </main>
      </div>
    </>
  );
}
