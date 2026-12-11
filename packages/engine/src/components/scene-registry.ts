import type { Scene } from "../core/scene.ts";

/**
 * Per-scene sets of active components of one kind, kept by the components themselves as they enable and disable,
 * so per-frame systems (particle simulation, sprite rendering) never scan or allocate.
 */
export class SceneRegistry<T> {
  private readonly sets = new WeakMap<Scene, Set<T>>();

  /** Add `item` to `scene`'s set. */
  add(scene: Scene, item: T): void {
    let set = this.sets.get(scene);
    if (!set) {
      set = new Set();
      this.sets.set(scene, set);
    }

    set.add(item);
  }

  /** Remove `item` from `scene`'s set. */
  remove(scene: Scene, item: T): void {
    this.sets.get(scene)?.delete(item);
  }

  /** The items in `scene`, or undefined when there are none yet. */
  get(scene: Scene): ReadonlySet<T> | undefined {
    return this.sets.get(scene);
  }
}
