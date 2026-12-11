import { Component } from "../core/component.ts";
import { property, register } from "../core/type-library.ts";
import { BBox } from "../math/bbox.ts";
import { Color } from "../math/color.ts";
import { Vector3 } from "../math/vector3.ts";
import type { Transform } from "../math/transform.ts";
import { Gizmo } from "../render/gizmo.ts";

/** Shapes a {@link SceneVolume} can take (engine `SceneVolume.VolumeTypes`). */
export enum SceneVolumeType {
  Sphere = 0,
  Box = 1,
  Capsule = 2,
  Infinite = 1000,
}

/** the engine JSON form of a `SceneVolume` struct. Kept verbatim on components so files round-trip. */
export interface SceneVolumeJson {
  /** {@link SceneVolumeType} name. */
  Type?: string;
  /** `{ Center, Radius }` in local space. */
  Sphere?: { Center?: string; Radius?: number };
  /** `{ Mins, Maxs }` in local space. */
  Box?: { Mins?: string; Maxs?: string };
  /** `{ CenterA, CenterB, Radius }` in local space. */
  Capsule?: { CenterA?: string; CenterB?: string; Radius?: number };
}

const parsedVolumes = new WeakMap<object, SceneVolume>();

/**
 * A box, sphere, capsule or infinite region in a component's local space, ported from the engine
 * `Sandbox.Volumes.SceneVolume` (MIT). {@link SceneVolume.from} parses the JSON a component stores.
 */
export class SceneVolume {
  /** Active shape. */
  readonly type: SceneVolumeType;
  /** Sphere center. */
  readonly sphereCenter: Vector3;
  /** Sphere radius. */
  readonly sphereRadius: number;
  /** Box minimum corner. */
  readonly boxMins: Vector3;
  /** Box maximum corner. */
  readonly boxMaxs: Vector3;
  /** Capsule end A. */
  readonly capsuleA: Vector3;
  /** Capsule end B. */
  readonly capsuleB: Vector3;
  /** Capsule radius. */
  readonly capsuleRadius: number;

  /** Parse a volume from its engine JSON. */
  constructor(json: SceneVolumeJson) {
    const typeValue = (SceneVolumeType as unknown as Record<string, number>)[json.Type ?? "Box"];
    this.type = typeof typeValue === "number" ? typeValue : SceneVolumeType.Box;
    this.sphereCenter = Vector3.parse(json.Sphere?.Center ?? "0,0,0");
    this.sphereRadius = json.Sphere?.Radius ?? 10;
    this.boxMins = Vector3.parse(json.Box?.Mins ?? "-50,-50,-50");
    this.boxMaxs = Vector3.parse(json.Box?.Maxs ?? "50,50,50");
    this.capsuleA = Vector3.parse(json.Capsule?.CenterA ?? "0,0,10");
    this.capsuleB = Vector3.parse(json.Capsule?.CenterB ?? "0,0,90");
    this.capsuleRadius = json.Capsule?.Radius ?? 10;
  }

  /** The default engine volume JSON: a 100 unit box. */
  static defaultJson(): SceneVolumeJson {
    return {
      Type: "Box",
      Sphere: { Center: "0,0,0", Radius: 10 },
      Box: { Mins: "-50,-50,-50", Maxs: "50,50,50" },
      Capsule: { CenterA: "0,0,10", CenterB: "0,0,90", Radius: 10 },
    };
  }

  /** Parse (and cache per JSON object) a volume. */
  static from(json: SceneVolumeJson | null | undefined): SceneVolume {
    if (!json)
      return new SceneVolume({});

    let volume = parsedVolumes.get(json);
    if (!volume) {
      volume = new SceneVolume(json);
      parsedVolumes.set(json, volume);
    }

    return volume;
  }

  /** True for the unbounded shape. */
  get isInfinite(): boolean {
    return this.type === SceneVolumeType.Infinite;
  }

  /** Whether a local-space point is inside (engine `SceneVolume.Test( Vector3 )`). */
  testLocal(p: Vector3): boolean {
    switch (this.type) {
      case SceneVolumeType.Infinite:
        return true;
      case SceneVolumeType.Sphere:
        return p.distance(this.sphereCenter) <= this.sphereRadius;
      case SceneVolumeType.Box:
        return p.x >= this.boxMins.x && p.y >= this.boxMins.y && p.z >= this.boxMins.z && p.x <= this.boxMaxs.x && p.y <= this.boxMaxs.y && p.z <= this.boxMaxs.z;
      case SceneVolumeType.Capsule:
        return this.capsuleSegmentDistance(p) <= this.capsuleRadius;
    }

    return false;
  }

  /** Whether a world point is inside the volume placed at `transform`. */
  test(transform: Transform, world: Vector3): boolean {
    return this.isInfinite || this.testLocal(transform.pointToLocal(world));
  }

  /** Unsigned distance from a world point to the volume's surface (engine `SceneVolume.GetEdgeDistance`). */
  edgeDistance(transform: Transform, world: Vector3): number {
    if (this.isInfinite)
      return Number.MAX_VALUE;

    const p = transform.pointToLocal(world);
    switch (this.type) {
      case SceneVolumeType.Sphere:
        return Math.abs(p.distance(this.sphereCenter) - this.sphereRadius);
      case SceneVolumeType.Box:
        return Math.min(
          Math.min(Math.abs(p.x - this.boxMins.x), Math.abs(p.x - this.boxMaxs.x)),
          Math.min(Math.abs(p.y - this.boxMins.y), Math.abs(p.y - this.boxMaxs.y)),
          Math.min(Math.abs(p.z - this.boxMins.z), Math.abs(p.z - this.boxMaxs.z)),
        );
      case SceneVolumeType.Capsule:
        return Math.abs(this.capsuleSegmentDistance(p) - this.capsuleRadius);
    }

    return 0;
  }

  /** Distance from a local point to the capsule's core segment. */
  private capsuleSegmentDistance(p: Vector3): number {
    const ab = this.capsuleB.sub(this.capsuleA);
    const lengthSq = ab.dot(ab);
    if (lengthSq < 1e-10)
      return p.distance(this.capsuleA);

    const t = Math.min(1, Math.max(0, p.sub(this.capsuleA).dot(ab) / lengthSq));
    return p.distance(this.capsuleA.add(ab.mul(t)));
  }
}

/**
 * A component that defines a region of the scene (engine `Sandbox.Volumes.VolumeComponent`). The shape is kept as
 * the raw `SceneVolume` JSON; read it through {@link volume}.
 */
@register("Sandbox.Volumes.VolumeComponent", { hidden: true })
export abstract class VolumeComponent extends Component {
  /** Shape and local dimensions of this volume (engine `SceneVolume`). */
  @property({ kind: "json" }) sceneVolume: SceneVolumeJson = SceneVolume.defaultJson();

  /** The parsed {@link sceneVolume}. */
  get volume(): SceneVolume {
    return SceneVolume.from(this.sceneVolume);
  }

  /** True when the volume has no bounds. */
  get isInfinite(): boolean {
    return this.volume.isInfinite;
  }

  /** Whether a world position is inside this volume. */
  test(worldPosition: Vector3): boolean {
    return this.volume.test(this.worldTransform, worldPosition);
  }

  /** Shortest distance from a world position to the volume's edge. */
  getEdgeDistance(worldPosition: Vector3): number {
    return this.volume.edgeDistance(this.worldTransform, worldPosition);
  }

  /** Draw the bounded volume shape in local space (subtle unselected, crisp selected). */
  protected override drawGizmos(): void {
    const vol = this.volume;
    if (vol.isInfinite)
      return;

    const color = Gizmo.isSelected ? new Color(0.68, 0.56, 1, 0.9) : new Color(0.68, 0.56, 1, 0.25);
    drawSceneVolumeGizmo(vol, color);
  }
}

/** Draw a wireframe gizmo for a bounded {@link SceneVolume} (`Box`, `Sphere` or `Capsule`) in local space. */
export function drawSceneVolumeGizmo(volume: SceneVolume, color: Color): void {
  if (!Gizmo.enabled || volume.isInfinite)
    return;

  Gizmo.draw.color = color;
  switch (volume.type) {
    case SceneVolumeType.Box: {
      const a = volume.boxMins;
      const b = volume.boxMaxs;
      if (
        Number.isFinite(a.x) && Number.isFinite(a.y) && Number.isFinite(a.z)
        && Number.isFinite(b.x) && Number.isFinite(b.y) && Number.isFinite(b.z)
      ) {
        Gizmo.draw.lineBBox(new BBox(a, b));
      }
      break;
    }

    case SceneVolumeType.Sphere:
      if (Number.isFinite(volume.sphereRadius) && volume.sphereRadius > 0)
        Gizmo.draw.lineSphere(volume.sphereCenter, volume.sphereRadius, Gizmo.isSelected ? 32 : 16);
      break;

    case SceneVolumeType.Capsule:
      if (Number.isFinite(volume.capsuleRadius) && volume.capsuleRadius > 0)
        Gizmo.draw.lineCapsule(volume.capsuleA, volume.capsuleB, volume.capsuleRadius, Gizmo.isSelected ? 24 : 14);
      break;
  }
}
