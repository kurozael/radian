import { Log } from "../../core/log.ts";
import { property, register } from "../../core/type-library.ts";
import { Rotation } from "../../math/rotation.ts";
import { Transform } from "../../math/transform.ts";
import { Vector3 } from "../../math/vector3.ts";
import { Model } from "../../resources/assets.ts";
import { PhysicsShapeType, capsuleGeometry, type ShapeGeometry } from "../../physics/physics-shape.ts";
import { ModelRenderer } from "../rendering.ts";
import { Collider } from "./collider.ts";

/**
 * Collision data the importer writes into a `.model` (the compiled form of the engine's `PhysicsShapeList`, engine
 * `PhysicsGroupDescription`). Positions are model space, inches.
 */
export interface ModelPhysicsJson {
  /** Rigid parts; one per bone that carries collision. */
  parts: ModelPhysicsPartJson[];
}

/** One part of a model's collision (engine `PhysicsGroupDescription.BodyPart`). */
export interface ModelPhysicsPartJson {
  /** Bone the part follows, if any. */
  bone?: string;
  /** Part transform in model space: position xyz and rotation xyzw. */
  position?: number[];
  /** Part rotation quaternion. */
  rotation?: number[];
  /** Mass override in kilograms, if the model sets one. */
  mass?: number;
  /** Surface property name. */
  surface?: string;
  /** Collision tags (engine `collision_tags`). */
  tags?: string;
  /** Convex hulls: packed xyz points. */
  hulls?: Array<{ points: number[] }>;
  /** Triangle meshes: packed xyz vertices and triangle indices. Static bodies only. */
  meshes?: Array<{ vertices: number[]; indices: number[] }>;
  /** Spheres. */
  spheres?: Array<{ center: number[]; radius: number }>;
  /** Capsules between two sphere centres. */
  capsules?: Array<{ a: number[]; b: number[]; radius: number }>;
}

/** Models already warned about missing collision data. */
const warnedModels = new Set<string>();

/**
 * Collision from a model's physics data (engine `ModelCollider`, engine/Sandbox.Engine/Scene/Components/Collider/
 * ModelCollider.cs): the convex hulls, meshes, spheres and capsules the importer baked from the `.vmdl`'s
 * PhysicsShapeList. Hulls are shared between every collider using the model (one Box3D hull, scaled per collider).
 * Models imported before physics data existed fall back to their render bounds as a box.
 */
@register("Sandbox.ModelCollider", { title: "Model Collider", icon: "check_box_outline_blank", category: "Physics" })
export class ModelCollider extends Collider {
  /** The model. */
  private _model: Model | null = null;

  /** Model whose load is awaited. */
  private _waitingFor: Model | null = null;

  /** The model whose collision to use; defaults to the ModelRenderer's (engine `Model`). */
  @property(Model)
  get model(): Model | null {
    return this._model;
  }

  set model(value: Model | null) {
    this._model = value;
    this.rebuild();
  }

  /** Take the renderer's model when none is set (engine `OnAwake`). */
  protected override onAwake(): void {
    if (!this._model)
      this._model = this.getComponent(ModelRenderer, true)?.model ?? null;
  }

  /** The model's parts, or its bounds while it has no physics data. Waits for a model still loading. */
  protected buildGeometry(local: Transform): ShapeGeometry[] {
    const model = this._model;
    if (!model)
      return [];

    if (!model.isLoaded) {
      if (model.state !== "error" && this._waitingFor !== model) {
        this._waitingFor = model;
        void model.ready.then(() => {
          if (this._waitingFor === model) {
            this._waitingFor = null;
            this.rebuild();
          }
        });
      }

      return [];
    }

    const json = model.json as (typeof model.json & { physics?: ModelPhysicsJson; hull?: number[] }) | null;
    const physics = json?.physics;
    if (physics?.parts?.length)
      return modelGeometry(model.path, physics, local);

    if (json?.hull && json.hull.length >= 12)
      return [{ type: PhysicsShapeType.Hull, position: local.position, rotation: local.rotation, points: json.hull, scale: local.scale, cacheKey: `${model.path}#hull` }];

    if (!warnedModels.has(model.path)) {
      warnedModels.add(model.path);
      Log.warning(`${model.path} has no physics data; ModelCollider uses its bounds. Re-import models to bake hulls.`);
    }

    const bounds = model.bounds;
    const s = local.scale;
    const c = bounds.center;
    const size = bounds.size;
    return [{
      type: PhysicsShapeType.Box,
      position: local.position.add(local.rotation.rotate(new Vector3(c.x * s.x, c.y * s.y, c.z * s.z))),
      rotation: local.rotation,
      halfExtents: new Vector3(Math.abs(size.x * s.x) * 0.5, Math.abs(size.y * s.y) * 0.5, Math.abs(size.z * s.z) * 0.5),
    }];
  }
}

/** Geometry for every part of a model's physics, placed by `local` (engine `ModelCollider.CreatePhysicsShapes`). */
export function modelGeometry(path: string, physics: ModelPhysicsJson, local: Transform): ShapeGeometry[] {
  const result: ShapeGeometry[] = [];
  physics.parts.forEach((part, partIndex) => {
    const partTransform = new Transform(
      part.position ? Vector3.fromArray(part.position) : Vector3.zero,
      part.rotation ? new Rotation(part.rotation[0], part.rotation[1], part.rotation[2], part.rotation[3]) : Rotation.identity,
    );

    // Bone transform composed with the collider's placement; scale stays on the shape.
    const bx = new Transform(local.pointToWorld(partTransform.position), local.rotation.mul(partTransform.rotation), local.scale);
    const uniform = Math.abs(local.scale.x);
    for (const sphere of part.spheres ?? [])
      result.push({ type: PhysicsShapeType.Sphere, position: bx.pointToWorld(Vector3.fromArray(sphere.center)), rotation: Rotation.identity, radius: sphere.radius * uniform });

    for (const capsule of part.capsules ?? [])
      result.push(capsuleGeometry(bx.pointToWorld(Vector3.fromArray(capsule.a)), bx.pointToWorld(Vector3.fromArray(capsule.b)), capsule.radius * uniform));

    part.hulls?.forEach((hull, i) => {
      result.push({ type: PhysicsShapeType.Hull, position: bx.position, rotation: bx.rotation, points: hull.points, scale: local.scale, cacheKey: `${path}#${partIndex}h${i}` });
    });

    part.meshes?.forEach((mesh, i) => {
      result.push({ type: PhysicsShapeType.Mesh, position: bx.position, rotation: bx.rotation, points: mesh.vertices, indices: mesh.indices, scale: local.scale, cacheKey: `${path}#${partIndex}m${i}` });
    });
  });

  return result;
}
