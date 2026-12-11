import { useState } from "preact/hooks";
import { brand } from "../brand.ts";
import { CheckIcon, CopyIcon } from "./Icons.tsx";

type TabId = "renderer" | "editor" | "netcode" | "deploy";

interface FeatureTabSpec {
  id: TabId;
  index: string;
  label: string;
  title: string;
  description: string;
  bullets: { lead: string; text: string }[];
  tags: string[];
  file: string;
  lang: string;
  code: string;
}

function buildTabs(): FeatureTabSpec[] {
  return [
    {
      id: "renderer",
      index: "01",
      label: "WebGPU Renderer",
      title: "Forward+ HDR optics built directly on WebGPU",
      description:
        "No WebGL compatibility tax. Written straight to WebGPU render and compute pipelines with reverse-Z depth precision, adaptive GPU profiling, and hot-reloadable WGSL.",
      bullets: [
        {
          lead: "Clustered Compute Lighting:",
          text: "Bins up to 512 dynamic point & spot lights across a 16×9×24 logarithmic-Z frustum grid (3,456 clusters) with importance sorting.",
        },
        {
          lead: "ShadowCache & Cascades:",
          text: "Cascaded directional shadows paired with starvation-proof, time-sliced spot & point local shadow caches and texel-size caster culling.",
        },
        {
          lead: "Screen-Space & Volumetric Optics:",
          text: "MRT normals/roughness G-buffer, GGX-mipped SSR, contact shadows, 240×160×64 volumetric froxel fog, and live HDR SceneColor refraction.",
        },
        {
          lead: "Hot-Reloadable WGSL & Combos:",
          text: "Procedural cubemap sky & planet baking, AgX/ACES post-processing + bloom, GPU pass timing, MSAA, and per-object triggerAttributes combos.",
        },
      ],
      tags: ["rgba16float", "Reverse-Z depth32float", "WGSL Compute", "AgX / ACES", "triggerAttributes"],
      file: "src/shaders/optical-stealth.ts",
      lang: "TS + WGSL",
      code: `import { ShaderRegistry } from "${brand.enginePkg}/client";

ShaderRegistry.register({
  name: "shaders/hull_refractive.shader",
  mrtFragment: true,
  params: [
    { name: "g_flRefractStrength", default: 0.045 },
    { name: "g_flFresnelRim", default: 1.6 },
  ],
  attributes: [
    { name: "CloakFactor", size: 1, default: 0 },
  ],
  // Activate screen-space HDR refraction per object without cloning materials
  combos: [
    {
      feature: "F_OPTICAL_CLOAK",
      triggerAttributes: [{ name: "CloakFactor", gt: 0.001 }],
      apply: { translucent: true, needsSceneColor: true, castShadows: false },
    },
  ],
  source: /* wgsl */ \`
    @fragment fn fs(in: VertexOut) -> @location(0) vec4f {
      let cloak = attr_CloakFactor(in.inst);
      if (S_OPTICAL_CLOAK && cloak > 0.001) {
        let off = in.viewNormal.xy * material.g_flRefractStrength.x * cloak;
        let bg = SceneColor_Sample(in.screenUv + off).rgb;
        let rim = pow(1.0 - in.ndotv, 3.0) * cloak;
        return vec4f(bg + vec3f(0.90, 0.64, 0.25) * rim, 1.0);
      }
      return ShadingModelStandard_Shade(in);
    }
  \`,
});`,
    },
    {
      id: "editor",
      index: "02",
      label: "Browser Editor & Addons",
      title: "Zero-install WebGPU editor with pluggable game tools",
      description:
        "Open any project in the browser with real game types loaded and hot-reloading in place. Build game-specific tooling through a strictly decoupled EditorExtensions API.",
      bullets: [
        {
          lead: "Live Playmode, Eject & Step:",
          text: "Press F5 to play directly in the viewport, F8 to eject to the free editor camera mid-session, or step single simulation frames.",
        },
        {
          lead: "Declarative Inspector & Actions:",
          text: "Decorate TypeScript components with @register, @property, and @button — zero glue code to expose ranges, HDR color pickers, or live triggers.",
        },
        {
          lead: "3D Gizmos & PiP Camera Preview:",
          text: "Translate/rotate/scale gizmos, 2D component badges, live camera picture-in-picture preview, Hierarchy, Asset Browser, and Console.",
        },
        {
          lead: "Zero-Coupling Editor Addons:",
          text: "Register custom viewport HUD chips, popovers, per-frame edit hooks, and native HDR color pickers via EditorExtensions.registerViewportTool().",
        },
      ],
      tags: ["@register", "@property", "@button", "EditorExtensions", "Hotload + F8 Eject"],
      file: "src/editor/shield-preview-addon.ts",
      lang: "TypeScript",
      code: `import { Component, EditorExtensions, ModelRenderer, button, property, register } from "${brand.enginePkg}";

@register("Demo.ShieldGenerator")
export class ShieldGenerator extends Component {
  static override executeInEditor = true;

  @property({ range: { min: 0, max: 1, step: 0.01 }, group: "Optics" })
  cloakFactor = 0.0;

  @property({ group: "Optics" })
  rimIntensity = 1.4;

  @button("Pulse Shield Impact")
  pulseImpact(): void {
    this.gameObject.getComponent(ModelRenderer)?.sceneObject?.attributes.set("ShieldHit", 1);
  }
}

EditorExtensions.registerViewportTool({
  id: "demo.material-preview",
  label: "Surface FX",
  icon: "auto_awesome",
  isAvailable: (ctx) => !ctx.isPlaySession,
  mount(host, ctx, controls) {
    controls.setChip({ active: true, label: "Surface FX · Live" });
    host.innerHTML = "<p>Non-destructive preview · never marks scene dirty</p>";
    return () => controls.setChip({ active: false });
  },
  onFrame(frame) {
    // Runs every edit-mode RAF frame right before renderer.render()
  },
});`,
    },
    {
      id: "netcode",
      index: "03",
      label: "Multiplayer Netcode",
      title: "Authoritative WebRTC & WASM-accelerated spatial streaming",
      description:
        "Built for live, persistent multiplayer worlds — not bolted on afterward. Share one TypeScript entity model between browser clients and deterministic Node servers.",
      bullets: [
        {
          lead: "WebRTC & WebSocket Transports:",
          text: "Unreliable + reliable WebRTC data channels with automatic fallback, binary ByteReader/ByteWriter codecs, and loopback test harnesses.",
        },
        {
          lead: "Dirty-Bitmask @replicated State:",
          text: "Split properties cleanly across per-tick delta streams, change-only reliable messages, and ownerOnly private channels with 7-byte compressed rotations.",
        },
        {
          lead: "Rate-Limited @Rpc Decorators:",
          text: "Host-authoritative by default (@Rpc.host & @Rpc.broadcast) with stable hashed method IDs and per-connection RateLimits budgets.",
        },
        {
          lead: "WASM Area of Interest (AOI):",
          text: "Spatial grid kernel compiles to WebAssembly to stream only nearby entities per observer at scale, plus built-in voice relay support.",
        },
      ],
      tags: ["WebRTC DataChannels", "@replicated", "@Rpc.host", "WASM AOI", "7-Byte Rotations"],
      file: "src/entities/starfighter-entity.ts",
      lang: "TypeScript",
      code: `import { Rotation, Vector3, register } from "${brand.enginePkg}";
import { Rpc } from "${brand.netPkg}";
import { Entity, replicated } from "${brand.entitiesPkg}";

@register("Game.StarfighterEntity")
export class StarfighterEntity extends Entity {
  @replicated({ type: "vec3" })
  accessor position = Vector3.zero;

  @replicated({ type: "rotation" }) // 7-byte compressed quaternion on the wire
  accessor rotation = Rotation.identity;

  @replicated({ type: "f32" })
  accessor hullIntegrity = 1.0;

  @replicated({ reliable: true })
  accessor callsign = "Vanguard-01";

  @replicated({ ownerOnly: true, reliable: true })
  accessor privateNavTarget = "";

  @Rpc.host({ budget: "combat.fire" })
  static firePrimaryWeapon(targetEntityId: number): void {
    // Validated on the authoritative server under per-peer RateLimits
  }

  @Rpc.broadcast({ unreliable: true })
  static spawnImpactFlash(worldPos: Vector3): void {
    // Host-originated broadcast streamed to AOI observers
  }
}`,
    },
    {
      id: "deploy",
      index: "04",
      label: "Multi-Platform Publishing",
      title: "One codebase. One-click deploy to Web, Steam & Linux.",
      description:
        "Publish directly from the browser editor or CI without stitching together custom shell scripts. Stage assets with BLAKE3 hashing, ship desktop builds, and roll servers safely.",
      bullets: [
        {
          lead: "Web (Cloudflare Pages & Workers):",
          text: "Content-addressed asset staging with BLAKE3 hashing, strict generated CSP headers, preview checks, and atomic live promotion.",
        },
        {
          lead: "Desktop (Windows, Linux, macOS & Steam):",
          text: "Electron WebGPU shell with native fullscreen & GPU flags, R2 direct installers, SteamPipe depot uploads + branch checks, and MS Store MSIX.",
        },
        {
          lead: "Dedicated Server Rollouts:",
          text: "Pinned Node.js Linux systemd deployments over SSH with pinned host keys, zero-leak secret store, and live health polling.",
        },
        {
          lead: "Dry-Run Plans & Structured Logs:",
          text: "Inspect every asset delta, DNS record, and branch change in dry-run mode before touching production.",
        },
      ],
      tags: ["Cloudflare Pages", "Steamworks SteamPipe", "Electron WebGPU", "MS Store MSIX", "Linux SSH"],
      file: "deploy.workflow.ts",
      lang: "CLI + Config",
      code: `# 1. Open the browser-native 3D editor with live code & WGSL hotload
$ npm run dev:editor -- --project games/my-world

# 2. Preview a dry-run deployment plan before shipping
$ npm run deploy -- --dry-run

# 3. Publish targets individually or execute a full coordinated rollout:
$ npm run deploy -- --target cloudflare   # Pages + Workers + BLAKE3 asset cache
$ npm run deploy -- --target desktop      # Windows / Linux / macOS WebGPU builds -> R2
$ npm run deploy -- --target steam        # SteamPipe depot upload + verified branch promotion
$ npm run deploy -- --target msstore      # Signed MSIX package pipeline
$ npm run deploy                          # Coordinated server + web + Steam rollout

# Built-in health verification:
# [deploy] staging 412 assets (BLAKE3 delta: 9 changed, 1.4 MB uploaded)
# [deploy] dedicated server healthy on :7777 (tick 30 Hz, WebRTC ICE ready)
# [deploy] Cloudflare live · Steam branch 'public' verified`,
    },
  ];
}

/** Lightweight, deterministic tokenizer for crisp developer-grade syntax coloring. */
function highlightCode(source: string) {
  const tokenRe =
    /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|@[A-Za-z_][\w.]*|\b(?:import|export|from|class|extends|static|override|accessor|const|let|return|if|void|true|false|number|string|boolean|fn|vec3f|vec4f|f32)\b|\b\d+(?:\.\d+)?\b)/g;

  const nodes: (string | ReturnType<typeof span>)[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  function span(cls: string, text: string, key: number) {
    return (
      <span key={key} class={cls}>
        {text}
      </span>
    );
  }

  let k = 0;
  while ((match = tokenRe.exec(source)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(source.slice(lastIndex, match.index));
    }
    const tok = match[0];
    let cls = "";
    if (tok.startsWith("//") || tok.startsWith("/*") || tok.startsWith("#")) cls = "tok-com";
    else if (tok.startsWith('"') || tok.startsWith("`")) cls = "tok-str";
    else if (tok.startsWith("@")) cls = "tok-dec";
    else if (/^\d/.test(tok)) cls = "tok-num";
    else if (/^(vec3f|vec4f|f32|number|string|boolean|void)$/.test(tok)) cls = "tok-type";
    else cls = "tok-kw";

    nodes.push(span(cls, tok, k++));
    lastIndex = match.index + tok.length;
  }
  if (lastIndex < source.length) {
    nodes.push(source.slice(lastIndex));
  }
  return nodes;
}

export function FeatureTabs() {
  const tabs = buildTabs();
  const [activeId, setActiveId] = useState<TabId>("renderer");
  const [copiedId, setCopiedId] = useState<TabId | null>(null);

  const active = tabs.find((t) => t.id === activeId) ?? tabs[0];

  const copySnippet = () => {
    void navigator.clipboard?.writeText(active.code).catch(() => {});
    setCopiedId(active.id);
    window.setTimeout(() => setCopiedId(null), 1600);
  };

  return (
    <section id="features" class="section">
      <div class="container">
        <div class="section-kicker">Core Capabilities</div>
        <h2 class="section-title">Everything required to build &amp; ship real 3D worlds</h2>
        <p class="section-sub">
          Every feature below exists in the repository today — engineered for high-frame-rate WebGPU graphics, rapid
          iteration in the browser, and production multiplayer scale.
        </p>

        <div class="tabs-bar" role="tablist" aria-label="Engine subsystems">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={tab.id === active.id}
              class={`tab-btn${tab.id === active.id ? " active" : ""}`}
              onClick={() => setActiveId(tab.id)}
            >
              <span class="tab-idx">{tab.index}</span>
              <span>{tab.label}</span>
            </button>
          ))}
        </div>

        <div class="feature-panel" role="tabpanel">
          <div class="feature-info-card">
            <div class="panel-strip-head">
              <span>{active.index} · {active.label}</span>
              <span style="color: var(--accent-soft);">READY</span>
            </div>
            <div class="feature-info-body">
              <div>
                <h3>{active.title}</h3>
                <p class="feature-desc">{active.description}</p>
                <ul class="feature-bullets">
                  {active.bullets.map((b) => (
                    <li key={b.lead}>
                      <span class="bullet-mark">›</span>
                      <span>
                        <strong>{b.lead}</strong> {b.text}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>

              <div class="feature-tags">
                {active.tags.map((tag) => (
                  <span key={tag} class="tech-tag">
                    {tag}
                  </span>
                ))}
              </div>
            </div>
          </div>

          <div class="code-window">
            <div class="code-header">
              <div class="code-file">
                <span class="code-lang">{active.lang}</span>
                <span>{active.file}</span>
              </div>
              <button
                type="button"
                class={`cli-copy${copiedId === active.id ? " copied" : ""}`}
                onClick={copySnippet}
              >
                {copiedId === active.id ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                <span>{copiedId === active.id ? "Copied" : "Copy"}</span>
              </button>
            </div>
            <pre class="code-body">
              <code>{highlightCode(active.code)}</code>
            </pre>
          </div>
        </div>
      </div>
    </section>
  );
}
