import { MathX } from "./mathx.ts";
import { formatNumber, parseFloatOrZero } from "./format.ts";

/**
 * Immutable 3D vector in the engine space: +X forward, +Y left, +Z up, units in inches.
 *
 * C# `Vector3` is a value type; here every operation returns a new instance so shared references are
 * always safe to hand out. Port `a + b` as `a.add(b)`, `a * 2` as `a.mul(2)`, `v.Normal` as `v.normal`.
 */
export class Vector3 {
  constructor(readonly x = 0, readonly y = 0, readonly z = 0) {}

  static readonly zero = new Vector3(0, 0, 0);
  static readonly one = new Vector3(1, 1, 1);
  static readonly forward = new Vector3(1, 0, 0);
  static readonly backward = new Vector3(-1, 0, 0);
  static readonly left = new Vector3(0, 1, 0);
  static readonly right = new Vector3(0, -1, 0);
  static readonly up = new Vector3(0, 0, 1);
  static readonly down = new Vector3(0, 0, -1);

  /** Build a vector with the same value on every axis. */
  static all(value: number): Vector3 {
    return new Vector3(value, value, value);
  }

  add(v: Vector3): Vector3 {
    return new Vector3(this.x + v.x, this.y + v.y, this.z + v.z);
  }

  sub(v: Vector3): Vector3 {
    return new Vector3(this.x - v.x, this.y - v.y, this.z - v.z);
  }

  /** Scale by a scalar, or multiply component-wise by another vector. */
  mul(s: number | Vector3): Vector3 {
    if (typeof s === "number")
      return new Vector3(this.x * s, this.y * s, this.z * s);

    return new Vector3(this.x * s.x, this.y * s.y, this.z * s.z);
  }

  /** Divide by a scalar, or component-wise by another vector. */
  div(s: number | Vector3): Vector3 {
    if (typeof s === "number")
      return new Vector3(this.x / s, this.y / s, this.z / s);

    return new Vector3(this.x / s.x, this.y / s.y, this.z / s.z);
  }

  neg(): Vector3 {
    return new Vector3(-this.x, -this.y, -this.z);
  }

  dot(v: Vector3): number {
    return this.x * v.x + this.y * v.y + this.z * v.z;
  }

  cross(v: Vector3): Vector3 {
    return new Vector3(this.y * v.z - this.z * v.y, this.z * v.x - this.x * v.z, this.x * v.y - this.y * v.x);
  }

  get length(): number {
    return Math.sqrt(this.x * this.x + this.y * this.y + this.z * this.z);
  }

  get lengthSquared(): number {
    return this.x * this.x + this.y * this.y + this.z * this.z;
  }

  /** Unit-length copy, or zero when the vector has no length (matches the engine). */
  get normal(): Vector3 {
    const len = this.length;
    if (len === 0)
      return Vector3.zero;

    return new Vector3(this.x / len, this.y / len, this.z / len);
  }

  get isNearZeroLength(): boolean {
    return this.lengthSquared <= 1e-8;
  }

  get isNaN(): boolean {
    return Number.isNaN(this.x) || Number.isNaN(this.y) || Number.isNaN(this.z);
  }

  get isInfinity(): boolean {
    return !Number.isFinite(this.x) || !Number.isFinite(this.y) || !Number.isFinite(this.z);
  }

  /** Length of the XY projection - handy for horizontal speed. */
  get length2D(): number {
    return Math.sqrt(this.x * this.x + this.y * this.y);
  }

  distance(v: Vector3): number {
    const dx = this.x - v.x, dy = this.y - v.y, dz = this.z - v.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  distanceSquared(v: Vector3): number {
    const dx = this.x - v.x, dy = this.y - v.y, dz = this.z - v.z;
    return dx * dx + dy * dy + dz * dz;
  }

  withX(x: number): Vector3 {
    return new Vector3(x, this.y, this.z);
  }

  withY(y: number): Vector3 {
    return new Vector3(this.x, y, this.z);
  }

  withZ(z: number): Vector3 {
    return new Vector3(this.x, this.y, z);
  }

  abs(): Vector3 {
    return new Vector3(Math.abs(this.x), Math.abs(this.y), Math.abs(this.z));
  }

  /** Limit the length to `max` (or into `[min, max]` when both are given). */
  clampLength(maxOrMin: number, max?: number): Vector3 {
    const min = max === undefined ? 0 : maxOrMin;
    const upper = max === undefined ? maxOrMin : max;
    const len = this.length;

    if (len === 0)
      return this;

    if (len > upper)
      return this.mul(upper / len);

    if (len < min)
      return this.mul(min / len);

    return this;
  }

  /** Clamp each component into the matching component range. */
  clamp(min: Vector3, max: Vector3): Vector3 {
    return new Vector3(MathX.clamp(this.x, min.x, max.x), MathX.clamp(this.y, min.y, max.y), MathX.clamp(this.z, min.z, max.z));
  }

  componentMin(v: Vector3): Vector3 {
    return new Vector3(Math.min(this.x, v.x), Math.min(this.y, v.y), Math.min(this.z, v.z));
  }

  componentMax(v: Vector3): Vector3 {
    return new Vector3(Math.max(this.x, v.x), Math.max(this.y, v.y), Math.max(this.z, v.z));
  }

  snapToGrid(grid: number): Vector3 {
    return new Vector3(MathX.snapToGrid(this.x, grid), MathX.snapToGrid(this.y, grid), MathX.snapToGrid(this.z, grid));
  }

  /** Interpolate toward `v`. mirrors the engine `Vector3.LerpTo`. */
  lerpTo(v: Vector3, t: number, clamp = true): Vector3 {
    return Vector3.lerp(this, v, t, clamp);
  }

  /** Move toward `target` by at most `distance` without overshooting. */
  approach(target: Vector3, distance: number): Vector3 {
    const delta = target.sub(this);
    const len = delta.length;
    if (len <= distance || len === 0)
      return target;

    return this.add(delta.mul(distance / len));
  }

  /** Project this vector onto `normal` (which need not be unit length). */
  projectOnNormal(normal: Vector3): Vector3 {
    const lenSq = normal.lengthSquared;
    if (lenSq === 0)
      return Vector3.zero;

    return normal.mul(this.dot(normal) / lenSq);
  }

  /** Remove the component along `normal`, leaving the part that lies in its plane. */
  subtractDirection(normal: Vector3, strength = 1): Vector3 {
    return this.sub(normal.mul(this.dot(normal) * strength));
  }

  /** Reflect about a surface normal. */
  reflect(normal: Vector3): Vector3 {
    return this.sub(normal.mul(2 * this.dot(normal)));
  }

  equals(v: Vector3): boolean {
    return this.x === v.x && this.y === v.y && this.z === v.z;
  }

  almostEqual(v: Vector3, delta = 0.0001): boolean {
    return Math.abs(this.x - v.x) <= delta && Math.abs(this.y - v.y) <= delta && Math.abs(this.z - v.z) <= delta;
  }

  /** Engine serialization form: `"x,y,z"`. */
  toString(): string {
    return `${formatNumber(this.x)},${formatNumber(this.y)},${formatNumber(this.z)}`;
  }

  toArray(): [number, number, number] {
    return [this.x, this.y, this.z];
  }

  static lerp(a: Vector3, b: Vector3, t: number, clamp = true): Vector3 {
    if (clamp)
      t = t < 0 ? 0 : t > 1 ? 1 : t;

    return new Vector3(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t);
  }

  static dot(a: Vector3, b: Vector3): number {
    return a.dot(b);
  }

  static cross(a: Vector3, b: Vector3): Vector3 {
    return a.cross(b);
  }

  static distanceBetween(a: Vector3, b: Vector3): number {
    return a.distance(b);
  }

  /** Unit direction from `from` to `to`. */
  static direction(from: Vector3, to: Vector3): Vector3 {
    return to.sub(from).normal;
  }

  /** Angle between two vectors in degrees. */
  static getAngle(a: Vector3, b: Vector3): number {
    const denom = Math.sqrt(a.lengthSquared * b.lengthSquared);
    if (denom === 0)
      return 0;

    return Math.acos(MathX.clamp(a.dot(b) / denom, -1, 1)) * MathX.RadToDeg;
  }

  static min(a: Vector3, b: Vector3): Vector3 {
    return a.componentMin(b);
  }

  static max(a: Vector3, b: Vector3): Vector3 {
    return a.componentMax(b);
  }

  /** Parse the engine `"x,y,z"` form. Missing or malformed components read as zero. */
  static parse(value: string | null | undefined): Vector3 {
    if (!value)
      return Vector3.zero;

    const parts = value.split(",");
    return new Vector3(parseFloatOrZero(parts[0]), parseFloatOrZero(parts[1]), parseFloatOrZero(parts[2]));
  }

  static fromArray(a: ArrayLike<number>, offset = 0): Vector3 {
    return new Vector3(a[offset], a[offset + 1], a[offset + 2]);
  }
}
