import { TagSet } from "../core/tags.ts";
import { BBox } from "../math/bbox.ts";
import { Rotation } from "../math/rotation.ts";
import { Transform } from "../math/transform.ts";
import { Vector3 } from "../math/vector3.ts";
import type { PhysicsBody } from "./physics-body.ts";
import type { Collider } from "../components/physics/collider.ts";

/** The geometry kinds a {@link PhysicsShape} can have (engine `PhysicsShapeType`). */
export enum PhysicsShapeType {
  /** A sphere around {@link ShapeGeometry.position}. */
  Sphere,
  /** A capsule along the local Z axis. */
  Capsule,
  /** An oriented box. */
  Box,
  /** A convex hull of points. */
  Hull,
  /** A triangle mesh. Static bodies only. */
  Mesh,
}

/**
 * Where a shape sits on its body and what it is, in the body's space (inches). Also the geometry half of a backend
 * {@link ShapeDef}: backends convert it to their own shapes.
 */
export interface ShapeGeometry {
  /** What kind of shape. */
  type: PhysicsShapeType;
  /** Offset from the body origin. */
  position: Vector3;
  /** Rotation relative to the body. */
  rotation: Rotation;
  /** Sphere and capsule radius. */
  radius?: number;
  /** Capsule: half the distance between the two sphere centres, along local Z. */
  halfHeight?: number;
  /** Box half size. */
  halfExtents?: Vector3;
  /** Hull points or mesh vertices as packed xyz, unscaled. */
  points?: ArrayLike<number>;
  /** Mesh triangle indices. */
  indices?: ArrayLike<number>;
  /** Non-uniform scale for hulls and meshes, applied to {@link points}. */
  scale?: Vector3;
  /**
   * Hull and mesh shapes with the same key may share one unscaled backend shape (a model's hull used by many
   * colliders: a cached b3HullData); leave unset for one-off geometry.
   */
  cacheKey?: string;
}

/** Monotonic id source; shape ids key contact pairs, so they are never reused within a process. */
let nextShapeId = 1;

/**
 * One collision shape on a {@link PhysicsBody} (engine `PhysicsShape`, engine/Sandbox.Engine/Systems/Physics/
 * PhysicsShape.cs). Colliders create these; the world hands them to the physics backend (as a b3Shape) on its next flush, and again whenever a setting changes.
 */
export class PhysicsShape {
  /** Process-unique id, used to key contacts and trace hits. */
  readonly id = nextShapeId++;

  /** The body this shape is part of. */
  readonly body: PhysicsBody;

  /** The collider that created this shape, if any. */
  collider: Collider | null = null;

  /** The tags collision rules and trace filters see (the collider's GameObject tags and its ancestors'). */
  readonly tags = new TagSet();

  /** Geometry in the body's space. */
  geometry: ShapeGeometry;

  /** @internal The backend has this shape. */
  _created = false;

  /** @internal Settings changed since the backend last saw them. */
  _dirty = false;

  /** Trigger shape. */
  private _isTrigger = false;

  /** Friction override, or negative. */
  private _friction = -1;

  /** Restitution override, or negative. */
  private _elasticity = -1;

  /** Rolling resistance override, or negative. */
  private _rollingResistance = -1;

  /** Conveyor velocity. */
  private _surfaceVelocity = Vector3.zero;

  /** Invisible to traces. */
  private _ignoreTraces = false;

  /** Adds no mass. */
  private _hasNoMass = false;

  /** Collision start/stop events. */
  private _enableTouch = true;

  /** Collision update events. */
  private _enableTouchPersists = false;

  /** Removed from its body. */
  private _removed = false;

  /** @internal Use {@link PhysicsBody.addShape} and friends. */
  constructor(body: PhysicsBody, geometry: ShapeGeometry) {
    this.body = body;
    this.geometry = geometry;
  }

  /** False once removed from its body (engine `IsValid`). */
  get isValid(): boolean {
    return !this._removed && this.body.isValid;
  }

  /** Only overlap events, no contact response. */
  get isTrigger(): boolean {
    return this._isTrigger;
  }

  set isTrigger(value: boolean) {
    if (this._isTrigger === value)
      return;

    this._isTrigger = value;
    this.body._shapeChanged(this);
  }

  /** Friction override, or a negative value for the surface default. */
  get friction(): number {
    return this._friction;
  }

  set friction(value: number) {
    if (this._friction === value)
      return;

    this._friction = value;
    this.body._shapeChanged(this);
  }

  /** Restitution override, or a negative value for the surface default. */
  get elasticity(): number {
    return this._elasticity;
  }

  set elasticity(value: number) {
    if (this._elasticity === value)
      return;

    this._elasticity = value;
    this.body._shapeChanged(this);
  }

  /** Rolling resistance override, or negative for the default. Stored for parity; not simulated yet. */
  get rollingResistance(): number {
    return this._rollingResistance;
  }

  set rollingResistance(value: number) {
    this._rollingResistance = value;
  }

  /** Conveyor velocity of the surface, in the shape's local space (inches per second). */
  get surfaceVelocity(): Vector3 {
    return this._surfaceVelocity;
  }

  set surfaceVelocity(value: Vector3) {
    this._surfaceVelocity = value;
  }

  /** Traces never see this shape (engine `ColliderFlags.IgnoreTraces`). */
  get ignoreTraces(): boolean {
    return this._ignoreTraces;
  }

  set ignoreTraces(value: boolean) {
    if (this._ignoreTraces === value)
      return;

    this._ignoreTraces = value;
    this.body._shapeChanged(this);
  }

  /** The shape adds no mass to its body (engine `ColliderFlags.IgnoreMass`). */
  get hasNoMass(): boolean {
    return this._hasNoMass;
  }

  set hasNoMass(value: boolean) {
    if (this._hasNoMass === value)
      return;

    this._hasNoMass = value;
    this.body._shapeChanged(this);
  }

  /** Send collision start and stop events for this shape. */
  get enableTouch(): boolean {
    return this._enableTouch;
  }

  set enableTouch(value: boolean) {
    if (this._enableTouch === value)
      return;

    this._enableTouch = value;
    this.body._shapeChanged(this);
  }

  /** Send collision update events while the contact persists. Stored for parity; update events are not sent yet. */
  get enableTouchPersists(): boolean {
    return this._enableTouchPersists;
  }

  set enableTouchPersists(value: boolean) {
    this._enableTouchPersists = value;
  }

  /** A triangle mesh. */
  get isMeshShape(): boolean {
    return this.geometry.type === PhysicsShapeType.Mesh;
  }

  /** A convex hull (boxes are hulls in the engine). */
  get isHullShape(): boolean {
    return this.geometry.type === PhysicsShapeType.Hull || this.geometry.type === PhysicsShapeType.Box;
  }

  /** A sphere. */
  get isSphereShape(): boolean {
    return this.geometry.type === PhysicsShapeType.Sphere;
  }

  /** A capsule. */
  get isCapsuleShape(): boolean {
    return this.geometry.type === PhysicsShapeType.Capsule;
  }

  /** Bounds in the body's space. */
  get localBounds(): BBox {
    return geometryBounds(this.geometry);
  }

  /** World-space bounds from the body's current transform. */
  buildBounds(): BBox {
    return this.localBounds.transform(this.body.transform);
  }

  /** Whether the shape has a tag (engine `PhysicsShape.HasTag`). */
  hasTag(tag: string): boolean {
    return this.tags.has(tag);
  }

  /** Add a tag; collision rules and trace filters pick it up on the next flush. */
  addTag(tag: string): boolean {
    if (this.tags.has(tag))
      return false;

    this.tags.add(tag);
    this.body._shapeChanged(this);
    return true;
  }

  /** Remove a tag. */
  removeTag(tag: string): boolean {
    if (!this.tags.has(tag))
      return false;

    this.tags.remove(tag);
    this.body._shapeChanged(this);
    return true;
  }

  /** Remove every tag. */
  clearTags(): boolean {
    if (this.tags.size === 0)
      return false;

    this.tags.removeAll();
    this.body._shapeChanged(this);
    return true;
  }

  /** Replace the tags with `tags` without rebuilding when nothing changed (engine `Tags.SetFrom`). */
  setTagsFrom(tags: Iterable<string>): void {
    const next = [...tags];
    if (next.length === this.tags.size && next.every((t) => this.tags.has(t)))
      return;

    this.tags.removeAll();
    this.tags.add(...next);
    this.body._shapeChanged(this);
  }

  /** Replace this shape's box (engine `UpdateBoxShape`). `center` and `rotation` are in the body's space. */
  updateBoxShape(center: Vector3, rotation: Rotation, halfExtents: Vector3): void {
    this.setGeometry({ type: PhysicsShapeType.Box, position: center, rotation, halfExtents });
  }

  /** Replace this shape's sphere (engine `UpdateSphereShape`). */
  updateSphereShape(center: Vector3, radius: number): void {
    this.setGeometry({ type: PhysicsShapeType.Sphere, position: center, rotation: Rotation.identity, radius });
  }

  /** Replace this shape's capsule (engine `UpdateCapsuleShape`). */
  updateCapsuleShape(a: Vector3, b: Vector3, radius: number): void {
    this.setGeometry(capsuleGeometry(a, b, radius));
  }

  /** Replace this shape's hull (engine `UpdateHull`). */
  updateHull(position: Vector3, rotation: Rotation, points: readonly Vector3[]): void {
    this.setGeometry({ type: PhysicsShapeType.Hull, position, rotation, points: packPoints(points) });
  }

  /** Replace the geometry and rebuild the body on the next flush. */
  setGeometry(geometry: ShapeGeometry): void {
    this.geometry = geometry;
    this.body._shapeChanged(this);
  }

  /** Remove this shape from its body (engine `PhysicsShape.Remove`). */
  remove(): void {
    if (this._removed)
      return;

    this.body._removeShape(this);
  }

  /** @internal Mark removed. Called by the body. */
  _detach(): void {
    this._removed = true;
  }
}

/** Packed xyz from points. */
export function packPoints(points: readonly Vector3[]): Float32Array {
  const out = new Float32Array(points.length * 3);
  for (let i = 0; i < points.length; i++) {
    out[i * 3] = points[i].x;
    out[i * 3 + 1] = points[i].y;
    out[i * 3 + 2] = points[i].z;
  }

  return out;
}

/** Capsule geometry between two sphere centres: centred on their midpoint, its local Z running from `a` to `b`. */
export function capsuleGeometry(a: Vector3, b: Vector3, radius: number): ShapeGeometry {
  const axis = b.sub(a);
  const length = axis.length;
  const position = a.add(b).mul(0.5);
  if (length < 1e-4)
    return { type: PhysicsShapeType.Sphere, position, rotation: Rotation.identity, radius };

  return { type: PhysicsShapeType.Capsule, position, rotation: rotationFromZ(axis.div(length)), radius, halfHeight: length / 2 };
}

/** The shortest rotation taking +Z onto `direction` (unit length). */
export function rotationFromZ(direction: Vector3): Rotation {
  const d = direction.z;
  if (d > 0.999999)
    return Rotation.identity;

  if (d < -0.999999)
    return new Rotation(1, 0, 0, 0);

  // Axis = Z x direction, half-angle quaternion.
  const ax = -direction.y;
  const ay = direction.x;
  const w = 1 + d;
  const length = Math.hypot(ax, ay, w);
  return new Rotation(ax / length, ay / length, 0, w / length);
}

/** Bounds of a geometry in the body's space. */
export function geometryBounds(g: ShapeGeometry): BBox {
  let local: BBox;
  switch (g.type) {
    case PhysicsShapeType.Sphere:
      return BBox.fromPositionAndSize(g.position, (g.radius ?? 0) * 2);

    case PhysicsShapeType.Capsule: {
      const r = g.radius ?? 0;
      const h = g.halfHeight ?? 0;
      local = new BBox(new Vector3(-r, -r, -h - r), new Vector3(r, r, h + r));
      break;
    }

    case PhysicsShapeType.Box: {
      const e = g.halfExtents ?? Vector3.zero;
      local = new BBox(e.neg(), e);
      break;
    }

    default: {
      const p = g.points;
      const s = g.scale ?? Vector3.one;
      if (!p || p.length < 3)
        return BBox.fromPositionAndSize(g.position, 0);

      let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (let i = 0; i + 2 < p.length; i += 3) {
        const x = p[i] * s.x, y = p[i + 1] * s.y, z = p[i + 2] * s.z;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (z < minZ) minZ = z;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        if (z > maxZ) maxZ = z;
      }

      local = new BBox(new Vector3(minX, minY, minZ), new Vector3(maxX, maxY, maxZ));
    }
  }

  return local.transform(new Transform(g.position, g.rotation));
}
