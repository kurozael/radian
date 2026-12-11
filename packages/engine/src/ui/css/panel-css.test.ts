import { describe, expect, it } from "vitest";
import { registerFontLineHeight, screenPixelValue, splitDeclarations, translateDeclaration, translateSelector, translateValue } from "./panel-css.ts";

describe("engine selectors", () => {
  it("lowercases type, class and id names like the engine's case-insensitive matching", () => {
    expect(translateSelector("ItemIcon .Icon-Image > #Title")).toBe("itemicon .icon-image > #title");
  });

  it("turns runtime-driven pseudo-classes into classes", () => {
    expect(translateSelector(".close:hover")).toBe(".close.sb-hover");
    expect(translateSelector("button:active .glyph")).toBe("button.sb-active .glyph");
    expect(translateSelector(".field:focus")).toBe(".field.sb-focus");
    expect(translateSelector(".toast:intro, .toast:outro")).toBe(".toast.sb-intro, .toast.sb-outro");
    expect(translateSelector(".textentry:empty .clearbutton")).toBe(".textentry.sb-empty .clearbutton");
  });

  it("keeps structural pseudo-classes and recurses into selector arguments", () => {
    expect(translateSelector(".row:nth-child(2n+1)")).toBe(".row:nth-child(2n+1)");
    expect(translateSelector(".tab:not(.Selected):hover")).toBe(".tab:not(.selected).sb-hover");
    expect(translateSelector(".a:first-child::before")).toBe(".a:first-child::before");
  });

  it("leaves attribute values and strings as written", () => {
    expect(translateSelector("[Data-Kind=\"Big\"] .X")).toBe("[Data-Kind=\"Big\"] .x");
  });
});

describe("engine declarations", () => {
  it("maps panel-only properties", () => {
    expect(translateDeclaration("font-color", "red")).toEqual([["color", "red"]]);
    expect(translateDeclaration("image-rendering", "point")).toEqual([["image-rendering", "pixelated"]]);
    expect(translateDeclaration("backdrop-filter-blur", "4px")).toEqual([["backdrop-filter", "blur(4px)"]]);
    expect(translateDeclaration("filter-tint", "red")).toEqual([]);
  });

  it("draws text-stroke outside the glyphs like the engine", () => {
    expect(translateDeclaration("text-stroke", "2px black")).toEqual([["-webkit-text-stroke", "4px black"], ["paint-order", "stroke fill"], ["--sb-text-stroke", "1"]]);
  });

  it("flags stroked labels and carries text shadows as a drop-shadow filter for the glyph mask", () => {
    expect(translateDeclaration("text-stroke", "0px black")).toContainEqual(["--sb-text-stroke", "0"]);
    expect(translateDeclaration("text-stroke-width", "1px !important")).toContainEqual(["--sb-text-stroke", "1 !important"]);
    expect(translateDeclaration("text-shadow", "0 0 18px rgba(0, 0, 0, 0.5)")).toContainEqual(["--sb-text-shadow", "drop-shadow(0 0 18px rgba(0, 0, 0, 0.5))"]);
    expect(translateDeclaration("text-shadow", "0 1px 2px black, 0 0 6px rgba(0, 0, 0, 0.95) !important")).toContainEqual(["--sb-text-shadow", "drop-shadow(0 1px 2px black) drop-shadow(0 0 6px rgba(0, 0, 0, 0.95)) !important"]);
    expect(translateDeclaration("text-shadow", "none")).toContainEqual(["--sb-text-shadow", "none"]);
    expect(translateDeclaration("text-shadow", "inherit")).toContainEqual(["--sb-text-shadow", "inherit"]);
    expect(translateDeclaration("box-shadow", "0 0 4px black")).toEqual([["box-shadow", "0 0 4px black"]]);
  });

  it("carries z-index as --sb-z, which base.css adds to the sibling index like the engine's render order", () => {
    expect(translateDeclaration("z-index", "1400")).toEqual([["--sb-z", "1400"]]);
    expect(translateDeclaration("z-index", "-2 !important")).toEqual([["--sb-z", "-2 !important"]]);
    expect(translateDeclaration("z-index", "auto")).toEqual([["--sb-z", "0"]]);
  });

  it("draws nothing for a currentColor shadow, as the engine leaves its colour unresolved", () => {
    expect(translateDeclaration("text-shadow", "0 0 10px currentColor")).toEqual([["text-shadow", "0 0 10px transparent"], ["--sb-text-shadow", "drop-shadow(0 0 10px transparent)"]]);
    expect(translateDeclaration("box-shadow", "0 0 4px currentcolor, 0 1px 2px black")).toEqual([["box-shadow", "0 0 4px transparent, 0 1px 2px black"]]);
    expect(translateDeclaration("border-color", "currentColor")).toEqual([["border-color", "currentColor"]]);
  });

  it("carries sound-in and sound-out as per-rule custom properties", () => {
    expect(translateDeclaration("sound-in", "\"ui.hover\"", { ruleId: "r1" })).toEqual([["--sb-sound-in", "\"ui.hover|r1\""]]);
    expect(translateDeclaration("sound-out", "none")).toEqual([["--sb-sound-out", "none"]]);
  });

  it("tints with a background colour the rule fix-up masks by the image", () => {
    expect(translateDeclaration("background-image-tint", "rgb(126, 208, 244)")).toEqual([
      ["--sb-tint", "rgb(126, 208, 244)"],
      ["background-color", "rgb(126, 208, 244)"],
    ]);
  });

  it("lets ellipsis labels clip like the engine's truncated text", () => {
    expect(translateDeclaration("text-overflow", "ellipsis")).toEqual([
      ["text-overflow", "ellipsis"],
      ["--sb-label-display", "block"],
      ["--sb-label-overflow", "hidden"],
    ]);
  });

  it("justifies label text runs by text-align like the engine's text rect", () => {
    expect(translateDeclaration("text-align", "right")).toEqual([["text-align", "right"], ["--sb-text-justify", "flex-end"]]);
    expect(translateDeclaration("text-align", "center !important")).toEqual([["text-align", "center !important"], ["--sb-text-justify", "center !important"]]);
    expect(translateDeclaration("text-align", "left")).toEqual([["text-align", "left"], ["--sb-text-justify", "flex-start"]]);
    expect(translateDeclaration("text-align", "inherit")).toEqual([["text-align", "inherit"], ["--sb-text-justify", "inherit"]]);
  });

  it("writes an explicit flex basis through --sb-fb, parsing flex like the engine's SetFlex", () => {
    expect(translateDeclaration("flex", "1")).toEqual([["flex", "1 1 var(--sb-fb, 0%)"]]);
    expect(translateDeclaration("flex", "2 0")).toEqual([["flex", "2 0 var(--sb-fb, 0%)"]]);
    expect(translateDeclaration("flex", "1 1 0")).toEqual([["flex", "1 1 var(--sb-fb, 0px)"]]);
    expect(translateDeclaration("flex", "0 0 120px !important")).toEqual([["flex", "0 0 var(--sb-fb, 120px) !important"]]);
    expect(translateDeclaration("flex", "1 auto")).toEqual([["flex", "1 1 auto"]]);
    expect(translateDeclaration("flex", "50%")).toEqual([["flex", "0 1 var(--sb-fb, 50%)"]]);
    expect(translateDeclaration("flex", "none")).toEqual([["flex", "none"]]);
    expect(translateDeclaration("flex", "auto")).toEqual([["flex", "auto"]]);
    expect(translateDeclaration("flex-basis", "40px")).toEqual([["flex-basis", "var(--sb-fb, 40px)"]]);
    expect(translateDeclaration("flex-basis", "auto")).toEqual([["flex-basis", "auto"]]);
  });

  it("flags sizes, offsets, positioning and direction for base.css's engine layout rules", () => {
    expect(translateDeclaration("width", "120px")).toEqual([["width", "round(up, 120px, var(--sb-px, 1px))"], ["--sb-wlen", "1"], ["--sb-wpct", "0"]]);
    expect(translateDeclaration("height", "50%")).toEqual([["height", "50%"], ["--sb-hlen", "0"], ["--sb-hpct", "1"]]);
    expect(translateDeclaration("width", "calc(100% - 10px)")).toEqual([["width", "calc(100% - 10px)"], ["--sb-wlen", "1"], ["--sb-wpct", "0"]]);
    expect(translateDeclaration("width", "auto !important")).toEqual([["width", "auto !important"], ["--sb-wlen", "0 !important"], ["--sb-wpct", "0 !important"]]);
    expect(translateDeclaration("max-width", "300px")).toEqual([["max-width", "round(up, 300px, var(--sb-px, 1px))"], ["--sb-wmax", "1"]]);
    expect(translateDeclaration("max-width", "80%")).toEqual([["max-width", "80%"], ["--sb-wmax", "0"]]);
    expect(translateDeclaration("position", "absolute")).toEqual([["position", "absolute"], ["--sb-abs", "1"]]);
    expect(translateDeclaration("position", "relative")).toEqual([["position", "relative"], ["--sb-abs", "0"]]);
    expect(translateDeclaration("left", "50%")).toEqual([["left", "50%"], ["--sb-l", "1"]]);
    expect(translateDeclaration("right", "auto")).toEqual([["right", "auto"], ["--sb-r", "0"]]);
    expect(translateDeclaration("inset", "0 auto")).toEqual([["inset", "0 auto"], ["--sb-t", "1"], ["--sb-r", "0"], ["--sb-b", "1"], ["--sb-l", "0"]]);
    expect(translateDeclaration("flex-direction", "column-reverse")).toEqual([["flex-direction", "column-reverse"], ["--sb-col", "1"]]);
    expect(translateDeclaration("flex-flow", "row wrap")).toEqual([["flex-flow", "row wrap"], ["--sb-col", "0"]]);
    expect(translateDeclaration("width", "inherit")).toEqual([["width", "inherit"]]);
  });

  it("rounds pixel sizes, offsets, margins, paddings and gaps up to whole screen pixels like the engine's Length.Scale", () => {
    const px = (n: number) => `round(up, ${n}px, var(--sb-px, 1px))`;
    expect(translateDeclaration("padding", "12px 15px")).toEqual([["padding", `${px(12)} ${px(15)}`]]);
    expect(translateDeclaration("gap", "3px")).toEqual([["gap", px(3)]]);
    expect(translateDeclaration("margin-top", "-5px !important")).toEqual([["margin-top", `${px(-5)} !important`]]);
    expect(translateDeclaration("margin", "0 auto")).toEqual([["margin", "0 auto"]]);
    expect(translateDeclaration("top", "14px")).toEqual([["top", px(14)], ["--sb-t", "1"]]);
    expect(translateDeclaration("min-height", "1.5em")).toEqual([["min-height", "1.5em"]]);
    expect(translateDeclaration("height", "64vh")).toEqual([["height", "calc(64 * var(--sb-vh, 1vh))"], ["--sb-hlen", "1"], ["--sb-hpct", "0"]]);
    expect(translateDeclaration("width", "calc(100% - 10px)")[0]).toEqual(["width", "calc(100% - 10px)"]);
    expect(translateDeclaration("font-size", "12px")).toEqual([["font-size", "12px"]]);
    expect(translateDeclaration("letter-spacing", "1px")).toEqual([["letter-spacing", "1px"]]);
    expect(translateDeclaration("border-left", "2px solid red")).toEqual([["border-left", "2px solid red"]]);
    expect(translateDeclaration("flex-basis", "40px")).toEqual([["flex-basis", "var(--sb-fb, 40px)"]]);
    expect(screenPixelValue("10px 0.5px .5px 0px")).toBe(`${px(10)} ${px(0.5)} ${px(0.5).replace("0.5", ".5")} 0px`);
    expect(screenPixelValue("min(10px, 50%)")).toBe("min(10px, 50%)");
  });

  it("scales the font's natural line height like the engine's text blocks", () => {
    expect(translateDeclaration("line-height", "1.5")).toEqual([["--sb-lh", "1.5em"]]);
    expect(translateDeclaration("line-height", "150%")).toEqual([["--sb-lh", "1.5em"]]);
    expect(translateDeclaration("line-height", "14px")).toEqual([["--sb-lh", "14px"]]);
    expect(translateDeclaration("line-height", "normal")).toEqual([["--sb-lh", "1em"]]);
    expect(translateDeclaration("line-height", "inherit")).toEqual([["--sb-lh", "inherit"]]);
    expect(translateDeclaration("font-family", "\"Material Icons\"")).toEqual([
      ["font-family", "\"Material Icons\""],
      ["--sb-font-lh", "1"],
      ["--sb-icon-font", "1"],
      ["font-feature-settings", "\"liga\""],
      ["text-transform", "lowercase"],
      ["letter-spacing", "0px"],
    ]);
    registerFontLineHeight("Test Grotesk", 1.276);
    expect(translateDeclaration("font-family", "\"Test Grotesk\", sans-serif")).toEqual([
      ["font-family", "\"Test Grotesk\", sans-serif"],
      ["--sb-font-lh", "1.276"],
      ["--sb-icon-font", "0"],
    ]);
    expect(translateDeclaration("font-family", "Unknown Face")).toEqual([
      ["font-family", "Unknown Face"],
      ["--sb-icon-font", "0"],
    ]);
    expect(translateDeclaration("font-family", "inherit")).toEqual([["font-family", "inherit"]]);
  });

  it("keeps !important", () => {
    expect(translateDeclaration("font-color", "red !important")).toEqual([["color", "red !important"]]);
  });

  it("restricts transitions to GPU-composited properties and expands all to opacity + transform to avoid Skia raster storms", () => {
    expect(translateDeclaration("transition", "all 0.1s ease")).toEqual([["transition", "opacity 0.1s ease, transform 0.1s ease"]]);
    expect(translateDeclaration("transition", "0.1s ease !important")).toEqual([["transition", "opacity 0.1s ease, transform 0.1s ease !important"]]);
    expect(translateDeclaration("transition", "opacity 0.1s ease, all 0.2s cubic-bezier(0.2, 0, 0, 1)")).toEqual([["transition", "opacity 0.1s ease, transform 0.2s cubic-bezier(0.2, 0, 0, 1)"]]);
    expect(translateDeclaration("transition", "opacity 0.1s ease")).toEqual([["transition", "opacity 0.1s ease"]]);
    expect(translateDeclaration("transition", "transform 0.2s ease, opacity 0.2s ease")).toEqual([["transition", "transform 0.2s ease, opacity 0.2s ease"]]);
    expect(translateDeclaration("transition", "background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease")).toEqual([["transition", "none"]]);
    expect(translateDeclaration("transition", "color 0.12s ease")).toEqual([["transition", "none"]]);
    expect(translateDeclaration("transition", "all 0.1s ease, z-index 0.2s")).toEqual([["transition", "opacity 0.1s ease, transform 0.1s ease"]]);
    expect(translateDeclaration("transition", "none")).toEqual([["transition", "none"]]);
    expect(translateDeclaration("transition", "inherit")).toEqual([["transition", "inherit"]]);
  });
});

describe("engine values", () => {
  it("resolves viewport units against the UI root", () => {
    expect(translateValue("64vh")).toBe("calc(64 * var(--sb-vh, 1vh))");
    expect(translateValue("calc(100vw - 10px)")).toBe("calc(calc(100 * var(--sb-vw, 1vw)) - 10px)");
    expect(translateValue("12px")).toBe("12px");
  });

  it("points absolute urls at the asset server and leaves the rest", () => {
    const assetUrl = (path: string) => `/assets/${path}`;
    expect(translateValue("url( \"/ui/Reticle_Lock.png\" )", { assetUrl })).toBe("url(\"/assets/ui/reticle_lock.png\")");
    expect(translateValue("url(./local.png)", { assetUrl })).toBe("url(./local.png)");
    expect(translateValue("url(https://x.test/a.png)", { assetUrl })).toBe("url(https://x.test/a.png)");
  });

  it("splits inline declarations honouring parentheses and quotes", () => {
    expect(splitDeclarations("width: 10px; background: url(a;b); content: \"x;y\"")).toEqual([
      ["width", "10px"],
      ["background", "url(a;b)"],
      ["content", "\"x;y\""],
    ]);
  });
});
