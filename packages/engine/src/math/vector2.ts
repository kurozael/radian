import { formatNumber, parseFloatOrZero } from "./format.ts";

/** Immutable 2D vector. Same value-type conventions as {@link Vector3}. */
export class Vector2 {
  constructor(readonly x = 0, readonly y = 0) {}

  static readonly zero = new Vector2(0, 0);
  static readonly one = new Vector2(1, 1);

  add(v: Vector2): Vector2 {
    return new Vector2(this.x + v.x, this.y + v.y);
  }

  sub(v: Vector2): Vector2 {
    return new Vector2(this.x - v.x, this.y - v.y);
  }

  mul(s: number | Vector2): Vector2 {
    if (typeof s === "number")
      return new Vector2(this.x * s, this.y * s);

    return new Vector2(this.x * s.x, this.y * s.y);
  }

  div(s: number | Vector2): Vector2 {
    if (typeof s === "number")
      return new Vector2(this.x / s, this.y / s);

    return new Vector2(this.x / s.x, this.y / s.y);
  }

  neg(): Vector2 {
    return new Vector2(-this.x, -this.y);
  }

  dot(v: Vector2): number {
    return this.x * v.x + this.y * v.y;
  }

  get length(): number {
    return Math.sqrt(this.x * this.x + this.y * this.y);
  }

  get lengthSquared(): number {
    return this.x * this.x + this.y * this.y;
  }

  get normal(): Vector2 {
    const len = this.length;
    return len === 0 ? Vector2.zero : new Vector2(this.x / len, this.y / len);
  }

  distance(v: Vector2): number {
    const dx = this.x - v.x, dy = this.y - v.y;
    return Math.sqrt(dx * dx + dy * dy);
  }

  withX(x: number): Vector2 {
    return new Vector2(x, this.y);
  }

  withY(y: number): Vector2 {
    return new Vector2(this.x, y);
  }

  equals(v: Vector2): boolean {
    return this.x === v.x && this.y === v.y;
  }

  toString(): string {
    return `${formatNumber(this.x)},${formatNumber(this.y)}`;
  }

  static lerp(a: Vector2, b: Vector2, t: number, clamp = true): Vector2 {
    if (clamp)
      t = t < 0 ? 0 : t > 1 ? 1 : t;

    return new Vector2(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
  }

  static parse(value: string | null | undefined): Vector2 {
    if (!value)
      return Vector2.zero;

    const parts = value.split(",");
    return new Vector2(parseFloatOrZero(parts[0]), parseFloatOrZero(parts[1]));
  }
}
