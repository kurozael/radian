import { brand } from "../brand.ts";

const PILLARS = [
  {
    kicker: "RENDERING AT SCALE",
    title: "Procedural worlds & optical stealth",
    body: "Custom WGSL sky and planet cubemap baking, volumetric nebula fog, contact shadows, and Snell-refracted ship cloaking fields running smoothly across discrete and integrated GPUs.",
  },
  {
    kicker: "MULTIPLAYER MMO",
    title: "Persistent sectors over WebRTC",
    body: "Authoritative TypeScript dedicated server streaming live fleets, stations, combat projectiles, and voice over WebRTC with WASM Area-of-Interest spatial filtering.",
  },
  {
    kicker: "ADDON ARCHITECTURE",
    title: "Zero engine coupling",
    body: "VAST's 38-preset ship livery, custom finish, and battle-damage preview tool registers cleanly via EditorExtensions — leaving the core engine and editor 100% genre-agnostic.",
  },
  {
    kicker: "ONE CODEBASE",
    title: "Browser + Steam Windows & Linux",
    body: "The same TypeScript + WebGPU client ships directly to Cloudflare Pages for instant browser play and packages into a native Steam desktop release via SteamPipe.",
  },
] as const;

export function ProductionShowcase() {
  return (
    <section id="showcase" class="section">
      <div class="container">
        <div class="section-kicker">Proven in Production</div>
        <h2 class="section-title">Forged building a live open-world MMO</h2>
        <p class="section-sub">
          {brand.name} didn&apos;t start as an academic demo. Every pass, memory budget, hotload hook, and netcode
          optimization was battle-tested shipping a live multiplayer space MMO by a solo developer.
        </p>

        <div class="vast-card">
          <div class="panel-strip-head">
            <span>Production Workload · VAST MMO</span>
            <span style="color: var(--good-text);">LIVE</span>
          </div>
          <div class="vast-card-body">
            <div class="vast-top">
              <div>
                <div class="vast-badge">FLAGSHIP PRODUCTION GAME · VAST MMO</div>
                <h3>Open-world multiplayer space MMO running in browsers &amp; on Steam</h3>
                <p>
                  Built by a solo developer, <strong>VAST MMO</strong> demands floating-origin camera-relative precision
                  across vast star systems, responsive combat over WebRTC, real-time ship customization, and simultaneous
                  web + desktop deployments. Every engine primitive in {brand.name} earned its keep in live player
                  sessions.
                </p>
              </div>

              <div class="vast-metrics">
                <div class="vast-metric">
                  <div class="vast-metric-val">Web + Steam</div>
                  <div class="vast-metric-lbl">Browser, Windows &amp; Linux</div>
                </div>
                <div class="vast-metric">
                  <div class="vast-metric-val">Solo Dev</div>
                  <div class="vast-metric-lbl">Engine, MMO &amp; live ops</div>
                </div>
                <div class="vast-metric">
                  <div class="vast-metric-val">100% TS + WGSL</div>
                  <div class="vast-metric-lbl">Shared client/server code</div>
                </div>
                <div class="vast-metric">
                  <div class="vast-metric-val">Zero Bloat</div>
                  <div class="vast-metric-lbl">Game tools live in addons</div>
                </div>
              </div>
            </div>

            <div class="vast-pillars">
              {PILLARS.map((item) => (
                <article key={item.title} class="vast-pillar">
                  <div class="vast-pillar-kicker">{item.kicker}</div>
                  <h4>{item.title}</h4>
                  <p>{item.body}</p>
                </article>
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
