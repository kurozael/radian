/**
 * the engine stylesheet dialect, translated to browser CSS. engine parses its own SCSS-like stylesheets and
 * accepts properties, pseudo-classes and units a browser does not. Sass compiles the SCSS itself (variables,
 * nesting, mixins and `@import` behave the same); this module rewrites what remains:
 *
 * - Selectors: engine matches classes, element names and ids case-insensitively and lowercases every class, so
 *   selectors are lowercased. The state pseudo-classes engine drives itself (`:hover`, `:active`, `:focus`,
 *   `:intro`, `:outro`, `:empty`) become classes the UI runtime toggles (`.sb-hover`...), so they follow the engine's
 *   rules (hover only while nothing else is pressed, intro for exactly one frame, outro until transitions end).
 * - Properties: `font-color`, `sound-in`/`sound-out`, `background-image-tint`, `text-stroke`, `image-rendering:
 *   point`, `font-smooth` and the `filter-*` / `backdrop-filter-*` longhands map to CSS equivalents; `text-align`
 *   and `text-overflow` also carry how labels lay out their text, and `line-height` / `font-family` how tall a line
 *   is (engine scales the font's natural line height, not the font size). Sizes, offsets, `position` and
 *   `flex-direction` also carry the flags base.css needs to size flex bases and absolute panels like the engine's
 *   layout, and an explicit flex basis becomes `var(--sb-fb, basis)` ({@link layoutFlags}).
 * - Values: viewport units resolve against the UI root's unscaled size, absolute `url(/ui/x.png)` paths point
 *   at the asset server, and pixel sizes, offsets, margins, paddings and gaps round up to whole screen pixels as
 *   the engine's scaled lengths do ({@link screenPixelValue}).
 *
 * Used at build time by the Vite stylesheet plugin (tools/build, through Node's type stripping, so this file
 * sticks to erasable TypeScript) and at runtime for inline `style` attributes. No DOM dependency.
 */

/** Options for translating one declaration. */
export interface DialectOptions {
  /** Maps an absolute asset path (`ui/x.png`, no leading slash) to its URL. Absolute paths are kept without it. */
  assetUrl?: (path: string) => string;
  /** Identifies the rule a `sound-in` / `sound-out` belongs to, so a different rule with the same sound re-plays it. */
  ruleId?: string;
}

/** Engine pseudo-classes the runtime drives, and the class each becomes. */
export const PSEUDO_CLASSES: Readonly<Record<string, string>> = {
  hover: "sb-hover",
  active: "sb-active",
  focus: "sb-focus",
  intro: "sb-intro",
  outro: "sb-outro",
  empty: "sb-empty",
};

/** Pseudo-classes whose argument is itself a selector list. */
const SELECTOR_ARGUMENT = new Set(["not", "is", "where", "has"]);

/** Engine properties with no browser equivalent; dropped. */
const DROPPED = new Set([
  "filter-tint",
  "filter-border-color",
  "filter-border-width",
  "border-image-tint",
  "background-playback-state",
  "text-filter",
  "border-shape",
  "mask-scope",
  "mask-angle",
  "background-angle",
  "text-background-angle",
]);

/**
 * Each font family's natural line height as a multiple of the font size: the ascent, descent and line gap the engine's text
 * layout reads through Skia on DirectWrite (the OS/2 typographic metrics when the font sets USE_TYPO_METRICS, else
 * the Windows ascent and descent plus any extra hhea gap). Keys are lowercase. The engine's bundled fonts are listed;
 * projects register theirs ({@link registerFontLineHeight}), which the build does for every font in the assets.
 */
const fontLineHeights = new Map<string, number>([
  ["roboto", 1.2002],
  ["inter", 1.2102],
  ["poppins", 1.5],
  ["material icons", 1],
]);

/** Record a font family's natural line height (a multiple of the font size), used by `font-family` declarations. */
export function registerFontLineHeight(family: string, ratio: number): void {
  if (family && Number.isFinite(ratio) && ratio > 0)
    fontLineHeights.set(family.trim().toLowerCase(), ratio);
}

/** Whether the first family in a `font-family` list is the bundled Material Icons ligature font. */
function isMaterialIconsFamily(families: string): boolean {
  const first = families.split(",")[0];
  return first !== undefined && unquote(first).trim().toLowerCase() === "material icons";
}

/** The natural line height registered for the first known family of a `font-family` list, if any. */
export function fontLineHeight(families: string): number | undefined {
  for (const name of families.split(",")) {
    const ratio = fontLineHeights.get(unquote(name).trim().toLowerCase());
    if (ratio !== undefined)
      return ratio;
  }

  return undefined;
}

/**
 * an engine `line-height` value as the length one line takes before the font's natural line height scales it
 * (`--sb-lh`, see base.css). engine multiplies the font's natural height by `normal` (1), a number, a percentage, or
 * a length divided by the font size (Label's text block), so `1.5` is 1.5em, `150%` is 1.5em and `14px` stays 14px.
 */
export function lineHeightLength(value: string): string {
  const text = value.trim().toLowerCase();
  if (text === "normal")
    return "1em";

  if (/^(inherit|initial|unset|revert)$/.test(text))
    return text;

  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(text))
    return `${Number(text)}em`;

  const percent = /^(-?(?:\d+\.?\d*|\.\d+))%$/.exec(text);
  if (percent)
    return `${Number(percent[1]) / 100}em`;

  return value.trim();
}

/** Filter functions engine exposes as `filter-<name>` / `backdrop-filter-<name>` longhands. */
const FILTER_FUNCTIONS = new Set(["blur", "brightness", "contrast", "hue-rotate", "invert", "saturate", "sepia", "grayscale", "opacity"]);

/**
 * Rewrite one selector (or a comma separated list) for the browser: lowercase outside attribute values and strings,
 * runtime-driven pseudo-classes as classes.
 */
export function translateSelector(selector: string): string {
  let out = "";
  let i = 0;
  const n = selector.length;

  while (i < n) {
    const c = selector[i];

    if (c === "[") {
      // Attribute selectors keep their case: values are compared as written.
      const end = findClosing(selector, i, "[", "]");
      out += selector.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    if (c === "\"" || c === "'") {
      const end = findQuoteEnd(selector, i);
      out += selector.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    if (c === "\\") {
      out += selector.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (c === ":") {
      const pseudoElement = selector[i + 1] === ":";
      const start = i + (pseudoElement ? 2 : 1);
      let end = start;
      while (end < n && /[\w-]/.test(selector[end]))
        end++;

      const name = selector.slice(start, end).toLowerCase();
      if (!pseudoElement && PSEUDO_CLASSES[name] && selector[end] !== "(") {
        out += `.${PSEUDO_CLASSES[name]}`;
        i = end;
        continue;
      }

      out += (pseudoElement ? "::" : ":") + name;
      i = end;
      if (selector[i] === "(") {
        const close = findClosing(selector, i, "(", ")");
        const argument = selector.slice(i + 1, close);
        out += `(${SELECTOR_ARGUMENT.has(name) ? translateSelector(argument) : argument.toLowerCase()})`;
        i = close + 1;
      }

      continue;
    }

    out += c.toLowerCase();
    i++;
  }

  return out;
}

/** Index of the bracket closing the one at `start`, honouring nesting and quotes; the last index when unclosed. */
function findClosing(text: string, start: number, open: string, close: string): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === "\"" || c === "'") {
      i = findQuoteEnd(text, i);
      continue;
    }

    if (c === open)
      depth++;
    else if (c === close && --depth === 0)
      return i;
  }

  return text.length - 1;
}

/** Index of the quote closing the one at `start`; the last index when unclosed. */
function findQuoteEnd(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
      continue;
    }

    if (text[i] === quote)
      return i;
  }

  return text.length - 1;
}

/**
 * Rewrite a value: viewport units against the UI root (`--sb-vh` and friends, set by the root panel to its unscaled
 * size, so `50vh` still means half the screen inside a scaled ScreenPanel) and absolute `url()` asset paths.
 */
export function translateValue(value: string, options: DialectOptions = {}): string {
  let out = "";
  let i = 0;
  const n = value.length;

  while (i < n) {
    const c = value[i];

    if (c === "\"" || c === "'") {
      const end = findQuoteEnd(value, i);
      out += value.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    if ((c === "u" || c === "U") && value.slice(i, i + 4).toLowerCase() === "url(") {
      const close = findClosing(value, i + 3, "(", ")");
      out += translateUrl(value.slice(i + 4, close).trim(), options);
      i = close + 1;
      continue;
    }

    const unit = /^(-?(?:\d+\.?\d*|\.\d+))(vh|vw|vmin|vmax)(?![\w-])/i.exec(value.slice(i));
    if (unit && (i === 0 || !/[\w.-]/.test(value[i - 1]))) {
      const kind = unit[2].toLowerCase();
      out += `calc(${unit[1]} * var(--sb-${kind}, 1${kind}))`;
      i += unit[0].length;
      continue;
    }

    out += c;
    i++;
  }

  return out;
}

/** `url(...)` with an absolute asset path pointed at the asset server; anything else unchanged. */
function translateUrl(inner: string, options: DialectOptions): string {
  const unquoted = inner.replace(/^(["'])(.*)\1$/, "$2");
  if (!options.assetUrl || !unquoted.startsWith("/") || unquoted.startsWith("//"))
    return `url(${inner})`;

  return `url("${options.assetUrl(unquoted.slice(1).toLowerCase())}")`;
}

/** Remove surrounding quotes. */
function unquote(value: string): string {
  return value.trim().replace(/^(["'])(.*)\1$/, "$2");
}

/** Split `value` from a trailing `!important`. */
function splitImportant(value: string): [string, string] {
  const match = /\s*!important\s*$/i.exec(value);
  return match ? [value.slice(0, match.index), " !important"] : [value, ""];
}

/**
 * `1` when a text stroke width draws something, `0` for `none` or a zero width; CSS-wide keywords pass through.
 * Stroked labels are painted without the glyph mask (`--sb-text-stroke`, base.css), since the stroke would land on
 * top of the masked glyphs.
 */
function textEffectFlag(value: string): string {
  const text = value.trim().toLowerCase();
  if (/^(inherit|initial|unset|revert|revert-layer)$/.test(text))
    return text;

  return text === "" || text === "none" || /^[-+]?0*\.?0*(px|em|rem|%)?$/.test(text) ? "0" : "1";
}

/**
 * A `text-shadow` list as the equivalent `filter` (`--sb-text-shadow`, base.css): one `drop-shadow()` per shadow, the
 * first on top as in the list. Masked labels draw their shadow this way, under the glyphs, since a text shadow is
 * painted over a `background-clip: text` fill. `none` for no shadow; CSS-wide keywords pass through.
 */
function textShadowFilter(value: string): string {
  const text = value.trim();
  if (/^(inherit|initial|unset|revert|revert-layer)$/i.test(text))
    return text.toLowerCase();

  if (text === "" || /^none$/i.test(text))
    return "none";

  const shadows: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (c === "(")
      depth++;
    else if (c === ")")
      depth--;
    else if ((c === "," && depth === 0) || i === text.length) {
      const shadow = text.slice(start, i).trim();
      if (shadow)
        shadows.push(`drop-shadow(${shadow})`);
      start = i + 1;
    }
  }

  return shadows.length ? shadows.join(" ") : "none";
}

/** Double a CSS length (`2px` to `4px`): browser strokes are centred on the outline, the engine's sit outside it. */
function doubleLength(length: string): string {
  const match = /^(-?(?:\d+\.?\d*|\.\d+))([a-z%]*)$/i.exec(length.trim());
  return match ? `${Number(match[1]) * 2}${match[2] || "px"}` : length;
}

/**
 * Where a label justifies its text run for a `text-align` value. engine draws a label's text inside the label's box,
 * offset by its text-align (`Label` moves the text rect right or to the centre), but a browser flex label sizes its
 * anonymous text run to the text, so text-align alone only aligns wrapped lines. Labels justify that run by this
 * (`--sb-text-justify` in base.css). CSS-wide keywords pass through so the custom property inherits like text-align.
 */
export function textJustify(align: string): string {
  const value = align.trim().toLowerCase();
  switch (value) {
    case "center":
      return "center";
    case "right":
    case "end":
      return "flex-end";
    case "inherit":
    case "initial":
    case "unset":
    case "revert":
      return value;
    default:
      return "flex-start";
  }
}

/**
 * Properties whose pixel lengths engine rounds up to whole screen pixels and that move the layout. engine scales every
 * stylesheet length by the UI scale before layout and ceils the pixel ones (`Length.Scale`, called from
 * `Styles.ApplyScale`), so at a UI scale below one a 12px padding is a whole screen pixel or more larger than 12 scaled
 * pixels, which adds up along a column of padded rows. Font sizes, letter spacing, line heights and flex bases are
 * scaled without rounding. Borders, radii, outlines and shadows are rounded too in the engine, but the browser snaps border
 * widths itself and the rest do not move anything, so they are left alone.
 */
const SCREEN_PIXEL_PROPERTIES = new Set([
  "width", "height", "min-width", "min-height", "max-width", "max-height",
  "left", "right", "top", "bottom", "inset",
  "margin", "margin-left", "margin-right", "margin-top", "margin-bottom",
  "padding", "padding-left", "padding-right", "padding-top", "padding-bottom",
  "gap", "row-gap", "column-gap",
]);

/** Whether engine rounds `property`'s pixel lengths up to whole screen pixels ({@link screenPixelValue}). */
export function roundsToScreenPixels(property: string): boolean {
  return SCREEN_PIXEL_PROPERTIES.has(property);
}

/**
 * A value with each plain pixel length rounded up to a whole screen pixel, the way the engine's `Length.Scale` ceils a
 * pixel length after multiplying it by the UI scale. `--sb-px` is one screen pixel in layout pixels (the root panel
 * writes it from its scale and the device pixel ratio), so `round(up, 12px, var(--sb-px))` lays out as
 * `ceil(12 * scale) / scale`: exactly 12px at a scale of one. Lengths inside functions (`calc()` is an expression in
 * Engine, resolved without rounding), zero, percentages and other units are kept.
 */
export function screenPixelValue(value: string): string {
  let out = "";
  let depth = 0;
  let i = 0;
  const n = value.length;

  while (i < n) {
    const c = value[i];

    if (c === "\"" || c === "'") {
      const end = findQuoteEnd(value, i);
      out += value.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    if (c === "(")
      depth++;
    else if (c === ")")
      depth = Math.max(0, depth - 1);

    if (depth === 0 && (i === 0 || !/[\w.-]/.test(value[i - 1]))) {
      const length = /^(-?(?:\d+\.?\d*|\.\d+))px(?![\w-])/i.exec(value.slice(i));
      if (length) {
        out += Number(length[1]) === 0 ? length[0] : `round(up, ${length[1]}px, var(--sb-px, 1px))`;
        i += length[0].length;
        continue;
      }
    }

    out += c;
    i++;
  }

  return out;
}

/** Keywords that leave a size, offset or basis to the layout rather than fixing it. */
const AUTO_KEYWORDS = /^(auto|none|initial|unset|revert|revert-layer|fit-content|max-content|min-content|stretch|content|-webkit-fill-available)$/;

/** CSS-wide keywords whose layout meaning depends on other rules; no flag is emitted for them. */
const WIDE_KEYWORDS = /^(inherit)$/;

/** A plain percentage (`50%`): engine resolves it against the parent, unlike `calc()`, which it resolves to pixels. */
const PERCENTAGE = /^-?(?:\d+\.?\d*|\.\d+)%$/;

/**
 * How a size value counts for the engine's layout: `0` when the layout sizes the box (auto, keywords), `1` for a fixed
 * length (pixels, em, viewport units and `calc()`, which engine resolves to pixels up front), `2` for a percentage
 * (definite only when the parent's size is). `null` for a value whose meaning comes from elsewhere (`inherit`).
 */
function sizeKind(value: string): 0 | 1 | 2 | null {
  const text = value.trim().toLowerCase();
  if (WIDE_KEYWORDS.test(text))
    return null;

  if (!text || AUTO_KEYWORDS.test(text))
    return 0;

  return PERCENTAGE.test(text) ? 2 : 1;
}

/** Whether an offset (`left`, `top`...) is set: anything but `auto` and the reset keywords. */
function offsetSet(value: string): string {
  return sizeKind(value) ? "1" : "0";
}

/**
 * The custom properties base.css uses to reproduce the engine's flex basis and absolute sizing (see "engine layout" there)
 * for one declaration: which sizes are fixed, which offsets are set, positioning and direction. Each declaration
 * carries its own flags so they cascade exactly like the property they describe. Empty for unrelated properties.
 * `important` is appended to every value.
 */
export function layoutFlags(property: string, value: string, important = ""): Array<[string, string]> {
  const text = value.trim().toLowerCase();
  switch (property) {
    case "width":
    case "height": {
      const kind = sizeKind(text);
      const axis = property === "width" ? "w" : "h";
      return kind === null ? [] : [[`--sb-${axis}len`, (kind === 1 ? "1" : "0") + important], [`--sb-${axis}pct`, (kind === 2 ? "1" : "0") + important]];
    }

    case "max-width":
    case "max-height": {
      // A percentage maximum resolves against an indefinite parent while engine measures content, so it constrains
      // nothing there; only a fixed one turns the measurement into fit-content.
      const kind = sizeKind(text);
      return kind === null ? [] : [[property === "max-width" ? "--sb-wmax" : "--sb-hmax", (kind === 1 ? "1" : "0") + important]];
    }

    case "position":
      return WIDE_KEYWORDS.test(text) ? [] : [["--sb-abs", (text === "absolute" || text === "fixed" ? "1" : "0") + important]];

    case "left":
    case "right":
    case "top":
    case "bottom":
      return WIDE_KEYWORDS.test(text) ? [] : [[`--sb-${property[0]}`, offsetSet(text) + important]];

    case "inset": {
      if (WIDE_KEYWORDS.test(text))
        return [];

      const parts = text.split(/\s+(?![^(]*\))/).filter(Boolean);
      const [top = "auto", right = top, bottom = top, left = right] = parts;
      return [
        ["--sb-t", offsetSet(top) + important],
        ["--sb-r", offsetSet(right) + important],
        ["--sb-b", offsetSet(bottom) + important],
        ["--sb-l", offsetSet(left) + important],
      ];
    }

    case "flex-direction":
    case "flex-flow":
      // `flex-flow` without a direction resets it to row, as in the browser.
      return WIDE_KEYWORDS.test(text) ? [] : [["--sb-col", (/\bcolumn\b/.test(text) ? "1" : "0") + important]];
  }

  return [];
}

/**
 * A flex basis as the engine's layout uses it. engine keeps the basis it measured from an item's content whenever the
 * flex container was sized from its content (Yoga's cached `ComputedFlexBasis`, see base.css), so an explicit basis
 * is written as `var(--sb-fb, basis)`: base.css sets `--sb-fb: auto` on items of such containers. `auto` and other
 * keywords already size from content and stay as they are.
 */
export function flexBasisValue(value: string): string {
  const text = value.trim();
  return !text || AUTO_KEYWORDS.test(text.toLowerCase()) || WIDE_KEYWORDS.test(text.toLowerCase()) ? text : `var(--sb-fb, ${text})`;
}

/**
 * The `flex` shorthand as the engine parses it (`Styles.SetFlex`): numbers are the grow factor, the shrink factor and a
 * pixel basis in that order, a length is the basis, and `none` / `auto` / `initial` expand as in CSS. A single number
 * keeps the browser's `0%` basis (the engine's is 0 pixels, which differs only in a container whose size the browser
 * leaves indefinite, where engine measured content anyway). The basis goes through {@link flexBasisValue}.
 */
export function flexShorthandValue(value: string): string {
  const text = value.trim();
  const lower = text.toLowerCase();
  if (!text || /^(none|auto|initial|inherit|unset|revert|revert-layer)$/.test(lower) || text.includes("var("))
    return text;

  const numbers: string[] = [];
  let basis: string | undefined;
  for (const part of text.split(/\s+(?![^(]*\))/).filter(Boolean)) {
    if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(part)) {
      if (numbers.length < 2)
        numbers.push(part);
      else
        basis = `${Number(part)}px`;
    }
    else {
      basis = part;
      break;
    }
  }

  if (numbers.length === 0 && basis === undefined)
    return text;

  const grow = numbers[0] ?? "0";
  const shrink = numbers[1] ?? "1";
  return `${grow} ${shrink} ${flexBasisValue(basis ?? (numbers.length > 0 ? "0%" : "auto"))}`;
}

/** Keywords in a CSS `transition` shorthand item that are not a property name. */
const TRANSITION_NON_PROPERTY = /^(?:ease|ease-in|ease-out|ease-in-out|linear|step-start|step-end|normal|allow-discrete|steps\(|cubic-bezier\(|linear\(|-?(?:\d+\.?\d*|\.\d+)(?:ms|s))$/i;

/**
 * CSS properties Chromium can animate purely on the GPU compositor thread without per-frame main-thread
 * style recalculation, paint, or Skia raster flushes (`DoEndRasterCHROMIUM`).
 */
const COMPOSITED_TRANSITION_PROPS = new Set(["opacity", "transform", "translate", "scale", "rotate"]);

/**
 * Restrict CSS `transition` declarations to GPU-composited properties (`opacity`, `transform`, `translate`, `scale`,
 * `rotate`). On Windows desktop/Steam Electron builds (`--in-process-gpu --disable-direct-composition` with uncapped
 * FPS), main-thread transitions (`color`, `background-color`, `border-color`, `box-shadow`, `width`, `all`, etc.)
 * force `Document::recalcStyle`, `Paint`, and Skia `DoEndRasterCHROMIUM::Flush` at 300-1000 Hz on the same GPU thread
 * as WebGPU and the Steam Overlay, collapsing frame rates when hovering lists like Overview or Sidebar. Expanding
 * `transition: all <timing>` to `opacity <timing>, transform <timing>` preserves `:intro`/`:outro` fades and slides
 * on the compositor thread while hover highlights snap cleanly in a single frame with zero raster storms.
 */
export function transitionValue(value: string): string {
  const text = value.trim();
  const lower = text.toLowerCase();
  if (!text || /^(?:none|inherit|initial|unset|revert|revert-layer)$/.test(lower))
    return text;

  const explicitComposited = new Set<string>();
  const parsed: Array<{ trimmed: string; property: string | null; timing: string }> = [];
  for (const part of splitTopLevelCommas(text)) {
    const trimmed = part.trim();
    const tokens = trimmed.split(/\s+(?![^(]*\))/).filter(Boolean);
    if (tokens.length === 0)
      continue;

    let property: string | null = null;
    let propertyIndex = -1;
    for (let i = 0; i < tokens.length; i++) {
      const tokenLower = tokens[i].toLowerCase();
      if (tokenLower === "all") {
        property = "all";
        propertyIndex = i;
        break;
      }
      if (tokenLower === "none") {
        property = "none";
        propertyIndex = i;
        break;
      }
      if (!TRANSITION_NON_PROPERTY.test(tokenLower) && !tokenLower.includes("(")) {
        property = tokenLower;
        propertyIndex = i;
        break;
      }
    }

    if (property !== null && COMPOSITED_TRANSITION_PROPS.has(property))
      explicitComposited.add(property);

    const timing = propertyIndex >= 0
      ? tokens.filter((_, idx) => idx !== propertyIndex).join(" ")
      : trimmed;
    parsed.push({ trimmed, property, timing });
  }

  const keptParts: string[] = [];
  const emittedFromAll = new Set<string>();
  for (const item of parsed) {
    if (item.property === "none") {
      keptParts.push(item.trimmed);
      continue;
    }
    if (item.property === null || item.property === "all") {
      const suffix = item.timing ? ` ${item.timing}` : "";
      for (const prop of ["opacity", "transform"]) {
        if (!explicitComposited.has(prop) && !emittedFromAll.has(prop)) {
          emittedFromAll.add(prop);
          keptParts.push(`${prop}${suffix}`);
        }
      }
      continue;
    }
    if (COMPOSITED_TRANSITION_PROPS.has(item.property))
      keptParts.push(item.trimmed);
  }

  return keptParts.length > 0 ? keptParts.join(", ") : "none";
}

/** Split `text` on commas outside parentheses and quotes. */
function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\"" || c === "'")
      i = findQuoteEnd(text, i);
    else if (c === "(")
      depth++;
    else if (c === ")")
      depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Translate one declaration to zero or more browser declarations. `property` must be lowercase. Unknown standard
 * properties pass through with their value translated.
 */
export function translateDeclaration(property: string, rawValue: string, options: DialectOptions = {}): Array<[string, string]> {
  const [value, important] = splitImportant(rawValue);

  if (DROPPED.has(property))
    return [];

  switch (property) {
    case "font-color":
      return [["color", translateValue(value, options) + important]];

    case "sound-in":
    case "sound-out": {
      const sound = unquote(value);
      if (!sound || sound === "none")
        return [[`--sb-${property}`, "none" + important]];

      return [[`--sb-${property}`, JSON.stringify(`${sound}|${options.ruleId ?? ""}`) + important]];
    }

    case "background-image-tint":
    case "background-tint":
      // A tinted image is drawn as the tint colour through the image's alpha (see the rule fix-up in the build
      // plugin, which moves the image into mask-image). Exact for the white images engine UIs tint.
      return value ? [["--sb-tint", value + important], ["background-color", value + important]] : [];

    case "text-stroke": {
      const parts = value.trim().split(/\s+(?![^(]*\))/);
      const width = parts.find((p) => /^-?[\d.]/.test(p)) ?? "0px";
      const color = parts.find((p) => p !== width) ?? "currentcolor";
      return [["-webkit-text-stroke", `${doubleLength(width)} ${color}${important}`], ["paint-order", "stroke fill" + important], ["--sb-text-stroke", textEffectFlag(width) + important]];
    }

    case "text-stroke-width":
      return [["-webkit-text-stroke-width", doubleLength(value) + important], ["paint-order", "stroke fill" + important], ["--sb-text-stroke", textEffectFlag(value) + important]];

    case "text-stroke-color":
      return [["-webkit-text-stroke-color", value + important]];

    case "line-height":
      // Every panel computes its line-height from these (base.css), so a child with another font or size re-applies
      // the inherited multiplier the way the engine's text blocks do.
      return [["--sb-lh", translateValue(lineHeightLength(value), options) + important]];

    case "font-family": {
      const ratio = fontLineHeight(value);
      const out: Array<[string, string]> = [["font-family", translateValue(value, options) + important]];
      if (ratio !== undefined)
        out.push(["--sb-font-lh", String(ratio) + important]);
      if (isMaterialIconsFamily(value)) {
        // Material Icons relies on lowercase OpenType ligatures; inherited uppercase or wide letter-spacing
        // from buttons, headings, or descendant `.label` rules breaks ligature lookup in browsers and renders
        // literal icon names. `--sb-icon-font` also protects the inner `<sb-text>` run in base.css.
        out.push(
          ["--sb-icon-font", "1" + important],
          ["font-feature-settings", "\"liga\"" + important],
          ["text-transform", "lowercase" + important],
          ["letter-spacing", "0px" + important],
        );
      } else if (!/^(inherit|initial|unset|revert|revert-layer)$/i.test(value.trim())) {
        out.push(["--sb-icon-font", "0" + important]);
      }
      return out;
    }

    case "text-align":
      return [["text-align", value.trim() + important], ["--sb-text-justify", textJustify(value) + important]];

    case "text-overflow": {
      // CSS draws an ellipsis only in a block container that clips; engine labels truncate whenever it is set
      // (and it inherits), so labels under an ellipsis lay out as clipping blocks (see base.css).
      const ellipsis = value.trim() === "ellipsis";
      return [
        ["text-overflow", value.trim() + important],
        ["--sb-label-display", (ellipsis ? "block" : "flex") + important],
        ["--sb-label-overflow", (ellipsis ? "hidden" : "visible") + important],
      ];
    }

    case "image-rendering":
      return [["image-rendering", (value.trim() === "point" ? "pixelated" : value.trim() === "pixelated" ? "pixelated" : "auto") + important]];

    case "font-smooth":
      return [["-webkit-font-smoothing", (/^(never|none)$/.test(value.trim()) ? "none" : "antialiased") + important]];

    case "z-index": {
      // Engine orders siblings by sibling index plus z-index (`Panel.GetRenderOrderIndex`); base.css adds the two.
      const z = value.trim();
      return [["--sb-z", (/^-?\d+$/.test(z) ? z : "0") + important]];
    }

    case "text-shadow":
    case "box-shadow": {
      // Engine resolves `currentColor` only in colour properties (`BaseStyles.ResolveCurrentColor`); a shadow keeps
      // the NaN sentinel colour and draws nothing, so a `currentColor` shadow is transparent here too.
      const shadow = translateValue(value, options).replace(/\bcurrentcolor\b/gi, "transparent");
      return property === "text-shadow" ? [[property, shadow + important], ["--sb-text-shadow", textShadowFilter(shadow) + important]] : [[property, shadow + important]];
    }

    case "flex":
      return [["flex", flexShorthandValue(translateValue(value, options)) + important]];

    case "flex-basis":
      return [["flex-basis", flexBasisValue(translateValue(value, options)) + important]];

    case "transition":
      return [["transition", transitionValue(translateValue(value, options)) + important]];
  }

  const flags = layoutFlags(property, value, important);
  const translated = SCREEN_PIXEL_PROPERTIES.has(property) ? screenPixelValue(translateValue(value, options)) : null;
  if (flags.length > 0)
    return [[property, (translated ?? translateValue(value, options)) + important], ...flags];

  if (translated !== null)
    return [[property, translated + important]];

  for (const prefix of ["backdrop-filter-", "filter-"]) {
    if (property.startsWith(prefix) && FILTER_FUNCTIONS.has(property.slice(prefix.length)))
      return [[prefix.slice(0, -1), `${property.slice(prefix.length)}(${translateValue(value, options)})${important}`]];
  }

  return [[property, translateValue(value, options) + important]];
}

/**
 * Split inline declarations (`"width: 10px; background: url(a;b)"`) into property/value pairs, honouring quotes
 * and parentheses. Properties are lowercased.
 */
export function splitDeclarations(text: string): Array<[string, string]> {
  const result: Array<[string, string]> = [];
  let start = 0;
  let depth = 0;

  const flush = (end: number) => {
    const declaration = text.slice(start, end);
    const colon = declaration.indexOf(":");
    if (colon > 0) {
      const property = declaration.slice(0, colon).trim().toLowerCase();
      const value = declaration.slice(colon + 1).trim();
      if (property && value)
        result.push([property, value]);
    }
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\"" || c === "'")
      i = findQuoteEnd(text, i);
    else if (c === "(")
      depth++;
    else if (c === ")")
      depth = Math.max(0, depth - 1);
    else if (c === ";" && depth === 0) {
      flush(i);
      start = i + 1;
    }
  }

  flush(text.length);
  return result;
}
