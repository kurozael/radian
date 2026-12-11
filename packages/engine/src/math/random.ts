import { Vector3 } from "./vector3.ts";
import { Rotation } from "./rotation.ts";

const MBIG = 2147483647;
const MSEED = 161803398;

/**
 * Bit-exact port of .NET's seeded `System.Random` (the Knuth subtractive generator .NET keeps for
 * `new Random(seed)`), plus the engine extension methods (`Float`, `Int`, `FromArray`, ...).
 *
 * Seeded content generation has to reproduce the C# game's output exactly, otherwise persisted saves
 * that reference generated systems would stop matching. Unseeded instances only need to be random.
 */
export class SystemRandom {
  private readonly seedArray = new Int32Array(56);
  private inext = 0;
  private inextp = 21;

  constructor(seed?: number) {
    if (seed === undefined)
      seed = (Math.random() * MBIG) | 0;

    seed |= 0;
    const subtraction = seed === -2147483648 ? MBIG : Math.abs(seed);
    let mj = MSEED - subtraction;
    this.seedArray[55] = mj;
    let mk = 1;
    let ii = 0;

    for (let i = 1; i < 55; i++) {
      ii += 21;
      if (ii >= 55)
        ii -= 55;

      this.seedArray[ii] = mk;
      mk = (mj - mk) | 0;
      if (mk < 0)
        mk += MBIG;

      mj = this.seedArray[ii];
    }

    for (let k = 1; k < 5; k++) {
      for (let i = 1; i < 56; i++) {
        let n = i + 30;
        if (n >= 55)
          n -= 55;

        // C# int arithmetic wraps: a large seed leaves a negative entry whose difference overflows Int32, and .NET
        // keeps the wrapped value. Without the wrap the state drifts out of [0, MBIG) and samples leave [0, 1).
        let value = (this.seedArray[i] - this.seedArray[1 + n]) | 0;
        if (value < 0)
          value += MBIG;

        this.seedArray[i] = value;
      }
    }
  }

  private internalSample(): number {
    let locINext = this.inext + 1;
    if (locINext >= 56)
      locINext = 1;

    let locINextp = this.inextp + 1;
    if (locINextp >= 56)
      locINextp = 1;

    let retVal = (this.seedArray[locINext] - this.seedArray[locINextp]) | 0;
    if (retVal === MBIG)
      retVal--;

    if (retVal < 0)
      retVal += MBIG;

    this.seedArray[locINext] = retVal;
    this.inext = locINext;
    this.inextp = locINextp;
    return retVal;
  }

  private sample(): number {
    return this.internalSample() * (1.0 / MBIG);
  }

  private sampleForLargeRange(): number {
    let result = this.internalSample();
    if (this.internalSample() % 2 === 0)
      result = -result;

    let d = result;
    d += MBIG - 1;
    d /= 2 * MBIG - 1;
    return d;
  }

  /**
   * C# `Next()`, `Next(max)` and `Next(min, max)` - the upper bound is exclusive.
   */
  next(minOrMax?: number, max?: number): number {
    if (minOrMax === undefined)
      return this.internalSample();

    if (max === undefined)
      return Math.trunc(this.sample() * minOrMax);

    const range = max - minOrMax;
    if (range <= MBIG)
      return Math.trunc(this.sample() * range) + minOrMax;

    return Math.trunc(this.sampleForLargeRange() * range) + minOrMax;
  }

  /** C# `NextDouble()`: [0, 1). */
  nextDouble(): number {
    return this.sample();
  }

  /** C# `NextSingle()`: [0, 1) at float precision. */
  nextSingle(): number {
    return Math.fround(this.sample());
  }

  /** Engine `Random.Float(min, max)`. */
  float(min = 0, max = 1): number {
    return Math.fround(min + Math.fround(this.nextDouble()) * (max - min));
  }

  /** Engine `Random.Int(min, max)` - BOTH bounds inclusive. */
  int(min: number, max?: number): number {
    if (max === undefined)
      return this.next(0, min + 1);

    return this.next(min, max + 1);
  }

  /** Engine `Random.FromArray` / `FromList`. Returns `fallback` for an empty list. */
  fromArray<T>(items: readonly T[], fallback?: T): T | undefined {
    if (items.length === 0)
      return fallback;

    return items[this.next(0, items.length)];
  }

  /** Uniformly distributed point inside a sphere. */
  vectorInSphere(radius = 1): Vector3 {
    for (;;) {
      const v = new Vector3(this.float(-1, 1), this.float(-1, 1), this.float(-1, 1));
      if (v.lengthSquared <= 1)
        return v.mul(radius);
    }
  }

  /** Uniformly distributed point inside a circle on the XY plane. */
  vectorInCircle(radius = 1): Vector3 {
    for (;;) {
      const x = this.float(-1, 1), y = this.float(-1, 1);
      if (x * x + y * y <= 1)
        return new Vector3(x * radius, y * radius, 0);
    }
  }

  /** Uniformly distributed point inside an axis-aligned cube of half-extent `extents`. */
  vectorInCube(extents = 1): Vector3 {
    return new Vector3(this.float(-extents, extents), this.float(-extents, extents), this.float(-extents, extents));
  }

  /** Uniformly distributed random rotation. */
  rotation(): Rotation {
    const u1 = this.nextDouble(), u2 = this.nextDouble() * Math.PI * 2, u3 = this.nextDouble() * Math.PI * 2;
    const a = Math.sqrt(1 - u1), b = Math.sqrt(u1);
    return new Rotation(a * Math.sin(u2), a * Math.cos(u2), b * Math.sin(u3), b * Math.cos(u3));
  }

  /** Fisher-Yates shuffle in place. */
  shuffle<T>(items: T[]): T[] {
    for (let i = items.length - 1; i > 0; i--) {
      const j = this.next(0, i + 1);
      [items[i], items[j]] = [items[j], items[i]];
    }

    return items;
  }
}

/** Process-wide unseeded generator: engine `Game.Random` / `Random.Shared`. */
export const random = new SystemRandom();
