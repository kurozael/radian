import { useEffect, useRef, useState } from "preact/hooks";
import { brand } from "../brand.ts";

interface SceneNode {
  id: string;
  name: string;
  child?: boolean;
  isPrefab?: boolean;
  /** Exact IconColors from apps/editor/src/ui/icons.ts */
  color: string;
  pos: [string, string, string];
  componentName: string;
  props: { label: string; value: string }[];
  buttonLabel: string;
}

const SCENE_NODES: SceneNode[] = [
  {
    id: "outpost",
    name: "Orbital_Beacon_01",
    isPrefab: true,
    color: "#6aa9ff", // IconColors.prefab
    pos: ["0.00", "0.00", "0.00"],
    componentName: "ModelRenderer",
    props: [
      { label: "Model", value: "beacon_hull.glb" },
      { label: "Shader", value: "hull_refractive.shader" },
      { label: "Cast Shadows", value: "true" },
      { label: "LOD Bias", value: "1.00" },
    ],
    buttonLabel: "Rebuild Bounds & Bake LODs",
  },
  {
    id: "shield",
    name: "Optical_Field",
    child: true,
    color: "#a18cf2", // IconColors.model
    pos: ["0.00", "0.00", "1.40"],
    componentName: "ShieldGenerator",
    props: [
      { label: "Refract IOR", value: "1.33" },
      { label: "Rim Strength", value: "1.45" },
      { label: "Trigger Combo", value: "F_OPTICAL_CLOAK" },
    ],
    buttonLabel: "Pulse Shield Impact",
  },
  {
    id: "sun",
    name: "Key_DirectionalLight",
    color: "#f2c94c", // IconColors.light
    pos: ["14.0", "22.5", "18.0"],
    componentName: "DirectionalLight",
    props: [
      { label: "Color", value: "#f3c170 (HDR 3.2)" },
      { label: "Shadow Cascades", value: "4 splits" },
      { label: "Shadow Bias", value: "0.0004" },
    ],
    buttonLabel: "Focus Light Frustum",
  },
  {
    id: "camera",
    name: "Main_Camera",
    color: "#4cc4d8", // IconColors.camera
    pos: ["-8.40", "4.20", "11.6"],
    componentName: "CameraComponent",
    props: [
      { label: "Field of View", value: "60°" },
      { label: "Tonemap", value: "AgX (HDR)" },
      { label: "Volumetric Fog", value: "240×160×64" },
    ],
    buttonLabel: "Align To Viewport",
  },
];

interface AddonPreset {
  id: string;
  label: string;
  primary: string;
  accent: string;
  roughness: number;
}

const ADDON_PRESETS: AddonPreset[] = [
  { id: "obsidian", label: "Obsidian", primary: "#1b1f29", accent: "#e5a340", roughness: 0.34 },
  { id: "titanium", label: "Titanium", primary: "#626b7a", accent: "#f3c170", roughness: 0.25 },
  { id: "emerald", label: "Vanguard", primary: "#1a3b2e", accent: "#3dd68c", roughness: 0.22 },
  { id: "cobalt", label: "Cobalt", primary: "#1f3252", accent: "#5c9ef8", roughness: 0.28 },
];

/**
 * Interactive mockup styled 1:1 after the real Radian Editor (apps/editor):
 * - Topbar with emerald playing state & info-blue ejected state
 * - Hierarchy with authentic IconColors and amber selection bar
 * - WebGPU viewport with Z=0 red/green ground grid, RGB transform gizmo,
 *   and decoupled EditorExtensions viewport tool chip + popover
 * - Inspector with color-coded X/Y/Z transform fields & @button action
 */
export function EditorWorkbench() {
  const [selectedId, setSelectedId] = useState<string>("outpost");
  const [playing, setPlaying] = useState<boolean>(false);
  const [ejected, setEjected] = useState<boolean>(false);
  const [stepAngle, setStepAngle] = useState<number>(0);
  const [gizmo, setGizmo] = useState<"W · Move" | "E · Rotate" | "R · Scale">("W · Move");

  // Non-destructive EditorExtensions viewport addon state
  const [addonOpen, setAddonOpen] = useState<boolean>(true);
  const [presetId, setPresetId] = useState<string>("obsidian");
  const [cloak, setCloak] = useState<number>(0.18);
  const [damage, setDamage] = useState<number>(0.0);
  const [pulseTime, setPulseTime] = useState<number>(0);

  const [logs, setLogs] = useState<{ src: string; text: string }[]>([
    { src: "[editor]", text: "Loaded orbital_outpost.prefab (WebGPU Forward+ · Reverse-Z)" },
    { src: "[addon]", text: "Mounted EditorExtensions tool 'demo.surface-fx' (zero engine coupling)" },
  ]);

  const vpCanvasRef = useRef<HTMLCanvasElement>(null);

  const activePreset = ADDON_PRESETS.find((p) => p.id === presetId) ?? ADDON_PRESETS[0];
  const selectedNode = SCENE_NODES.find((n) => n.id === selectedId) ?? SCENE_NODES[0];

  const pushLog = (src: string, text: string) => {
    setLogs((prev) => [{ src, text }, ...prev].slice(0, 3));
  };

  const stateRef = useRef({ playing, ejected, stepAngle, gizmo, preset: activePreset, cloak, damage, pulseTime, selectedId });
  stateRef.current = { playing, ejected, stepAngle, gizmo, preset: activePreset, cloak, damage, pulseTime, selectedId };

  useEffect(() => {
    const canvas = vpCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let w = 0;
    let h = 0;
    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      w = Math.max(1, Math.floor(rect.width));
      h = Math.max(1, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);

    let raf = 0;
    let simAngle = 0.45;

    const verts = [
      { x: 0, y: 0.72, z: 0 },
      { x: -1.25, y: 0.1, z: 0.55 },
      { x: 1.25, y: 0.1, z: 0.55 },
      { x: 0.85, y: 0.1, z: -0.95 },
      { x: -0.85, y: 0.1, z: -0.95 },
      { x: 0, y: -0.58, z: 0.1 },
    ];
    const faces: [number, number, number][] = [
      [0, 1, 2], [0, 2, 3], [0, 3, 4], [0, 4, 1],
      [5, 2, 1], [5, 3, 2], [5, 4, 3], [5, 1, 4],
    ];

    const draw = (now: number) => {
      const st = stateRef.current;
      const t = now * 0.001;
      if (st.playing) {
        simAngle += 0.015;
      }
      const angle = simAngle + st.stepAngle;

      ctx.clearRect(0, 0, w, h);
      const cx = w * 0.47;
      const cy = h * 0.54;

      // Exact Radian editor viewport background (#0b0c10)
      ctx.fillStyle = "#0b0c10";
      ctx.fillRect(0, 0, w, h);

      // Perspective Z=0 ground grid with authentic Red X (#ee5d5d) and Green Y (#54c973) axes
      const gridY = cy + 68;
      for (let i = -8; i <= 8; i++) {
        ctx.beginPath();
        ctx.moveTo(cx + i * 32, gridY);
        ctx.lineTo(cx + i * 74, h + 10);
        ctx.strokeStyle = i === 0 ? "rgba(84, 201, 115, 0.55)" : "rgba(255, 255, 255, 0.05)";
        ctx.lineWidth = i === 0 ? 1.5 : 1;
        ctx.stroke();
      }
      for (let j = 0; j < 7; j++) {
        const y = gridY + j * j * 4.5;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.strokeStyle = j === 0 ? "rgba(238, 93, 93, 0.52)" : "rgba(255, 255, 255, 0.045)";
        ctx.lineWidth = j === 0 ? 1.5 : 1;
        ctx.stroke();
      }

      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      const pitch = st.ejected ? 0.52 : 0.28;
      const cosP = Math.cos(pitch);
      const sinP = Math.sin(pitch);

      const proj = verts.map((v) => {
        const x1 = v.x * cosA - v.z * sinA;
        const z1 = v.x * sinA + v.z * cosA;
        const y2 = v.y * cosP - z1 * sinP;
        const z2 = v.y * sinP + z1 * cosP;
        const scale = 250 / (4.1 - z2);
        return { x: cx + x1 * scale, y: cy - y2 * scale, z: z2 };
      });

      const preset = st.preset;
      const pulseAge = (now - st.pulseTime) * 0.001;
      const pulseStrength = st.pulseTime > 0 && pulseAge < 1.3 ? 1 - pulseAge / 1.3 : 0;

      // Selection / refraction halo
      const halo = ctx.createRadialGradient(cx, cy, 10, cx, cy, 128);
      halo.addColorStop(0, st.cloak > 0.45 ? "rgba(92, 158, 248, 0.16)" : "rgba(229, 163, 64, 0.12)");
      halo.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(cx, cy, 128, 0, Math.PI * 2);
      ctx.fill();

      const sortedFaces = faces
        .map((f) => ({
          f,
          depth: (proj[f[0]].z + proj[f[1]].z + proj[f[2]].z) / 3,
        }))
        .sort((a, b) => a.depth - b.depth);

      for (const { f } of sortedFaces) {
        const a = proj[f[0]];
        const b = proj[f[1]];
        const c = proj[f[2]];
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.lineTo(c.x, c.y);
        ctx.closePath();

        const alpha = Math.max(0.14, 0.92 - st.cloak * 0.78);
        ctx.fillStyle = preset.primary;
        ctx.globalAlpha = alpha;
        ctx.fill();

        if (st.cloak > 0.08) {
          const shimmer = 0.5 + 0.5 * Math.sin(t * 5 + a.x * 0.04);
          ctx.fillStyle = `rgba(92, 158, 248, ${st.cloak * 0.24 * shimmer})`;
          ctx.fill();
        }

        ctx.globalAlpha = 0.52 + st.cloak * 0.42;
        ctx.strokeStyle = st.cloak > 0.45 ? "#93c0ff" : preset.accent;
        ctx.lineWidth = st.cloak > 0.45 ? 1.35 : 1.05;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      if (st.damage > 0.05) {
        for (let i = 0; i < 6; i++) {
          const p = proj[i];
          const r = 4 + st.damage * 14;
          const g = ctx.createRadialGradient(p.x, p.y, 1, p.x, p.y, r);
          g.addColorStop(0, `rgba(229, 130, 50, ${0.75 * st.damage})`);
          g.addColorStop(1, "rgba(220, 72, 72, 0)");
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      if (pulseStrength > 0) {
        const rad = 52 + (1 - pulseStrength) * 95;
        ctx.beginPath();
        ctx.arc(cx, cy, rad, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(229, 163, 64, ${pulseStrength * 0.9})`;
        ctx.lineWidth = 2.4;
        ctx.stroke();
      }

      // Authentic Radian Editor RGB 3D Transform Gizmo (--axis-x/y/z)
      if (!st.playing || st.ejected) {
        const gx = cx;
        const gy = cy;
        const axisLen = st.gizmo.startsWith("R") ? 56 : 64;
        const drawAxis = (dx: number, dy: number, col: string, lbl: string) => {
          ctx.beginPath();
          ctx.moveTo(gx, gy);
          ctx.lineTo(gx + dx, gy + dy);
          ctx.strokeStyle = col;
          ctx.lineWidth = 2;
          ctx.stroke();
          ctx.fillStyle = col;
          ctx.font = '700 10px "JetBrains Mono", monospace';
          ctx.fillText(lbl, gx + dx + 4, gy + dy + 3);
        };
        if (st.gizmo.startsWith("E")) {
          ctx.beginPath();
          ctx.arc(gx, gy, 54, 0, Math.PI * 2);
          ctx.strokeStyle = "rgba(92, 158, 248, 0.65)";
          ctx.lineWidth = 1.6;
          ctx.stroke();
          ctx.beginPath();
          ctx.ellipse(gx, gy, 54, 22, 0.25, 0, Math.PI * 2);
          ctx.strokeStyle = "rgba(229, 163, 64, 0.65)";
          ctx.stroke();
        } else {
          drawAxis(axisLen, 10, "#ee5d5d", "X");
          drawAxis(0, -axisLen, "#54c973", "Y");
          drawAxis(-axisLen * 0.72, 24, "#5c9ef8", "Z");
        }
      }

      // Viewport status badge bottom-left
      ctx.font = '500 10.5px "JetBrains Mono", monospace';
      ctx.fillStyle = "rgba(18, 20, 27, 0.88)";
      ctx.fillRect(10, h - 32, 244, 22);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.13)";
      ctx.strokeRect(10, h - 32, 244, 22);
      ctx.fillStyle = st.playing ? (st.ejected ? "#93c0ff" : "#7df0b8") : "#98a0b2";
      ctx.fillText(
        `${st.playing ? (st.ejected ? "EJECTED CAM" : "PLAY LIVE") : "EDIT MODE"} · ${st.selectedId.toUpperCase()}`,
        18,
        h - 17,
      );

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);

  const handleInspectorAction = () => {
    setPulseTime(performance.now());
    pushLog("[@button]", `Invoked ${selectedNode.componentName}.${selectedNode.buttonLabel.replace(/\s+/g, "")}()`);
  };

  const toolbarClass = `wb-toolbar${playing ? (ejected ? " ejected" : " playing") : ""}`;

  return (
    <section id="editor" class="section">
      <div class="container">
        <div class="section-kicker">Browser-Native Editor + Addons</div>
        <h2 class="section-title">Edit scenes, eject live, and plug in game tools</h2>
        <p class="section-sub">
          The editor runs directly in the browser on WebGPU with zero engine-to-game coupling. Click through the
          hierarchy, toggle Play/Eject, fire an Inspector <code>@button</code>, or adjust the non-destructive{" "}
          <code>EditorExtensions</code> viewport addon below.
        </p>

        <div class="workbench-shell">
          {/* Top Editor Toolbar (Matches apps/editor .topbar) */}
          <div class={toolbarClass}>
            <div class="wb-tabs">
              <div class="wb-doc-tab">
                <span class="wb-doc-icon" />
                <span>orbital_outpost.prefab</span>
              </div>
              <span class="wb-dirty-pill" title="Addon previews never mutate saved prefab data">
                Clean
              </span>
            </div>

            <div style="display: flex; align-items: center; gap: 6px;">
              <div class={`wb-play-group${playing ? " active" : ""}`} role="group" aria-label="Play controls">
                <button
                  type="button"
                  class={`wb-play-btn${playing ? " active" : " play-ready"}`}
                  onClick={() => {
                    const next = !playing;
                    setPlaying(next);
                    if (!next) setEjected(false);
                    pushLog("[play]", next ? "Started live viewport play session (F5)" : "Stopped play session · restored edit scene");
                  }}
                >
                  {playing ? "■ Stop" : "▶ Play"}
                </button>
                <button
                  type="button"
                  class="wb-play-btn"
                  onClick={() => {
                    setPlaying(false);
                    setEjected(false);
                    setStepAngle((a) => a + 0.35);
                    pushLog("[play]", "Stepped 1 simulation frame (16.67 ms)");
                  }}
                >
                  Step
                </button>
                <button
                  type="button"
                  class={`wb-play-btn${ejected ? " eject-active" : ""}`}
                  onClick={() => {
                    if (!playing) setPlaying(true);
                    const next = !ejected;
                    setEjected(next);
                    pushLog("[camera]", next ? "Ejected to free editor camera (F8)" : "Returned to game Main_Camera");
                  }}
                >
                  Eject (F8)
                </button>
              </div>
              {playing && (
                <span class={`wb-state-badge${ejected ? " ejected" : ""}`}>
                  <span class="wb-state-dot" />
                  {ejected ? "Ejected" : "Live"}
                </span>
              )}
            </div>

            <div class="wb-toolbar-right">
              <span class="wb-chip-badge">{brand.editorPkg}</span>
              <button
                type="button"
                class="btn"
                style="height: 24px; font-size: 11px; padding: 0 9px;"
                onClick={() => pushLog("[hotload]", "Recompiled WGSL & TypeScript modules in 14 ms (state preserved)")}
              >
                Hotload
              </button>
              <a
                class="btn btn-play"
                href={brand.editorUrl}
                style="height: 24px; font-size: 11px; padding: 0 9px;"
              >
                Open Full Editor →
              </a>
            </div>
          </div>

          {/* 3-Column Editor Workspace */}
          <div class="wb-main">
            {/* Hierarchy */}
            <aside class="wb-pane" aria-label="Scene Hierarchy">
              <div class="wb-pane-head">
                <span>Hierarchy</span>
                <span class="wb-head-count">4</span>
              </div>
              <div class="wb-tree">
                {SCENE_NODES.map((node) => (
                  <button
                    key={node.id}
                    type="button"
                    class={`wb-node${node.child ? " child" : ""}${selectedId === node.id ? " selected" : ""}`}
                    onClick={() => {
                      setSelectedId(node.id);
                      pushLog("[hierarchy]", `Selected ${node.name} (${node.componentName})`);
                    }}
                  >
                    <span class="wb-node-dot" style={{ background: node.color }} />
                    <span class={node.isPrefab ? "wb-node-prefab" : undefined}>{node.name}</span>
                  </button>
                ))}
              </div>
            </aside>

            {/* WebGPU Viewport + Addon Popover */}
            <div class="wb-viewport">
              <canvas ref={vpCanvasRef} class="wb-vp-canvas" />

              {/* Left Gizmo Bar */}
              <div class="wb-vp-hud-left" role="group" aria-label="Transform gizmo mode">
                {(["W · Move", "E · Rotate", "R · Scale"] as const).map((g) => (
                  <button
                    key={g}
                    type="button"
                    class={`wb-gizmo-btn${gizmo === g ? " active" : ""}`}
                    onClick={() => setGizmo(g)}
                  >
                    {g}
                  </button>
                ))}
              </div>

              {/* Right Pluggable EditorExtensions Tool Chip + Popover */}
              <div class="wb-vp-hud-right">
                <button
                  type="button"
                  class={`wb-addon-chip${addonOpen ? " open" : ""}`}
                  onClick={() => setAddonOpen((v) => !v)}
                  title="Registered via EditorExtensions.registerViewportTool()"
                >
                  <span
                    class="wb-swatch-dot"
                    style={{ background: `linear-gradient(135deg, ${activePreset.primary}, ${activePreset.accent})` }}
                  />
                  <span>Surface FX · {activePreset.label}</span>
                </button>

                {addonOpen && (
                  <div class="wb-addon-popover">
                    <div class="wb-addon-head">
                      <span>ADDON · EditorExtensions</span>
                      <button
                        type="button"
                        class="wb-addon-close"
                        onClick={() => setAddonOpen(false)}
                        aria-label="Close addon popover"
                      >
                        ✕
                      </button>
                    </div>

                    <div class="wb-addon-swatches">
                      {ADDON_PRESETS.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          class={`wb-preset-btn${presetId === p.id ? " active" : ""}`}
                          onClick={() => {
                            setPresetId(p.id);
                            pushLog("[addon]", `Previewing '${p.label}' finish (non-destructive, dirty=false)`);
                          }}
                        >
                          <span
                            class="wb-preset-swatch"
                            style={{ background: `linear-gradient(135deg, ${p.primary}, ${p.accent})` }}
                          />
                          <span>{p.label}</span>
                        </button>
                      ))}
                    </div>

                    <div class="wb-slider-row">
                      <div class="wb-slider-lbl">
                        <span>Cloak Refraction</span>
                        <span class="tabular">{Math.round(cloak * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min="0"
                        max="1"
                        step="0.01"
                        value={cloak}
                        onInput={(e) => setCloak(Number((e.target as HTMLInputElement).value))}
                      />
                    </div>

                    <div class="wb-slider-row" style="margin-bottom: 0;">
                      <div class="wb-slider-lbl">
                        <span>Hull Wear / Scorch</span>
                        <span class="tabular">{Math.round(damage * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min="0"
                        max="1"
                        step="0.01"
                        value={damage}
                        onInput={(e) => setDamage(Number((e.target as HTMLInputElement).value))}
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Live PiP Camera Preview */}
              <div class="wb-pip" aria-label="Camera Picture-in-Picture preview">
                <div class="wb-pip-bar">
                  <span>PiP · Main_Camera</span>
                  <span>60°</span>
                </div>
                <div
                  class="wb-pip-view"
                  style={{
                    background: `radial-gradient(circle at 55% 45%, ${activePreset.accent}2c, #0b0c10 78%)`,
                  }}
                >
                  <span>{playing ? "LIVE FEED" : "PREVIEW · AgX"}</span>
                </div>
              </div>
            </div>

            {/* Inspector */}
            <aside class="wb-pane" aria-label="Component Inspector">
              <div class="wb-pane-head">
                <span>Inspector</span>
                <span class="wb-head-count">@property</span>
              </div>
              <div class="wb-inspector">
                <div class="wb-object-head">
                  <div style="display: flex; align-items: center; gap: 7px;">
                    <span class="wb-node-dot" style={{ background: selectedNode.color }} />
                    <span class="wb-object-name">{selectedNode.name}</span>
                  </div>
                  <span style="font-family: var(--font-mono); font-size: 10px; color: var(--good-text);">Active</span>
                </div>

                {/* Transform XYZ color-coded fields matching editor .axis */}
                <div class="wb-comp-card">
                  <div class="wb-comp-head">
                    <span>Transform</span>
                    <span class="wb-comp-tag">LOCAL</span>
                  </div>
                  <div class="wb-prop-list">
                    <div class="wb-axis-row">
                      <div class="wb-axis x">
                        <span class="wb-axis-chip">X</span>
                        <span class="wb-axis-num">{selectedNode.pos[0]}</span>
                      </div>
                      <div class="wb-axis y">
                        <span class="wb-axis-chip">Y</span>
                        <span class="wb-axis-num">{selectedNode.pos[1]}</span>
                      </div>
                      <div class="wb-axis z">
                        <span class="wb-axis-chip">Z</span>
                        <span class="wb-axis-num">{selectedNode.pos[2]}</span>
                      </div>
                    </div>
                  </div>
                </div>

                <div class="wb-comp-card">
                  <div class="wb-comp-head">
                    <span>{selectedNode.componentName}</span>
                    <span class="wb-comp-tag">TS</span>
                  </div>
                  <div class="wb-prop-list">
                    {selectedNode.props.map((prop) => (
                      <div key={prop.label} class="wb-prop-row">
                        <span class="wb-prop-name">{prop.label}</span>
                        <span class="wb-prop-val">{prop.value}</span>
                      </div>
                    ))}
                  </div>
                </div>

                <div class="wb-comp-card">
                  <div class="wb-comp-head">
                    <span>Inspector Actions</span>
                    <span class="wb-comp-tag">@button</span>
                  </div>
                  <div class="wb-prop-list">
                    <button type="button" class="wb-action-btn" onClick={handleInspectorAction}>
                      {selectedNode.buttonLabel}
                    </button>
                  </div>
                </div>
              </div>
            </aside>
          </div>

          {/* Bottom Console / Status Strip */}
          <div class="wb-console" aria-live="polite">
            <div class="wb-log-list">
              {logs.map((entry, idx) => (
                <span key={idx} class="wb-log-item">
                  <span class="wb-log-src">{entry.src}</span>
                  <span>{entry.text}</span>
                </span>
              ))}
            </div>
            <span style="color: var(--text-dim); flex-shrink: 0;">0 errors · 0 warnings</span>
          </div>
        </div>
      </div>
    </section>
  );
}
