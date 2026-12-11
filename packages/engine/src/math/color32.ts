import { Color } from "./color.ts";
import { MathX } from "./mathx.ts";

/**
 * Immutable 8-bit-per-channel RGBA color (engine `Color32`). Ported from the engine's `engine/Sandbox.System/Graphics/
 * Color32.cs` (MIT): channels are integers 0-255, {@link toColor} divides by 255, and {@link fromColor} is
 * `Color.ToColor32()` (HDR colors are normalized by their brightest channel first).
 */
export class Color32 {
  /** Red, 0-255. */
  readonly r: number;

  /** Green, 0-255. */
  readonly g: number;

  /** Blue, 0-255. */
  readonly b: number;

  /** Alpha, 0-255. */
  readonly a: number;

  /** A color from byte channels (values wrap to 0-255 like C# byte casts). */
  constructor(r = 0, g = 0, b = 0, a = 255) {
    this.r = r & 0xff;
    this.g = g & 0xff;
    this.b = b & 0xff;
    this.a = a & 0xff;
  }

  /** Opaque white. */
  static readonly white = new Color32(255, 255, 255);

  /** Opaque black. */
  static readonly black = new Color32(0, 0, 0);

  /** Fully transparent black. */
  static readonly transparent = new Color32(0, 0, 0, 0);

  /** From a `0xRRGGBB` integer, opaque. */
  static fromRgb(rgb: number): Color32 {
    return new Color32(rgb >>> 16, rgb >>> 8, rgb, 255);
  }

  /** From a `0xRRGGBBAA` integer. */
  static fromRgba(rgba: number): Color32 {
    return new Color32(rgba >>> 24, rgba >>> 16, rgba >>> 8, rgba);
  }

  /**
   * Engine `Color.ToColor32()` (and the implicit `Color` to `Color32` conversion): HDR colors are scaled so their
   * brightest channel is 1, alpha is clamped, and `srgb` converts linear channels to gamma first.
   */
  static fromColor(color: Color, srgb = false): Color32 {
    let r = color.r, g = color.g, b = color.b;
    const a = MathX.clamp(color.a, 0, 1);
    if (r > 1 || g > 1 || b > 1) {
      const max = Math.max(r, g, b);
      r /= max;
      g /= max;
      b /= max;
    }

    if (srgb) {
      r = linearToGamma(r);
      g = linearToGamma(g);
      b = linearToGamma(b);
    }

    return new Color32(Math.floor(r * 255.999), Math.floor(g * 255.999), Math.floor(b * 255.999), Math.floor(a * 255.999));
  }

  /** This color as a float {@link Color} (the implicit `Color32` to `Color` conversion). */
  toColor(): Color {
    return new Color(this.r / 255, this.g / 255, this.b / 255, this.a / 255);
  }

  /** The channel-wise blend toward `b` (engine `Color32.Lerp`; `t` is clamped to 0-1). */
  static lerp(a: Color32, b: Color32, t: number): Color32 {
    const f = MathX.clamp(t, 0, 1);
    return new Color32(Math.trunc(a.r + (b.r - a.r) * f), Math.trunc(a.g + (b.g - a.g) * f), Math.trunc(a.b + (b.b - a.b) * f), Math.trunc(a.a + (b.a - a.a) * f));
  }

  /** {@link lerp} from this color. */
  lerpTo(target: Color32, t: number): Color32 {
    return Color32.lerp(this, target, t);
  }

  /** The `0xRRGGBBAA` integer. */
  get rgba(): number {
    return ((this.r << 24) | (this.g << 16) | (this.b << 8) | this.a) >>> 0;
  }

  /** `#rrggbb` (or `#rrggbbaa` when not opaque). */
  get hex(): string {
    const pair = (v: number) => v.toString(16).padStart(2, "0");
    return `#${pair(this.r)}${pair(this.g)}${pair(this.b)}${this.a === 255 ? "" : pair(this.a)}`;
  }

  /** Channel-wise equality (C# `==`). */
  equals(other: Color32): boolean {
    return this.r === other.r && this.g === other.g && this.b === other.b && this.a === other.a;
  }

  /** `r,g,b,a`. */
  toString(): string {
    return `${this.r},${this.g},${this.b},${this.a}`;
  }
}

/** sRGB encode one linear channel. */
function linearToGamma(c: number): number {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}
