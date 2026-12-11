import { MathX } from "./mathx.ts";
import { formatFloatShortest, formatNumber } from "./format.ts";

/** Immutable linear-float RGBA color, matching engine `Color`. */
export class Color {
  constructor(readonly r = 1, readonly g = 1, readonly b = 1, readonly a = 1) {}

  static readonly white = new Color(1, 1, 1, 1);
  static readonly black = new Color(0, 0, 0, 1);
  static readonly transparent = new Color(0, 0, 0, 0);
  static readonly red = new Color(1, 0, 0, 1);
  static readonly green = new Color(0, 1, 0, 1);
  static readonly blue = new Color(0, 0, 1, 1);
  static readonly yellow = new Color(1, 1, 0, 1);
  static readonly cyan = new Color(0, 1, 1, 1);
  static readonly magenta = new Color(1, 0, 1, 1);
  static readonly orange = new Color(1, 0.5, 0, 1);
  static readonly gray = new Color(0.5, 0.5, 0.5, 1);

  withAlpha(a: number): Color {
    return new Color(this.r, this.g, this.b, a);
  }

  /** Multiply RGB (and optionally alpha) by a scalar. */
  mul(s: number, alphaToo = false): Color {
    return new Color(this.r * s, this.g * s, this.b * s, alphaToo ? this.a * s : this.a);
  }

  /** Darken toward black by `amount` (0-1). */
  darken(amount: number): Color {
    return this.mul(1 - amount);
  }

  /** Lighten toward white by `amount` (0-1). */
  lighten(amount: number): Color {
    return Color.lerp(this, Color.white.withAlpha(this.a), amount);
  }

  /** Blend toward greyscale by `amount` (0-1). */
  desaturate(amount: number): Color {
    const grey = this.r * 0.299 + this.g * 0.587 + this.b * 0.114;
    return Color.lerp(this, new Color(grey, grey, grey, this.a), amount);
  }

  /** `#rrggbb` (or `#rrggbbaa` when not fully opaque). */
  get hex(): string {
    const to = (v: number) => Math.round(MathX.clamp(v, 0, 1) * 255).toString(16).padStart(2, "0");
    return `#${to(this.r)}${to(this.g)}${to(this.b)}${this.a < 1 ? to(this.a) : ""}`;
  }

  /** CSS `rgba(...)` string for UI. */
  get rgba(): string {
    const to = (v: number) => Math.round(MathX.clamp(v, 0, 1) * 255);
    return `rgba(${to(this.r)}, ${to(this.g)}, ${to(this.b)}, ${formatNumber(MathX.clamp(this.a, 0, 1))})`;
  }

  /** Hue (0-360), saturation and value (0-1). */
  toHsv(): { hue: number; saturation: number; value: number; alpha: number } {
    const max = Math.max(this.r, this.g, this.b);
    const min = Math.min(this.r, this.g, this.b);
    const delta = max - min;
    let hue = 0;

    if (delta > 0) {
      if (max === this.r)
        hue = 60 * (((this.g - this.b) / delta) % 6);
      else if (max === this.g)
        hue = 60 * ((this.b - this.r) / delta + 2);
      else
        hue = 60 * ((this.r - this.g) / delta + 4);
    }

    if (hue < 0)
      hue += 360;

    return { hue, saturation: max === 0 ? 0 : delta / max, value: max, alpha: this.a };
  }

  equals(c: Color): boolean {
    return this.r === c.r && this.g === c.g && this.b === c.b && this.a === c.a;
  }

  /** Engine serialization form: `"r,g,b,a"`, each component as the shortest round-tripping float like the engine writes them. */
  toString(): string {
    return `${formatFloatShortest(this.r)},${formatFloatShortest(this.g)},${formatFloatShortest(this.b)},${formatFloatShortest(this.a)}`;
  }

  static fromHsv(hue: number, saturation: number, value: number, alpha = 1): Color {
    const c = value * saturation;
    const h = (((hue % 360) + 360) % 360) / 60;
    const x = c * (1 - Math.abs((h % 2) - 1));
    const m = value - c;
    let r = 0, g = 0, b = 0;

    if (h < 1) [r, g, b] = [c, x, 0];
    else if (h < 2) [r, g, b] = [x, c, 0];
    else if (h < 3) [r, g, b] = [0, c, x];
    else if (h < 4) [r, g, b] = [0, x, c];
    else if (h < 5) [r, g, b] = [x, 0, c];
    else [r, g, b] = [c, 0, x];

    return new Color(r + m, g + m, b + m, alpha);
  }

  static fromBytes(r: number, g: number, b: number, a = 255): Color {
    return new Color(r / 255, g / 255, b / 255, a / 255);
  }

  /** From a packed `0xRRGGBB` integer. */
  static fromRgb(rgb: number): Color {
    return Color.fromBytes((rgb >> 16) & 0xff, (rgb >> 8) & 0xff, rgb & 0xff);
  }

  static lerp(a: Color, b: Color, t: number, clamp = true): Color {
    if (clamp)
      t = t < 0 ? 0 : t > 1 ? 1 : t;

    return new Color(a.r + (b.r - a.r) * t, a.g + (b.g - a.g) * t, a.b + (b.b - a.b) * t, a.a + (b.a - a.a) * t);
  }

  /** Parse `"r,g,b,a"`, `#rgb`, `#rrggbb` or `#rrggbbaa`. Returns null for unrecognised input. */
  static tryParse(value: string | null | undefined): Color | null {
    if (!value)
      return null;

    const text = value.trim();
    if (text.startsWith("#")) {
      let hex = text.slice(1);
      if (hex.length === 3 || hex.length === 4)
        hex = [...hex].map((c) => c + c).join("");

      if (hex.length !== 6 && hex.length !== 8)
        return null;

      const n = (i: number) => parseInt(hex.slice(i, i + 2), 16) / 255;
      return new Color(n(0), n(2), n(4), hex.length === 8 ? n(6) : 1);
    }

    const parts = text.split(",").map(Number);
    if (parts.length < 3 || parts.some(Number.isNaN))
      return null;

    return new Color(parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1);
  }

  static parse(value: string | null | undefined): Color {
    return Color.tryParse(value) ?? Color.white;
  }
}
