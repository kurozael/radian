import { MathX } from "./mathx.ts";
import { Vector3 } from "./vector3.ts";
import { Angles } from "./angles.ts";
import { formatNumber, parseFloatOrZero } from "./format.ts";
import { random } from "./random.ts";

/**
 * Immutable unit quaternion with engine semantics.
 *
 * - `a.mul(b)` is C#'s `a * b`: `b` is applied first, in `a`'s local frame.
 * - `r.rotate(v)` is C#'s `r * v`.
 * - Angles follow Source: positive pitch looks down, positive yaw turns left, positive roll banks right,
 *   and `Rotation.from(angles)` equals `yaw * pitch * roll`.
 */
export class Rotation {
  constructor(readonly x = 0, readonly y = 0, readonly z = 0, readonly w = 1) {}

  static readonly identity = new Rotation(0, 0, 0, 1);

  /** A uniformly random rotation from the shared generator (engine `Rotation.Random`). */
  static get random(): Rotation {
    return random.rotation();
  }

  /** Build from Euler angles in degrees (Source `AngleQuaternion`). */
  static from(angles: Angles): Rotation;
  static from(pitch: number, yaw: number, roll: number): Rotation;
  static from(a: Angles | number, yaw = 0, roll = 0): Rotation {
    const pitch = typeof a === "number" ? a : a.pitch;
    if (typeof a !== "number") {
      yaw = a.yaw;
      roll = a.roll;
    }

    const hp = pitch * MathX.DegToRad * 0.5;
    const hy = yaw * MathX.DegToRad * 0.5;
    const hr = roll * MathX.DegToRad * 0.5;
    const sp = Math.sin(hp), cp = Math.cos(hp);
    const sy = Math.sin(hy), cy = Math.cos(hy);
    const sr = Math.sin(hr), cr = Math.cos(hr);

    return new Rotation(
      sr * cp * cy - cr * sp * sy,
      cr * sp * cy + sr * cp * sy,
      cr * cp * sy - sr * sp * cy,
      cr * cp * cy + sr * sp * sy,
    );
  }

  /** Yaw-only rotation: `Rotation.from(0, degrees, 0)` with two trig calls instead of six. */
  static fromYaw(degrees: number): Rotation {
    const half = degrees * MathX.DegToRad * 0.5;
    return new Rotation(0, 0, Math.sin(half), Math.cos(half));
  }

  /** Pitch-only rotation: `Rotation.from(degrees, 0, 0)` with two trig calls instead of six. */
  static fromPitch(degrees: number): Rotation {
    const half = degrees * MathX.DegToRad * 0.5;
    return new Rotation(0, Math.sin(half), 0, Math.cos(half));
  }

  /** Roll-only rotation: `Rotation.from(0, 0, degrees)` with two trig calls instead of six. */
  static fromRoll(degrees: number): Rotation {
    const half = degrees * MathX.DegToRad * 0.5;
    return new Rotation(Math.sin(half), 0, 0, Math.cos(half));
  }

  /** Rotation of `degrees` about `axis` (right-handed). */
  static fromAxis(axis: Vector3, degrees: number): Rotation {
    const n = axis.normal;
    const half = degrees * MathX.DegToRad * 0.5;
    const s = Math.sin(half);
    return new Rotation(n.x * s, n.y * s, n.z * s, Math.cos(half));
  }

  /** Face along `forward`, keeping `up` as close to up as possible. */
  static lookAt(forward: Vector3, up: Vector3 = Vector3.up): Rotation {
    const f = forward.normal;
    if (f.isNearZeroLength)
      return Rotation.identity;

    let l = up.cross(f);
    if (l.isNearZeroLength)
      l = (Math.abs(f.z) < 0.999 ? Vector3.up : Vector3.forward).cross(f);

    l = l.normal;
    const u = f.cross(l);
    return Rotation.fromBasis(f, l, u);
  }

  /** Quaternion for the orthonormal basis whose X/Y/Z axes are forward, left and up. */
  static fromBasis(f: Vector3, l: Vector3, u: Vector3): Rotation {
    const m00 = f.x, m10 = f.y, m20 = f.z;
    const m01 = l.x, m11 = l.y, m21 = l.z;
    const m02 = u.x, m12 = u.y, m22 = u.z;
    const trace = m00 + m11 + m22;

    if (trace > 0) {
      const s = 0.5 / Math.sqrt(trace + 1);
      return new Rotation((m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s, 0.25 / s);
    }

    if (m00 > m11 && m00 > m22) {
      const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
      return new Rotation(0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s);
    }

    if (m11 > m22) {
      const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
      return new Rotation((m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s);
    }

    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    return new Rotation((m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s);
  }

  /** Compose rotations: `this * b` in C#. */
  mul(b: Rotation): Rotation {
    const a = this;
    return new Rotation(
      a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
      a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
      a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
      a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    );
  }

  /** Rotate a vector: `this * v` in C#. */
  rotate(v: Vector3): Vector3 {
    const qx = this.x, qy = this.y, qz = this.z, qw = this.w;
    const tx = 2 * (qy * v.z - qz * v.y);
    const ty = 2 * (qz * v.x - qx * v.z);
    const tz = 2 * (qx * v.y - qy * v.x);
    return new Vector3(
      v.x + qw * tx + (qy * tz - qz * ty),
      v.y + qw * ty + (qz * tx - qx * tz),
      v.z + qw * tz + (qx * ty - qy * tx),
    );
  }

  get forward(): Vector3 {
    return this.rotate(Vector3.forward);
  }

  get backward(): Vector3 {
    return this.rotate(Vector3.backward);
  }

  get left(): Vector3 {
    return this.rotate(Vector3.left);
  }

  get right(): Vector3 {
    return this.rotate(Vector3.right);
  }

  get up(): Vector3 {
    return this.rotate(Vector3.up);
  }

  get down(): Vector3 {
    return this.rotate(Vector3.down);
  }

  get inverse(): Rotation {
    const lenSq = this.x * this.x + this.y * this.y + this.z * this.z + this.w * this.w;
    if (lenSq === 0)
      return Rotation.identity;

    const inv = 1 / lenSq;
    return new Rotation(-this.x * inv, -this.y * inv, -this.z * inv, this.w * inv);
  }

  get conjugate(): Rotation {
    return new Rotation(-this.x, -this.y, -this.z, this.w);
  }

  get normal(): Rotation {
    const len = Math.sqrt(this.x * this.x + this.y * this.y + this.z * this.z + this.w * this.w);
    if (len === 0)
      return Rotation.identity;

    return new Rotation(this.x / len, this.y / len, this.z / len, this.w / len);
  }

  dot(b: Rotation): number {
    return this.x * b.x + this.y * b.y + this.z * b.z + this.w * b.w;
  }

  /** Euler angles in degrees (Source `MatrixAngles`). */
  angles(): Angles {
    const f = this.forward;
    const l = this.left;
    const u = this.up;
    const xyDist = Math.sqrt(f.x * f.x + f.y * f.y);

    if (xyDist > 0.001) {
      return new Angles(
        Math.atan2(-f.z, xyDist) * MathX.RadToDeg,
        Math.atan2(f.y, f.x) * MathX.RadToDeg,
        Math.atan2(l.z, u.z) * MathX.RadToDeg,
      );
    }

    return new Angles(Math.atan2(-f.z, xyDist) * MathX.RadToDeg, Math.atan2(-l.x, l.y) * MathX.RadToDeg, 0);
  }

  pitch(): number {
    return this.angles().pitch;
  }

  yaw(): number {
    return this.angles().yaw;
  }

  roll(): number {
    return this.angles().roll;
  }

  /** Total rotation angle in degrees (0-180). */
  angle(): number {
    const w = MathX.clamp(Math.abs(this.normal.w), 0, 1);
    return 2 * Math.acos(w) * MathX.RadToDeg;
  }

  /** Angle in degrees between this rotation and `to`. */
  distance(to: Rotation): number {
    const d = MathX.clamp(Math.abs(this.normal.dot(to.normal)), 0, 1);
    return 2 * Math.acos(d) * MathX.RadToDeg;
  }

  /** Rotate about a local axis. */
  rotateAroundAxis(axis: Vector3, degrees: number): Rotation {
    return this.mul(Rotation.fromAxis(axis, degrees));
  }

  /** Limit this rotation to within `degrees` of `to`. */
  clamp(to: Rotation, degrees: number): Rotation {
    const angle = this.distance(to);
    if (angle <= degrees || angle === 0)
      return this;

    return Rotation.slerp(to, this, degrees / angle);
  }

  /** Interpolate toward `to`. mirrors the engine `Rotation.LerpTo`. */
  lerpTo(to: Rotation, t: number, clamp = true): Rotation {
    return Rotation.lerp(this, to, t, clamp);
  }

  slerpTo(to: Rotation, t: number, clamp = true): Rotation {
    return Rotation.slerp(this, to, t, clamp);
  }

  equals(b: Rotation): boolean {
    return this.x === b.x && this.y === b.y && this.z === b.z && this.w === b.w;
  }

  almostEqual(b: Rotation, delta = 0.0001): boolean {
    return Math.abs(this.dot(b)) >= 1 - delta;
  }

  /** Engine serialization form: `"x,y,z,w"`. */
  toString(): string {
    return `${formatNumber(this.x)},${formatNumber(this.y)},${formatNumber(this.z)},${formatNumber(this.w)}`;
  }

  /** Normalized linear interpolation along the shortest arc. */
  static lerp(a: Rotation, b: Rotation, t: number, clamp = true): Rotation {
    if (clamp)
      t = t < 0 ? 0 : t > 1 ? 1 : t;

    const sign = a.dot(b) < 0 ? -1 : 1;
    return new Rotation(
      a.x + (b.x * sign - a.x) * t,
      a.y + (b.y * sign - a.y) * t,
      a.z + (b.z * sign - a.z) * t,
      a.w + (b.w * sign - a.w) * t,
    ).normal;
  }

  /** Spherical interpolation along the shortest arc. */
  static slerp(a: Rotation, b: Rotation, t: number, clamp = true): Rotation {
    if (clamp)
      t = t < 0 ? 0 : t > 1 ? 1 : t;

    let cos = a.dot(b);
    let bx = b.x, by = b.y, bz = b.z, bw = b.w;

    if (cos < 0) {
      cos = -cos;
      bx = -bx;
      by = -by;
      bz = -bz;
      bw = -bw;
    }

    let s0: number, s1: number;
    if (cos > 0.9995) {
      s0 = 1 - t;
      s1 = t;
    } else {
      const theta = Math.acos(cos);
      const sin = Math.sin(theta);
      s0 = Math.sin((1 - t) * theta) / sin;
      s1 = Math.sin(t * theta) / sin;
    }

    return new Rotation(a.x * s0 + bx * s1, a.y * s0 + by * s1, a.z * s0 + bz * s1, a.w * s0 + bw * s1).normal;
  }

  /** The rotation that takes `from` to `to`: `to * from.Inverse`. */
  static difference(from: Rotation, to: Rotation): Rotation {
    return to.mul(from.inverse);
  }

  static parse(value: string | null | undefined): Rotation {
    if (!value)
      return Rotation.identity;

    const parts = value.split(",");
    if (parts.length === 3)
      return Rotation.from(parseFloatOrZero(parts[0]), parseFloatOrZero(parts[1]), parseFloatOrZero(parts[2]));

    return new Rotation(parseFloatOrZero(parts[0]), parseFloatOrZero(parts[1]), parseFloatOrZero(parts[2]), parts[3] === undefined ? 1 : Number(parts[3]));
  }
}
