import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The UI runtime's base stylesheet, read as text (the web typecheck has no file access, so this lives apart from ui.test.tsx). */
const baseCss = readFileSync(new URL("./base.css", import.meta.url), "utf8");

describe("base.css", () => {
  it("orders panels by sibling index plus z-index, as the engine's GetRenderOrderIndex does, with a --sb-z fallback for older engines", () => {
    expect(baseCss).toMatch(/:where\(\.vast-ui-root \*:not\(svg \*\)\) \{[^}]*z-index: var\(--sb-z\);/);
    expect(baseCss).toMatch(/@supports \(z-index: calc\(sibling-index\(\) \+ 1\)\) \{\s*:where\(\.vast-ui-root \*:not\(svg \*\)\) \{\s*z-index: calc\(sibling-index\(\) \+ var\(--sb-z\)\);/);
    expect(baseCss).toContain("@property --sb-z { syntax: \"<integer>\"; inherits: false; initial-value: 0; }");
  });

  it("rounds a label's auto width and height up to whole screen pixels, as the engine's TextBlock.Measure does", () => {
    expect(baseCss).toMatch(/:where\(\.vast-ui-root \.label\) \{[^}]*width: if\(.*else: calc-size\(auto, round\(up, size, var\(--sb-px, 1px\)\)\)\);[^}]*height: calc-size\(auto, round\(up, size, var\(--sb-px, 1px\)\)\);/);
  });

  it("lays label text out one screen pixel wider than the label, as the engine's TextBlock measures at width + 1", () => {
    expect(baseCss).toMatch(/\.label > sb-text\) \{[^}]*width: calc\(100% \+ var\(--sb-px, 1px\)\);/);
  });

  it("forces lowercase zero-tracking ligatures on sb-text runs inside Material Icons elements", () => {
    expect(baseCss).toContain("@property --sb-icon-font { syntax: \"<integer>\"; inherits: true; initial-value: 0; }");
    expect(baseCss).toMatch(/\.label > sb-text\) \{[^}]*text-transform: if\(style\(--sb-icon-font: 1\): lowercase; else: inherit\);/);
    expect(baseCss).toMatch(/\.label > sb-text\) \{[^}]*letter-spacing: if\(style\(--sb-icon-font: 1\): 0px; else: inherit\);/);
  });

  it("sizes an auto-width absolute panel at max-content like the engine's AbsoluteLayout, ignoring its left offset", () => {
    expect(baseCss).toMatch(/:where\(\.vast-ui-root \*:not\(svg \*\)\) \{[^}]*--sb-absmc: calc\(var\(--sb-abs\) \* \(1 - var\(--sb-wlen\)\) \* \(1 - var\(--sb-wpct\)\) \* \(1 - var\(--sb-l\) \* var\(--sb-r\)\)\);/);
    expect(baseCss).toMatch(/width: if\(style\(--sb-absmc: 1\): if\(style\(--sb-pcol: 1\): calc-size\(max-content, min\(size, 100%\)\); else: max-content\); else: auto\);/);
  });

  it("gives items of a content-measured container their content as flex basis, as Yoga's cached ComputedFlexBasis does", () => {
    expect(baseCss).toMatch(/@container style\(--sb-mcmain: 1\) \{\s*:where\(\.vast-ui-root \*\) \{ --sb-fb: auto; \}\s*\}/);
    expect(baseCss).toMatch(/@container style\(--sb-mcw: 1\) \{\s*:where\(\.vast-ui-root \*\) \{ --sb-pmcw: 1; \}\s*\}/);
    expect(baseCss).toMatch(/@container style\(--sb-col: 1\) \{\s*:where\(\.vast-ui-root \*\) \{ --sb-pcol: 1; \}\s*\}/);
    for (const flag of ["wlen", "wpct", "hlen", "hpct", "wmax", "hmax", "abs", "col", "l", "r", "t", "b", "pmcw", "pmch", "pcol", "absmc", "mcw", "mch", "mcmain"])
      expect(baseCss).toContain(`@property --sb-${flag} { syntax: "<integer>"; inherits: false; initial-value: 0; }`);
  });

  it("styles desktop UI scrollbars with a thin Frontier Avionics palette instead of hiding them globally", () => {
    expect(baseCss).not.toMatch(/:where\(\.vast-ui-root \*:not\(svg \*\)\) \{[^}]*scrollbar-width: none;/);
    expect(baseCss).not.toMatch(/:where\(\.vast-ui-root \*:not\(svg \*\)\)::-webkit-scrollbar \{\s*display: none;/);

    expect(baseCss).toMatch(/@supports not selector\(::-webkit-scrollbar\) \{\s*:where\(\.vast-ui-root \*:not\(svg \*\)\) \{\s*scrollbar-width: thin;\s*scrollbar-color: rgba\(223, 166, 86, 0\.32\) rgba\(6, 6, 10, 0\.35\);/);
    expect(baseCss).toMatch(/:where\(\.vast-ui-root \*:not\(svg \*\)\)::-webkit-scrollbar \{\s*width: 6px;\s*height: 6px;\s*\}/);
    expect(baseCss).toMatch(/:where\(\.vast-ui-root \*:not\(svg \*\)\)::-webkit-scrollbar-track \{\s*background: rgba\(6, 6, 10, 0\.35\);\s*\}/);
    expect(baseCss).toMatch(/:where\(\.vast-ui-root \*:not\(svg \*\)\)::-webkit-scrollbar-thumb \{\s*background: rgba\(223, 166, 86, 0\.30\);\s*border-radius: 3px;\s*\}/);
    expect(baseCss).toMatch(/:where\(\.vast-ui-root \*:not\(svg \*\)\)::-webkit-scrollbar-thumb:hover \{\s*background: rgba\(223, 166, 86, 0\.58\);\s*\}/);
    expect(baseCss).toMatch(/:where\(\.vast-ui-root \*:not\(svg \*\)\)::-webkit-scrollbar-corner \{\s*background: transparent;\s*\}/);
  });

  it("hides scrollbars on touch/mobile roots, .sb-no-scrollbar, and compact horizontal tab strips", () => {
    expect(baseCss).toMatch(/\.vast-ui-root\.sb-touch \*:not\(svg \*\),[\s\S]*?\.vast-ui-root\.sb-mobile \*:not\(svg \*\),[\s\S]*?\.vast-ui-root \.sb-no-scrollbar,[\s\S]*?\.vast-ui-root \.tabs,[\s\S]*?\.vast-ui-root \.storage-tabs,[\s\S]*?\.vast-ui-root \.h-scroll \{\s*scrollbar-width: none;\s*\}/);
    expect(baseCss).toMatch(/\.vast-ui-root\.sb-touch \*:not\(svg \*\)::-webkit-scrollbar,[\s\S]*?\.vast-ui-root\.sb-mobile \*:not\(svg \*\)::-webkit-scrollbar,[\s\S]*?\.vast-ui-root \.sb-no-scrollbar::-webkit-scrollbar,[\s\S]*?\.vast-ui-root \.tabs::-webkit-scrollbar,[\s\S]*?\.vast-ui-root \.storage-tabs::-webkit-scrollbar,[\s\S]*?\.vast-ui-root \.h-scroll::-webkit-scrollbar \{\s*display: none;\s*\}/);
  });

  it("uses auto overflow on multiline text entries and popup panels so short content shows no empty track", () => {
    expect(baseCss).toMatch(/:where\(\.vast-ui-root\) \.textentry\.is-multiline \{[^}]*overflow-y: auto;/);
    expect(baseCss).toMatch(/:where\(\.vast-ui-root\) \.popup-panel \{[^}]*overflow: auto;/);
  });
});
