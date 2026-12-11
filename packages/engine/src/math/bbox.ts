import { Vector3 } from "./vector3.ts";
import type { Transform } from "./transform.ts";
import type { Ray } from "./ray.ts";

/** Immutable axis-aligned bounding box, matching engine `BBox`. */
export class BBox {
  constructor(readonly mins: Vector3 = Vector3.zero, readonly maxs: Vector3 = Vector3.zero) {}

  static readonly zero = new BBox();

  static fromPositionAndSize(center: Vector3, size: Vector3 | number): BBox {
    const half = (typeof size === "number" ? Vector3.all(size) : size).mul(0.5);
    return new BBox(center.sub(half), center.add(half));
  }

  /** Smallest box containing every point. */
  static fromPoints(points: Iterable<Vector3>): BBox {
    let mins: Vector3 | null = null;
    let maxs: Vector3 | null = null;

    for (const p of points) {
      mins = mins ? mins.componentMin(p) : p;
      maxs = maxs ? maxs.componentMax(p) : p;
    }

    return new BBox(mins ?? Vector3.zero, maxs ?? Vector3.zero);
  }

  get center(): Vector3 {
    return this.mins.add(this.maxs).mul(0.5);
  }

  get size(): Vector3 {
    return this.maxs.sub(this.mins);
  }

  get extents(): Vector3 {
    return this.size.mul(0.5);
  }

  get volume(): number {
    const s = this.size;
    return s.x * s.y * s.z;
  }

  /** The eight corners. */
  get corners(): Vector3[] {
    const a = this.mins, b = this.maxs;
    return [
      new Vector3(a.x, a.y, a.z), new Vector3(b.x, a.y, a.z), new Vector3(a.x, b.y, a.z), new Vector3(b.x, b.y, a.z),
      new Vector3(a.x, a.y, b.z), new Vector3(b.x, a.y, b.z), new Vector3(a.x, b.y, b.z), new Vector3(b.x, b.y, b.z),
    ];
  }

  contains(point: Vector3): boolean {
    return point.x >= this.mins.x && point.y >= this.mins.y && point.z >= this.mins.z
      && point.x <= this.maxs.x && point.y <= this.maxs.y && point.z <= this.maxs.z;
  }

  overlaps(other: BBox): boolean {
    return this.mins.x <= other.maxs.x && this.maxs.x >= other.mins.x
      && this.mins.y <= other.maxs.y && this.maxs.y >= other.mins.y
      && this.mins.z <= other.maxs.z && this.maxs.z >= other.mins.z;
  }

  addPoint(point: Vector3): BBox {
    return new BBox(this.mins.componentMin(point), this.maxs.componentMax(point));
  }

  addBBox(other: BBox): BBox {
    return new BBox(this.mins.componentMin(other.mins), this.maxs.componentMax(other.maxs));
  }

  grow(amount: number): BBox {
    const g = Vector3.all(amount);
    return new BBox(this.mins.sub(g), this.maxs.add(g));
  }

  translate(offset: Vector3): BBox {
    return new BBox(this.mins.add(offset), this.maxs.add(offset));
  }

  /** World-space bounds of this box after `transform` (re-fitted around the rotated corners). */
  transform(transform: Transform): BBox {
    return BBox.fromPoints(this.corners.map((c) => transform.pointToWorld(c)));
  }

  closestPoint(point: Vector3): Vector3 {
    return point.clamp(this.mins, this.maxs);
  }

  /** Ray/box slab test. Returns the entry distance along the ray, or null on a miss. */
  trace(ray: Ray, maxDistance = Infinity): number | null {
    let tMin = 0;
    let tMax = maxDistance;
    const o = ray.position, d = ray.forward;
    const axes: Array<[number, number, number, number]> = [
      [o.x, d.x, this.mins.x, this.maxs.x],
      [o.y, d.y, this.mins.y, this.maxs.y],
      [o.z, d.z, this.mins.z, this.maxs.z],
    ];

    for (const [origin, dir, lo, hi] of axes) {
      if (Math.abs(dir) < 1e-12) {
        if (origin < lo || origin > hi)
          return null;
        continue;
      }

      let t1 = (lo - origin) / dir;
      let t2 = (hi - origin) / dir;
      if (t1 > t2)
        [t1, t2] = [t2, t1];

      tMin = Math.max(tMin, t1);
      tMax = Math.min(tMax, t2);
      if (tMin > tMax)
        return null;
    }

    return tMin;
  }
}
