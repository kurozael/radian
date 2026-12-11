import { formatNumber } from "../math/format.ts";

/** What a {@link Length} measures in (engine `LengthUnit`). */
export enum LengthUnit {
  /** The layout engine picks the size. */
  Auto = 0,
  /** Design pixels (1/1080th of the screen height under a ConsistentHeight ScreenPanel). */
  Pixels,
  /** 0-100 percent of the parent's size. */
  Percentage,
  /** 0-100 percent of the viewport height. */
  ViewHeight,
  /** 0-100 percent of the viewport width. */
  ViewWidth,
  /** 0-100 percent of the smaller viewport side. */
  ViewMin,
  /** 0-100 percent of the larger viewport side. */
  ViewMax,
  /** Background alignment: the start edge. */
  Start,
  /** Background sizing: cover the box. */
  Cover,
  /** Background sizing: fit inside the box. */
  Contain,
  /** Background alignment: the end edge. */
  End,
  /** Background alignment: centred. */
  Center,
  /** No value; the property is unset. */
  Undefined,
  /** A `calc()` expression. */
  Expression,
  /** Multiples of the root font size. */
  RootEm,
  /** Multiples of the element's font size. */
  Em,
}

/** CSS suffix per unit, for the units that carry a number. */
const SUFFIX: Partial<Record<LengthUnit, string>> = {
  [LengthUnit.Pixels]: "px",
  [LengthUnit.Percentage]: "%",
  [LengthUnit.RootEm]: "rem",
  [LengthUnit.Em]: "em",
};

/** Root custom property each viewport unit reads, set by the UI root to its unscaled size (see `RootPanel`). */
const VIEWPORT_VARIABLE: Partial<Record<LengthUnit, string>> = {
  [LengthUnit.ViewHeight]: "--sb-vh",
  [LengthUnit.ViewWidth]: "--sb-vw",
  [LengthUnit.ViewMin]: "--sb-vmin",
  [LengthUnit.ViewMax]: "--sb-vmax",
};

/**
 * A CSS length (engine `Length`): a value and a unit. Immutable. Plain numbers are accepted wherever a Length is,
 * meaning pixels, the way C#'s implicit `float` conversion works (`Style.Left = 10`).
 *
 * ```ts
 * panel.style.left = Length.percent(50);
 * panel.style.width = 120; // pixels
 * ```
 */
export class Length {
  /** The amount, in {@link unit}s. */
  readonly value: number;

  /** What {@link value} measures. */
  readonly unit: LengthUnit;

  /** The `calc()` body for {@link LengthUnit.Expression}. */
  readonly expression: string | null;

  /** A length of `value` `unit`s. */
  constructor(value: number, unit: LengthUnit, expression: string | null = null) {
    this.value = value;
    this.unit = unit;
    this.expression = expression;
  }

  /** Pixels (engine `Length.Pixels`). */
  static pixels(pixels: number): Length {
    return new Length(pixels, LengthUnit.Pixels);
  }

  /** 0-100 percent of the parent (engine `Length.Percent`). */
  static percent(percent: number): Length {
    return new Length(percent, LengthUnit.Percentage);
  }

  /** A 0-1 fraction of the parent, stored as a percentage (engine `Length.Fraction`). */
  static fraction(fraction: number): Length {
    return new Length(fraction * 100, LengthUnit.Percentage);
  }

  /** 0-100 percent of the viewport height (engine `Length.ViewHeight`). */
  static viewHeight(percentage: number): Length {
    return new Length(percentage, LengthUnit.ViewHeight);
  }

  /** 0-100 percent of the viewport width (engine `Length.ViewWidth`). */
  static viewWidth(percentage: number): Length {
    return new Length(percentage, LengthUnit.ViewWidth);
  }

  /** 0-100 percent of the smaller viewport side (engine `Length.ViewMin`). */
  static viewMin(percentage: number): Length {
    return new Length(percentage, LengthUnit.ViewMin);
  }

  /** 0-100 percent of the larger viewport side (engine `Length.ViewMax`). */
  static viewMax(percentage: number): Length {
    return new Length(percentage, LengthUnit.ViewMax);
  }

  /** Multiples of the root font size (engine `Length.Rem`). */
  static rem(value: number): Length {
    return new Length(value, LengthUnit.RootEm);
  }

  /** Multiples of the element's font size (engine `Length.Em`). */
  static em(value: number): Length {
    return new Length(value, LengthUnit.Em);
  }

  /** A `calc()` expression (engine `Length.Calc`). */
  static calc(expression: string): Length {
    return new Length(0, LengthUnit.Expression, expression);
  }

  /** Let layout decide (engine `Length.Auto`). */
  static readonly auto = new Length(0, LengthUnit.Auto);

  /** Background sizing that covers the box (engine `Length.Cover`). */
  static readonly cover = new Length(0, LengthUnit.Cover);

  /** Background sizing that fits the box (engine `Length.Contain`). */
  static readonly contain = new Length(0, LengthUnit.Contain);

  /** No value (engine `Length.Undefined`). */
  static readonly undefined = new Length(0, LengthUnit.Undefined);

  /**
   * Parse a CSS length: `10px`, `50%`, `2em`, `1.5rem`, `30vh`, `auto`, `cover`, `calc(...)`, or a bare number
   * (pixels). Returns null when the text is not a length (engine `Length.Parse`).
   */
  static parse(text: string | null | undefined): Length | null {
    if (text == null)
      return null;

    const value = text.trim().toLowerCase();
    if (!value)
      return null;

    switch (value) {
      case "auto": return Length.auto;
      case "cover": return Length.cover;
      case "contain": return Length.contain;
      case "start": case "left": case "top": return new Length(0, LengthUnit.Start);
      case "end": case "right": case "bottom": return new Length(0, LengthUnit.End);
      case "center": return new Length(0, LengthUnit.Center);
      case "undefined": case "initial": case "unset": return Length.undefined;
    }

    if (value.startsWith("calc("))
      return Length.calc(value.slice(5, -1));

    const match = /^(-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?)\s*(px|%|em|rem|vh|vw|vmin|vmax)?$/.exec(value);
    if (!match)
      return null;

    const amount = Number(match[1]);
    switch (match[2]) {
      case "%": return Length.percent(amount);
      case "em": return Length.em(amount);
      case "rem": return Length.rem(amount);
      case "vh": return Length.viewHeight(amount);
      case "vw": return Length.viewWidth(amount);
      case "vmin": return Length.viewMin(amount);
      case "vmax": return Length.viewMax(amount);
      default: return Length.pixels(amount);
    }
  }

  /** A Length from a Length, a number of pixels, or CSS text; null when there is nothing usable. */
  static from(value: Length | number | string | null | undefined): Length | null {
    if (value == null)
      return null;

    if (value instanceof Length)
      return value;

    if (typeof value === "number")
      return Number.isFinite(value) ? Length.pixels(value) : null;

    return Length.parse(value);
  }

  /**
   * The size in pixels given the parent `dimension` the percentage units refer to (engine `GetPixels`). Viewport
   * units use the window size; em units assume the engine's 13px default font.
   */
  getPixels(dimension: number): number {
    switch (this.unit) {
      case LengthUnit.Pixels: return this.value;
      case LengthUnit.Percentage: return (this.value / 100) * dimension;
      case LengthUnit.Em: case LengthUnit.RootEm: return this.value * 13;
      case LengthUnit.ViewHeight: return (this.value / 100) * viewportSize().height;
      case LengthUnit.ViewWidth: return (this.value / 100) * viewportSize().width;
      case LengthUnit.ViewMin: { const v = viewportSize(); return (this.value / 100) * Math.min(v.width, v.height); }
      case LengthUnit.ViewMax: { const v = viewportSize(); return (this.value / 100) * Math.max(v.width, v.height); }
      default: return 0;
    }
  }

  /** Value equality. */
  equals(other: Length | null | undefined): boolean {
    return !!other && other.unit === this.unit && other.value === this.value && other.expression === this.expression;
  }

  /**
   * The CSS text for this length, as written into inline styles. Viewport units resolve against the UI root's
   * unscaled size (`--sb-vh` and friends) so they keep the engine's meaning inside a scaled ScreenPanel.
   */
  toCss(): string {
    const suffix = SUFFIX[this.unit];
    if (suffix)
      return `${formatNumber(this.value)}${suffix}`;

    const variable = VIEWPORT_VARIABLE[this.unit];
    if (variable)
      return `calc(${formatNumber(this.value)} * var(${variable}, 1vh))`;

    switch (this.unit) {
      case LengthUnit.Auto: return "auto";
      case LengthUnit.Cover: return "cover";
      case LengthUnit.Contain: return "contain";
      case LengthUnit.Start: return "0%";
      case LengthUnit.End: return "100%";
      case LengthUnit.Center: return "50%";
      case LengthUnit.Expression: return `calc(${this.expression ?? "0px"})`;
      default: return "";
    }
  }

  /** the engine's `ToString`: `10px`, `50%`, `auto`. */
  toString(): string {
    switch (this.unit) {
      case LengthUnit.ViewHeight: return `${formatNumber(this.value)}vh`;
      case LengthUnit.ViewWidth: return `${formatNumber(this.value)}vw`;
      case LengthUnit.ViewMin: return `${formatNumber(this.value)}vmin`;
      case LengthUnit.ViewMax: return `${formatNumber(this.value)}vmax`;
      case LengthUnit.Undefined: return "undefined";
      default: return this.toCss();
    }
  }
}

/** The window size in CSS pixels, or 1920x1080 where there is no window (tests, the server). */
function viewportSize(): { width: number; height: number } {
  if (typeof window === "undefined")
    return { width: 1920, height: 1080 };

  return { width: window.innerWidth, height: window.innerHeight };
}
