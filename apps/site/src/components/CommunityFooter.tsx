import { brand } from "../brand.ts";
import { ArrowRightIcon, BrandMark, GitHubIcon } from "./Icons.tsx";

const ROADMAP = [
  {
    status: "live" as const,
    badge: "SHIPPED TODAY",
    title: "WebGPU Forward+ & Decoupled Editor",
    body: "Clustered compute lighting, ShadowCache, froxel fog, GGX SSR, HDR refraction, zero-install browser editor, and the EditorExtensions viewport addon API.",
  },
  {
    status: "live" as const,
    badge: "SHIPPED TODAY",
    title: "Standalone npm Packages & Starter Templates",
    body: `Publishing ${brand.enginePkg}, ${brand.netPkg}, ${brand.editorPkg}, and @radianengine/build with zero-config Vite templates (${brand.cliCommand}) and interactive docs.`,
  },
  {
    status: "planned" as const,
    badge: "ON THE HORIZON",
    title: "Addon Registry & GPU Compute Physics",
    body: "Community viewport tool packages, visual shader graph export to clean WGSL, and GPU-driven instanced foliage & compute particle pipelines.",
  },
] as const;

export function CommunityFooter({ onGetStarted, onOpenDocs }: { onGetStarted: () => void; onOpenDocs: () => void }) {
  return (
    <>
      <section id="docs" class="section">
        <div class="container">
          <div class="section-kicker">Open Source &amp; Roadmap</div>
          <h2 class="section-title">MIT licensed. Built in the open.</h2>
          <p class="section-sub">
            No runtime royalties, no proprietary lock-in, and no opaque C++ black boxes. Read every shader, step into
            any renderer pass in browser DevTools, and ship on your own terms.
          </p>

          <div class="roadmap-grid">
            {ROADMAP.map((item) => (
              <article key={item.title} class="roadmap-card">
                <span class={`roadmap-status ${item.status}`}>{item.badge}</span>
                <h4>{item.title}</h4>
                <p>{item.body}</p>
              </article>
            ))}
          </div>

          <div class="cta-banner">
            <div>
              <h3>Ready to build on native WebGPU?</h3>
              <p>
                Scaffold a project with <code>{brand.cliCommand}</code> or inspect the source on GitHub.
              </p>
            </div>
            <div style="display: flex; flex-wrap: wrap; gap: 10px;">
              <button type="button" class="btn btn-primary" onClick={onGetStarted}>
                Copy CLI Command <ArrowRightIcon />
              </button>
              <a
                class="btn"
                href="/docs"
                onClick={(e) => {
                  e.preventDefault();
                  onOpenDocs();
                }}
              >
                Read Interactive Docs
              </a>
              <a class="btn" href={brand.githubUrl} target="_blank" rel="noreferrer">
                <GitHubIcon size={15} /> View {brand.githubRepo}
              </a>
            </div>
          </div>
        </div>
      </section>

      <footer class="footer">
        <div class="container footer-inner">
          <div class="footer-meta">
            <div class="brand-link" style="font-size: 16px;">
              <BrandMark size={22} />
              <span>{brand.name}</span>
            </div>
            <span>
              {brand.tagline} · Released under the {brand.license} License.
            </span>
          </div>

          <div class="footer-links">
            <a href="#features">Features</a>
            <a href="#editor">Editor</a>
            <a href="#architecture">Architecture</a>
            <a href="#showcase">VAST MMO</a>
            <a href={brand.githubUrl} target="_blank" rel="noreferrer">
              GitHub
            </a>
          </div>
        </div>
      </footer>
    </>
  );
}
