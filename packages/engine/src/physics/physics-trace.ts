import type { GameObject } from "../core/gameobject.ts";
import { BBox } from "../math/bbox.ts";
import { Ray } from "../math/ray.ts";
import { Rotation } from "../math/rotation.ts";
import { Transform } from "../math/transform.ts";
import { Vector3 } from "../math/vector3.ts";
import type { PhysicsBody } from "./physics-body.ts";
import type { PhysicsShape } from "./physics-shape.ts";
import type { PhysicsWorld } from "./physics-world.ts";
import type { CollisionRules, CollisionRulesResult } from "./collision-rules.ts";

/** What a trace sweeps (engine `PhysicsTrace.Request.ShapeType`). */
export enum TraceShapeType {
  /** A zero-width ray. */
  Ray,
  /** A sphere of {@link PhysicsTraceRequest.radius}. */
  Sphere,
  /** An axis-aligned box from mins to maxs, turned by {@link PhysicsTraceRequest.rotation}. */
  Box,
  /** A capsule between mins and maxs (the sphere centres). */
  Capsule,
  /** A cylinder (or cone) along Z. */
  Cylinder,
  /** A body's own shape. */
  Body,
}

/** Everything a trace needs (engine `PhysicsTrace.Request`). Treat as immutable: builders copy on write. */
export interface PhysicsTraceRequest {
  /** Start position. */
  start: Vector3;
  /** End position. */
  end: Vector3;
  /** Swept shape. */
  shape: TraceShapeType;
  /** Sphere, capsule and cylinder radius (cylinder bottom). */
  radius: number;
  /** Cone top radius; negative for a plain cylinder. */
  topRadius: number;
  /** Box mins, capsule centre A, cylinder bottom. */
  mins: Vector3;
  /** Box maxs, capsule centre B, cylinder top. */
  maxs: Vector3;
  /** Rotation of the swept shape. */
  rotation: Rotation;
  /** The body swept by {@link TraceShapeType.Body}, also ignored by the trace. */
  body: PhysicsBody | null;
  /** Hit only shapes with all of these tags. */
  tagRequire: string[];
  /** Hit only shapes with at least one of these tags. */
  tagAny: string[];
  /** Never hit shapes with any of these tags. */
  tagExclude: string[];
  /** 0 ignores triggers, 1 hits them too, 2 only hits triggers. */
  triggerFilter: number;
  /** Bit 0 skips static bodies, bit 1 dynamic, bit 2 keyframed. */
  objectSetMask: number;
  /** Objects whose own colliders are skipped. */
  ignoreObjects: GameObject[];
  /** Objects whose colliders and descendants' colliders are skipped. */
  ignoreHierarchies: GameObject[];
  /** Kept for parity with engine; hit positions are always computed. */
  useHitPosition: boolean;
}

/** A request with nothing set. */
export function emptyTraceRequest(): PhysicsTraceRequest {
  return {
    start: Vector3.zero,
    end: Vector3.zero,
    shape: TraceShapeType.Ray,
    radius: 0,
    topRadius: -1,
    mins: Vector3.zero,
    maxs: Vector3.zero,
    rotation: Rotation.identity,
    body: null,
    tagRequire: [],
    tagAny: [],
    tagExclude: [],
    triggerFilter: 0,
    objectSetMask: 0,
    ignoreObjects: [],
    ignoreHierarchies: [],
    useHitPosition: false,
  };
}

/** A capsule by its two sphere centres and radius (engine `Capsule`). */
export interface CapsuleLike {
  /** First sphere centre. */
  centerA: Vector3;
  /** Second sphere centre. */
  centerB: Vector3;
  /** Radius. */
  radius: number;
}

/**
 * The outcome of a physics trace (engine `PhysicsTraceResult`, engine/Sandbox.Engine/Systems/Physics/
 * PhysicsTraceResult.cs).
 */
export class PhysicsTraceResult {
  /** Whether the trace hit something. */
  hit = false;
  /** Whether the trace started inside a solid. */
  startedSolid = false;
  /** Where the trace started. */
  startPosition = Vector3.zero;
  /** Where the trace stopped: the hit (where the swept shape's origin was), or the requested end. */
  endPosition = Vector3.zero;
  /** The contact point on what was hit (the end position for a miss). */
  hitPosition = Vector3.zero;
  /** Surface normal at the hit, facing the trace. */
  normal = Vector3.zero;
  /** 0-1 along the trace where it hit. */
  fraction = 1;
  /** The body hit. */
  body: PhysicsBody | null = null;
  /** The shape hit. */
  shape: PhysicsShape | null = null;
  /** Surface of the hit shape (not modelled yet). */
  surface: unknown = null;
  /** Direction of the trace. */
  direction = Vector3.zero;
  /** Triangle index for mesh hits (not reported; -1). */
  triangle = -1;

  /** Bone of the hit shape (-1). */
  get bone(): number {
    return -1;
  }

  /** The hit shape's tags. */
  get tags(): string[] {
    return this.shape ? [...this.shape.tags] : [];
  }

  /** Whether the hit shape has `tag`. */
  hasTag(tag: string): boolean {
    return this.shape?.tags.has(tag) ?? false;
  }

  /** Distance from the start to the end position. */
  get distance(): number {
    return this.startPosition.distance(this.endPosition);
  }

  /** @internal A result for a request that hit nothing. */
  static miss(request: PhysicsTraceRequest): PhysicsTraceResult {
    const r = new PhysicsTraceResult();
    r.startPosition = request.start;
    r.endPosition = request.end;
    r.hitPosition = request.end;
    r.direction = request.end.sub(request.start).normal;
    return r;
  }

  /** @internal A hit. */
  static hit(request: PhysicsTraceRequest, fraction: number, end: Vector3, hitPosition: Vector3, normal: Vector3, body: PhysicsBody, shape: PhysicsShape | null, startedSolid: boolean): PhysicsTraceResult {
    const r = new PhysicsTraceResult();
    r.hit = true;
    r.startedSolid = startedSolid;
    r.startPosition = request.start;
    r.endPosition = end;
    r.hitPosition = hitPosition;
    r.normal = normal;
    r.fraction = fraction;
    r.body = body;
    r.shape = shape;
    r.direction = request.end.sub(request.start).normal;
    return r;
  }
}

/**
 * The fluent trace API shared by {@link PhysicsTraceBuilder} and the scene's `SceneTrace` (engine
 * `PhysicsTraceBuilder`, engine/Sandbox.Engine/Systems/Physics/PhysicsTraceBuilder.cs and PhysicsTraceBuilder.Tags.cs).
 * Like the C# structs, every call returns a new builder, so a partially built trace can be reused. Tag, trigger and
 * object-set filters become the backend's query filter, so filtering happens inside WASM.
 */
export abstract class TraceBuilderBase<Self extends TraceBuilderBase<Self>> {
  /** @internal The request this builder runs. */
  readonly request: PhysicsTraceRequest;

  /** Wrap a request. */
  constructor(request: PhysicsTraceRequest) {
    this.request = request;
  }

  /** A copy of this builder with `request`. */
  protected abstract create(request: PhysicsTraceRequest): Self;

  /** Rules {@link withCollisionRules} reads. */
  protected abstract get rules(): CollisionRules;

  /** Sweep a sphere (engine `Sphere`). */
  sphere(radius: number, from: Vector3 | Ray, to: Vector3 | number): Self {
    return this.ray(from, to).radius(radius);
  }

  /** Sweep a box of `extents` (full size) or `bbox` (engine `Box`). */
  box(extents: Vector3 | BBox, from: Vector3 | Ray, to: Vector3 | number): Self {
    return this.ray(from, to).size(extents);
  }

  /** Sweep a capsule; with no path, keep the current one (engine `Capsule`). */
  capsule(capsule: CapsuleLike, from?: Vector3 | Ray, to?: Vector3 | number): Self {
    const base = from !== undefined && to !== undefined ? this.fromPath(from, to) : this.self;
    return base.with({ shape: TraceShapeType.Capsule, mins: capsule.centerA, maxs: capsule.centerB, radius: capsule.radius });
  }

  /** Sweep an upright cylinder `height` tall (engine `Cylinder`). */
  cylinder(height: number, radius: number, from?: Vector3 | Ray, to?: Vector3 | number): Self {
    const base = from !== undefined && to !== undefined ? this.fromPath(from, to) : this.self;
    const half = height * 0.5;
    return base.with({ shape: TraceShapeType.Cylinder, mins: Vector3.down.mul(half), maxs: Vector3.up.mul(half), radius, topRadius: -1 });
  }

  /** Sweep an upright cone, `baseRadius` at the bottom and a point at the top (engine `Cone`). */
  cone(height: number, baseRadius: number, from?: Vector3 | Ray, to?: Vector3 | number): Self {
    const base = from !== undefined && to !== undefined ? this.fromPath(from, to) : this.self;
    const half = height * 0.5;
    return base.with({ shape: TraceShapeType.Cylinder, mins: Vector3.down.mul(half), maxs: Vector3.up.mul(half), radius: baseRadius, topRadius: 0 });
  }

  /** A ray from `from` to `to`, or along a {@link Ray} for `distance` (engine `Ray`). */
  ray(from: Vector3 | Ray, to: Vector3 | number): Self {
    return this.fromPath(from, to).with({ shape: TraceShapeType.Ray, radius: 0 });
  }

  /** Sweep `body`'s shape from its current transform, or from `from`, to `to` (engine `Body`). */
  body(body: PhysicsBody, from: Transform | Vector3, to?: Vector3): Self {
    if (from instanceof Vector3)
      return this.with({ shape: TraceShapeType.Body, body, start: body.position, end: from, rotation: body.rotation });

    return this.with({ shape: TraceShapeType.Body, body, start: from.position, end: to ?? from.position, rotation: from.rotation });
  }

  /** Sweep `body`'s shape from one transform to another, or from where it is to `from` (engine `Sweep`). */
  sweep(body: PhysicsBody, from: Transform, to?: Transform): Self {
    if (!to)
      return this.sweep(body, body.transform, from);

    return this.with({ shape: TraceShapeType.Body, body, start: from.position, end: to.position, rotation: from.rotation });
  }

  /** Keep the shape, change the path (engine `FromTo`). */
  fromTo(from: Vector3 | Transform, to: Vector3): Self {
    if (from instanceof Transform)
      return this.with({ start: from.position, end: to, rotation: from.rotation });

    return this.with({ start: from, end: to });
  }

  /** Rotate the swept shape (engine `Rotated`). */
  rotated(rotation: Rotation): Self {
    return this.with({ rotation });
  }

  /** Sweep a box: full size, a BBox, or mins and maxs (engine `Size`). */
  size(size: Vector3 | BBox, maxs?: Vector3): Self {
    if (size instanceof BBox)
      return this.size(size.mins, size.maxs);

    if (maxs)
      return this.with({ shape: TraceShapeType.Box, mins: size, maxs });

    return this.with({ shape: TraceShapeType.Box, mins: size.mul(-0.5), maxs: size.mul(0.5) });
  }

  /** Sweep a sphere; zero or less keeps the current shape, since a zero sphere hits nothing (engine `Radius`). */
  radius(radius: number): Self {
    if (radius <= 0)
      return this.self;

    return this.with({ shape: TraceShapeType.Sphere, radius });
  }

  /** Compute hit positions (always on here; engine `UseHitPosition`). */
  useHitPosition(enabled = true): Self {
    return this.with({ useHitPosition: enabled });
  }

  /** Hit triggers as well as solids (engine `HitTriggers`). */
  hitTriggers(): Self {
    return this.with({ triggerFilter: 1 });
  }

  /** Hit only triggers (engine `HitTriggersOnly`). */
  hitTriggersOnly(): Self {
    return this.with({ triggerFilter: 2 });
  }

  /** Skip static bodies (engine `IgnoreStatic`). */
  ignoreStatic(): Self {
    return this.with({ objectSetMask: this.request.objectSetMask | 1 });
  }

  /** Skip dynamic bodies (engine `IgnoreDynamic`). */
  ignoreDynamic(): Self {
    return this.with({ objectSetMask: this.request.objectSetMask | 2 });
  }

  /** Skip keyframed bodies (engine `IgnoreKeyframed`). */
  ignoreKeyframed(): Self {
    return this.with({ objectSetMask: this.request.objectSetMask | 4 });
  }

  /** Only hit shapes with `tag` (engine `WithTag`). */
  withTag(tag: string): Self {
    return this.withAllTags(tag);
  }

  /** Only hit shapes with every one of `tags` (engine `WithAllTags`). */
  withAllTags(...tags: Array<string | Iterable<string>>): Self {
    return this.with({ tagRequire: addTags(this.request.tagRequire, tags) });
  }

  /** Only hit shapes with at least one of `tags` (engine `WithAnyTags`). */
  withAnyTags(...tags: Array<string | Iterable<string>>): Self {
    return this.with({ tagAny: addTags(this.request.tagAny, tags) });
  }

  /** Never hit shapes with any of `tags` (engine `WithoutTags`). */
  withoutTags(...tags: Array<string | Iterable<string>>): Self {
    return this.with({ tagExclude: addTags(this.request.tagExclude, tags) });
  }

  /**
   * Hit what a shape tagged `tags` would collide with (or trigger, with `asTrigger`) under the collision rules
   * (engine `WithCollisionRules`).
   */
  withCollisionRules(tags: string | Iterable<string>, asTrigger = false): Self {
    const list = typeof tags === "string" ? [tags] : [...tags];
    const rules = this.rules;
    const maxHit: CollisionRulesResult = asTrigger ? 2 : 1;
    let any = this.request.tagAny;
    let exclude = this.request.tagExclude;
    for (const other of rules.tags) {
      const result = rules.getCollisionRuleForSets([other], list);
      if (result <= maxHit)
        any = addTags(any, [other]);
      else
        exclude = addTags(exclude, [other]);
    }

    return this.with({ tagAny: any, tagExclude: exclude, triggerFilter: asTrigger ? 1 : this.request.triggerFilter });
  }

  /** Skip `go`'s own colliders (engine `IgnoreGameObject`). */
  ignoreGameObject(go: GameObject): Self {
    return this.with({ ignoreObjects: [...this.request.ignoreObjects, go] });
  }

  /** Skip `go`'s colliders and its descendants' (engine `IgnoreGameObjectHierarchy`). */
  ignoreGameObjectHierarchy(go: GameObject): Self {
    return this.with({ ignoreHierarchies: [...this.request.ignoreHierarchies, go] });
  }

  /** A copy with some request fields replaced. */
  with(changes: Partial<PhysicsTraceRequest>): Self {
    return this.create({ ...this.request, ...changes });
  }

  /** This builder as its concrete type. */
  private get self(): Self {
    return this as unknown as Self;
  }

  /** A copy with a new path. */
  private fromPath(from: Vector3 | Ray, to: Vector3 | number): Self {
    if (from instanceof Ray)
      return this.with({ start: from.position, end: from.project(typeof to === "number" ? to : to.length) });

    return this.with({ start: from, end: to as Vector3 });
  }
}

/** A trace against one {@link PhysicsWorld} (engine `PhysicsWorld.Trace`). */
export class PhysicsTraceBuilder extends TraceBuilderBase<PhysicsTraceBuilder> {
  /** A trace against `world`. */
  constructor(readonly world: PhysicsWorld, request: PhysicsTraceRequest = emptyTraceRequest()) {
    super(request);
  }

  /** The world's collision rules. */
  protected get rules(): CollisionRules {
    return this.world.collisionRules;
  }

  /** Run and return the closest hit, or a miss (engine `Run`). */
  run(): PhysicsTraceResult {
    return this.world._runTrace(this.request, false)[0];
  }

  /** Run and return every hit, nearest first (engine `RunAll`). */
  runAll(): PhysicsTraceResult[] {
    return this.world._runTrace(this.request, true);
  }

  /** A copy with `request`. */
  protected create(request: PhysicsTraceRequest): PhysicsTraceBuilder {
    return new PhysicsTraceBuilder(this.world, request);
  }
}

/** A copy of `existing` plus `tags` (lower-cased, de-duplicated, sorted so equal filters compare equal). */
function addTags(existing: readonly string[], tags: ReadonlyArray<string | Iterable<string>>): string[] {
  const set = new Set(existing);
  for (const entry of tags) {
    if (typeof entry === "string")
      set.add(entry.toLowerCase());
    else
      for (const tag of entry)
        set.add(tag.toLowerCase());
  }

  return [...set].sort();
}
