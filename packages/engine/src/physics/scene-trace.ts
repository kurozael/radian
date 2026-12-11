import { Log } from "../core/log.ts";
import type { Component } from "../core/component.ts";
import type { GameObject } from "../core/gameobject.ts";
import type { Scene } from "../core/scene.ts";
import { Vector3 } from "../math/vector3.ts";
import { CollisionRules } from "./collision-rules.ts";
import type { PhysicsBody } from "./physics-body.ts";
import type { PhysicsShape } from "./physics-shape.ts";
import { PhysicsTraceResult, TraceBuilderBase, TraceShapeType, emptyTraceRequest, type PhysicsTraceRequest } from "./physics-trace.ts";
import type { Collider } from "../components/physics/collider.ts";
import type { ModelRenderer } from "../components/rendering.ts";
import { MeshCullMode } from "../render/trace/mesh-bvh.ts";
import { MeshTraceRequest, type MeshTraceResult } from "../render/trace/mesh-trace.ts";

/** Warn about hitbox traces once per process. */
let warnedUnsupported = false;

/**
 * A trace's outcome in scene terms (engine `SceneTraceResult`, engine/Sandbox.Engine/Scene/Scene/Scene.Trace.cs): the
 * physics result plus the GameObject, component and collider that were hit.
 */
export class SceneTraceResult {
  /** The scene traced. */
  scene: Scene;
  /** Whether the trace hit something. */
  hit: boolean;
  /** Whether the trace started inside a solid. */
  startedSolid: boolean;
  /** Where the trace started. */
  startPosition: Vector3;
  /** Where the trace stopped. */
  endPosition: Vector3;
  /** The contact point on what was hit. */
  hitPosition: Vector3;
  /** Surface normal at the hit. */
  normal: Vector3;
  /** 0-1 along the trace where it hit. */
  fraction: number;
  /** The body's GameObject. */
  gameObject: GameObject | null;
  /** The body's component (a Rigidbody or a collider's own body). */
  component: Component | null;
  /** The collider whose shape was hit. */
  collider: Collider | null;
  /** The body hit. */
  body: PhysicsBody | null;
  /** The shape hit. */
  shape: PhysicsShape | null;
  /** Surface of the hit (not modelled yet). */
  surface: unknown;
  /** Bone index (-1). */
  bone: number;
  /** Direction of the trace. */
  direction: Vector3;
  /** Triangle index for mesh hits (-1). */
  triangle: number;
  /** Hitbox hit (hitboxes are not traced yet). */
  hitbox: unknown = null;
  /** Tags of the scene object a render-mesh hit landed on (engine fills `_rawTags` from them); null for physics hits. */
  private meshTags: string[] | null = null;

  /** Build from a physics result (engine `SceneTraceResult.From`). */
  constructor(scene: Scene, r: PhysicsTraceResult) {
    this.scene = scene;
    this.hit = r.hit;
    this.startedSolid = r.startedSolid;
    this.startPosition = r.startPosition;
    this.endPosition = r.endPosition;
    this.hitPosition = r.hitPosition;
    this.normal = r.normal;
    this.fraction = r.fraction;
    this.body = r.body;
    this.shape = r.shape;
    this.surface = r.surface;
    this.bone = r.bone;
    this.direction = r.direction;
    this.triangle = r.triangle;
    this.gameObject = r.body?.gameObject ?? null;
    this.component = r.body?.component ?? null;
    this.collider = r.shape?.collider ?? null;
  }

  /** A result from a render-mesh hit (engine `SceneTraceResult.From( Scene, MeshTraceRequest.Result )`). */
  static fromMesh(scene: Scene, r: MeshTraceResult): SceneTraceResult {
    const base = new PhysicsTraceResult();
    base.hit = r.hit;
    base.startPosition = r.startPosition;
    base.endPosition = r.endPosition;
    base.hitPosition = r.hitPosition;
    base.normal = r.normal;
    base.fraction = r.fraction;
    base.startedSolid = r.startedSolid;
    base.direction = r.endPosition.sub(r.startPosition).normal;
    const result = new SceneTraceResult(scene, base);
    result.triangle = r.hitTriangle;
    result.gameObject = r.gameObject;
    result.component = r.component;
    const tags = new Set<string>();
    for (const tag of r.sceneObject?.tags ?? [])
      tags.add(tag.toLowerCase());

    for (let go = r.gameObject; go && go !== scene; go = go.parent)
      for (const tag of go.tags)
        tags.add(tag);

    result.meshTags = [...tags];
    return result;
  }

  /** The hit shape's tags (the scene object's, for a render-mesh hit). */
  get tags(): string[] {
    if (this.meshTags)
      return [...this.meshTags];

    return this.shape ? [...this.shape.tags] : [];
  }

  /** Whether the hit shape (or render-mesh scene object) has `tag`. */
  hasTag(tag: string): boolean {
    if (this.meshTags)
      return this.meshTags.includes(tag.toLowerCase());

    return this.shape?.tags.has(tag) ?? false;
  }

  /** Distance from the start to the end position. */
  get distance(): number {
    return this.startPosition.distance(this.endPosition);
  }
}

/**
 * A trace against a scene's physics and, with {@link useRenderMeshes}, its render meshes (engine `SceneTrace`):
 * `scene.trace.ray(a, b).withoutTags("ship").run()`. Every call returns a new trace like the C# struct does.
 */
export class SceneTrace extends TraceBuilderBase<SceneTrace> {
  /** Trace the physics world (engine `UsePhysicsWorld`). */
  private readonly includePhysics: boolean;

  /** Trace render meshes too (engine `IncludeRenderMeshes`). */
  private readonly includeRenderMeshes: boolean;

  /** Which render-mesh faces to hit (engine `CullMode`: front faces only by default). */
  private readonly cullMode: MeshCullMode;

  /** A trace against `scene`. */
  constructor(readonly scene: Scene, request: PhysicsTraceRequest = emptyTraceRequest(), includePhysics = true, includeRenderMeshes = false, cullMode = MeshCullMode.Back) {
    super(request);
    this.includePhysics = includePhysics;
    this.includeRenderMeshes = includeRenderMeshes;
    this.cullMode = cullMode;
  }

  /** The scene world's collision rules. */
  protected get rules(): CollisionRules {
    return this.scene.physicsWorld?.collisionRules ?? CollisionRules.current;
  }

  /** Include the physics world (default) or skip it (engine `UsePhysicsWorld`). */
  usePhysicsWorld(hit = true): SceneTrace {
    return new SceneTrace(this.scene, this.request, hit, this.includeRenderMeshes, this.cullMode);
  }

  /** Hitbox traces are not implemented yet; kept so ported code compiles (engine `UseHitboxes`). */
  useHitboxes(_hit = true): SceneTrace {
    warnUnsupported();
    return this;
  }

  /**
   * Also hit render meshes (engine `UseRenderMeshes`): `useRenderMeshes(hit)` hits front faces, `useRenderMeshes(front,
   * back)` picks the faces. Unlike engine this is not limited to the editor. A sphere trace sweeps its sphere against
   * the triangles; other shapes trace their path as a ray, as the engine does for every shape.
   */
  useRenderMeshes(hitFront = true, hitBack?: boolean): SceneTrace {
    if (hitBack === undefined)
      return new SceneTrace(this.scene, this.request, this.includePhysics, hitFront, MeshCullMode.Back);

    const cull = hitFront && hitBack ? MeshCullMode.None : hitFront ? MeshCullMode.Back : MeshCullMode.Front;
    return new SceneTrace(this.scene, this.request, this.includePhysics, hitFront || hitBack, cull);
  }

  /** Run and return the closest hit, or a miss (engine `Run`). */
  run(): SceneTraceResult {
    const world = this.includePhysics ? this.scene.physicsWorld : null;
    const physics = world ? world._runTrace(this.request, false)[0] : PhysicsTraceResult.miss(this.request);
    let best = new SceneTraceResult(this.scene, physics);
    if (this.includeRenderMeshes) {
      const mesh = this.meshTrace().run();
      if (mesh.hit && (!best.hit || mesh.fraction < best.fraction))
        best = SceneTraceResult.fromMesh(this.scene, mesh);
    }

    return best;
  }

  /** Run and return every hit, nearest first (engine `RunAll`). */
  runAll(): SceneTraceResult[] {
    const world = this.includePhysics ? this.scene.physicsWorld : null;
    const results = world ? world._runTrace(this.request, true).map((r) => new SceneTraceResult(this.scene, r)) : [];
    if (this.includeRenderMeshes) {
      for (const mesh of this.meshTrace().runAll())
        results.push(SceneTraceResult.fromMesh(this.scene, mesh));

      results.sort((a, b) => a.fraction - b.fraction);
    }

    return results;
  }

  /** A copy with `request`. */
  protected create(request: PhysicsTraceRequest): SceneTrace {
    return new SceneTrace(this.scene, request, this.includePhysics, this.includeRenderMeshes, this.cullMode);
  }

  /** The render-mesh half of this trace (engine `MeshTraceRequest.From`): path, tags, faces and ignore lists. */
  private meshTrace(): MeshTraceRequest {
    const r = this.request;
    const ignoreObjects = r.ignoreObjects, ignoreHierarchies = r.ignoreHierarchies;
    const filter = ignoreObjects.length === 0 && ignoreHierarchies.length === 0 ? null : (renderer: ModelRenderer): boolean => {
      const go = renderer.gameObject;
      if (ignoreObjects.includes(go))
        return false;

      for (let node: GameObject | null = go; node; node = node.parent)
        if (ignoreHierarchies.includes(node))
          return false;

      return true;
    };

    return new MeshTraceRequest(this.scene, {
      start: r.start,
      end: r.end,
      radius: r.shape === TraceShapeType.Sphere ? r.radius : 0,
      tagRequire: r.tagRequire,
      tagAny: r.tagAny,
      tagExclude: r.tagExclude,
      cullMode: this.cullMode,
      filter,
    });
  }
}

/** Log once that hitbox traces are unsupported. */
function warnUnsupported(): void {
  if (warnedUnsupported)
    return;

  warnedUnsupported = true;
  Log.warning("Scene traces against hitboxes are not supported yet; tracing physics and render meshes only");
}
