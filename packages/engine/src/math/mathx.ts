/**
 * Scalar helpers, ported from the engine's `MathX` and the float extension methods (`x.Clamp()`, `x.LerpTo()`,
 * `x.Remap()`). Everything here is allocation-free.
 */
export const MathX = {
  /** Degrees to radians multiplier. */
  DegToRad: Math.PI / 180,

  /** Radians to degrees multiplier. */
  RadToDeg: 180 / Math.PI,

  /** Clamp `value` into `[min, max]`. Tolerates a reversed range the way engine does. */
  clamp(value: number, min: number, max: number): number {
    if (min > max) {
      const swap = min;
      min = max;
      max = swap;
    }

    return value < min ? min : value > max ? max : value;
  },

  /**
   * C#'s `Math.Round(x)` / `MathF.Round(x)`: round to the nearest integer, halves to the even neighbour (banker's
   * rounding). JavaScript's `Math.round` rounds halves up, which drifts sums of rounded shares.
   */
  roundEven(value: number): number {
    const floor = Math.floor(value);
    const diff = value - floor;
    return diff > 0.5 || (diff === 0.5 && floor % 2 !== 0) ? floor + 1 : floor;
  },

  /** Linear interpolation from `a` to `b`. Clamps `t` to 0-1 unless `clamp` is false. */
  lerp(a: number, b: number, t: number, clamp = true): number {
    if (clamp)
      t = t < 0 ? 0 : t > 1 ? 1 : t;

    return a + (b - a) * t;
  },

  /** the engine's `from.LerpTo(to, frac)` extension: {@link lerp} with the receiver first. */
  lerpTo(from: number, to: number, frac: number, clamp = true): number {
    if (clamp)
      frac = frac < 0 ? 0 : frac > 1 ? 1 : frac;

    return from + frac * (to - from);
  },

  /** Where `value` sits between `a` and `b` as a 0-1 fraction. */
  lerpInverse(value: number, a: number, b: number, clamp = true): number {
    if (a === b)
      return 0;

    const t = (value - a) / (b - a);
    return clamp ? (t < 0 ? 0 : t > 1 ? 1 : t) : t;
  },

  /** Remap `value` from one range to another (engine `float.Remap`). */
  remap(value: number, oldLow: number, oldHigh: number, newLow = 0, newHigh = 1, clamp = true): number {
    const t = MathX.lerpInverse(value, oldLow, oldHigh, clamp);
    return newLow + (newHigh - newLow) * t;
  },

  /** Move `value` toward `target` by at most `delta`, never overshooting. */
  approach(value: number, target: number, delta: number): number {
    if (value < target)
      return Math.min(value + delta, target);

    return Math.max(value - delta, target);
  },

  /** True when two values differ by no more than `delta`. */
  almostEqual(a: number, b: number, delta = 0.0001): boolean {
    return Math.abs(a - b) <= delta;
  },

  /** Round to the nearest multiple of `grid`. */
  snapToGrid(value: number, grid: number): number {
    if (grid === 0)
      return value;

    return Math.round(value / grid) * grid;
  },

  degreeToRadian(degrees: number): number {
    return degrees * MathX.DegToRad;
  },

  radianToDegree(radians: number): number {
    return radians * MathX.RadToDeg;
  },

  /** Wrap an angle in degrees into the range (-180, 180]. */
  normalizeDegrees(degrees: number): number {
    degrees %= 360;
    if (degrees > 180)
      degrees -= 360;
    else if (degrees <= -180)
      degrees += 360;

    return degrees;
  },

  /** Shortest signed difference from angle `a` to angle `b`, in degrees. */
  deltaDegrees(a: number, b: number): number {
    return MathX.normalizeDegrees(b - a);
  },

  /** Interpolate between two angles in degrees along the shortest arc. */
  lerpDegrees(a: number, b: number, t: number, clamp = true): number {
    return a + MathX.deltaDegrees(a, b) * (clamp ? MathX.clamp(t, 0, 1) : t);
  },

  /** Frame-rate independent exponential approach (engine `LerpTo` with a rate). */
  expDecay(a: number, b: number, rate: number, dt: number): number {
    return b + (a - b) * Math.exp(-rate * dt);
  },

  /**
   * Critically damped smoothing (Unity/engine `SmoothDamp`). Returns the new value; the caller keeps
   * `state.velocity` between frames, standing in for C#'s `ref float velocity`.
   */
  smoothDamp(current: number, target: number, state: { velocity: number }, smoothTime: number, dt: number): number {
    smoothTime = Math.max(0.0001, smoothTime);
    const omega = 2 / smoothTime;
    const x = omega * dt;
    const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
    const change = current - target;
    const temp = (state.velocity + omega * change) * dt;
    state.velocity = (state.velocity - omega * temp) * exp;
    let output = target + (change + temp) * exp;

    // Prevent overshooting the target.
    if ((target - current > 0) === (output > target)) {
      output = target;
      state.velocity = (output - target) / dt;
    }

    return output;
  },

  /** C# integer division semantics: truncate toward zero. */
  intDiv(a: number, b: number): number {
    return Math.trunc(a / b);
  },

  /** C# `(int)` cast semantics for finite numbers: truncate toward zero and wrap to 32 bits. */
  toInt(value: number): number {
    return value | 0;
  },

  floorToInt(value: number): number {
    return Math.floor(value);
  },

  ceilToInt(value: number): number {
    return Math.ceil(value);
  },

  /** C# `Math.Sign` - returns -1, 0 or 1. */
  sign(value: number): number {
    return value > 0 ? 1 : value < 0 ? -1 : 0;
  },
};
