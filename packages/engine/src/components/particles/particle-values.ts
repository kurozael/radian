import { Color } from "../../math/color.ts";
import { Curve, type CurveJson } from "../../math/curve.ts";
import { formatNumber } from "../../math/format.ts";
import { Gradient, type ColorOut, type GradientJson } from "../../math/gradient.ts";
import { SystemRandom } from "../../math/random.ts";
import { Vector3 } from "../../math/vector3.ts";
import { registerPropertyClass, type ValueCodec } from "../../core/type-library.ts";

/** Number of precomputed deterministic randoms (engine `_numbersCount`). */
const DETERMINISTIC_COUNT = 1024 * 8;

/**
 * Engine `Random.FloatDeterministic`'s table: 8192 floats from `new Random( 8322 )`, so a seed maps to the same
 * value as in the engine.
 */
const deterministic = (() => {
  const rng = new SystemRandom(8322);
  const table = new Float32Array(DETERMINISTIC_COUNT);
  for (let i = 0; i < DETERMINISTIC_COUNT; i++)
    table[i] = rng.nextDouble();

  return table;
})();

/** Engine `Game.Random.FloatDeterministic( i )`: a fixed pseudo-random 0-1 value for any integer. */
export function floatDeterministic(i: number): number {
  return deterministic[i & (DETERMINISTIC_COUNT - 1)];
}

/** What a dynamic value is evaluated against (engine `IDynamicFloatContext`): a particle, usually. */
export interface DynamicFloatContext {
  /** Lifetime delta (0-1) used for `Life` evaluation. */
  readonly lifeDelta: number;
  /** Seed for `Seed` evaluation. */
  readonly randomSeed: number;
}

/** How a {@link ParticleFloat} produces its value (engine `ParticleFloat.ValueType`). */
export enum ParticleFloatType {
  /** A value that doesn't change. */
  Constant,
  /** Interpolated between two constants. */
  Range,
  /** A curve. */
  Curve,
  /** Interpolated between two curves. */
  CurveRange,
}

/** What drives a {@link ParticleFloat}'s interpolation (engine `ParticleFloat.EvaluationType`). */
export enum ParticleFloatEvaluation {
  /** The particle's normalized age. */
  Life,
  /** A new random value every frame. */
  Frame,
  /** A fixed random value per particle (engine also accepts the obsolete name `Particle`). */
  Seed,
}

/** The object form of a non-constant ParticleFloat in the engine JSON. */
interface ParticleFloatJson {
  Type?: string;
  Evaluation?: string;
  CurveA?: CurveJson;
  CurveB?: CurveJson;
  Constants?: string;
}

/** Parse an enum member by name (case-insensitive) or number. */
function enumFrom<T extends number>(enumObject: Record<string, string | number>, value: unknown, fallback: T): T {
  if (typeof value === "number")
    return value as T;

  if (typeof value !== "string")
    return fallback;

  const direct = enumObject[value];
  if (typeof direct === "number")
    return direct as T;

  const lower = value.toLowerCase();
  for (const [key, v] of Object.entries(enumObject))
    if (typeof v === "number" && key.toLowerCase() === lower)
      return v as T;

  return fallback;
}

/**
 * A float that can be constant, a random range or curves over a particle's life, ported from the engine
 * `Sandbox.ParticleFloat` (MIT). Immutable (C# value-type semantics); keeps the JSON it was parsed from so
 * files re-save byte-for-byte.
 */
export class ParticleFloat {
  /** How the value is produced. */
  readonly type: ParticleFloatType;

  /** What drives interpolation. */
  readonly evaluation: ParticleFloatEvaluation;

  /** `Constants.x`: the constant, or the start of the range. */
  readonly constantA: number;

  /** `Constants.y`: the end of the range. */
  readonly constantB: number;

  /** `Constants.z`, unused but serialized. */
  readonly constantC: number;

  /** `Constants.w`, unused but serialized. */
  readonly constantD: number;

  /** First curve, or null when none was assigned (evaluates to 0, like the engine's default curve). */
  readonly curveA: Curve | null;

  /** Second curve for {@link ParticleFloatType.CurveRange}. */
  readonly curveB: Curve | null;

  /** The parsed JSON, written back unchanged. */
  private readonly json: unknown;

  constructor(type: ParticleFloatType, evaluation: ParticleFloatEvaluation, constants: readonly number[] = [0, 0, 0, 0], curveA: Curve | null = null, curveB: Curve | null = null, json: unknown = undefined) {
    this.type = type;
    this.evaluation = evaluation;
    this.constantA = constants[0] ?? 0;
    this.constantB = constants[1] ?? 0;
    this.constantC = constants[2] ?? 0;
    this.constantD = constants[3] ?? 0;
    this.curveA = curveA;
    this.curveB = curveB;
    this.json = json;
  }

  /** A constant value (the engine's implicit `float` -> `ParticleFloat`). */
  static constant(value: number): ParticleFloat {
    return new ParticleFloat(ParticleFloatType.Constant, ParticleFloatEvaluation.Life, [value, 0, 0, 0]);
  }

  /** A random value between `a` and `b`, fixed per particle (engine `new ParticleFloat( a, b )`). */
  static range(a: number, b: number): ParticleFloat {
    return new ParticleFloat(ParticleFloatType.Range, ParticleFloatEvaluation.Seed, [a, b, 0, 0]);
  }

  /**
   * A copy with some fields replaced: C# writes to a `ParticleFloat` member (`value.ConstantA *= 2`) change a copy of
   * the struct, which this immutable class models by returning a new value.
   */
  with(changes: { type?: ParticleFloatType; evaluation?: ParticleFloatEvaluation; constantA?: number; constantB?: number }): ParticleFloat {
    return new ParticleFloat(changes.type ?? this.type, changes.evaluation ?? this.evaluation, [changes.constantA ?? this.constantA, changes.constantB ?? this.constantB, this.constantC, this.constantD], this.curveA, this.curveB);
  }

  /** The constant value (`Constants.x`). */
  get constantValue(): number {
    return this.constantA;
  }

  /** True when the value is a single constant, ignoring life delta and randomness. */
  get isConstant(): boolean {
    return this.type === ParticleFloatType.Constant;
  }

  /** Evaluate at life `delta` with a fixed random 0-1 value (engine `Evaluate( delta, randomFixed )`). */
  evaluate(delta: number, randomFixed: number): number {
    const evaluation = this.evaluation;
    const d = evaluation === ParticleFloatEvaluation.Life ? delta : evaluation === ParticleFloatEvaluation.Frame ? Math.random() : randomFixed;

    switch (this.type) {
      case ParticleFloatType.Constant:
        return this.constantA;
      case ParticleFloatType.Range: {
        const t = d < 0 ? 0 : d > 1 ? 1 : d;
        return this.constantA + (this.constantB - this.constantA) * t;
      }
      case ParticleFloatType.Curve:
        return this.curveA ? this.curveA.evaluate(d) : 0;
      case ParticleFloatType.CurveRange: {
        const a = this.curveA ? this.curveA.evaluate(d) : 0;
        const b = this.curveB ? this.curveB.evaluate(d) : 0;
        const t = randomFixed < 0 ? 0 : randomFixed > 1 ? 1 : randomFixed;
        return a + (b - a) * t;
      }
    }

    return this.constantA;
  }

  /**
   * Evaluate for a particle or other context (engine `Evaluate( context, seed )`). `line` stands in for the C#
   * caller line number that engine mixes into the seed.
   */
  evaluateFor(context: DynamicFloatContext, seed: number, line = 0): number {
    return this.evaluate(context.lifeDelta, floatDeterministic(context.randomSeed ^ Math.imul(line, 73856093) ^ seed));
  }

  /** True for a constant that is (almost) zero. */
  isNearlyZero(): boolean {
    return this.type === ParticleFloatType.Constant && Math.abs(this.constantA) < 0.0001;
  }

  /** Parse the engine JSON form: a bare number for constants, otherwise `{ Type, Evaluation, ... }`. */
  static fromJson(json: unknown): ParticleFloat {
    if (typeof json === "number")
      return new ParticleFloat(ParticleFloatType.Constant, ParticleFloatEvaluation.Life, [json, 0, 0, 0], null, null, json);

    if (!json || typeof json !== "object")
      return ParticleFloat.constant(0);

    const j = json as ParticleFloatJson;
    const type = enumFrom(ParticleFloatType as unknown as Record<string, number>, j.Type, ParticleFloatType.Constant);
    const evaluation = j.Evaluation === "Particle" ? ParticleFloatEvaluation.Seed : enumFrom(ParticleFloatEvaluation as unknown as Record<string, number>, j.Evaluation, ParticleFloatEvaluation.Life);
    const constants = typeof j.Constants === "string" ? j.Constants.split(",").map(Number) : [0, 0, 0, 0];
    const curveA = j.CurveA !== undefined ? Curve.from(j.CurveA) : null;
    const curveB = j.CurveB !== undefined ? Curve.from(j.CurveB) : null;
    return new ParticleFloat(type, evaluation, constants, curveA, curveB, json);
  }

  /** the engine JSON form (engine `ParticleFloat.JsonWrite`). */
  toJson(): unknown {
    if (this.json !== undefined)
      return this.json;

    if (this.type === ParticleFloatType.Constant)
      return this.constantA;

    const json: ParticleFloatJson = { Type: ParticleFloatType[this.type], Evaluation: ParticleFloatEvaluation[this.evaluation] };
    if (this.type === ParticleFloatType.Curve || this.type === ParticleFloatType.CurveRange) {
      json.CurveA = this.curveA?.toJson() ?? { rangex: "0,0", rangey: "0,0" };
      json.CurveB = this.curveB?.toJson() ?? { rangex: "0,0", rangey: "0,0" };
    }

    if (this.type === ParticleFloatType.Range)
      json.Constants = [this.constantA, this.constantB, this.constantC, this.constantD].map(formatNumber).join(",");

    return json;
  }

  /** Property codec: reads and writes the engine JSON form. */
  static readonly codec: ValueCodec = {
    read: (json) => ParticleFloat.fromJson(json),
    write: (value) => (value instanceof ParticleFloat ? value.toJson() : value),
  };
}

/** Three {@link ParticleFloat}s (engine `ParticleVector3`), serialized as `{ "X", "Y", "Z" }`. */
export class ParticleVector3 {
  /** X component. */
  readonly x: ParticleFloat;

  /** Y component. */
  readonly y: ParticleFloat;

  /** Z component. */
  readonly z: ParticleFloat;

  constructor(x: ParticleFloat = ParticleFloat.constant(0), y: ParticleFloat = ParticleFloat.constant(0), z: ParticleFloat = ParticleFloat.constant(0)) {
    this.x = x;
    this.y = y;
    this.z = z;
  }

  /** A constant vector (the engine's implicit `Vector3` -> `ParticleVector3`). */
  static fromVector(v: Vector3): ParticleVector3 {
    return new ParticleVector3(ParticleFloat.constant(v.x), ParticleFloat.constant(v.y), ParticleFloat.constant(v.z));
  }

  /** Evaluate each axis with its own random value (engine `Evaluate( delta, a, b, c )`). */
  evaluate(delta: number, a: number, b: number, c: number): Vector3 {
    return new Vector3(this.x.evaluate(delta, a), this.y.evaluate(delta, b), this.z.evaluate(delta, c));
  }

  /** True when every axis is a constant (almost) zero. */
  isNearlyZero(): boolean {
    return this.x.isNearlyZero() && this.y.isNearlyZero() && this.z.isNearlyZero();
  }

  /** True when every axis is a constant. */
  get isConstant(): boolean {
    return this.x.isConstant && this.y.isConstant && this.z.isConstant;
  }

  /** Parse `{ "X", "Y", "Z" }`. */
  static fromJson(json: unknown): ParticleVector3 {
    if (!json || typeof json !== "object")
      return new ParticleVector3();

    const j = json as { X?: unknown; Y?: unknown; Z?: unknown };
    return new ParticleVector3(ParticleFloat.fromJson(j.X ?? 0), ParticleFloat.fromJson(j.Y ?? 0), ParticleFloat.fromJson(j.Z ?? 0));
  }

  /** the engine JSON form. */
  toJson(): unknown {
    return { X: this.x.toJson(), Y: this.y.toJson(), Z: this.z.toJson() };
  }

  /** Property codec. */
  static readonly codec: ValueCodec = {
    read: (json) => ParticleVector3.fromJson(json),
    write: (value) => (value instanceof ParticleVector3 ? value.toJson() : value),
  };
}

/** How a {@link ParticleGradient} produces its color (engine `ParticleGradient.ValueType`). */
export enum ParticleGradientType {
  /** One color. */
  Constant,
  /** Interpolated between two colors. */
  Range,
  /** A gradient. */
  Gradient,
}

/** What drives a {@link ParticleGradient} (engine `ParticleGradient.EvaluationType`). */
export enum ParticleGradientEvaluation {
  /** The particle's normalized age. */
  Life,
  /** A new random value every frame. */
  Frame,
  /** A fixed random value per particle. */
  Particle,
}

/** The object form of a non-constant ParticleGradient. */
interface ParticleGradientJson {
  Type?: string;
  Evaluation?: string;
  ConstantA?: string;
  ConstantB?: string;
  GradientA?: GradientJson;
  GradientB?: GradientJson;
}

const white = Gradient.fromColor(Color.white);

/**
 * A color that can be constant, a random range or a gradient over a particle's life, ported from the engine
 * `Sandbox.ParticleGradient` (MIT). Immutable; constants serialize as a bare color string.
 */
export class ParticleGradient {
  /** How the color is produced. */
  readonly type: ParticleGradientType;

  /** What drives interpolation. */
  readonly evaluation: ParticleGradientEvaluation;

  /** The constant color, or the start of the range. */
  readonly constantA: Color;

  /** The end of the range. */
  readonly constantB: Color;

  /** The gradient for {@link ParticleGradientType.Gradient}. */
  readonly gradientA: Gradient;

  /** Second gradient (serialized, unused by evaluation, as in the engine). */
  readonly gradientB: Gradient;

  /** The parsed JSON, written back unchanged. */
  private readonly json: unknown;

  constructor(type: ParticleGradientType, evaluation: ParticleGradientEvaluation, constantA = Color.white, constantB = Color.white, gradientA = white, gradientB = white, json: unknown = undefined) {
    this.type = type;
    this.evaluation = evaluation;
    this.constantA = constantA;
    this.constantB = constantB;
    this.gradientA = gradientA;
    this.gradientB = gradientB;
    this.json = json;
  }

  /** A constant color (the engine's implicit `Color` -> `ParticleGradient`). */
  static constant(color: Color): ParticleGradient {
    return new ParticleGradient(ParticleGradientType.Constant, ParticleGradientEvaluation.Life, color);
  }

  /** The constant color. */
  get constantValue(): Color {
    return this.constantA;
  }

  /** Evaluate into `out` without allocating (engine `Evaluate( delta, randomFixed )`). */
  evaluateInto(delta: number, randomFixed: number, out: ColorOut): ColorOut {
    const evaluation = this.evaluation;
    const d = evaluation === ParticleGradientEvaluation.Life ? delta : evaluation === ParticleGradientEvaluation.Frame ? Math.random() : randomFixed;

    switch (this.type) {
      case ParticleGradientType.Range: {
        const a = this.constantA, b = this.constantB;
        const t = d < 0 ? 0 : d > 1 ? 1 : d;
        out.r = a.r + (b.r - a.r) * t;
        out.g = a.g + (b.g - a.g) * t;
        out.b = a.b + (b.b - a.b) * t;
        out.a = a.a + (b.a - a.a) * t;
        return out;
      }
      case ParticleGradientType.Gradient:
        return this.gradientA.evaluateInto(d, out);
    }

    const c = this.constantA;
    out.r = c.r;
    out.g = c.g;
    out.b = c.b;
    out.a = c.a;
    return out;
  }

  /** Evaluate for a particle into `out` (engine `Evaluate( p, seed )`). */
  evaluateForInto(context: DynamicFloatContext, seed: number, out: ColorOut, line = 0): ColorOut {
    return this.evaluateInto(context.lifeDelta, floatDeterministic(context.randomSeed + line * 20 + seed), out);
  }

  /** Evaluate to a new Color. */
  evaluate(delta: number, randomFixed: number): Color {
    const out = this.evaluateInto(delta, randomFixed, { r: 0, g: 0, b: 0, a: 0 });
    return new Color(out.r, out.g, out.b, out.a);
  }

  /** Parse: a color string for constants, otherwise `{ Type, Evaluation, ConstantA/B | GradientA/B }`. */
  static fromJson(json: unknown): ParticleGradient {
    if (typeof json === "string")
      return new ParticleGradient(ParticleGradientType.Constant, ParticleGradientEvaluation.Life, Color.parse(json), Color.white, white, white, json);

    if (!json || typeof json !== "object")
      return ParticleGradient.constant(Color.white);

    const j = json as ParticleGradientJson;
    return new ParticleGradient(
      enumFrom(ParticleGradientType as unknown as Record<string, number>, j.Type, ParticleGradientType.Constant),
      enumFrom(ParticleGradientEvaluation as unknown as Record<string, number>, j.Evaluation, ParticleGradientEvaluation.Life),
      j.ConstantA ? Color.parse(j.ConstantA) : Color.white,
      j.ConstantB ? Color.parse(j.ConstantB) : Color.white,
      j.GradientA ? Gradient.fromJson(j.GradientA) : white,
      j.GradientB ? Gradient.fromJson(j.GradientB) : white,
      json,
    );
  }

  /** the engine JSON form (engine `ParticleGradientConverter.Write`). */
  toJson(): unknown {
    if (this.json !== undefined)
      return this.json;

    if (this.type === ParticleGradientType.Constant)
      return this.constantA.toString();

    const json: ParticleGradientJson = { Type: ParticleGradientType[this.type], Evaluation: ParticleGradientEvaluation[this.evaluation] };
    if (this.type === ParticleGradientType.Range) {
      json.ConstantA = this.constantA.toString();
      json.ConstantB = this.constantB.toString();
    } else {
      json.GradientA = this.gradientA.toJson();
      json.GradientB = this.gradientB.toJson();
    }

    return json;
  }

  /** Property codec. */
  static readonly codec: ValueCodec = {
    read: (json) => ParticleGradient.fromJson(json),
    write: (value) => (value instanceof ParticleGradient ? value.toJson() : value),
  };
}

/** Property codec for {@link Gradient}. */
export const GradientCodec: ValueCodec = {
  read: (json) => Gradient.fromJson(json),
  write: (value) => (value instanceof Gradient ? value.toJson() : value),
};

/** Curve JSON parses through {@link Curve.from}; the curve keeps no source JSON, so it is rebuilt on write. */
const rawCurves = new WeakMap<Curve, unknown>();

/** Property codec for {@link Curve}: written back as the JSON it was read from when unchanged. */
export const CurveCodec: ValueCodec = {
  read: (json) => {
    const curve = Curve.from(json as CurveJson);
    rawCurves.set(curve, json);
    return curve;
  },
  write: (value) => (value instanceof Curve ? (rawCurves.get(value) ?? value.toJson()) : value),
};

registerPropertyClass(ParticleFloat, { kind: "value", codec: ParticleFloat.codec });
registerPropertyClass(ParticleVector3, { kind: "value", codec: ParticleVector3.codec });
registerPropertyClass(ParticleGradient, { kind: "value", codec: ParticleGradient.codec });
registerPropertyClass(Gradient, { kind: "value", codec: GradientCodec });
registerPropertyClass(Curve, { kind: "value", codec: CurveCodec });
