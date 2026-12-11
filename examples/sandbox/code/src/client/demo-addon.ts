import { Color, DirectionalLight, EditorExtensions, PointLight, type EditorViewportContext, type EditorViewportToolControls } from "@radianengine/engine";
import { PrimitiveMesh } from "../components.ts";

interface LightingPreset {
  id: string;
  label: string;
  swatch: string;
  keyColor: Color;
  fillColor: Color;
  refractOrb: number;
}

const PRESETS: LightingPreset[] = [
  {
    id: "obsidian",
    label: "Obsidian Studio",
    swatch: "linear-gradient(135deg, #272c3a, #e5a340)",
    keyColor: new Color(3.1, 2.75, 2.25, 1),
    fillColor: new Color(0.45, 0.58, 0.82, 1),
    refractOrb: 0.92,
  },
  {
    id: "amber",
    label: "Amber Forge",
    swatch: "linear-gradient(135deg, #542d10, #f3c170)",
    keyColor: new Color(3.8, 2.3, 1.1, 1),
    fillColor: new Color(0.65, 0.35, 0.2, 1),
    refractOrb: 0.85,
  },
  {
    id: "emerald",
    label: "Emerald Lab",
    swatch: "linear-gradient(135deg, #103526, #3dd68c)",
    keyColor: new Color(1.9, 3.1, 2.5, 1),
    fillColor: new Color(0.28, 0.52, 0.78, 1),
    refractOrb: 0.96,
  },
  {
    id: "nocturne",
    label: "Midnight Blue",
    swatch: "linear-gradient(135deg, #131f3b, #5c9ef8)",
    keyColor: new Color(1.5, 2.0, 3.3, 1),
    fillColor: new Color(0.55, 0.38, 0.22, 1),
    refractOrb: 1.0,
  },
];

function applyPreset(ctx: EditorViewportContext, preset: LightingPreset): void {
  const scene = ctx.scene;
  if (!scene)
    return;

  let dirIndex = 0;
  for (const light of scene.getAllComponents(DirectionalLight)) {
    light.lightColor = dirIndex === 0 ? preset.keyColor : preset.fillColor;
    dirIndex++;
  }

  for (const prim of scene.getAllComponents(PrimitiveMesh)) {
    if (prim.gameObject.name.toLowerCase().includes("refract"))
      prim.refractFactor = preset.refractOrb;
  }

  for (const pt of scene.getAllComponents(PointLight))
    pt.radius = Math.max(pt.radius, 95);
}

let registered = false;

/**
 * Registers a zero-coupling `EditorExtensions` viewport tool demonstrating how any game
 * plugs custom HUD chips and popovers into the Radian Editor.
 */
export function registerDemoEditorAddon(): void {
  if (registered)
    return;
  registered = true;

  let current = PRESETS[0];

  EditorExtensions.registerViewportTool({
    id: "radian.demo.lighting",
    label: "Studio Mood",
    icon: "auto_awesome",
    title: "Demo EditorExtensions addon: switch live WebGPU lighting & refraction moods",
    isAvailable: (ctx) => Boolean(ctx.scene),
    mount(host, ctx, controls: EditorViewportToolControls) {
      const el = host as HTMLElement;
      el.innerHTML = "";

      const render = () => {
        controls.setChip({
          active: current.id !== "obsidian",
          label: current.label,
          swatchBackground: current.swatch,
        });

        el.innerHTML = `
          <div style="display:flex;flex-direction:column;gap:8px;font-size:11.5px;color:#eaecf2;">
            <div style="display:flex;align-items:center;justify-content:space-between;color:#98a0b2;font-size:10.5px;text-transform:uppercase;letter-spacing:0.06em;font-weight:700;">
              <span>EditorExtensions Demo</span>
              <span style="color:#f3c170;">Live WebGPU</span>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;" data-presets></div>
            <div style="font-size:11px;color:#737b8e;line-height:1.45;">
              Registered via <code style="color:#f3c170;">EditorExtensions.registerViewportTool()</code> from the demo project code.
            </div>
          </div>
        `;

        const grid = el.querySelector("[data-presets]");
        if (!grid) return;

        for (const preset of PRESETS) {
          const btn = document.createElement("button");
          const active = preset.id === current.id;
          btn.type = "button";
          btn.style.cssText = [
            "display:flex;align-items:center;gap:7px;padding:6px 8px;border-radius:5px;cursor:pointer;text-align:left;font-size:11.5px;",
            active
              ? "background:rgba(229,163,64,0.16);border:1px solid rgba(229,163,64,0.45);color:#f3c170;"
              : "background:#0d0f14;border:1px solid rgba(255,255,255,0.08);color:#eaecf2;",
          ].join("");
          btn.innerHTML = `<span style="width:12px;height:12px;border-radius:3px;flex:none;background:${preset.swatch};border:1px solid rgba(255,255,255,0.25);"></span><span>${preset.label}</span>`;
          btn.addEventListener("click", () => {
            current = preset;
            applyPreset(ctx, preset);
            render();
          });
          grid.appendChild(btn);
        }
      };

      render();
      return () => {
        el.innerHTML = "";
      };
    },
  });
}
