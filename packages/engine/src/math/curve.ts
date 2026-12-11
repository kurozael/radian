import { Vector2 } from "./vector2.ts";

/** How a curve segment leaves a keyframe (engine `Curve.HandleMode`). */
export enum CurveHandleMode {
  Mirrored,
  Split,
  Flat,
  Linear,
  Stepped,
}

/** One keyframe as the engine serializes it (`Curve.Frame`): time, value, tangents and handle mode. */
export interface CurveFrameJson {
  /** Time (0-1). */
  x: number;
  /** Value (0-1). */
  y: number;
  /** Entry slope. */
  in: number;
  /** Exit slope. */
  out: number;
  /** {@link CurveHandleMode} name. */
  mode?: string;
}

/**
 * the engine JSON form of a `Curve`: a bare frame array when both ranges are the default 0-1, otherwise an object
 * carrying `rangex`/`rangey` ("min,max" strings) and `frames`.
 */
export type CurveJson = CurveFrameJson[] | { rangex?: string; rangey?: string; frames?: CurveFrameJson[] } | number;

/** A parsed keyframe. */
export interface CurveFrame {
  /** Time (0-1 of the time range). */
  readonly time: number;
  /** Value (0-1 of the value range). */
  readonly value: number;
  /** Entry slope. */
  readonly in: number;
  /** Exit slope. */
  readonly out: number;
  /** Handle mode. */
  readonly mode: CurveHandleMode;
}

const parsed = new WeakMap<object, Curve>();

/** A handle mode from its serialized name. */
function parseMode(mode: string | undefined): CurveHandleMode {
  if (!mode)
    return CurveHandleMode.Mirrored;

  const value = (CurveHandleMode as unknown as Record<string, number>)[mode];
  return typeof value === "number" ? value : CurveHandleMode.Mirrored;
}

/**
 * An immutable keyframed curve, ported from the engine `Sandbox.Curve` (MIT). Components keep the raw
 * {@link CurveJson} so files round-trip untouched; {@link Curve.from} parses (and caches) it for evaluation.
 */
export class Curve {
  /** Frames sorted by time. */
  readonly frames: readonly CurveFrame[];

  /** Time range; affects looping in the engine. */
  readonly timeRange: Vector2;

  /** Value range; only affects how the curve displays in the engine. */
  readonly valueRange: Vector2;

  constructor(frames: readonly CurveFrame[], timeRange = new Vector2(0, 1), valueRange = new Vector2(0, 1)) {
    this.frames = frames;
    this.timeRange = timeRange;
    this.valueRange = valueRange;
  }

  /** Number of keyframes. */
  get length(): number {
    return this.frames.length;
  }

  /** A frame with the engine's defaults: zero tangents, mirrored handles. */
  static frame(time: number, value: number, inTangent = 0, outTangent = 0, mode = CurveHandleMode.Mirrored): CurveFrame {
    return { time, value, in: inTangent, out: outTangent, mode };
  }

  /** Parse engine curve JSON. Results are cached per JSON object, so per-frame calls do not allocate. */
  static from(json: CurveJson | null | undefined): Curve {
    if (json && typeof json === "object") {
      const cached = parsed.get(json);
      if (cached)
        return cached;

      const curve = Curve.parse(json);
      parsed.set(json, curve);
      return curve;
    }

    return Curve.parse(json ?? []);
  }

  /** Parse without caching. */
  private static parse(json: CurveJson): Curve {
    if (typeof json === "number")
      return new Curve([Curve.frame(0.5, json)]);

    const frameJson = Array.isArray(json) ? json : json.frames ?? [];
    const frames = frameJson.map((f) => Curve.frame(Number(f.x) || 0, Number(f.y) || 0, Number(f.in) || 0, Number(f.out) || 0, parseMode(f.mode)));
    if (frames.length === 0)
      frames.push(Curve.frame(0.5, 0.5));

    if (Array.isArray(json))
      return new Curve(frames);

    const range = (text: string | undefined) => {
      const v = text ? Vector2.parse(text) : Vector2.zero;
      return v.x === 0 && v.y === 0 ? new Vector2(0, 1) : v;
    };

    return new Curve(frames, range(json.rangex), range(json.rangey));
  }

  /** Serialize to the engine JSON: a bare frame array when the ranges are the default. */
  toJson(): CurveJson {
    const frames = this.frames.map((f) => ({ x: f.time, y: f.value, in: f.in, out: f.out, mode: CurveHandleMode[f.mode] }));
    const defaultTime = this.timeRange.x === 0 && this.timeRange.y === 1;
    const defaultValue = this.valueRange.x === 0 && this.valueRange.y === 1;
    if (defaultTime && defaultValue)
      return frames;

    const json: { rangex?: string; rangey?: string; frames?: CurveFrameJson[] } = {};
    if (!defaultTime)
      json.rangex = this.timeRange.toString();

    if (!defaultValue)
      json.rangey = this.valueRange.toString();

    if (frames.length)
      json.frames = frames;

    return json;
  }

  /** The value at `time`, mapped through the time and value ranges (engine `Curve.Evaluate`). */
  evaluate(time: number): number {
    const t = (time - this.timeRange.x) / (this.timeRange.y - this.timeRange.x || 1);
    const delta = this.evaluateDelta(t);
    return this.valueRange.x + (this.valueRange.y - this.valueRange.x) * delta;
  }

  /** Normalized time in, normalized value out (engine `Curve.EvaluateDelta`). */
  evaluateDelta(time: number): number {
    const frames = this.frames;
    if (frames.length === 0)
      return 0;

    if (frames.length === 1)
      return frames[0].value;

    let index = 0;
    while (index < frames.length && frames[index].time < time)
      index++;

    if (index < frames.length && frames[index].time === time)
      return frames[index].value;

    if (index === 0)
      return frames[0].value;

    if (index >= frames.length)
      return frames[frames.length - 1].value;

    return Curve.interpolate(frames[index - 1], frames[index], time);
  }

  /** Value between two frames (engine `GetInterpolatedValue`). */
  private static interpolate(a: CurveFrame, b: CurveFrame, time: number): number {
    switch (a.mode) {
      case CurveHandleMode.Stepped:
        return a.value;

      case CurveHandleMode.Linear:
        return a.value + (b.value - a.value) * ((time - a.time) / (b.time - a.time));

      default: {
        const t = (time - a.time) / (b.time - a.time);
        let it = -b.in;
        let ot = a.out;
        if (a.mode === CurveHandleMode.Flat)
          ot = 0;

        if (b.mode === CurveHandleMode.Flat)
          it = 0;

        const dx = b.time - a.time;
        const dy = b.value - a.value;
        return a.value + t * (t * (t * ((it + ot) * dx - 2 * dy) + (-it - 2 * ot) * dx + 3 * dy) + ot * dx);
      }
    }
  }
}
