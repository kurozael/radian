import { Vector3 } from "./vector3.ts";
import { Rotation } from "./rotation.ts";

/** Immutable position / rotation / scale triple, matching engine `Transform`. */
export class Transform {
  /** Uniform or per-axis scale. */
  readonly scale: Vector3;

  /** A transform; a number scale is uniform (C#'s implicit `float` to `Vector3`). */
  constructor(
    readonly position: Vector3 = Vector3.zero,
    readonly rotation: Rotation = Rotation.identity,
    scale: Vector3 | number = Vector3.one,
  ) {
    this.scale = typeof scale === "number" ? (scale === 1 ? Vector3.one : new Vector3(scale, scale, scale)) : scale;
  }

  static readonly identity = new Transform();

  get forward(): Vector3 {
    return this.rotation.forward;
  }

  get right(): Vector3 {
    return this.rotation.right;
  }

  get left(): Vector3 {
    return this.rotation.left;
  }

  get up(): Vector3 {
    return this.rotation.up;
  }

  /** Uniform scale shortcut: the X component of {@link scale}. */
  get uniformScale(): number {
    return this.scale.x;
  }

  withPosition(position: Vector3): Transform {
    return new Transform(position, this.rotation, this.scale);
  }

  withRotation(rotation: Rotation): Transform {
    return new Transform(this.position, rotation, this.scale);
  }

  withScale(scale: Vector3 | number): Transform {
    return new Transform(this.position, this.rotation, typeof scale === "number" ? Vector3.all(scale) : scale);
  }

  /** Local point to world space. */
  pointToWorld(local: Vector3): Vector3 {
    return this.position.add(this.rotation.rotate(local.mul(this.scale)));
  }

  /** World point to local space. */
  pointToLocal(world: Vector3): Vector3 {
    return this.rotation.inverse.rotate(world.sub(this.position)).div(this.scale);
  }

  /** Local direction to world space (ignores position and scale). */
  normalToWorld(local: Vector3): Vector3 {
    return this.rotation.rotate(local);
  }

  normalToLocal(world: Vector3): Vector3 {
    return this.rotation.inverse.rotate(world);
  }

  rotationToWorld(local: Rotation): Rotation {
    return this.rotation.mul(local);
  }

  rotationToLocal(world: Rotation): Rotation {
    return this.rotation.inverse.mul(world);
  }

  /**
   * Treat `local` as a child of this transform and return its world transform. Scalar maths: the composed
   * position, rotation and scale are the only objects allocated (every cached world transform comes through here).
   */
  toWorld(local: Transform): Transform {
    const r = this.rotation, s = this.scale, p = this.position;
    const lp = local.position, lr = local.rotation, ls = local.scale;

    // position + rotation * (local.position * scale)
    const vx = lp.x * s.x, vy = lp.y * s.y, vz = lp.z * s.z;
    const tx = 2 * (r.y * vz - r.z * vy), ty = 2 * (r.z * vx - r.x * vz), tz = 2 * (r.x * vy - r.y * vx);
    const position = new Vector3(
      p.x + (vx + r.w * tx + (r.y * tz - r.z * ty)),
      p.y + (vy + r.w * ty + (r.z * tx - r.x * tz)),
      p.z + (vz + r.w * tz + (r.x * ty - r.y * tx)),
    );

    return new Transform(position, r.mul(lr), new Vector3(s.x * ls.x, s.y * ls.y, s.z * ls.z));
  }

  /** Express the world transform `world` relative to this one. */
  toLocal(world: Transform): Transform {
    return new Transform(this.pointToLocal(world.position), this.rotation.inverse.mul(world.rotation), world.scale.div(this.scale));
  }

  equals(t: Transform): boolean {
    return this.position.equals(t.position) && this.rotation.equals(t.rotation) && this.scale.equals(t.scale);
  }

  static lerp(a: Transform, b: Transform, t: number, clamp = true): Transform {
    return new Transform(Vector3.lerp(a.position, b.position, t, clamp), Rotation.slerp(a.rotation, b.rotation, t, clamp), Vector3.lerp(a.scale, b.scale, t, clamp));
  }
}
