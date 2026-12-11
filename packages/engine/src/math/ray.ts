import { Vector3 } from "./vector3.ts";

/** Immutable ray: an origin and a unit direction. */
export class Ray {
  readonly forward: Vector3;

  constructor(readonly position: Vector3, forward: Vector3) {
    this.forward = forward.normal;
  }

  /** The point `distance` units along the ray. */
  project(distance: number): Vector3 {
    return this.position.add(this.forward.mul(distance));
  }

  /** Distance along the ray to the closest approach to `point`. */
  closestDistance(point: Vector3): number {
    return Math.max(0, point.sub(this.position).dot(this.forward));
  }

  /** Ray/sphere intersection distance, or null on a miss. */
  intersectSphere(center: Vector3, radius: number): number | null {
    const oc = this.position.sub(center);
    const b = oc.dot(this.forward);
    const c = oc.lengthSquared - radius * radius;
    const h = b * b - c;

    if (h < 0)
      return null;

    const sqrtH = Math.sqrt(h);
    const t = -b - sqrtH;
    if (t >= 0)
      return t;

    const t2 = -b + sqrtH;
    return t2 >= 0 ? 0 : null;
  }
}
