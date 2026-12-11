/** How a {@link RangedFloat} produces its value (engine `RangedFloat.RangeType`). */
export enum RangeType {
  /** One value, both the minimum and the maximum. */
  Fixed = 0,
  /** A random value between the minimum and the maximum. */
  Between = 1,
}

/** the engine's parse pattern: `"min"`, `"min max"` (space, comma or semicolon separated) and the legacy `"min max type"`. */
const PATTERN = /^[[\]\s"]*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?:[\s,;]+(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?))?(?:[\s,;]+(\d+))?[[\]\s"]*$/;

/**
 * A float that is either fixed or random between two values, as sound events use for volume and pitch. Ported from
 * Engine `RangedFloat` (upstream engine `engine/Sandbox.System/Math/RangedFloat.cs`, MIT). Immutable, like the other
 * engine value types; serialized as `"min"` or `"min max"`.
 */
export class RangedFloat {
  /** The minimum value (the value itself when fixed). */
  readonly min: number;

  /** The maximum value; equal to {@link min} when fixed. */
  readonly max: number;

  /** Whether the value is fixed or random. */
  readonly range: RangeType;

  /** A fixed value (`new RangedFloat(1)`), or a random range when `max` is given (`new RangedFloat(0.9, 1.1)`). */
  constructor(min: number, max?: number) {
    this.min = min;
    this.max = max ?? min;
    this.range = max === undefined ? RangeType.Fixed : RangeType.Between;
  }

  /** The fixed value, or the minimum of a range (engine `FixedValue`). */
  get fixedValue(): number {
    return this.min;
  }

  /** A value: the fixed value, or uniformly random in `[min, max]` (engine `GetValue`). */
  getValue(random: () => number = Math.random): number {
    return this.range === RangeType.Between ? this.min + (this.max - this.min) * random() : this.min;
  }

  /** Parse engine JSON: a number, a `"min[ max]"` string or a `[min, max, type]` array. Unreadable input is 0. */
  static parse(value: unknown, fallback = 0): RangedFloat {
    if (typeof value === "number")
      return new RangedFloat(value);

    if (Array.isArray(value)) {
      const min = Number(value[0] ?? fallback);
      const max = value.length > 1 ? Number(value[1]) : min;
      return Number(value[2] ?? 1) === RangeType.Fixed ? new RangedFloat(min) : new RangedFloat(min, max);
    }

    if (typeof value !== "string")
      return new RangedFloat(fallback);

    const match = PATTERN.exec(value);
    if (!match)
      return new RangedFloat(0);

    const min = Number(match[1]);
    const max = match[2] === undefined ? undefined : Number(match[2]);
    if (match[3] !== undefined)
      return Number(match[3]) === RangeType.Fixed ? new RangedFloat(min) : new RangedFloat(min, max ?? min);

    return max === undefined ? new RangedFloat(min) : new RangedFloat(min, max);
  }

  /** the engine's string form, which {@link parse} reads back. */
  toString(): string {
    return this.range === RangeType.Between ? `${this.min} ${this.max}` : `${this.min}`;
  }
}
