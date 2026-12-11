import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postcss from "postcss";
import * as sass from "sass";
import { panelScope, readFontInfo, panelCss, panelImporter, scopeSelector } from "./styles.mjs";

/** Compile engine SCSS the way the Vite pipeline does: Sass with the absolute importer, then the dialect plugin. */
async function compile(files: Record<string, string>, entry: string): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "vast-scss-"));
  for (const [path, text] of Object.entries(files)) {
    const file = join(root, path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, text);
  }

  const from = join(root, entry);
  const css = sass.compile(from, { importers: [panelImporter([root])], silenceDeprecations: ["import", "global-builtin", "color-functions", "slash-div"] }).css;
  const result = await postcss([panelCss()]).process(css, { from });
  return result.css;
}

describe("engine stylesheet pipeline", () => {
  it("resolves engine absolute imports against the code folder, in the ported kebab-case too", async () => {
    const css = await compile(
      {
        "ui/theme.scss": "$accent: rgb(126, 208, 244);\n@mixin close-btn { color: $accent; &:hover { sound-in: \"ui.hover\"; } }",
        "ui/station-service-window-shared.scss": ".Shared { gap: 4px; }",
        "ui/confirm-window.razor.scss": "@import \"/ui/theme.scss\";\n@import \"/ui/station_service_window_shared.scss\";\nConfirmWindow { .Close { @include close-btn; } }",
      },
      "ui/confirm-window.razor.scss",
    );

    // A panel's own sheet applies inside that panel only (see the scoping test below).
    const scoped = ":where(confirmwindow, confirmwindow *)";
    expect(css).toContain(`.shared${scoped} {`);
    expect(css).toContain(`confirmwindow .close${scoped} {`);
    expect(css).toMatch(/confirmwindow \.close\.sb-hover:where\(confirmwindow, confirmwindow \*\) \{\s*--sb-sound-in: "ui\.hover\|[0-9a-f]+";/);
  });

  it("scopes a panel's own sheet to the panel and its descendants, like the engine loading it onto the panel", async () => {
    const css = await compile(
      {
        "ui/setting-slider.razor.scss": "SettingSlider { .track { height: 6px; } &:hover .knob::before { opacity: 1; } }\n.dark .title, .a > .b:not(.c) { color: red; }\n@keyframes Pulse { from { opacity: 0; } }",
        "ui/theme.scss": ".title { color: blue; }",
      },
      "ui/setting-slider.razor.scss",
    );

    const where = ":where(settingslider, settingslider *)";
    expect(css).toContain(`settingslider .track${where} {`);
    expect(css).toContain(`settingslider.sb-hover .knob${where}::before {`);
    expect(css).toContain(`.dark .title${where}, .a > .b:not(.c)${where} {`);
    expect(css).toMatch(/from \{\s*opacity: 0/);

    const theme = await compile({ "ui/theme.scss": ".title { color: blue; }" }, "ui/theme.scss");
    expect(theme).toContain(".title {");
    expect(panelScope("C:/repo/games/vast/code/src/client/ui/hud.razor.scss?used")).toBe("hud");
    expect(panelScope("/a/Code/ui/StationPanel.razor.scss")).toBe("stationpanel");
    expect(panelScope("/a/ui/theme.scss")).toBeNull();
    expect(scopeSelector("a[title=\"x y\"] > b", "p")).toBe("a[title=\"x y\"] > b:where(p, p *)");
  });

  it("translates intro and outro states, viewport units and engine properties", async () => {
    const css = await compile(
      { "popup.scss": ".Popup { max-height: 50vh; font-color: #fff; &:intro { opacity: 0; } &:outro { opacity: 0; } }\n@keyframes Spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }" },
      "popup.scss",
    );

    expect(css).toContain(".popup.sb-intro");
    expect(css).toContain(".popup.sb-outro");
    expect(css).toContain("max-height: calc(50 * var(--sb-vh, 1vh))");
    expect(css).toContain("color: #fff");
    expect(css).toContain("@keyframes Spin");
    expect(css).toMatch(/from \{\s*transform: rotate\(0deg\)/);
  });

  it("masks a tinted image by itself over the tint colour", async () => {
    const css = await compile(
      { "reticle.scss": ".reticle { background-image: url( \"/ui/reticle_lock.png\" ); background-size: 100% 100%; background-repeat: no-repeat; background-image-tint: rgb( 126, 208, 244 ); }\n.locked .reticle { background-image-tint: rgb( 255, 82, 72 ); }" },
      "reticle.scss",
    );

    expect(css).toContain("mask-image: url(\"/assets/ui/reticle_lock.png\")");
    expect(css).toContain("mask-size: 100% 100%");
    expect(css).toContain("background-image: none");
    expect(css).toMatch(/\.locked \.reticle \{\s*--sb-tint: rgb\(255, 82, 72\);\s*background-color: rgb\(255, 82, 72\)/);
  });

  it("leaves plain .css alone", async () => {
    const result = await postcss([panelCss()]).process(".Editor:hover { color: red; }", { from: "editor.css" });
    expect(result.css).toBe(".Editor:hover { color: red; }");
  });
});

describe("project fonts", () => {
  it("reads a font's internal family name, weight and style", () => {
    const info = readFontInfo(readFileSync(join(import.meta.dirname, "../../packages/engine/src/ui/fonts/Roboto-Bold.ttf")));
    expect(info).toEqual({ family: "Roboto", weight: 700, italic: false, lineHeight: 1.2002 });
    const icons = readFontInfo(readFileSync(join(import.meta.dirname, "../../packages/engine/src/ui/fonts/MaterialIcons-Regular.ttf")));
    expect(icons?.family).toBe("Material Icons");
    expect(icons?.lineHeight).toBe(1);
  });
});
