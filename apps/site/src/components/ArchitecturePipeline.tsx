import { useState } from "preact/hooks";
import { brand } from "../brand.ts";

interface StageSpec {
  id: string;
  step: string;
  name: string;
  short: string;
  summary: string;
  packages: string[];
  passes: { label: string; detail: string }[];
}

function buildStages(): StageSpec[] {
  return [
    {
      id: "core",
      step: "STAGE 01",
      name: "Engine Core",
      short: "Scene graph, Components, TypeLibrary & hotload",
      summary:
        "Isomorphic TypeScript core running identically in browsers and Node dedicated servers. Explicit @register identities survive minification, while live code hotload swaps component implementations without resetting scene state.",
      packages: [brand.enginePkg, `${brand.enginePkg}/node`],
      passes: [
        { label: "Scene & GameObject Graph", detail: "GUID-backed prefabs & JSON preservation" },
        { label: "Component Lifecycle", detail: "onAwake -> onEnabled -> onStart -> onUpdate / onFixedUpdate" },
        { label: "TypeLibrary Reflection", detail: "@register, @property, @button metadata" },
        { label: "Live Code Hotload", detail: "In-place class retirement & state migration" },
      ],
    },
    {
      id: "renderer",
      step: "STAGE 02",
      name: "WebGPU Renderer",
      short: "Forward+ MRT, clusters, shadows, SSR & AgX",
      summary:
        "Dedicated WebGPU frame graph with reverse-Z depth precision, adaptive integrated/discrete GPU profiling, VRAM upload budgets, and transient texture pooling.",
      packages: [`${brand.enginePkg}/client`, "WGSL ShaderRegistry"],
      passes: [
        { label: "1. Depth Prepass & ShadowCache", detail: "Reverse-Z depth32float + cascaded & time-sliced local shadows" },
        { label: "2. Clustered Light Compute", detail: "16×9×24 log-Z frustum grid · up to 512 dynamic lights" },
        { label: "3. Forward+ MRT & Refraction", detail: "rgba16float HDR + rgb10a2unorm normals + SceneColor snapshot" },
        { label: "4. SSR, Froxel Fog & AgX Post", detail: "GGX mips, 240×160×64 fog, contact shadows, bloom & tonemap" },
      ],
    },
    {
      id: "editor",
      step: "STAGE 03",
      name: "Editor + Addons",
      short: "Browser WebGPU IDE & decoupled viewport tools",
      summary:
        "Zero-install browser editor powered by Preact + Signals. Loads project code directly in the viewport for instant playmode, F8 camera eject, and pluggable game addons via EditorExtensions.",
      packages: [brand.editorPkg, "EditorExtensions API"],
      passes: [
        { label: "Scene & Prefab Documents", detail: "Multi-tab editing, undo/redo, live asset index" },
        { label: "Play, Pause, Step & Eject", detail: "F5 live play · F8 free editor camera · single-frame step" },
        { label: "3D Gizmos & PiP Preview", detail: "Transform handles, 2D badges, HDR Color Picker" },
        { label: "Viewport Addon Extensions", detail: "EditorExtensions.registerViewportTool() · zero engine coupling" },
      ],
    },
    {
      id: "net",
      step: "STAGE 04",
      name: "Multiplayer",
      short: "Authoritative WebRTC, @replicated & WASM AOI",
      summary:
        "Deterministic server tick loop streaming compact binary deltas over unreliable & reliable WebRTC channels with spatial Area-of-Interest culling compiled to WebAssembly.",
      packages: [brand.netPkg, `${brand.netPkg}/server`, brand.entitiesPkg],
      passes: [
        { label: "Transport Layer", detail: "WebRTC DataChannels (node-datachannel) + WebSocket + loopback" },
        { label: "Dirty-Bitmask Replication", detail: "Per-tick delta, change-only reliable & ownerOnly streams" },
        { label: "Rate-Limited RPCs", detail: "@Rpc.host & @Rpc.broadcast with hashed IDs & budgets" },
        { label: "Spatial Streaming & Voice", detail: "WASM AOI grid kernel + low-latency voice relay" },
      ],
    },
    {
      id: "deploy",
      step: "STAGE 05",
      name: "Multi-Platform Deploy",
      short: "Cloudflare, Electron + Steam & Linux servers",
      summary:
        "Built-in release pipeline accessible from the editor dialog or CLI — dry-run planning, BLAKE3 asset caching, desktop packaging, SteamPipe promotions, and SSH server deploys.",
      packages: ["Editor Deploy Backend", `${brand.npmScope}/desktop Electron Shell`],
      passes: [
        { label: "Web Hosting", detail: "Cloudflare Pages & Workers with BLAKE3 delta uploads & CSP" },
        { label: "Desktop & Steam", detail: "Electron WebGPU shell, R2 installers, SteamPipe & MS Store MSIX" },
        { label: "Dedicated Server", detail: "Linux systemd over SSH with pinned host keys & health checks" },
        { label: "Secret & Profile Store", detail: "Per-user secret isolation outside project git trees" },
      ],
    },
  ];
}

export function ArchitecturePipeline() {
  const stages = buildStages();
  const [activeId, setActiveId] = useState<string>("renderer");
  const active = stages.find((s) => s.id === activeId) ?? stages[1];

  return (
    <section id="architecture" class="section">
      <div class="container">
        <div class="section-kicker">System Architecture</div>
        <h2 class="section-title">Clean layers from WGSL shader to dedicated server</h2>
        <p class="section-sub">
          Inspect each stage of the {brand.name} architecture. Every layer communicates through typed TypeScript
          contracts so you can adopt the full stack or compose individual packages.
        </p>

        <div class="pipeline-track" role="tablist" aria-label="Engine architecture pipeline">
          {stages.map((st) => (
            <button
              key={st.id}
              type="button"
              role="tab"
              aria-selected={st.id === active.id}
              class={`pipeline-node${st.id === active.id ? " active" : ""}`}
              onClick={() => setActiveId(st.id)}
            >
              <div class="pipeline-step">{st.step}</div>
              <h4>{st.name}</h4>
              <p>{st.short}</p>
            </button>
          ))}
        </div>

        <div class="pipeline-detail" role="tabpanel">
          <div>
            <h4>
              {active.step} · {active.name}
            </h4>
            <p>{active.summary}</p>
            <div class="pipeline-pkg-row">
              {active.packages.map((pkg) => (
                <span key={pkg} class="pipeline-pkg">
                  {pkg}
                </span>
              ))}
            </div>
          </div>

          <div class="pipeline-passes">
            {active.passes.map((pass) => (
              <div key={pass.label} class="pipeline-pass-item">
                <strong>{pass.label}</strong>
                <code>{pass.detail}</code>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
