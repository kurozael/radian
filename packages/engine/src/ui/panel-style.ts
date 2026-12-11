import { Color } from "../math/color.ts";
import { Length, LengthUnit } from "./length.ts";
import { flexBasisValue, layoutFlags, roundsToScreenPixels, screenPixelValue, translateDeclaration, splitDeclarations, textJustify } from "./css/panel-css.ts";
import { UiAssets } from "./ui-assets.ts";

/** Engine `DisplayMode`. */
export enum DisplayMode {
  /** Laid out as a flex container (the default for every panel). */
  Flex = "flex",
  /** Not drawn and takes no space. */
  None = "none",
  /** The panel's box disappears; its children lay out in its place. */
  Contents = "contents",
  /** Block layout. */
  Block = "block",
  /** Grid layout. */
  Grid = "grid",
  /** Inline layout. */
  Inline = "inline",
}

/** Engine `PositionMode`. */
export enum PositionMode {
  /** Normal flow, offsets ignored. */
  Static = "static",
  /** Normal flow, offset by left/top/right/bottom. */
  Relative = "relative",
  /** Out of flow, placed against the parent. */
  Absolute = "absolute",
  /** Out of flow, placed against the root panel. */
  Fixed = "fixed",
}

/** Engine `FlexDirection`. */
export enum FlexDirection {
  /** Top to bottom. */
  Column = "column",
  /** Bottom to top. */
  ColumnReverse = "column-reverse",
  /** Left to right (the default). */
  Row = "row",
  /** Right to left. */
  RowReverse = "row-reverse",
}

/** Engine `Align` (align-items, align-self, align-content). */
export enum Align {
  /** Inherit the container's alignment. */
  Auto = "auto",
  /** Start edge. */
  FlexStart = "flex-start",
  /** Centred. */
  Center = "center",
  /** End edge. */
  FlexEnd = "flex-end",
  /** Fill the cross axis. */
  Stretch = "stretch",
  /** Align text baselines. */
  Baseline = "baseline",
  /** Spread with no outer gaps. */
  SpaceBetween = "space-between",
  /** Spread with half gaps at the ends. */
  SpaceAround = "space-around",
  /** Spread with equal gaps everywhere. */
  SpaceEvenly = "space-evenly",
}

/** Engine `Justify` (justify-content). */
export enum Justify {
  /** Start edge. */
  FlexStart = "flex-start",
  /** Centred. */
  Center = "center",
  /** End edge. */
  FlexEnd = "flex-end",
  /** Spread with no outer gaps. */
  SpaceBetween = "space-between",
  /** Spread with half gaps at the ends. */
  SpaceAround = "space-around",
  /** Spread with equal gaps everywhere. */
  SpaceEvenly = "space-evenly",
}

/** Engine `OverflowMode`. */
export enum OverflowMode {
  /** Children draw outside the box. */
  Visible = "visible",
  /** Children are clipped. */
  Hidden = "hidden",
  /** Children are clipped and the panel scrolls. */
  Scroll = "scroll",
  /** Children are clipped without creating a scroll container. */
  Clip = "clip",
}

/** Engine `PointerEvents`. */
export enum PointerEvents {
  /** The panel takes the mouse. */
  All = "all",
  /** The mouse passes through. */
  None = "none",
}

/** Engine `Wrap` (flex-wrap). */
export enum Wrap {
  /** One line. */
  NoWrap = "nowrap",
  /** Wrap onto new lines. */
  Wrap = "wrap",
  /** Wrap onto new lines, in reverse. */
  WrapReverse = "wrap-reverse",
}

/** Engine `TextAlign`. */
export enum TextAlign {
  /** Default alignment. */
  Auto = "start",
  /** Left aligned. */
  Left = "left",
  /** Centred. */
  Center = "center",
  /** Right aligned. */
  Right = "right",
  /** Justified. */
  Justify = "justify",
}

/** Engine `WhiteSpace`. */
export enum WhiteSpace {
  /** Collapse spaces and wrap. */
  Normal = "normal",
  /** Collapse spaces, never wrap. */
  NoWrap = "nowrap",
  /** Keep newlines, collapse other spaces, wrap. */
  PreLine = "pre-line",
  /** Keep all whitespace, never wrap. */
  Pre = "pre",
  /** Keep all whitespace and wrap. */
  PreWrap = "pre-wrap",
}

/** Engine `ObjectFit` (how an Image's texture fills its box). */
export enum ObjectFit {
  /** Stretch to fill. */
  Fill = "fill",
  /** Fit inside, keeping the aspect ratio. */
  Contain = "contain",
  /** Cover the box, keeping the aspect ratio. */
  Cover = "cover",
  /** Natural size. */
  None = "none",
}

/** A length-valued style property: a Length, a number of pixels, CSS text, or null to unset. */
export type LengthValue = Length | number | string | null | undefined;

/** Something with a path that can be shown as a background image: a texture resource, a RenderTexture, or a URL. */
export type ImageSource = string | { readonly path: string } | null | undefined;

/**
 * CSS shorthand properties that can overwrite or be overridden by longhand declarations.
 * Bypassing the `written` skip for these (and clearing overlapping cached longhands) prevents
 * shorthand/longhand desyncs when toggling conditional styles or mixing `style="..."` with typed setters.
 */
const SHORTHAND_PROPERTIES = new Set([
  "all",
  "animation",
  "background",
  "border",
  "border-block",
  "border-block-color",
  "border-block-end",
  "border-block-start",
  "border-block-style",
  "border-block-width",
  "border-bottom",
  "border-color",
  "border-image",
  "border-inline",
  "border-inline-color",
  "border-inline-end",
  "border-inline-start",
  "border-inline-style",
  "border-inline-width",
  "border-left",
  "border-radius",
  "border-right",
  "border-style",
  "border-top",
  "border-width",
  "columns",
  "flex",
  "flex-flow",
  "font",
  "gap",
  "grid",
  "grid-area",
  "grid-column",
  "grid-row",
  "grid-template",
  "inset",
  "inset-block",
  "inset-inline",
  "list-style",
  "margin",
  "margin-block",
  "margin-inline",
  "mask",
  "outline",
  "overflow",
  "padding",
  "padding-block",
  "padding-inline",
  "place-content",
  "place-items",
  "place-self",
  "scroll-margin",
  "scroll-padding",
  "text-decoration",
  "transition",
]);

/** The element a {@link PanelStyle} writes to. Only the inline style declaration is touched. */
interface StyleTarget {
  /** The panel's DOM element, or null before it exists. */
  readonly element: HTMLElement | null;
  /** Optional notification when display or pointer-events changes (for cached wantsMouseInput). */
  _onStyleMouseInputChanged?(): void;
}

/**
 * A panel's inline style (engine `Panel.Style`): typed setters that write the element's inline style, so they win
 * over stylesheet rules exactly like the engine's per-panel style overrides. Reading a property returns what was last set
 * through this object, not the computed style.
 *
 * ```ts
 * panel.style.left = Length.percent(50);
 * panel.style.display = DisplayMode.None;
 * panel.style.set("width: 10px; background-color: red");
 * ```
 */
export class PanelStyle {
  /** Values set through the typed accessors, by CSS property name. */
  private readonly values = new Map<string, unknown>();

  /** Last written CSS string per property ("" means removed) so identical writes are O(1) no-ops. */
  private readonly written = new Map<string, string>();

  /** The panel (or anything with an element) this style writes to. */
  private readonly target: StyleTarget;

  /** A style writing to `target`'s element. */
  constructor(target: StyleTarget) {
    this.target = target;
  }

  /**
   * Set declarations from CSS text (`"width: 10px; color: red"`), or one property by name. Properties not mentioned
   * keep their current value, like the engine. panel-only properties are translated (see `css/panel-css.ts`).
   */
  set(styles: string, value?: string): boolean {
    if (value !== undefined)
      return this.setProperty(styles, value);

    let any = false;
    for (const [property, text] of splitDeclarations(styles))
      any = this.setProperty(property, text) || any;

    return any;
  }

  /**
   * Remove the inline declarations CSS text set (`"width: 10px; color: red"`): every property it names, with the
   * helper properties a panel declaration expands to (a width's `--sb-wlen`, for example). Properties it does not
   * name keep their values.
   */
  remove(styles: string): void {
    const element = this.target.element;
    if (!element)
      return;

    let mouseInputChanged = false;
    for (const [property, text] of splitDeclarations(styles)) {
      this.values.delete(property.trim().toLowerCase());
      for (const [name] of translateDeclaration(property.trim().toLowerCase(), text.trim(), { assetUrl: UiAssets.cssUrl })) {
        this.written.delete(name);
        if (SHORTHAND_PROPERTIES.has(name))
          this.invalidateShorthand(name);
        element.style.removeProperty(name);
        if (name === "display" || name === "pointer-events")
          mouseInputChanged = true;
      }
    }

    if (mouseInputChanged)
      this.target._onStyleMouseInputChanged?.();
  }

  /** Remove every inline declaration. */
  clear(): void {
    this.values.clear();
    this.written.clear();
    const element = this.target.element;
    if (element) {
      if (element.style.cssText !== "") {
        element.style.cssText = "";
        this.target._onStyleMouseInputChanged?.();
      }
    }
  }

  /** No-op kept for ported code: inline styles apply immediately in the browser (engine `Style.Dirty`). */
  dirty(): void {}

  /** @internal Drop a cached entry after a direct `element.style` mutation outside {@link PanelStyle}. */
  _invalidate(property: string): void {
    this.written.delete(property);
  }

  /** Drop cached longhand entries that a CSS shorthand declaration may overwrite. */
  private invalidateShorthand(shorthand: string): void {
    if (this.written.size === 0)
      return;
    if (shorthand === "all") {
      this.written.clear();
      return;
    }
    switch (shorthand) {
      case "inset":
      case "inset-block":
      case "inset-inline":
        this.written.delete("top");
        this.written.delete("right");
        this.written.delete("bottom");
        this.written.delete("left");
        for (const key of this.written.keys()) {
          if (key.startsWith("inset-"))
            this.written.delete(key);
        }
        break;
      case "gap":
        this.written.delete("row-gap");
        this.written.delete("column-gap");
        break;
      case "flex":
        this.written.delete("flex-grow");
        this.written.delete("flex-shrink");
        this.written.delete("flex-basis");
        break;
      case "flex-flow":
        this.written.delete("flex-direction");
        this.written.delete("flex-wrap");
        break;
      case "overflow":
        this.written.delete("overflow-x");
        this.written.delete("overflow-y");
        break;
      case "place-content":
        this.written.delete("align-content");
        this.written.delete("justify-content");
        break;
      case "place-items":
        this.written.delete("align-items");
        this.written.delete("justify-items");
        break;
      case "place-self":
        this.written.delete("align-self");
        this.written.delete("justify-self");
        break;
      case "columns":
        this.written.delete("column-width");
        this.written.delete("column-count");
        break;
      case "font":
        this.written.delete("line-height");
        for (const key of this.written.keys()) {
          if (key.startsWith("font-"))
            this.written.delete(key);
        }
        break;
      default: {
        const prefix = shorthand.startsWith("scroll-margin") ? "scroll-margin-"
          : shorthand.startsWith("scroll-padding") ? "scroll-padding-"
          : shorthand.startsWith("text-decoration") ? "text-decoration-"
          : shorthand.startsWith("list-style") ? "list-style-"
          : `${shorthand.split("-")[0]}-`;
        for (const key of this.written.keys()) {
          if (key.startsWith(prefix))
            this.written.delete(key);
        }
        break;
      }
    }
  }

  /** Write one declaration, translating engine properties and values. */
  private setProperty(property: string, value: string): boolean {
    const element = this.target.element;
    if (!element)
      return false;

    const pairs = translateDeclaration(property.trim().toLowerCase(), value.trim(), { assetUrl: UiAssets.cssUrl });
    let mouseInputChanged = false;
    for (const [name, text] of pairs) {
      const important = /\s*!important\s*$/i.test(text);
      const raw = important ? text.replace(/\s*!important\s*$/i, "") : text;
      const cacheKey = important ? `${raw}!` : raw;
      const shorthand = SHORTHAND_PROPERTIES.has(name);
      if (!shorthand && this.written.get(name) === cacheKey)
        continue;
      if (shorthand) {
        this.written.delete(name);
        this.invalidateShorthand(name);
      } else {
        this.written.set(name, cacheKey);
      }
      element.style.setProperty(name, raw, important ? "important" : "");
      if (name === "display" || name === "pointer-events")
        mouseInputChanged = true;
    }

    if (mouseInputChanged)
      this.target._onStyleMouseInputChanged?.();

    return pairs.length > 0;
  }

  /** Store and write a raw CSS value; null or empty removes the declaration. */
  private write(property: string, stored: unknown, css: string | null): void {
    const normalized = css === null || css === "" ? "" : css;
    if (stored === null || stored === undefined || normalized === "")
      this.values.delete(property);
    else
      this.values.set(property, stored);

    const element = this.target.element;
    if (!element)
      return;

    const shorthand = SHORTHAND_PROPERTIES.has(property);
    if (!shorthand) {
      const prev = this.written.get(property);
      if (prev === normalized)
        return;
      if (prev === undefined && normalized === "" && element.style.getPropertyValue(property) === "") {
        this.written.set(property, "");
        return;
      }
      this.written.set(property, normalized);
    } else {
      this.written.delete(property);
      this.invalidateShorthand(property);
    }

    if (normalized === "")
      element.style.removeProperty(property);
    else
      element.style.setProperty(property, normalized);

    // the engine layout flags travel with the declaration they describe, as they do through translateDeclaration.
    for (const [name, flag] of layoutFlags(property, normalized || "auto")) {
      if (normalized === "") {
        this.written.set(name, "");
        element.style.removeProperty(name);
      } else {
        this.written.set(name, flag);
        element.style.setProperty(name, flag);
      }
    }

    if (property === "display" || property === "pointer-events")
      this.target._onStyleMouseInputChanged?.();
  }

  /** Read back a stored value. */
  private read<T>(property: string): T | null {
    return (this.values.get(property) as T | undefined) ?? null;
  }

  /** Set a length property. */
  private setLength(property: string, value: LengthValue): void {
    const length = Length.from(value);
    const css = length ? length.toCss() : null;
    this.write(property, length, css === null ? null : property === "flex-basis" ? flexBasisValue(css) : roundsToScreenPixels(property) ? screenPixelValue(css) : css);
  }

  /** Set a plain numeric property. */
  private setNumber(property: string, value: number | null | undefined): void {
    this.write(property, value ?? null, value === null || value === undefined || !Number.isFinite(value) ? null : String(value));
  }

  /** Set a keyword property from an enum string. */
  private setKeyword(property: string, value: string | null | undefined): void {
    this.write(property, value ?? null, value ?? null);
  }

  /** Set a colour property. */
  private setColor(property: string, value: Color | string | null | undefined): void {
    this.write(property, value ?? null, value == null ? null : typeof value === "string" ? value : colorToCss(value));
  }

  /** Width. */
  get width(): Length | null { return this.read("width"); }
  set width(value: LengthValue) { this.setLength("width", value); }

  /** Height. */
  get height(): Length | null { return this.read("height"); }
  set height(value: LengthValue) { this.setLength("height", value); }

  /** Minimum width. */
  get minWidth(): Length | null { return this.read("min-width"); }
  set minWidth(value: LengthValue) { this.setLength("min-width", value); }

  /** Maximum width. */
  get maxWidth(): Length | null { return this.read("max-width"); }
  set maxWidth(value: LengthValue) { this.setLength("max-width", value); }

  /** Minimum height. */
  get minHeight(): Length | null { return this.read("min-height"); }
  set minHeight(value: LengthValue) { this.setLength("min-height", value); }

  /** Maximum height. */
  get maxHeight(): Length | null { return this.read("max-height"); }
  set maxHeight(value: LengthValue) { this.setLength("max-height", value); }

  /** Left offset. */
  get left(): Length | null { return this.read("left"); }
  set left(value: LengthValue) { this.setLength("left", value); }

  /** Top offset. */
  get top(): Length | null { return this.read("top"); }
  set top(value: LengthValue) { this.setLength("top", value); }

  /** Right offset. */
  get right(): Length | null { return this.read("right"); }
  set right(value: LengthValue) { this.setLength("right", value); }

  /** Bottom offset. */
  get bottom(): Length | null { return this.read("bottom"); }
  set bottom(value: LengthValue) { this.setLength("bottom", value); }

  /** Left margin. */
  get marginLeft(): Length | null { return this.read("margin-left"); }
  set marginLeft(value: LengthValue) { this.setLength("margin-left", value); }

  /** Top margin. */
  get marginTop(): Length | null { return this.read("margin-top"); }
  set marginTop(value: LengthValue) { this.setLength("margin-top", value); }

  /** Right margin. */
  get marginRight(): Length | null { return this.read("margin-right"); }
  set marginRight(value: LengthValue) { this.setLength("margin-right", value); }

  /** Bottom margin. */
  get marginBottom(): Length | null { return this.read("margin-bottom"); }
  set marginBottom(value: LengthValue) { this.setLength("margin-bottom", value); }

  /** Left padding. */
  get paddingLeft(): Length | null { return this.read("padding-left"); }
  set paddingLeft(value: LengthValue) { this.setLength("padding-left", value); }

  /** Top padding. */
  get paddingTop(): Length | null { return this.read("padding-top"); }
  set paddingTop(value: LengthValue) { this.setLength("padding-top", value); }

  /** Right padding. */
  get paddingRight(): Length | null { return this.read("padding-right"); }
  set paddingRight(value: LengthValue) { this.setLength("padding-right", value); }

  /** Bottom padding. */
  get paddingBottom(): Length | null { return this.read("padding-bottom"); }
  set paddingBottom(value: LengthValue) { this.setLength("padding-bottom", value); }

  /** Flex basis. */
  get flexBasis(): Length | null { return this.read("flex-basis"); }
  set flexBasis(value: LengthValue) { this.setLength("flex-basis", value); }

  /** Gap between rows and columns. */
  get gap(): Length | null { return this.read("gap"); }
  set gap(value: LengthValue) { this.setLength("gap", value); }

  /** Gap between rows. */
  get rowGap(): Length | null { return this.read("row-gap"); }
  set rowGap(value: LengthValue) { this.setLength("row-gap", value); }

  /** Gap between columns. */
  get columnGap(): Length | null { return this.read("column-gap"); }
  set columnGap(value: LengthValue) { this.setLength("column-gap", value); }

  /** Font size. */
  get fontSize(): Length | null { return this.read("font-size"); }
  set fontSize(value: LengthValue) { this.setLength("font-size", value); }

  /** Letter spacing. */
  get letterSpacing(): Length | null { return this.read("letter-spacing"); }
  set letterSpacing(value: LengthValue) { this.setLength("letter-spacing", value); }

  /** Line height: a multiple of the font's natural line height, as in the engine (see `lineHeightLength`). */
  get lineHeight(): Length | null { return this.read("--sb-lh"); }
  set lineHeight(value: LengthValue) {
    const length = Length.from(value);
    const css = !length ? null : length.unit === LengthUnit.Percentage ? `${length.value / 100}em` : length.unit === LengthUnit.Auto ? "1em" : length.toCss();
    this.write("--sb-lh", length, css);
  }

  /** Rounding of every corner. */
  get borderRadius(): Length | null { return this.read("border-radius"); }
  set borderRadius(value: LengthValue) { this.setLength("border-radius", value); }

  /** Border width on every side. */
  get borderWidth(): Length | null { return this.read("border-width"); }
  set borderWidth(value: LengthValue) { this.setLength("border-width", value); }

  /** Left border width. */
  get borderLeftWidth(): Length | null { return this.read("border-left-width"); }
  set borderLeftWidth(value: LengthValue) { this.setLength("border-left-width", value); }

  /** Top border width. */
  get borderTopWidth(): Length | null { return this.read("border-top-width"); }
  set borderTopWidth(value: LengthValue) { this.setLength("border-top-width", value); }

  /** Right border width. */
  get borderRightWidth(): Length | null { return this.read("border-right-width"); }
  set borderRightWidth(value: LengthValue) { this.setLength("border-right-width", value); }

  /** Bottom border width. */
  get borderBottomWidth(): Length | null { return this.read("border-bottom-width"); }
  set borderBottomWidth(value: LengthValue) { this.setLength("border-bottom-width", value); }

  /** Horizontal transform origin. */
  get transformOriginX(): Length | null { return this.read("--sb-origin-x"); }
  set transformOriginX(value: LengthValue) { this.setLength("--sb-origin-x", value); this.writeOrigin(); }

  /** Vertical transform origin. */
  get transformOriginY(): Length | null { return this.read("--sb-origin-y"); }
  set transformOriginY(value: LengthValue) { this.setLength("--sb-origin-y", value); this.writeOrigin(); }

  /** Backdrop blur radius (engine `BackdropFilterBlur`). */
  get backdropFilterBlur(): Length | null { return this.read("--sb-backdrop-blur"); }
  set backdropFilterBlur(value: LengthValue) {
    const length = Length.from(value);
    this.values.set("--sb-backdrop-blur", length);
    this.write("backdrop-filter", length, length ? `blur(${length.toCss()})` : null);
  }

  /** Blur radius of the panel itself (engine `FilterBlur`). */
  get filterBlur(): Length | null { return this.read("--sb-filter-blur"); }
  set filterBlur(value: LengthValue) {
    const length = Length.from(value);
    this.values.set("--sb-filter-blur", length);
    this.write("filter", length, length ? `blur(${length.toCss()})` : null);
  }

  /** Grow factor. */
  get flexGrow(): number | null { return this.read("flex-grow"); }
  set flexGrow(value: number | null | undefined) { this.setNumber("flex-grow", value); }

  /** Shrink factor. */
  get flexShrink(): number | null { return this.read("flex-shrink"); }
  set flexShrink(value: number | null | undefined) { this.setNumber("flex-shrink", value); }

  /** Opacity, 0-1. */
  get opacity(): number | null { return this.read("opacity"); }
  set opacity(value: number | null | undefined) { this.setNumber("opacity", value); }

  /** Stacking order among siblings. */
  get zIndex(): number | null { return this.read("--sb-z"); }
  /** Z-index, added to the sibling index for the render order as the engine does (see base.css). */
  set zIndex(value: number | null | undefined) { this.setNumber("--sb-z", value === null || value === undefined ? value : Math.trunc(value)); }

  /** Font weight (100-900). */
  get fontWeight(): number | null { return this.read("font-weight"); }
  set fontWeight(value: number | null | undefined) { this.setNumber("font-weight", value); }

  /** Order among flex siblings. */
  get order(): number | null { return this.read("order"); }
  set order(value: number | null | undefined) { this.setNumber("order", value); }

  /** Width over height. */
  get aspectRatio(): number | null { return this.read("aspect-ratio"); }
  set aspectRatio(value: number | null | undefined) { this.setNumber("aspect-ratio", value); }

  /** Display mode. */
  get display(): DisplayMode | null { return this.read("display"); }
  set display(value: DisplayMode | null | undefined) { this.setKeyword("display", value); }

  /** Position mode. */
  get position(): PositionMode | null { return this.read("position"); }
  set position(value: PositionMode | null | undefined) { this.setKeyword("position", value === PositionMode.Fixed ? PositionMode.Absolute : value); }

  /** Main axis direction. */
  get flexDirection(): FlexDirection | null { return this.read("flex-direction"); }
  set flexDirection(value: FlexDirection | null | undefined) { this.setKeyword("flex-direction", value); }

  /** Wrapping. */
  get flexWrap(): Wrap | null { return this.read("flex-wrap"); }
  set flexWrap(value: Wrap | null | undefined) { this.setKeyword("flex-wrap", value); }

  /** Main axis distribution. */
  get justifyContent(): Justify | null { return this.read("justify-content"); }
  set justifyContent(value: Justify | null | undefined) { this.setKeyword("justify-content", value); }

  /** Cross axis alignment of children. */
  get alignItems(): Align | null { return this.read("align-items"); }
  set alignItems(value: Align | null | undefined) { this.setKeyword("align-items", value); }

  /** Cross axis alignment of this panel. */
  get alignSelf(): Align | null { return this.read("align-self"); }
  set alignSelf(value: Align | null | undefined) { this.setKeyword("align-self", value); }

  /** Line distribution when wrapping. */
  get alignContent(): Align | null { return this.read("align-content"); }
  set alignContent(value: Align | null | undefined) { this.setKeyword("align-content", value); }

  /** Overflow on both axes. */
  get overflow(): OverflowMode | null { return this.read("overflow"); }
  set overflow(value: OverflowMode | null | undefined) { this.setKeyword("overflow", value); }

  /** Horizontal overflow. */
  get overflowX(): OverflowMode | null { return this.read("overflow-x"); }
  set overflowX(value: OverflowMode | null | undefined) { this.setKeyword("overflow-x", value); }

  /** Vertical overflow. */
  get overflowY(): OverflowMode | null { return this.read("overflow-y"); }
  set overflowY(value: OverflowMode | null | undefined) { this.setKeyword("overflow-y", value); }

  /** Mouse input. */
  get pointerEvents(): PointerEvents | null { return this.read("pointer-events"); }
  set pointerEvents(value: PointerEvents | null | undefined) { this.setKeyword("pointer-events", value); }

  /** Text alignment. */
  get textAlign(): TextAlign | null { return this.read("text-align"); }
  set textAlign(value: TextAlign | null | undefined) {
    this.setKeyword("text-align", value);
    this.write("--sb-text-justify", value ?? null, value == null ? null : textJustify(value));
  }

  /** Whitespace handling. */
  get whiteSpace(): WhiteSpace | null { return this.read("white-space"); }
  set whiteSpace(value: WhiteSpace | null | undefined) { this.setKeyword("white-space", value); }

  /** How an image fills its box. */
  get objectFit(): ObjectFit | null { return this.read("object-fit"); }
  set objectFit(value: ObjectFit | null | undefined) { this.setKeyword("object-fit", value); }

  /** Font family name. */
  get fontFamily(): string | null { return this.read("font-family"); }
  set fontFamily(value: string | null | undefined) {
    if (!value) {
      this.write("font-family", null, null);
      this.write("--sb-font-lh", null, null);
      this.write("--sb-icon-font", null, null);
      return;
    }
    const quoted = `"${value.replace(/"/g, "")}"`;
    for (const [prop, css] of translateDeclaration("font-family", quoted))
      this.write(prop, prop === "font-family" ? value : css, css);
  }

  /** Mouse cursor name. */
  get cursor(): string | null { return this.read("cursor"); }
  set cursor(value: string | null | undefined) { this.setKeyword("cursor", value); }

  /** Text colour (engine `FontColor`). */
  get fontColor(): Color | string | null { return this.read("color"); }
  set fontColor(value: Color | string | null | undefined) { this.setColor("color", value); }

  /** Background colour. */
  get backgroundColor(): Color | string | null { return this.read("background-color"); }
  set backgroundColor(value: Color | string | null | undefined) { this.setColor("background-color", value); }

  /** Border colour on every side. */
  get borderColor(): Color | string | null { return this.read("border-color"); }
  set borderColor(value: Color | string | null | undefined) { this.setColor("border-color", value); }

  /** Left border colour. */
  get borderLeftColor(): Color | string | null { return this.read("border-left-color"); }
  set borderLeftColor(value: Color | string | null | undefined) { this.setColor("border-left-color", value); }

  /** Top border colour. */
  get borderTopColor(): Color | string | null { return this.read("border-top-color"); }
  set borderTopColor(value: Color | string | null | undefined) { this.setColor("border-top-color", value); }

  /** Right border colour. */
  get borderRightColor(): Color | string | null { return this.read("border-right-color"); }
  set borderRightColor(value: Color | string | null | undefined) { this.setColor("border-right-color", value); }

  /** Bottom border colour. */
  get borderBottomColor(): Color | string | null { return this.read("border-bottom-color"); }
  set borderBottomColor(value: Color | string | null | undefined) { this.setColor("border-bottom-color", value); }

  /**
   * Background image: a texture resource or an asset path (resolved against the asset server), a full URL, or a
   * {@link import("./render-texture.ts").RenderTexture} (its current pixels; assign it again after re-rendering).
   */
  get backgroundImage(): ImageSource { return this.read("background-image"); }
  set backgroundImage(value: ImageSource) {
    const path = value == null ? null : typeof value === "string" ? value : value.path;
    this.write("background-image", value ?? null, path ? `url("${UiAssets.url(path)}")` : null);
  }

  /** Background tint, multiplied over the image (engine `BackgroundTint`); see `background-image-tint`. */
  get backgroundTint(): Color | string | null { return this.read("--sb-tint"); }
  set backgroundTint(value: Color | string | null | undefined) {
    this.values.set("--sb-tint", value ?? null);
    const element = this.target.element;
    if (!element)
      return;

    for (const [name, text] of translateDeclaration("background-image-tint", value == null ? "" : typeof value === "string" ? value : colorToCss(value), {})) {
      if (this.written.get(name) === text)
        continue;
      this.written.set(name, text);
      element.style.setProperty(name, text);
    }
  }

  /** CSS transform: a {@link PanelTransform} or transform text. */
  get transform(): PanelTransform | string | null { return this.read("transform"); }
  set transform(value: PanelTransform | string | null | undefined) {
    this.write("transform", value ?? null, value == null ? null : typeof value === "string" ? value : value.toCss());
  }

  /** Write transform-origin from the two stored axes. */
  private writeOrigin(): void {
    const x = this.read<Length>("--sb-origin-x");
    const y = this.read<Length>("--sb-origin-y");
    const element = this.target.element;
    if (!element)
      return;

    const normalized = !x && !y ? "" : `${x?.toCss() ?? "50%"} ${y?.toCss() ?? "50%"}`;
    if (this.written.get("transform-origin") === normalized)
      return;
    this.written.set("transform-origin", normalized);
    if (normalized === "")
      element.style.removeProperty("transform-origin");
    else
      element.style.setProperty("transform-origin", normalized);
  }
}

/** One step of a {@link PanelTransform}. */
interface TransformEntry {
  /** CSS transform function text. */
  readonly css: string;
}

/**
 * A list of transform steps (engine `PanelTransform`), built with the `add*` methods and applied in order.
 *
 * ```ts
 * const t = new PanelTransform();
 * t.addTranslate(Length.percent(-50), Length.percent(-50));
 * t.addScale(1.2);
 * panel.style.transform = t;
 * ```
 */
export class PanelTransform {
  /** The steps, in order. */
  private readonly entries: TransformEntry[] = [];

  /** Whether there are no steps. */
  isEmpty(): boolean {
    return this.entries.length === 0;
  }

  /** Remove every step. */
  clear(): void {
    this.entries.length = 0;
  }

  /** Move by `x` and `y`. */
  addTranslate(x: LengthValue, y: LengthValue): void {
    this.entries.push({ css: `translate(${Length.from(x)?.toCss() ?? "0px"}, ${Length.from(y)?.toCss() ?? "0px"})` });
  }

  /** Move horizontally. */
  addTranslateX(x: LengthValue): void {
    this.entries.push({ css: `translateX(${Length.from(x)?.toCss() ?? "0px"})` });
  }

  /** Move vertically. */
  addTranslateY(y: LengthValue): void {
    this.entries.push({ css: `translateY(${Length.from(y)?.toCss() ?? "0px"})` });
  }

  /** Scale uniformly, or per axis. */
  addScale(x: number, y = x, z = 1): void {
    this.entries.push({ css: z === 1 ? `scale(${x}, ${y})` : `scale3d(${x}, ${y}, ${z})` });
  }

  /** Rotate by degrees around each axis (z is the in-plane rotation). */
  addRotation(x: number, y: number, z: number): void {
    if (x)
      this.entries.push({ css: `rotateX(${x}deg)` });
    if (y)
      this.entries.push({ css: `rotateY(${y}deg)` });
    if (z)
      this.entries.push({ css: `rotate(${z}deg)` });
  }

  /** Skew by degrees. */
  addSkew(x: number, y: number): void {
    this.entries.push({ css: `skew(${x}deg, ${y}deg)` });
  }

  /** The CSS `transform` value. */
  toCss(): string {
    return this.entries.length === 0 ? "none" : this.entries.map((e) => e.css).join(" ");
  }

  /** Same as {@link toCss}. */
  toString(): string {
    return this.toCss();
  }
}

/** CSS text for an engine colour (sRGB components 0-1). */
export function colorToCss(color: Color): string {
  const r = Math.round(clamp01(color.r) * 255);
  const g = Math.round(clamp01(color.g) * 255);
  const b = Math.round(clamp01(color.b) * 255);
  return `rgba(${r}, ${g}, ${b}, ${Math.round(clamp01(color.a) * 1000) / 1000})`;
}

/** Clamp to 0-1. */
function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}
