import type { GameObject } from "../../core/gameobject.ts";
import { Scene } from "../../core/scene.ts";
import { ModelRenderer, modelRenderers } from "../../components/rendering.ts";
import type { SceneObject } from "../../components/render-attributes.ts";
import { Model } from "../../resources/assets.ts";
import { Ray } from "../../math/ray.ts";
import { Transform } from "../../math/transform.ts";
import { Vector2 } from "../../math/vector2.ts";
import { Vector3 } from "../../math/vector3.ts";
import { MeshCullMode, MeshHit, type MeshBvh } from "./mesh-bvh.ts";
import { MeshTraceCache } from "./mesh-trace-cache.ts";

/**
 * Ray and sphere traces against render meshes: engine `MeshTraceRequest` (engine/Sandbox.Engine/Utility/RayTrace/
 * MeshTraceRequest.cs), reached through `scene.sceneWorld.trace` (engine `SceneWorld.Trace`, every model renderer in
 * the scene) and `model.trace` (engine `Model.Trace`, one model in model space). `SceneTrace.useRenderMeshes()` runs
 * the same query next to the physics trace.
 *
 * Triangles come from {@link MeshTraceCache}: loaded the first time a model is traced and kept in a BVH. In the
 * browser that load is asynchronous, so a model is missed by traces until its BVH lands (a few frames); engine loads
 * synchronously. Like the native trace, `runAll` returns every triangle the trace crosses (a ray through a closed
 * mesh hits it going in and coming out), nearest first.
 */

declare module "../../core/scene.ts" {
  interface Scene {
    /** The scene's render world (engine `Scene.SceneWorld`): `scene.sceneWorld.trace.ray(a, b).runAll()`. */
    readonly sceneWorld: SceneWorld;
  }
}

declare module "../../resources/assets.ts" {
  interface Model {
    /** A trace against this model's triangles in model space (engine `Model.Trace`). */
    readonly trace: MeshTraceRequest;
  }
}

/** Everything one mesh trace needs (engine `MeshTraceInput`). Treat as immutable: builders copy on write. */
export interface MeshTraceInput {
  /** Start position. */
  start: Vector3;
  /** End position. */
  end: Vector3;
  /** Swept sphere radius; 0 for a ray. engine mesh traces are rays only, this is an engine extension. */
  radius: number;
  /** Hit only scene objects with all of these tags (lowercase). */
  tagRequire: string[];
  /** Hit only scene objects with at least one of these tags (lowercase). */
  tagAny: string[];
  /** Never hit scene objects with any of these tags (lowercase). */
  tagExclude: string[];
  /** Which faces to hit. */
  cullMode: MeshCullMode;
  /** Renderers to skip (the engine's managed filter callback), or null. */
  filter: ((renderer: ModelRenderer) => boolean) | null;
}

/** A request with nothing set: a zero-length ray hitting both faces, as the engine's default `MeshTraceInput`. */
function emptyInput(): MeshTraceInput {
  return { start: Vector3.zero, end: Vector3.zero, radius: 0, tagRequire: [], tagAny: [], tagExclude: [], cullMode: MeshCullMode.None, filter: null };
}

/** The outcome of a mesh trace (engine `MeshTraceRequest.Result`). */
export class MeshTraceResult {
  /** Whether the trace hit a triangle. */
  hit = false;
  /** Distance from the start to the hit (the whole length on a miss). */
  distance = 0;
  /** Where the trace started. */
  startPosition = Vector3.zero;
  /** Where the trace stopped: the hit for a ray, the sphere's centre at contact for a sphere, the end on a miss. */
  endPosition = Vector3.zero;
  /** The contact point on the mesh. */
  hitPosition = Vector3.zero;
  /** 0-1 along the trace where it hit (1 on a miss). */
  fraction = 1;
  /** World-space surface normal: the triangle's front-face normal for a ray, the contact normal for a sphere. */
  normal = Vector3.zero;
  /** Index of the triangle hit in the model's mesh, -1 on a miss (engine `HitTriangle`). */
  hitTriangle = -1;
  /** Barycentric position on the triangle hit: x toward vertex 1, y toward vertex 2 (engine `HitTriangleUv`). */
  hitTriangleUv = Vector2.zero;
  /** World transform of the object hit (engine `Transform`). */
  transform = Transform.identity;
  /** The scene object hit (engine `SceneObject`); null for a model-space trace or a miss. */
  sceneObject: SceneObject | null = null;
  /** The renderer hit (engine `SceneObject.Component`). */
  component: ModelRenderer | null = null;
  /** The renderer's GameObject (engine `SceneObject.GameObject`). */
  gameObject: GameObject | null = null;
  /** Whether the triangle hit faces the trace. */
  frontFace = true;
  /** Whether a sphere trace started touching the mesh. */
  startedSolid = false;

  /** Barycentric weights at the hit as the engine builds `VertexInfluence`: (u, v, 1 - u - v). */
  get vertexInfluence(): Vector3 {
    const uv = this.hitTriangleUv;
    return new Vector3(uv.x, uv.y, 1 - uv.x - uv.y);
  }

  /** The trace's direction. */
  get direction(): Vector3 {
    return this.endPosition.sub(this.startPosition).normal;
  }
}

/** Scratch for one model's query, reused across every trace. */
const scratch = new MeshHit();

/** The best hit so far in a closest-hit trace, reused. */
const bestScratch = new MeshHit();

/** Model-space ray of the current candidate, reused (origin, direction). */
const local = { ox: 0, oy: 0, oz: 0, dx: 0, dy: 0, dz: 0, radius: 0 };

/**
 * A trace against render meshes (engine `MeshTraceRequest`). Every call returns a new request, like the C# struct:
 * `scene.sceneWorld.trace.ray(a, b).withoutTags("ship").runAll()`.
 */
export class MeshTraceRequest {
  /** @internal What is traced: a scene's model renderers, one model in model space, or nothing. */
  readonly target: Scene | Model | null;

  /** @internal The request this builder runs. */
  readonly input: MeshTraceInput;

  /** A request against `target`. */
  constructor(target: Scene | Model | null, input: MeshTraceInput = emptyInput()) {
    this.target = target;
    this.input = input;
  }

  /** A ray from `from` to `to`, or along a {@link Ray} for `distance` (engine `Ray`). */
  ray(from: Vector3 | Ray, to: Vector3 | number): MeshTraceRequest {
    if (from instanceof Ray)
      return this.with({ start: from.position, end: from.project(typeof to === "number" ? to : to.length), radius: 0 });

    return this.with({ start: from, end: to as Vector3, radius: 0 });
  }

  /** Sweep a sphere of `radius` from `from` to `to` (an engine extension; engine mesh traces are rays). */
  sphere(radius: number, from: Vector3 | Ray, to: Vector3 | number): MeshTraceRequest {
    return this.ray(from, to).radius(radius);
  }

  /** Sweep a sphere of `radius` along the current path; zero or less traces a ray. */
  radius(radius: number): MeshTraceRequest {
    return this.with({ radius: Math.max(0, radius) });
  }

  /** Only hit scene objects with `tag`; repeated calls require every tag (engine `WithTag`). */
  withTag(tag: string): MeshTraceRequest {
    return this.with({ tagRequire: addTags(this.input.tagRequire, [tag]) });
  }

  /** Only hit scene objects with all of `tags` (engine `WithAllTags`). */
  withAllTags(...tags: string[]): MeshTraceRequest {
    return this.with({ tagRequire: addTags(this.input.tagRequire, tags) });
  }

  /** Only hit scene objects with any of `tags` (engine `WithAnyTags`). */
  withAnyTags(...tags: string[]): MeshTraceRequest {
    return this.with({ tagAny: addTags(this.input.tagAny, tags) });
  }

  /** Never hit scene objects with any of `tags` (engine `WithoutTags`). */
  withoutTags(...tags: string[]): MeshTraceRequest {
    return this.with({ tagExclude: addTags(this.input.tagExclude, tags) });
  }

  /** Which faces to hit (the engine's internal cull mode; `SceneTrace.useRenderMeshes(front, back)` sets it). */
  withCullMode(cullMode: MeshCullMode): MeshTraceRequest {
    return this.with({ cullMode });
  }

  /** Skip renderers `filter` rejects (the engine's internal filter callback, used for SceneTrace's ignore lists). */
  withFilter(filter: ((renderer: ModelRenderer) => boolean) | null): MeshTraceRequest {
    return this.with({ filter });
  }

  /** A copy with some input fields replaced. */
  with(changes: Partial<MeshTraceInput>): MeshTraceRequest {
    return new MeshTraceRequest(this.target, { ...this.input, ...changes });
  }

  /** Run and return the closest hit, or a miss (engine `Run`). */
  run(): MeshTraceResult {
    const target = this.target;
    if (target instanceof Model)
      return this.runModel(target) ?? this.miss();

    if (target instanceof Scene)
      return this.runWorld(target, null) ?? this.miss();

    return this.miss();
  }

  /** Run and return every triangle crossed, nearest first (engine `RunAll`). */
  runAll(): MeshTraceResult[] {
    const target = this.target;
    const results: MeshTraceResult[] = [];
    if (target instanceof Model) {
      const bvh = MeshTraceCache.get(target);
      if (bvh) {
        const { start, end, radius, cullMode } = this.input;
        cast(bvh, start.x, start.y, start.z, end.x - start.x, end.y - start.y, end.z - start.z, radius, 1, cullMode, scratch, (hit) => results.push(this.result(hit, Transform.identity)));
      }
    } else if (target instanceof Scene) {
      this.runWorld(target, results);
    }

    results.sort((a, b) => a.fraction - b.fraction);
    return results;
  }

  /** The result of a trace that hit nothing. */
  private miss(): MeshTraceResult {
    const { start, end } = this.input;
    const result = new MeshTraceResult();
    result.startPosition = start;
    result.endPosition = end;
    result.hitPosition = end;
    result.distance = start.distance(end);
    return result;
  }

  /** Trace `model` in its own space. */
  private runModel(model: Model): MeshTraceResult | null {
    const bvh = MeshTraceCache.get(model);
    if (!bvh)
      return null;

    const { start, end, radius, cullMode } = this.input;
    if (!cast(bvh, start.x, start.y, start.z, end.x - start.x, end.y - start.y, end.z - start.z, radius, 1, cullMode, scratch))
      return null;

    return this.result(scratch, Transform.identity);
  }

  /**
   * Trace every enabled model renderer in `scene`. With `all`, push every triangle crossed into it and return null;
   * otherwise return the closest hit overall.
   */
  private runWorld(scene: Scene, all: MeshTraceResult[] | null): MeshTraceResult | null {
    const renderers = modelRenderers.get(scene);
    if (!renderers || renderers.size === 0)
      return null;

    const { start, end, radius, cullMode, filter } = this.input;
    const ox = start.x, oy = start.y, oz = start.z;
    const dx = end.x - ox, dy = end.y - oy, dz = end.z - oz;
    const lengthSq = dx * dx + dy * dy + dz * dz;
    let best = 1;
    let bestRenderer: ModelRenderer | null = null;
    let bestTransform: Transform | null = null;

    for (const renderer of renderers) {
      const sceneObject = renderer.sceneObject;
      const model = renderer.model;
      if (!model || !sceneObject.renderingEnabled || !model.isLoaded)
        continue;

      if (!this.passesTags(renderer))
        continue;

      if (filter && !filter(renderer))
        continue;

      const transform = renderer.worldTransform;
      if (!segmentNearBounds(model, transform, ox, oy, oz, dx, dy, dz, lengthSq, radius, all ? 1 : best))
        continue;

      const bvh = MeshTraceCache.get(model);
      if (!bvh)
        continue;

      toModelSpace(transform, ox, oy, oz, dx, dy, dz, radius);
      if (all) {
        cast(bvh, local.ox, local.oy, local.oz, local.dx, local.dy, local.dz, local.radius, 1, cullMode, scratch, (hit) => all.push(this.worldResult(hit, renderer, transform)));
        continue;
      }

      if (!cast(bvh, local.ox, local.oy, local.oz, local.dx, local.dy, local.dz, local.radius, best, cullMode, scratch))
        continue;

      best = scratch.t;
      copyHit(scratch, bestScratch);
      bestRenderer = renderer;
      bestTransform = transform;
    }

    return bestRenderer ? this.worldResult(bestScratch, bestRenderer, bestTransform!) : null;
  }

  /** Whether `renderer`'s scene object passes the tag filters (its GameObject's tags with its ancestors', plus its own). */
  private passesTags(renderer: ModelRenderer): boolean {
    const { tagRequire, tagAny, tagExclude } = this.input;
    if (tagRequire.length === 0 && tagAny.length === 0 && tagExclude.length === 0)
      return true;

    for (const tag of tagExclude)
      if (hasTag(renderer, tag))
        return false;

    for (const tag of tagRequire)
      if (!hasTag(renderer, tag))
        return false;

    if (tagAny.length === 0)
      return true;

    for (const tag of tagAny)
      if (hasTag(renderer, tag))
        return true;

    return false;
  }

  /** A world-space result from a model-space hit on `renderer`. */
  private worldResult(hit: MeshHit, renderer: ModelRenderer, transform: Transform): MeshTraceResult {
    const result = this.result(hit, transform);
    result.sceneObject = renderer.sceneObject;
    result.component = renderer;
    result.gameObject = renderer.gameObject;
    return result;
  }

  /** A result from `hit` (model space) under `transform`. */
  private result(hit: MeshHit, transform: Transform): MeshTraceResult {
    const { start, end, radius } = this.input;
    const result = new MeshTraceResult();
    const t = hit.t;
    result.hit = true;
    result.fraction = t;
    result.distance = start.distance(end) * t;
    result.startPosition = start;
    result.hitPosition = pointToWorld(transform, hit.px, hit.py, hit.pz);
    result.endPosition = radius > 0 ? new Vector3(start.x + (end.x - start.x) * t, start.y + (end.y - start.y) * t, start.z + (end.z - start.z) * t) : result.hitPosition;
    result.normal = normalToWorld(transform, hit.nx, hit.ny, hit.nz);
    result.hitTriangle = hit.triangle;
    result.hitTriangleUv = new Vector2(hit.u, hit.v);
    result.transform = transform;
    result.frontFace = hit.frontFace;
    result.startedSolid = hit.startedSolid;
    return result;
  }
}

/** Ray or sphere cast `bvh`; with `each`, report every triangle crossed. */
function cast(bvh: MeshBvh, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, radius: number, tMax: number, cull: MeshCullMode, out: MeshHit, each: ((hit: MeshHit) => void) | null = null): boolean {
  return radius > 0 ? bvh.sphereCast(ox, oy, oz, dx, dy, dz, radius, tMax, cull, out, each) : bvh.raycast(ox, oy, oz, dx, dy, dz, tMax, cull, out, each);
}

/** Copy every field of `from` into `to`. */
function copyHit(from: MeshHit, to: MeshHit): void {
  to.t = from.t;
  to.triangle = from.triangle;
  to.nx = from.nx; to.ny = from.ny; to.nz = from.nz;
  to.px = from.px; to.py = from.py; to.pz = from.pz;
  to.u = from.u; to.v = from.v;
  to.frontFace = from.frontFace;
  to.startedSolid = from.startedSolid;
}

/** Whether `renderer`'s scene object carries `tag` (lowercase): on itself, its GameObject or an ancestor below the scene. */
function hasTag(renderer: ModelRenderer, tag: string): boolean {
  for (const own of renderer.sceneObject.tags)
    if (own.toLowerCase() === tag)
      return true;

  for (let go: GameObject | null = renderer.gameObject; go && !(go instanceof Scene); go = go.parent)
    if (go.tags.has(tag))
      return true;

  return false;
}

/**
 * Broadphase: whether the segment `o + t d` (t in 0..`tMax`) passes within the model's bounding sphere under
 * `transform`, grown by `radius`. Scalar maths, no allocation.
 */
function segmentNearBounds(model: Model, transform: Transform, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, lengthSq: number, radius: number, tMax: number): boolean {
  const bounds = model.bounds;
  const s = transform.scale;
  const hx = (bounds.maxs.x - bounds.mins.x) * 0.5 * s.x, hy = (bounds.maxs.y - bounds.mins.y) * 0.5 * s.y, hz = (bounds.maxs.z - bounds.mins.z) * 0.5 * s.z;
  const reach = Math.sqrt(hx * hx + hy * hy + hz * hz) + radius;
  const cx = (bounds.mins.x + bounds.maxs.x) * 0.5 * s.x, cy = (bounds.mins.y + bounds.maxs.y) * 0.5 * s.y, cz = (bounds.mins.z + bounds.maxs.z) * 0.5 * s.z;
  const r = transform.rotation;
  // Rotate the scaled centre by the quaternion: v + 2w(q x v) + 2 q x (q x v).
  const tx = 2 * (r.y * cz - r.z * cy), ty = 2 * (r.z * cx - r.x * cz), tz = 2 * (r.x * cy - r.y * cx);
  const p = transform.position;
  const wx = p.x + cx + r.w * tx + (r.y * tz - r.z * ty);
  const wy = p.y + cy + r.w * ty + (r.z * tx - r.x * tz);
  const wz = p.z + cz + r.w * tz + (r.x * ty - r.y * tx);
  let t = lengthSq > 0 ? ((wx - ox) * dx + (wy - oy) * dy + (wz - oz) * dz) / lengthSq : 0;
  t = t < 0 ? 0 : t > tMax ? tMax : t;
  const ex = ox + dx * t - wx, ey = oy + dy * t - wy, ez = oz + dz * t - wz;
  return ex * ex + ey * ey + ez * ez <= reach * reach;
}

/**
 * Write the world segment `o + t d` and sweep `radius` into {@link local} in `transform`'s model space. The segment's
 * parameter is unchanged by the affine map, so model-space t is world t. A non-uniform scale makes the swept sphere an
 * ellipsoid; it is traced as a sphere of the radius over the smallest scale (slightly early, never missed).
 */
function toModelSpace(transform: Transform, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, radius: number): void {
  const r = transform.rotation, p = transform.position, s = transform.scale;
  // Inverse rotation: conjugate quaternion.
  const qx = -r.x, qy = -r.y, qz = -r.z, qw = r.w;
  let vx = ox - p.x, vy = oy - p.y, vz = oz - p.z;
  let tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
  local.ox = (vx + qw * tx + (qy * tz - qz * ty)) / s.x;
  local.oy = (vy + qw * ty + (qz * tx - qx * tz)) / s.y;
  local.oz = (vz + qw * tz + (qx * ty - qy * tx)) / s.z;
  vx = dx; vy = dy; vz = dz;
  tx = 2 * (qy * vz - qz * vy); ty = 2 * (qz * vx - qx * vz); tz = 2 * (qx * vy - qy * vx);
  local.dx = (vx + qw * tx + (qy * tz - qz * ty)) / s.x;
  local.dy = (vy + qw * ty + (qz * tx - qx * tz)) / s.y;
  local.dz = (vz + qw * tz + (qx * ty - qy * tx)) / s.z;
  local.radius = radius > 0 ? radius / Math.max(1e-12, Math.min(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z))) : 0;
}

/** Model-space point to world under `transform`. */
function pointToWorld(transform: Transform, x: number, y: number, z: number): Vector3 {
  const s = transform.scale;
  const [wx, wy, wz] = rotate(transform, x * s.x, y * s.y, z * s.z);
  const p = transform.position;
  return new Vector3(p.x + wx, p.y + wy, p.z + wz);
}

/** Model-space normal to a world unit normal under `transform` (inverse-transpose of the scale, then the rotation). */
function normalToWorld(transform: Transform, x: number, y: number, z: number): Vector3 {
  const s = transform.scale;
  const [wx, wy, wz] = rotate(transform, x / s.x, y / s.y, z / s.z);
  const length = Math.sqrt(wx * wx + wy * wy + wz * wz) || 1;
  return new Vector3(wx / length, wy / length, wz / length);
}

/** Rotate (x, y, z) by `transform`'s rotation. */
function rotate(transform: Transform, x: number, y: number, z: number): [number, number, number] {
  const r = transform.rotation;
  const tx = 2 * (r.y * z - r.z * y), ty = 2 * (r.z * x - r.x * z), tz = 2 * (r.x * y - r.y * x);
  return [x + r.w * tx + (r.y * tz - r.z * ty), y + r.w * ty + (r.z * tx - r.x * tz), z + r.w * tz + (r.x * ty - r.y * tx)];
}

/** A copy of `existing` plus `tags`, lower-cased and de-duplicated. */
function addTags(existing: readonly string[], tags: readonly string[]): string[] {
  const set = new Set(existing);
  for (const tag of tags)
    set.add(tag.toLowerCase());

  return [...set];
}

/**
 * A scene's render world (engine `SceneWorld`), here only the entry point for render-mesh traces. Every enabled
 * {@link ModelRenderer} in the scene is in it.
 */
export class SceneWorld {
  /** The scene it belongs to. */
  readonly scene: Scene;

  /** The render world of `scene`. */
  constructor(scene: Scene) {
    this.scene = scene;
  }

  /** A trace against every model renderer in this world (engine `SceneWorld.Trace`). */
  get trace(): MeshTraceRequest {
    return new MeshTraceRequest(this.scene);
  }

  /** Whether the scene still exists (engine `IsValid`). */
  get isValid(): boolean {
    return this.scene.isValid;
  }
}

/** Each scene's world, created on first use. */
const worlds = new WeakMap<Scene, SceneWorld>();

Object.defineProperty(Scene.prototype, "sceneWorld", {
  configurable: true,
  get(this: Scene): SceneWorld {
    let world = worlds.get(this);
    if (!world) {
      world = new SceneWorld(this);
      worlds.set(this, world);
    }

    return world;
  },
});

Object.defineProperty(Model.prototype, "trace", {
  configurable: true,
  get(this: Model): MeshTraceRequest {
    return new MeshTraceRequest(this);
  },
});
