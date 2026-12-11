import type { Scene } from "../../core/scene.ts";
import type { GameObject } from "../../core/gameobject.ts";
import { Color } from "../../math/color.ts";
import { Vector2 } from "../../math/vector2.ts";
import { Vector3 } from "../../math/vector3.ts";
import { BasePostProcess, PostProcessVolume } from "../../components/post-processing.ts";

/** One effect instance and how much it contributes (engine `WeightedEffect`). */
export interface WeightedEffect<T extends BasePostProcess = BasePostProcess> {
  /** The component. */
  effect: T;
  /** 1 for the camera's own effects, the volume weight for volume effects. */
  weight: number;
}

/** Values {@link getWeighted} can blend, like the engine's default `Interpolator`. */
export type Blendable = number | Vector2 | Vector3 | Color;

/** Unclamped interpolation, like the engine's default `Interpolator`. */
function lerp<T extends Blendable>(a: T, b: T, t: number): T {
  if (typeof a === "number")
    return (a + ((b as number) - a) * t) as T;

  if (a instanceof Vector3)
    return Vector3.lerp(a, b as Vector3, t, false) as T;

  if (a instanceof Vector2)
    return Vector2.lerp(a, b as Vector2, t, false) as T;

  return Color.lerp(a as Color, b as Color, t, false) as T;
}

/**
 * Blend a value across a group's effects in order (engine `BasePostProcess<T>.GetWeighted`): start from
 * `defaultValue` and lerp towards each effect's value by its weight. With `onlyLerpBetweenVolumes` the first effect's
 * value replaces the default outright.
 */
export function getWeighted<T extends BasePostProcess, U extends Blendable>(group: readonly WeightedEffect<T>[], select: (effect: T) => U, defaultValue: U, onlyLerpBetweenVolumes = false): U {
  let value = defaultValue;
  for (let i = 0; i < group.length; i++) {
    const target = select(group[i].effect);
    value = onlyLerpBetweenVolumes && i === 0 ? target : lerp(value, target, group[i].weight);
  }

  return value;
}

/** One post-process volume queued for priority sorting during {@link PostProcessStack.collect}. */
interface VolumeEntry {
  volume: PostProcessVolume;
  index: number;
}

/** Stable ascending-priority comparator for {@link VolumeEntry}. */
function compareVolumes(a: VolumeEntry, b: VolumeEntry): number {
  return a.volume.priority - b.volume.priority || a.index - b.index;
}

/**
 * Gathers the post process effects that apply to a camera, as the engine `PostProcessSystem.UpdateCamera` does: every
 * enabled effect on the camera's GameObject and its descendants at weight 1, then those of each
 * {@link PostProcessVolume} containing the camera, in ascending priority (stable), at the volume's weight. Effects
 * are grouped by type in order of first appearance.
 */
export class PostProcessStack {
  /** Effect groups, one per effect type, in first-appearance order. Valid until the next {@link collect}. */
  readonly groups: WeightedEffect[][] = [];

  /** Populated entries in {@link groups}. */
  private groupCount = 0;
  /** Group index by effect type. */
  private readonly groupIndex = new Map<Function, number>();
  /** Scratch list for component queries. */
  private readonly scratch: BasePostProcess[] = [];
  /** Pooled {@link WeightedEffect} entries reused across frames. */
  private readonly weightedPool: WeightedEffect[] = [];
  /** Entries handed out from {@link weightedPool} this frame. */
  private weightedCount = 0;
  /** Pooled volume entries retained across frames. */
  private readonly volumePool: VolumeEntry[] = [];
  /** Volumes containing the camera, with their scene order for a stable sort. */
  private readonly volumes: VolumeEntry[] = [];
  /** Camera position used by {@link visitVolume} during {@link collect}. */
  private collectPosition: Vector3 = Vector3.zero;
  /** Bound PostProcessVolume visitor to avoid per-frame closures. */
  private readonly visitVolume = (volume: PostProcessVolume) => {
    if (!volume.test(this.collectPosition))
      return;
    const idx = this.volumes.length;
    let entry = this.volumePool[idx];
    if (!entry) {
      entry = { volume, index: idx };
      this.volumePool.push(entry);
    } else {
      entry.volume = volume;
      entry.index = idx;
    }
    this.volumes.push(entry);
  };

  /** Number of populated {@link groups}. */
  get count(): number {
    return this.groupCount;
  }

  /** The group for an effect type, or null when the camera has none. */
  group<T extends BasePostProcess>(type: abstract new (...args: never[]) => T): WeightedEffect<T>[] | null {
    const index = this.groupIndex.get(type);
    return index === undefined ? null : (this.groups[index] as WeightedEffect<T>[]);
  }

  /** Rebuild the groups for a camera whose effects live on `owner`, positioned at `position`. */
  collect(scene: Scene | null, owner: GameObject | null, position: Vector3): void {
    for (let i = 0; i < this.groupCount; i++)
      this.groups[i].length = 0;

    this.groupCount = 0;
    this.weightedCount = 0;
    this.groupIndex.clear();

    if (owner)
      this.addEffects(owner, 1);

    if (!scene)
      return;

    this.volumes.length = 0;
    this.collectPosition = position;
    scene.forEachComponent(PostProcessVolume, this.visitVolume, false);

    if (this.volumes.length > 1)
      this.volumes.sort(compareVolumes);
    for (let i = 0; i < this.volumes.length; i++) {
      const volume = this.volumes[i].volume;
      this.addEffects(volume.gameObject, volume.getWeight(position));
    }
  }

  /** Add every enabled effect on `gameObject` and its children at `weight`. */
  private addEffects(gameObject: GameObject, weight: number): void {
    const effects = this.scratch;
    effects.length = 0;
    gameObject.getComponentsInChildren(BasePostProcess, false, true, effects);
    for (let i = 0; i < effects.length; i++) {
      const effect = effects[i];
      const type = effect.constructor;
      let index = this.groupIndex.get(type);
      if (index === undefined) {
        index = this.groupCount++;
        this.groupIndex.set(type, index);
        if (index === this.groups.length)
          this.groups.push([]);
      }

      const wIdx = this.weightedCount++;
      let item = this.weightedPool[wIdx];
      if (!item) {
        item = { effect, weight };
        this.weightedPool.push(item);
      } else {
        item.effect = effect;
        item.weight = weight;
      }
      this.groups[index].push(item);
    }
  }
}
