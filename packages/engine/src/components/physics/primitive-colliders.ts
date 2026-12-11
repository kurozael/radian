import { property, register } from "../../core/type-library.ts";
import { BBox } from "../../math/bbox.ts";
import { Color } from "../../math/color.ts";
import { Rotation } from "../../math/rotation.ts";
import type { Transform } from "../../math/transform.ts";
import { Vector2 } from "../../math/vector2.ts";
import { Vector3 } from "../../math/vector3.ts";
import { Gizmo } from "../../render/gizmo.ts";
import { planeGeometry } from "../../physics/physics-body.ts";
import { PhysicsShapeType, capsuleGeometry, packPoints, type ShapeGeometry } from "../../physics/physics-shape.ts";
import { Collider } from "./collider.ts";

/** A box `size` across centred on `center`, scaled and placed by `local` (the engine's box placement). */
function boxGeometry(local: Transform, center: Vector3, size: Vector3): ShapeGeometry {
  const s = local.scale;
  const scaledCenter = new Vector3(center.x * s.x, center.y * s.y, center.z * s.z);
  return {
    type: PhysicsShapeType.Box,
    position: local.position.add(local.rotation.rotate(scaledCenter)),
    rotation: local.rotation,
    halfExtents: new Vector3(Math.abs(size.x * s.x) * 0.5, Math.abs(size.y * s.y) * 0.5, Math.abs(size.z * s.z) * 0.5),
  };
}

/** Clamp each scale axis away from zero, keeping its sign (engine does this before building hulls). */
function safeScale(scale: Vector3): Vector3 {
  const axis = (v: number): number => (Math.sign(v) || 1) * Math.max(0.01, Math.abs(v));
  return new Vector3(axis(scale.x), axis(scale.y), axis(scale.z));
}

/** Whether all three scale axes match. */
function isUniform(scale: Vector3): boolean {
  return Math.abs(scale.x - scale.y) < 1e-5 && Math.abs(scale.y - scale.z) < 1e-5;
}

/** Crisp emerald-green wireframe color for selected colliders (slightly brighter lime for triggers). */
function colliderGizmoColor(isTrigger: boolean): Color {
  return isTrigger ? new Color(0.42, 0.98, 0.36, 0.95) : new Color(0.2, 0.92, 0.48, 0.95);
}

/** A box collider (engine `BoxCollider`, engine/Sandbox.Engine/Scene/Components/Collider/BoxCollider.cs). */
@register("Sandbox.BoxCollider", { title: "Collider - Box", icon: "check_box_outline_blank", category: "Physics", aliases: ["ColliderBoxComponent"] })
export class BoxCollider extends Collider {
  /** Box size. */
  private _scale = new Vector3(50, 50, 50);

  /** Centre. */
  private _center = Vector3.zero;

  /** Size of the box, corner to corner (engine `Scale`, titled Size). */
  @property({ title: "Size", group: "Box" })
  get scale(): Vector3 {
    return this._scale;
  }

  set scale(value: Vector3) {
    this._scale = value;
    this.rebuild();
  }

  /** Centre relative to the GameObject (engine `Center`). */
  @property({ group: "Box" })
  get center(): Vector3 {
    return this._center;
  }

  set center(value: Vector3) {
    this._center = value;
    this.rebuild();
  }

  /** One box. */
  protected buildGeometry(local: Transform): ShapeGeometry[] {
    return [boxGeometry(local, this._center, this._scale)];
  }

  /** Draw the box collider wireframe in emerald green when selected. */
  protected override drawGizmos(): void {
    if (!Gizmo.isSelected)
      return;

    const sx = Math.abs(this._scale.x);
    const sy = Math.abs(this._scale.y);
    const sz = Math.abs(this._scale.z);
    if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz))
      return;

    Gizmo.draw.color = colliderGizmoColor(this.isTrigger);
    Gizmo.draw.lineBBox(BBox.fromPositionAndSize(this._center, new Vector3(sx, sy, sz)));
  }
}

/** A sphere collider; non-uniform scale makes it a hull (engine `SphereCollider`). */
@register("Sandbox.SphereCollider", { title: "Collider - Sphere", icon: "panorama_fish_eye", category: "Physics", aliases: ["SphereColliderComponent", "ColliderSphereComponent"] })
export class SphereCollider extends Collider {
  /** Centre. */
  private _center = Vector3.zero;

  /** Radius. */
  private _radius = 32;

  /** Centre relative to the GameObject (engine `Center`). */
  @property({ group: "Sphere" })
  get center(): Vector3 {
    return this._center;
  }

  set center(value: Vector3) {
    this._center = value;
    this.rebuild();
  }

  /** Radius (engine `Radius`). */
  @property({ group: "Sphere" })
  get radius(): number {
    return this._radius;
  }

  set radius(value: number) {
    this._radius = value;
    this.rebuild();
  }

  /** A sphere, or an 8x8-ring hull when scaled unevenly (engine `GenerateSphere`). */
  protected buildGeometry(local: Transform): ShapeGeometry[] {
    const scale = local.scale;
    if (isUniform(scale))
      return [{ type: PhysicsShapeType.Sphere, position: local.pointToWorld(this._center), rotation: Rotation.identity, radius: this._radius * Math.abs(scale.x) }];

    const s = safeScale(scale);
    const rings = 8;
    const points: Vector3[] = [];
    for (let i = 0; i < rings; i++) {
      for (let j = 0; j < rings; j++) {
        const t = (2 * Math.PI * j) / (rings - 1);
        const p = (Math.PI * i) / (rings - 1);
        const c = this._center;
        const r = this._radius;
        points.push(new Vector3((c.x + r * Math.sin(p) * Math.cos(t)) * s.x, (c.y + r * Math.sin(p) * Math.sin(t)) * s.y, (c.z + r * Math.cos(p)) * s.z));
      }
    }

    return [{ type: PhysicsShapeType.Hull, position: local.position, rotation: local.rotation, points: packPoints(points) }];
  }

  /** Draw the sphere collider wireframe in emerald green when selected. */
  protected override drawGizmos(): void {
    if (!Gizmo.isSelected || !Number.isFinite(this._radius) || this._radius <= 0)
      return;

    Gizmo.draw.color = colliderGizmoColor(this.isTrigger);
    Gizmo.draw.lineSphere(this._center, this._radius, 32);
  }
}

/** A capsule collider between two points (engine `CapsuleCollider`). */
@register("Sandbox.CapsuleCollider", { title: "Collider - Capsule", icon: "rounded_corner", category: "Physics", aliases: ["ColliderCapsuleComponent"] })
export class CapsuleCollider extends Collider {
  /** First sphere centre. */
  private _startPoint = Vector3.zero;

  /** Second sphere centre. */
  private _endPoint = new Vector3(0, 0, 10);

  /** Radius. */
  private _radius = 16;

  /** Bottom sphere centre (engine `Start`). */
  @property({ group: "Capsule" })
  get start(): Vector3 {
    return this._startPoint;
  }

  set start(value: Vector3) {
    this._startPoint = value;
    this.rebuild();
  }

  /** Top sphere centre (engine `End`). */
  @property({ group: "Capsule" })
  get end(): Vector3 {
    return this._endPoint;
  }

  set end(value: Vector3) {
    this._endPoint = value;
    this.rebuild();
  }

  /** Radius (engine `Radius`). */
  @property({ group: "Capsule" })
  get radius(): number {
    return this._radius;
  }

  set radius(value: number) {
    this._radius = value;
    this.rebuild();
  }

  /** One capsule, its radius scaled by the X scale like the engine. */
  protected buildGeometry(local: Transform): ShapeGeometry[] {
    return [capsuleGeometry(local.pointToWorld(this._startPoint), local.pointToWorld(this._endPoint), this._radius * Math.abs(local.scale.x))];
  }

  /** Draw the capsule collider wireframe in emerald green when selected. */
  protected override drawGizmos(): void {
    if (!Gizmo.isSelected || !Number.isFinite(this._radius) || this._radius <= 0)
      return;

    Gizmo.draw.color = colliderGizmoColor(this.isTrigger);
    Gizmo.draw.lineCapsule(this._startPoint, this._endPoint, this._radius, 24);
  }
}

/** The primitive a {@link HullCollider} builds (engine `HullCollider.PrimitiveType`). */
export enum HullPrimitiveType {
  /** A box. */
  Box,
  /** A cone (or truncated cone). */
  Cone,
  /** A cylinder. */
  Cylinder,
  /** A hull of {@link HullCollider.points}. */
  Points,
}

/** A convex hull collider: box, cone, cylinder or arbitrary points (engine `HullCollider`). */
@register("Sandbox.HullCollider", { title: "Collider - Hull", icon: "grain", category: "Physics", aliases: ["ColliderHullComponent"] })
export class HullCollider extends Collider {
  /** Primitive type. */
  private _type = HullPrimitiveType.Box;

  /** Centre. */
  private _center = Vector3.zero;

  /** Box size. */
  private _boxSize = new Vector3(50, 50, 50);

  /** Height. */
  private _height = 50;

  /** Radius. */
  private _radius = 25;

  /** Cone tip radius. */
  private _radius2 = 0;

  /** Sides. */
  private _slices = 16;

  /** Hull points. */
  private _points: Vector3[] = [];

  /** The primitive (engine `Type`). */
  @property({ enum: HullPrimitiveType, group: "Hull" })
  get type(): HullPrimitiveType {
    return this._type;
  }

  set type(value: HullPrimitiveType) {
    this._type = value;
    this.rebuild();
  }

  /** Centre relative to the GameObject (engine `Center`). */
  @property({ group: "Hull" })
  get center(): Vector3 {
    return this._center;
  }

  set center(value: Vector3) {
    this._center = value;
    this.rebuild();
  }

  /** Box size, corner to corner (engine `BoxSize`). */
  @property({ title: "Size", group: "Hull" })
  get boxSize(): Vector3 {
    return this._boxSize;
  }

  set boxSize(value: Vector3) {
    this._boxSize = value;
    this.rebuild();
  }

  /** Cone or cylinder height (engine `Height`). */
  @property({ title: "Height", group: "Hull" })
  get height(): number {
    return this._height;
  }

  set height(value: number) {
    this._height = value;
    this.rebuild();
  }

  /** Cone base or cylinder radius (engine `Radius`). */
  @property({ title: "Radius", group: "Hull" })
  get radius(): number {
    return this._radius;
  }

  set radius(value: number) {
    this._radius = value;
    this.rebuild();
  }

  /** Cone tip radius (engine `Radius2`). */
  @property({ title: "Tip Radius", group: "Hull" })
  get radius2(): number {
    return this._radius2;
  }

  set radius2(value: number) {
    this._radius2 = value;
    this.rebuild();
  }

  /** Sides around a cone or cylinder (engine `Slices`). */
  @property({ kind: "int", title: "Slices", group: "Hull", range: { min: 4, max: 32 } })
  get slices(): number {
    return this._slices;
  }

  set slices(value: number) {
    this._slices = value;
    this.rebuild();
  }

  /** Hull points for {@link HullPrimitiveType.Points} (engine `Points`). */
  @property({ kind: "array", of: "vector3", hide: true })
  get points(): Vector3[] {
    return this._points;
  }

  set points(value: Vector3[]) {
    this._points = value ?? [];
    this.rebuild();
  }

  /** One box or hull. */
  protected buildGeometry(local: Transform): ShapeGeometry[] {
    const scale = local.scale;
    switch (this._type) {
      case HullPrimitiveType.Box:
        return [boxGeometry(local, this._center, this._boxSize)];

      case HullPrimitiveType.Cone:
      case HullPrimitiveType.Cylinder: {
        const top = this._type === HullPrimitiveType.Cone ? this._radius2 : this._radius;
        const points = coneVertices(this._height, this._radius, top, this._slices, this._center, scale);
        return [{ type: PhysicsShapeType.Hull, position: local.position, rotation: local.rotation, points: packPoints(points) }];
      }

      case HullPrimitiveType.Points:
        if (this._points.length < 4)
          return [];

        return [{ type: PhysicsShapeType.Hull, position: local.position, rotation: local.rotation, points: packPoints(this._points.map((p) => p.mul(scale))) }];
    }

    return [];
  }
}

/** Ring vertices of a cone or cylinder along Z (engine `HullCollider.GetVertices`). */
function coneVertices(height: number, radius1: number, radius2: number, slices: number, center: Vector3, scale: Vector3): Vector3[] {
  const count = Math.min(Math.max(Math.trunc(slices), 4), 128);
  const points: Vector3[] = [];
  const half = height * 0.5;
  for (let i = 0; i < count; i++) {
    const alpha = (Math.PI * 2 * i) / count;
    const sin = Math.sin(alpha), cos = Math.cos(alpha);
    points.push(center.add(new Vector3(radius1 * cos, radius1 * sin, -half)).mul(scale));
    points.push(center.add(new Vector3(radius2 * cos, radius2 * sin, half)).mul(scale));
  }

  return points;
}

/** A finite plane, always static (engine `PlaneCollider`). */
@register("Sandbox.PlaneCollider", { title: "Collider - Plane", icon: "check_box_outline_blank", category: "Physics", aliases: ["ColliderPlaneComponent"] })
export class PlaneCollider extends Collider {
  /** Plane size. */
  private _scale = new Vector2(50, 50);

  /** Centre. */
  private _center = Vector3.zero;

  /** Facing. */
  private _normal = Vector3.up;

  /** Size corner to corner (engine `Scale`, titled Size). */
  @property({ title: "Size", group: "Plane" })
  get scale(): Vector2 {
    return this._scale;
  }

  set scale(value: Vector2) {
    this._scale = value;
    this.rebuild();
  }

  /** Centre relative to the GameObject (engine `Center`). */
  @property({ group: "Plane" })
  get center(): Vector3 {
    return this._center;
  }

  set center(value: Vector3) {
    this._center = value;
    this.rebuild();
  }

  /** Which way the plane faces (engine `Normal`). */
  @property({ title: "Normal", group: "Plane" })
  get normal(): Vector3 {
    return this._normal;
  }

  set normal(value: Vector3) {
    this._normal = value;
    this.rebuild();
  }

  /** Planes are concave, so always static. */
  override get isConcave(): boolean {
    return true;
  }

  /** A two-triangle quad (engine `GetPlaneTransform` and `GetVertices`). */
  protected buildGeometry(local: Transform): ShapeGeometry[] {
    const s = local.scale;
    const normal = this._normal.lengthSquared > 1e-12 ? this._normal.normal : Vector3.up;
    const center = local.rotation.rotate(this._center.mul(s)).add(local.position);
    const rotation = Rotation.lookAt(normal).mul(local.rotation);
    const size = new Vector2(this._scale.x * s.x, this._scale.y * s.y);
    return [planeGeometry(center, rotation, size)];
  }
}
