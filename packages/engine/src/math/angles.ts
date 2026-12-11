import { MathX } from "./mathx.ts";
import { Vector3 } from "./vector3.ts";
import { Rotation } from "./rotation.ts";
import { formatNumber, parseFloatOrZero } from "./format.ts";

/** Immutable Euler angles in degrees, Source convention (pitch down-positive, yaw left-positive). */
export class Angles {
  constructor(readonly pitch = 0, readonly yaw = 0, readonly roll = 0) {}

  static readonly zero = new Angles(0, 0, 0);

  toRotation(): Rotation {
    return Rotation.from(this);
  }

  /** Forward direction for these angles (roll has no effect on it). */
  get forward(): Vector3 {
    const p = this.pitch * MathX.DegToRad;
    const y = this.yaw * MathX.DegToRad;
    const cp = Math.cos(p);
    return new Vector3(cp * Math.cos(y), cp * Math.sin(y), -Math.sin(p));
  }

  /** Each component wrapped into (-180, 180]. */
  get normal(): Angles {
    return new Angles(MathX.normalizeDegrees(this.pitch), MathX.normalizeDegrees(this.yaw), MathX.normalizeDegrees(this.roll));
  }

  get isNearlyZero(): boolean {
    return Math.abs(this.pitch) < 0.0001 && Math.abs(this.yaw) < 0.0001 && Math.abs(this.roll) < 0.0001;
  }

  withPitch(pitch: number): Angles {
    return new Angles(pitch, this.yaw, this.roll);
  }

  withYaw(yaw: number): Angles {
    return new Angles(this.pitch, yaw, this.roll);
  }

  withRoll(roll: number): Angles {
    return new Angles(this.pitch, this.yaw, roll);
  }

  add(a: Angles): Angles {
    return new Angles(this.pitch + a.pitch, this.yaw + a.yaw, this.roll + a.roll);
  }

  sub(a: Angles): Angles {
    return new Angles(this.pitch - a.pitch, this.yaw - a.yaw, this.roll - a.roll);
  }

  mul(s: number): Angles {
    return new Angles(this.pitch * s, this.yaw * s, this.roll * s);
  }

  equals(a: Angles): boolean {
    return this.pitch === a.pitch && this.yaw === a.yaw && this.roll === a.roll;
  }

  /** Engine serialization form: `"pitch,yaw,roll"`. */
  toString(): string {
    return `${formatNumber(this.pitch)},${formatNumber(this.yaw)},${formatNumber(this.roll)}`;
  }

  /** Per-component shortest-arc interpolation. */
  static lerp(a: Angles, b: Angles, t: number, clamp = true): Angles {
    return new Angles(MathX.lerpDegrees(a.pitch, b.pitch, t, clamp), MathX.lerpDegrees(a.yaw, b.yaw, t, clamp), MathX.lerpDegrees(a.roll, b.roll, t, clamp));
  }

  static parse(value: string | null | undefined): Angles {
    if (!value)
      return Angles.zero;

    const parts = value.split(",");
    return new Angles(parseFloatOrZero(parts[0]), parseFloatOrZero(parts[1]), parseFloatOrZero(parts[2]));
  }

  /** Angles that face along `direction` (engine `Vector3.EulerAngles`). */
  static fromDirection(direction: Vector3): Angles {
    const xyDist = Math.sqrt(direction.x * direction.x + direction.y * direction.y);
    return new Angles(Math.atan2(-direction.z, xyDist) * MathX.RadToDeg, Math.atan2(direction.y, direction.x) * MathX.RadToDeg, 0);
  }
}
