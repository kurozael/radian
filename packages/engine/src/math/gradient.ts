import { Color } from "./color.ts";

/** How a gradient blends between stops (engine `Gradient.BlendMode`). */
export enum GradientBlendMode {
  /** Linear interpolation between stops. */
  Linear,
  /** No interpolation; use the last stop's value. */
  Stepped,
}

/** A color stop: time 0-1 and a color (engine `Gradient.ColorFrame`). */
export interface GradientColorFrame {
  /** Time, 0-1. */
  readonly time: number;
  /** The color at this time. */
  readonly value: Color;
}

/** An alpha stop: time 0-1 and an alpha (engine `Gradient.AlphaFrame`). */
export interface GradientAlphaFrame {
  /** Time, 0-1. */
  readonly time: number;
  /** The alpha at this time. */
  readonly value: number;
}

/** the engine JSON form of a `Gradient`: `{ blend, color: [{ t, c }], alpha: [{ t, a }] }`. */
export interface GradientJson {
  /** {@link GradientBlendMode} name. */
  blend?: string;
  /** Color stops; `c` is an "r,g,b,a" string. */
  color?: Array<{ t?: number; c?: string }>;
  /** Alpha stops. */
  alpha?: Array<{ t?: number; a?: number }>;
}

/** Scratch output for allocation-free evaluation: linear RGBA. */
export interface ColorOut {
  r: number;
  g: number;
  b: number;
  a: number;
}

const scratch: ColorOut = { r: 0, g: 0, b: 0, a: 0 };

/**
 * A gradient between multiple colors, ported from the engine `Sandbox.Gradient` (MIT). Immutable. Keeps the JSON it was
 * parsed from so files round-trip byte-for-byte; {@link evaluateInto} is allocation-free for per-particle use.
 */
export class Gradient {
  /** Blend mode. */
  readonly blending: GradientBlendMode;

  /** Color stops, ordered by time. */
  readonly colors: readonly GradientColorFrame[];

  /** Alpha stops, ordered by time. */
  readonly alphas: readonly GradientAlphaFrame[];

  /** The JSON this gradient was parsed from, written back unchanged. */
  private json: GradientJson | null;

  constructor(colors: readonly GradientColorFrame[] = [], alphas: readonly GradientAlphaFrame[] = [], blending = GradientBlendMode.Linear, json: GradientJson | null = null) {
    this.colors = colors;
    this.alphas = alphas;
    this.blending = blending;
    this.json = json;
  }

  /** A flat gradient: one color stop at 0.5 (the engine's implicit `Color` -> `Gradient` conversion). */
  static fromColor(color: Color): Gradient {
    return new Gradient([{ time: 0.5, value: color }]);
  }

  /** A gradient through `colors`, evenly spaced (engine `Gradient.FromColors`). */
  static fromColors(...colors: Color[]): Gradient {
    if (colors.length === 1)
      return Gradient.fromColor(colors[0]);

    const step = 1 / Math.max(1, colors.length - 1);
    return new Gradient(colors.map((value, i) => ({ time: i * step, value })));
  }

  /** Parse engine gradient JSON (a color string also makes a flat gradient). */
  static fromJson(json: unknown): Gradient {
    if (typeof json === "string")
      return Gradient.fromColor(Color.parse(json));

    if (!json || typeof json !== "object")
      return Gradient.fromColor(Color.white);

    const j = json as GradientJson;
    const blending = j.blend === "Stepped" ? GradientBlendMode.Stepped : GradientBlendMode.Linear;
    const colors = (j.color ?? []).map((f) => ({ time: Number(f.t) || 0, value: Color.parse(f.c ?? "1,1,1,1") }));
    const alphas = (j.alpha ?? []).map((f) => ({ time: Number(f.t) || 0, value: f.a === undefined ? 1 : Number(f.a) }));
    return new Gradient(colors, alphas, blending, j);
  }

  /**
   * Add a color stop, keeping the stops ordered by time; returns its index (engine `Gradient.AddColor`). Like the C#
   * struct method this changes the gradient in place, so build a gradient before sharing it.
   */
  addColor(time: number, color: Color): number {
    return this.insert(this.colors as GradientColorFrame[], { time, value: color });
  }

  /** Add an alpha stop, keeping the stops ordered by time; returns its index (engine `Gradient.AddAlpha`). */
  addAlpha(time: number, alpha: number): number {
    return this.insert(this.alphas as GradientAlphaFrame[], { time, value: alpha });
  }

  /** Insert a stop in time order and drop the parsed JSON, which no longer matches. */
  private insert<T extends { readonly time: number }>(frames: T[], frame: T): number {
    let index = frames.length;
    while (index > 0 && frames[index - 1].time > frame.time)
      index--;

    frames.splice(index, 0, frame);
    this.json = null;
    return index;
  }

  /** the engine JSON form: the parsed JSON when unchanged, otherwise rebuilt. */
  toJson(): GradientJson {
    if (this.json)
      return this.json;

    return {
      blend: GradientBlendMode[this.blending],
      color: this.colors.map((f) => ({ t: f.time, c: f.value.toString() })),
      alpha: this.alphas.map((f) => ({ t: f.time, a: f.value })),
    };
  }

  /** The color at `time` (engine `Gradient.Evaluate`). */
  evaluate(time: number): Color {
    this.evaluateInto(time, scratch);
    return new Color(scratch.r, scratch.g, scratch.b, scratch.a);
  }

  /** {@link evaluate} into `out`, without allocating. */
  evaluateInto(time: number, out: ColorOut): ColorOut {
    const colors = this.colors;
    const alphas = this.alphas;
    const cn = colors.length;
    const an = alphas.length;

    if (cn === 0 && an === 0)
      return set(out, 1, 1, 1, 1);

    if (cn === 1 && an === 0)
      return setColor(out, colors[0].value, 1);

    if (cn === 1 && an === 1)
      return setColor(out, colors[0].value, alphas[0].value);

    if (cn === 0 && an === 1)
      return set(out, 1, 1, 1, alphas[0].value);

    // Surrounding color stops.
    let c0: Color, c1: Color, cd: number, c1Time: number;
    if (cn === 0) {
      c0 = c1 = Color.transparent;
      cd = 0;
      c1Time = 0;
    } else if (cn === 1 || time <= colors[0].time) {
      c0 = c1 = colors[0].value;
      cd = 0;
      c1Time = colors[0].time;
    } else if (time > colors[cn - 1].time) {
      c0 = c1 = colors[cn - 1].value;
      cd = 1;
      c1Time = colors[cn - 1].time;
    } else {
      let prev = 0;
      let i = 0;
      for (; i < cn; i++) {
        if (colors[i].time < time) {
          prev = i;
          continue;
        }

        break;
      }

      c0 = colors[prev].value;
      c1 = colors[i].value;
      c1Time = colors[i].time;
      cd = inverseLerp(time, colors[prev].time, colors[i].time);
    }

    // Surrounding alpha stops; no stops means fully opaque.
    let a0: number, a1: number, ad: number, a1Time: number;
    if (an === 0) {
      a0 = a1 = 1;
      ad = 0;
      a1Time = 0;
    } else if (an === 1 || time <= alphas[0].time) {
      a0 = a1 = alphas[0].value;
      ad = 0;
      a1Time = alphas[0].time;
    } else if (time > alphas[an - 1].time) {
      a0 = a1 = alphas[an - 1].value;
      ad = 1;
      a1Time = alphas[an - 1].time;
    } else {
      let prev = 0;
      let i = 0;
      for (; i < an; i++) {
        if (alphas[i].time < time) {
          prev = i;
          continue;
        }

        break;
      }

      a0 = alphas[prev].value;
      a1 = alphas[i].value;
      a1Time = alphas[i].time;
      ad = inverseLerp(time, alphas[prev].time, alphas[i].time);
    }

    if (this.blending === GradientBlendMode.Linear) {
      const alpha = a0 + (a1 - a0) * clamp01(ad);
      const t = clamp01(cd);
      return set(out, c0.r + (c1.r - c0.r) * t, c0.g + (c1.g - c0.g) * t, c0.b + (c1.b - c0.b) * t, (c0.a + (c1.a - c0.a) * t) * alpha);
    }

    const stepAlpha = a1Time <= time ? a1 : a0;
    return setColor(out, c1Time <= time ? c1 : c0, stepAlpha);
  }
}

function set(out: ColorOut, r: number, g: number, b: number, a: number): ColorOut {
  out.r = r;
  out.g = g;
  out.b = b;
  out.a = a;
  return out;
}

function setColor(out: ColorOut, c: Color, alphaMultiplier: number): ColorOut {
  return set(out, c.r, c.g, c.b, c.a * alphaMultiplier);
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Engine `LerpInverse` as Gradient uses it: NaN (coincident stops) becomes 1. */
function inverseLerp(value: number, a: number, b: number): number {
  const t = (value - a) / (b - a);
  return Number.isNaN(t) ? 1 : clamp01(t);
}
