import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { brand } from "../brand.ts";
import { ArrowRightIcon, CheckIcon, CopyIcon, PlayIcon } from "./Icons.tsx";

export type DocSlug = "quickstart" | "scene-graph" | "rendering" | "networking" | "editor" | "packages";

interface CodeBlockSpec {
  filename?: string;
  lang: string;
  code: string;
}

interface DocSection {
  heading: string;
  body: string[];
  code?: CodeBlockSpec;
  callout?: { tone: "info" | "accent" | "good"; title: string; text: string };
}

interface DocPage {
  slug: DocSlug;
  group: string;
  title: string;
  kicker: string;
  summary: string;
  sections: DocSection[];
  interactive?: "cli-builder" | "component-playground";
}

export const DOC_PAGES: DocPage[] = [
  {
    slug: "quickstart",
    group: "Getting Started",
    title: "Quick Start",
    kicker: "01 · Getting Started",
    summary:
      "Scaffold a standalone TypeScript & WebGPU 3D project in seconds with zero-config Vite, hot-reloading components, and a local 3D editor.",
    interactive: "cli-builder",
    sections: [
      {
        heading: "1. Zero-Config Vite Setup",
        body: [
          "Every project created with create-radian ships a minimal vite.config.ts powered by @radianengine/build. The radian() plugin auto-discovers your *.project.json, lowers TC39 decorators (@register, @property, @Rpc), compiles engine UI stylesheets, and serves /assets/.",
        ],
        code: {
          filename: "vite.config.ts",
          lang: "ts",
          code: `import { defineConfig } from "vite";
import { radian } from "@radianengine/build";

export default defineConfig({
  plugins: [radian()],
});`,
        },
      },
      {
        heading: "2. Run the Game or Open the Editor",
        body: [
          "Develop your game directly in the browser with Vite HMR, or launch the local Radian 3D Editor against your project folder. You can also open your project folder straight from disk in the hosted editor at radianengine.com/editor/ with zero installation.",
        ],
        code: {
          filename: "terminal",
          lang: "bash",
          code: `npm install
npm run dev      # WebGPU dev server with live TypeScript hotload
npm run editor   # Local Radian 3D Editor on http://127.0.0.1:5180
npm run build    # Production bundle in dist/`,
        },
        callout: {
          tone: "good",
          title: "No Monorepo Required",
          text: "Your project is a completely standalone npm package. Scenes, prefabs, assets, and ProjectSettings live right inside your repository and work identically in both the CLI editor and radianengine.com/editor/.",
        },
      },
    ],
  },
  {
    slug: "scene-graph",
    group: "Core Engine",
    title: "Scene Graph & Components",
    kicker: "02 · Core Engine",
    summary:
      "Author modular gameplay logic with GameObject hierarchies, typed Components, and TC39 @register / @property decorators that automatically appear in the Editor Inspector.",
    interactive: "component-playground",
    sections: [
      {
        heading: "Registering Custom Components",
        body: [
          "Decorate any Component subclass with @register and mark editable fields with @property. Radian automatically serializes those fields into .scene and .prefab JSON files and renders native inspector controls in the editor.",
        ],
        code: {
          filename: "code/src/index.ts",
          lang: "ts",
          code: `import { Component, Rotation, Time, property, register } from "@radianengine/engine";

@register("Game.BeaconSpinner", {
  title: "Beacon Spinner",
  category: "Gameplay",
  icon: "autorenew",
})
export class BeaconSpinner extends Component {
  @property({ title: "Degrees / Sec" })
  speed = 35;

  @property({ title: "Bob Amplitude" })
  bobHeight = 12;

  protected override onUpdate(): void {
    this.localRotation = this.localRotation.mul(
      Rotation.fromYaw(this.speed * Time.delta),
    );
  }
}`,
        },
      },
      {
        heading: "Component Lifecycle",
        body: [
          "Radian drives every active scene at a deterministic tick rate. Override onAwake() for one-time setup, onStart() once all sibling components exist, onUpdate() each frame, onFixedUpdate() for physics ticks, and onDestroy() for cleanup.",
        ],
        callout: {
          tone: "info",
          title: "Live Hotload Without Reloading",
          text: "When you save a component file while the editor is open, @radianengine/build swaps the class in place via Hotload.apply() while preserving live GameObject transforms and field values.",
        },
      },
    ],
  },
  {
    slug: "rendering",
    group: "Core Engine",
    title: "WebGPU Rendering & HDR",
    kicker: "03 · Graphics",
    summary:
      "Forward+ clustered lighting, Reverse-Z depth, ACES HDR tonemapping, bloom, and procedural or glTF PBR meshes running directly on WebGPU.",
    sections: [
      {
        heading: "Booting a WebGPU Scene",
        body: [
          "Import browser rendering classes from @radianengine/engine/client. Attach a CameraComponent, Tonemapping, Bloom, and lights to GameObjects in your Scene and drive renderer.render(scene) in your animation loop.",
        ],
        code: {
          filename: "src/main.ts",
          lang: "ts",
          code: `import {
  AmbientLight, Angles, Bloom, CameraComponent, Color,
  DirectionalLight, GameObject, ModelRenderer, ProceduralModels,
  Renderer, Rotation, Scene, Tonemapping, TonemappingMode, Vector3,
} from "@radianengine/engine/client";

const renderer = await Renderer.create(canvas);
const scene = new Scene();

const camGo = new GameObject(true, "Main Camera", scene);
camGo.worldPosition = new Vector3(-280, -210, 140);
camGo.worldRotation = Rotation.lookAt(Vector3.zero.sub(camGo.worldPosition), Vector3.up);
camGo.addComponent(CameraComponent).fieldOfView = 58;
camGo.addComponent(Tonemapping).mode = TonemappingMode.ACES;
camGo.addComponent(Bloom).strength = 0.35;

const sun = new GameObject(true, "Sun", scene);
sun.worldRotation = Rotation.from(new Angles(42, 130, 0));
sun.addComponent(DirectionalLight).lightColor = new Color(2.4, 2.1, 1.75, 1);

const mesh = new GameObject(true, "Hero Cube", scene);
const mr = mesh.addComponent(ModelRenderer);
mr.model = ProceduralModels.cube;
mr.tint = new Color(0.9, 0.64, 0.25, 1);`,
        },
      },
      {
        heading: "Custom WGSL Shaders",
        body: [
          "Register custom material shaders with ShaderRegistry to tap directly into Radian's frame uniforms, clustered lighting buffers, and scene-color refraction pass without forking the renderer.",
        ],
        callout: {
          tone: "accent",
          title: "Coordinate Convention",
          text: "Radian uses a right-handed Z-up world (+X forward, +Y left, +Z up) with Reverse-Z floating-point depth for artifact-free kilometer-scale draw distances.",
        },
      },
    ],
  },
  {
    slug: "networking",
    group: "Multiplayer",
    title: "Authoritative Netcode & RPCs",
    kicker: "04 · Multiplayer",
    summary:
      "Share TypeScript gameplay modules between browser clients and an authoritative Node dedicated server over WebRTC data channels.",
    sections: [
      {
        heading: "Typed Host & Broadcast RPCs",
        body: [
          "Declare authoritative @Rpc.host() and @Rpc.broadcast() methods directly on shared classes. Host-only broadcasts are enforced by default, and every RPC can specify a RateLimits budget.",
        ],
        code: {
          filename: "code/src/shared/net-actions.ts",
          lang: "ts",
          code: `import { Log, register } from "@radianengine/engine";
import { Rpc } from "@radianengine/net";

@register("Game.NetActions")
export class NetActions {
  @Rpc.host({ budget: "chat" })
  static sendPing(message: string): void {
    const caller = Rpc.caller?.displayName ?? "Pilot";
    Log.info(\`[Server] \${caller}: \${message}\`);
    NetActions.announce(\`\${caller} says: \${message}\`);
  }

  @Rpc.broadcast()
  static announce(text: string): void {
    Log.info(\`[Broadcast] \${text}\`);
  }
}`,
        },
      },
      {
        heading: "Hosting & Connecting over WebRTC",
        body: [
          "Start a Node dedicated server with @radianengine/net/server and connect browser clients with @radianengine/net. Use the --template multiplayer option in create-radian to scaffold this automatically.",
        ],
        code: {
          filename: "code/src/server/index.ts",
          lang: "ts",
          code: `import { Scene } from "@radianengine/engine";
import { NetworkHost, WebRtcServerTransport } from "@radianengine/net/server";
import "../index.ts";

const scene = new Scene();
const host = await NetworkHost.start(
  new WebRtcServerTransport({ port: 7777, allowedOrigins: "*" }),
);

setInterval(() => {
  host.poll();
  scene.tick(1 / 30);
}, 1000 / 30);`,
        },
      },
    ],
  },
  {
    slug: "editor",
    group: "Tooling",
    title: "Browser Editor & Addons",
    kicker: "05 · Editor",
    summary:
      "Author scenes directly on your local disk in the browser, run npx radian-editor locally with live code hotload, and extend the viewport with game-specific addons.",
    sections: [
      {
        heading: "Local-Disk Editing in the Browser",
        body: [
          "Visit radianengine.com/editor/ in Chrome or Edge to open any local Radian project folder directly via the File System Access API — or click New Project to scaffold one straight onto your drive. Scenes, prefabs, assets, and ProjectSettings save directly to disk while per-user secrets stay safely in browser IndexedDB.",
        ],
        callout: {
          tone: "good",
          title: "Full Hotload with Local CLI",
          text: "When you want your game's custom TypeScript components hotloading live inside the viewport, run npm run editor (npx radian-editor) inside your project folder.",
        },
      },
      {
        heading: "Game-Specific Editor Addons",
        body: [
          "Keep the core editor generic by registering game-specific tools (material swatch previewers, custom overlays, paint testers) from your project's client code using EditorExtensions.",
        ],
        code: {
          filename: "code/src/client/preview-addon.ts",
          lang: "ts",
          code: `import { EditorExtensions } from "@radianengine/engine/client";

EditorExtensions.registerViewportTool({
  id: "game.surface-preview",
  label: "Surface Preview",
  icon: "palette",
  render: ({ selection }) => {
    // Render custom controls without modifying @radianengine/editor
  },
});`,
        },
      },
    ],
  },
  {
    slug: "packages",
    group: "Reference",
    title: "npm Packages & Exports",
    kicker: "06 · Reference",
    summary:
      "Every Radian subsystem is published under the @radianengine npm scope as clean ESM with full TypeScript declarations and MIT licensing.",
    sections: [
      {
        heading: "Package Matrix",
        body: [
          "Install only the layers your game needs. All packages ship pre-compiled ES2022 modules with lowered decorators and .d.ts type declarations.",
        ],
        code: {
          filename: "packages",
          lang: "text",
          code: `create-radian          → Zero-dependency project scaffolder (npx create-radian@latest)
@radianengine/engine   → Core scene graph, math, physics, WebGPU renderer & UI
                         Exports: "." | "./client" | "./node" | "./jsx-runtime"
@radianengine/net      → Authoritative RPCs, snapshot replication, WASM AOI & WebRTC
                         Exports: "." | "./server"
@radianengine/build    → Zero-config Vite plugin (radian()), decorator lowering & assets
                         Exports: "." | "./register"
@radianengine/editor   → Standalone browser-native WebGPU 3D editor CLI (radian-editor)`,
        },
      },
      {
        heading: "Manual Installation",
        body: [
          "Adding Radian to an existing Vite + TypeScript workspace takes two commands:",
        ],
        code: {
          filename: "terminal",
          lang: "bash",
          code: `npm install @radianengine/engine @radianengine/net
npm install -D @radianengine/build @radianengine/editor vite typescript`,
        },
      },
    ],
  },
];

function CodeBlock({ spec }: { spec: CodeBlockSpec }) {
  const [copied, setCopied] = useState(false);

  const onCopy = () => {
    void navigator.clipboard?.writeText(spec.code).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div class="docs-code-block">
      <div class="docs-code-head">
        <span class="docs-code-file">{spec.filename ?? spec.lang}</span>
        <button type="button" class={`docs-copy-btn${copied ? " copied" : ""}`} onClick={onCopy}>
          {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre class="docs-pre">
        <code>{spec.code}</code>
      </pre>
    </div>
  );
}

/** Interactive CLI command builder on Quick Start page. */
function CliBuilderWidget() {
  const [name, setName] = useState("my-game");
  const [template, setTemplate] = useState<"basic" | "multiplayer">("basic");
  const [copied, setCopied] = useState(false);

  const cleanName = name.trim().replace(/\s+/g, "-").toLowerCase() || "my-game";
  const command =
    template === "basic"
      ? `npx create-radian@latest ${cleanName}`
      : `npx create-radian@latest ${cleanName} --template multiplayer`;

  const handleCopy = () => {
    void navigator.clipboard?.writeText(command).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div class="docs-widget">
      <div class="docs-widget-head">
        <span class="docs-widget-title">Interactive Project Scaffolder</span>
        <span class="docs-widget-badge">CLI</span>
      </div>
      <div class="docs-widget-controls">
        <label class="docs-field">
          <span>Project Name</span>
          <input
            type="text"
            value={name}
            onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)}
            placeholder="my-game"
          />
        </label>
        <div class="docs-field">
          <span>Template</span>
          <div class="docs-segmented">
            <button
              type="button"
              class={template === "basic" ? "active" : ""}
              onClick={() => setTemplate("basic")}
            >
              Basic 3D
            </button>
            <button
              type="button"
              class={template === "multiplayer" ? "active" : ""}
              onClick={() => setTemplate("multiplayer")}
            >
              Multiplayer (WebRTC)
            </button>
          </div>
        </div>
      </div>
      <div class="docs-cli-preview">
        <code>
          <span class="cli-prompt">$</span> {command}
        </code>
        <button type="button" class={`docs-copy-btn${copied ? " copied" : ""}`} onClick={handleCopy}>
          {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <div class="docs-widget-foot">
        {template === "basic"
          ? "Includes @radianengine/engine, zero-config @radianengine/build Vite setup, starter scene, and local @radianengine/editor."
          : "Adds @radianengine/net, authoritative @Rpc.host/@Rpc.broadcast handlers, and a Node WebRTC server script (npm run server)."}
      </div>
    </div>
  );
}

/** Interactive 3D component inspector playground: adjust @property values and watch both the 3D viewport and TS code update live. */
function ComponentPlaygroundWidget() {
  const [speed, setSpeed] = useState(42);
  const [bob, setBob] = useState(14);
  const [hue, setHue] = useState(36);
  const [wireframe, setWireframe] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let raf = 0;
    let angle = 0.6;
    let last = performance.now();

    const verts: Array<[number, number, number]> = [
      [-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1],
      [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1],
    ];
    const faces: Array<[number, number, number, number]> = [
      [4, 5, 6, 7], [0, 3, 2, 1], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [3, 0, 4, 7],
    ];

    const draw = (now: number) => {
      const dt = Math.min((now - last) / 1000, 0.05);
      last = now;
      angle += (speed * Math.PI * dt) / 180;
      const bobOffset = Math.sin(now * 0.003) * (bob * 0.02);

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = canvas.clientWidth || 320;
      const h = canvas.clientHeight || 220;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // Obsidian viewport fill + subtle floor grid
      ctx.fillStyle = "#0d0f14";
      ctx.fillRect(0, 0, w, h);

      ctx.strokeStyle = "rgba(255,255,255,0.05)";
      ctx.lineWidth = 1;
      for (let gx = -4; gx <= 4; gx++) {
        const x0 = w * 0.5 + gx * 36;
        ctx.beginPath();
        ctx.moveTo(x0, h * 0.56);
        ctx.lineTo(w * 0.5 + gx * 74, h);
        ctx.stroke();
      }
      for (let gy = 0; gy <= 4; gy++) {
        const y = h * 0.56 + gy * 24;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }

      // Project rotating 3D cube with bobbing height
      const ca = Math.cos(angle);
      const sa = Math.sin(angle);
      const pitch = 0.48;
      const cp = Math.cos(pitch);
      const sp = Math.sin(pitch);

      const projected = verts.map(([x, y, z]) => {
        const rx = x * ca - z * sa;
        const rz = x * sa + z * ca;
        const ry = y + bobOffset;
        const py = ry * cp - rz * sp;
        const pz = ry * sp + rz * cp + 4.4;
        const scale = Math.min(w, h) * 0.72 / pz;
        return { x: w * 0.5 + rx * scale, y: h * 0.48 - py * scale, z: pz };
      });

      const sortedFaces = faces
        .map((f) => {
          const pts = f.map((i) => projected[i]);
          const avgZ = pts.reduce((a, p) => a + p.z, 0) / 4;
          const ax = pts[1].x - pts[0].x;
          const ay = pts[1].y - pts[0].y;
          const bx = pts[2].x - pts[0].x;
          const by = pts[2].y - pts[0].y;
          const cross = ax * by - ay * bx;
          return { pts, avgZ, cross };
        })
        .sort((a, b) => b.avgZ - a.avgZ);

      for (const face of sortedFaces) {
        if (!wireframe && face.cross < 0) continue;
        ctx.beginPath();
        ctx.moveTo(face.pts[0].x, face.pts[0].y);
        for (let i = 1; i < face.pts.length; i++) ctx.lineTo(face.pts[i].x, face.pts[i].y);
        ctx.closePath();

        if (!wireframe) {
          const shade = Math.max(0.28, Math.min(0.74, 0.72 - (face.avgZ - 3.2) * 0.14));
          ctx.fillStyle = `hsl(${hue}, 76%, ${Math.round(shade * 100)}%)`;
          ctx.fill();
        }
        ctx.strokeStyle = wireframe ? `hsl(${hue}, 85%, 64%)` : "rgba(255,255,255,0.22)";
        ctx.lineWidth = wireframe ? 1.5 : 1;
        ctx.stroke();
      }

      // Origin axis gizmo indicator
      ctx.font = "10px 'JetBrains Mono', monospace";
      ctx.fillStyle = "rgba(234,236,242,0.55)";
      ctx.fillText(`yaw: ${Math.round(((angle * 180) / Math.PI) % 360)}°  speed: ${speed}°/s`, 10, h - 10);

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [speed, bob, hue, wireframe]);

  const liveSnippet = `@register("Game.BeaconSpinner")
export class BeaconSpinner extends Component {
  @property speed = ${speed};
  @property bobHeight = ${bob};
  @property tintHue = ${hue};
  @property wireframe = ${wireframe};
}`;

  return (
    <div class="docs-widget">
      <div class="docs-widget-head">
        <span class="docs-widget-title">Live @property Inspector Playground</span>
        <span class="docs-widget-badge live">INTERACTIVE</span>
      </div>
      <div class="docs-playground-grid">
        <div class="docs-playground-canvas-wrap">
          <canvas ref={canvasRef} class="docs-playground-canvas" />
        </div>
        <div class="docs-playground-inspector">
          <label class="docs-slider">
            <span>speed <strong class="mono">{speed}°/s</strong></span>
            <input type="range" min={-180} max={180} value={speed} onInput={(e) => setSpeed(Number((e.currentTarget as HTMLInputElement).value))} />
          </label>
          <label class="docs-slider">
            <span>bobHeight <strong class="mono">{bob}</strong></span>
            <input type="range" min={0} max={36} value={bob} onInput={(e) => setBob(Number((e.currentTarget as HTMLInputElement).value))} />
          </label>
          <label class="docs-slider">
            <span>tintHue <strong class="mono">{hue}°</strong></span>
            <input type="range" min={0} max={360} value={hue} onInput={(e) => setHue(Number((e.currentTarget as HTMLInputElement).value))} />
          </label>
          <label class="docs-check">
            <input type="checkbox" checked={wireframe} onChange={(e) => setWireframe((e.currentTarget as HTMLInputElement).checked)} />
            <span>wireframe preview</span>
          </label>
          <pre class="docs-mini-code"><code>{liveSnippet}</code></pre>
        </div>
      </div>
    </div>
  );
}

export function DocsPortal({
  activeSlug,
  onNavigate,
}: {
  activeSlug: DocSlug;
  onNavigate: (path: string) => void;
}) {
  const [query, setQuery] = useState("");
  const currentIdx = Math.max(0, DOC_PAGES.findIndex((p) => p.slug === activeSlug));
  const page = DOC_PAGES[currentIdx] ?? DOC_PAGES[0];
  const prevPage = currentIdx > 0 ? DOC_PAGES[currentIdx - 1] : null;
  const nextPage = currentIdx < DOC_PAGES.length - 1 ? DOC_PAGES[currentIdx + 1] : null;

  const filteredPages = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return DOC_PAGES;
    return DOC_PAGES.filter((p) => {
      const hay = `${p.title} ${p.group} ${p.summary} ${p.sections.map((s) => `${s.heading} ${s.body.join(" ")}`).join(" ")}`.toLowerCase();
      return hay.includes(q);
    });
  }, [query]);

  const groups = useMemo(() => {
    const map = new Map<string, DocPage[]>();
    for (const p of filteredPages) {
      const list = map.get(p.group) ?? [];
      list.push(p);
      map.set(p.group, list);
    }
    return [...map.entries()];
  }, [filteredPages]);

  const pathFor = (slug: DocSlug) => (slug === "quickstart" ? "/docs" : `/docs/${slug}`);

  return (
    <section class="docs-shell">
      <div class="container docs-grid">
        <aside class="docs-sidebar" aria-label="Documentation navigation">
          <div class="docs-search">
            <input
              type="search"
              placeholder="Filter docs..."
              value={query}
              onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)}
              aria-label="Filter documentation topics"
            />
          </div>

          {groups.map(([group, pages]) => (
            <div key={group} class="docs-nav-group">
              <div class="docs-nav-heading">{group}</div>
              {pages.map((item) => (
                <a
                  key={item.slug}
                  href={pathFor(item.slug)}
                  class={`docs-nav-link${item.slug === page.slug ? " active" : ""}`}
                  onClick={(e) => {
                    e.preventDefault();
                    onNavigate(pathFor(item.slug));
                  }}
                >
                  {item.title}
                </a>
              ))}
            </div>
          ))}

          <div class="docs-sidebar-cta">
            <a class="btn btn-play" style="width: 100%; justify-content: center;" href={brand.editorUrl}>
              <PlayIcon size={12} /> Open Web Editor
            </a>
          </div>
        </aside>

        <article class="docs-article">
          <div class="docs-kicker">{page.kicker}</div>
          <h1 class="docs-title">{page.title}</h1>
          <p class="docs-summary">{page.summary}</p>

          {page.interactive === "cli-builder" && <CliBuilderWidget />}
          {page.interactive === "component-playground" && <ComponentPlaygroundWidget />}

          {page.sections.map((sec) => (
            <section key={sec.heading} class="docs-section">
              <h2>{sec.heading}</h2>
              {sec.body.map((para, idx) => (
                <p key={idx}>{para}</p>
              ))}
              {sec.code && <CodeBlock spec={sec.code} />}
              {sec.callout && (
                <div class={`docs-callout ${sec.callout.tone}`}>
                  <strong>{sec.callout.title}</strong>
                  <span>{sec.callout.text}</span>
                </div>
              )}
            </section>
          ))}

          <nav class="docs-pager" aria-label="Documentation pagination">
            {prevPage ? (
              <a
                href={pathFor(prevPage.slug)}
                class="docs-pager-card"
                onClick={(e) => {
                  e.preventDefault();
                  onNavigate(pathFor(prevPage.slug));
                }}
              >
                <span class="docs-pager-dir">← Previous</span>
                <strong>{prevPage.title}</strong>
              </a>
            ) : (
              <span />
            )}
            {nextPage && (
              <a
                href={pathFor(nextPage.slug)}
                class="docs-pager-card next"
                onClick={(e) => {
                  e.preventDefault();
                  onNavigate(pathFor(nextPage.slug));
                }}
              >
                <span class="docs-pager-dir">Next →</span>
                <strong>
                  {nextPage.title} <ArrowRightIcon />
                </strong>
              </a>
            )}
          </nav>
        </article>
      </div>
    </section>
  );
}
