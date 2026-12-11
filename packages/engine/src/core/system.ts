import { Log } from "./log.ts";
import type { Scene } from "./scene.ts";

/** Points in the scene tick that systems can hook (engine `GameObjectSystem.Stage`). */
export enum Stage {
  /** Start of the frame, before fixed updates. */
  StartUpdate,
  /** Start of each fixed tick, before components' onFixedUpdate. */
  StartFixedUpdate,
  /** After components' onFixedUpdate - where custom simulation runs. */
  PhysicsStep,
  /** End of each fixed tick. */
  FinishFixedUpdate,
  /** After components' onUpdate - presentation interpolation. */
  Interpolation,
  /** Animation, after interpolation. */
  UpdateBones,
  /** End of the frame, before destroy processing. */
  FinishUpdate,
  /** Once, right after a scene finishes loading. */
  SceneLoaded,
}

/** One registered stage callback. */
interface StageListener {
  order: number;
  name: string;
  callback: () => void;
}

/**
 * A per-scene singleton that hooks the tick (engine `GameObjectSystem`). Every registered subclass is
 * created automatically for each scene; register with `@register("Vast.MySystem")`.
 */
export abstract class GameObjectSystem {
  private readonly listeners: Array<{ stage: Stage; listener: StageListener }> = [];

  constructor(readonly scene: Scene) {}

  /** Run `callback` at `stage`; lower `order` runs first. */
  protected listen(stage: Stage, order: number, callback: () => void, name = this.constructor.name): void {
    const listener: StageListener = { order, name, callback };
    this.listeners.push({ stage, listener });
    this.scene._addStageListener(stage, listener);
  }

  /** Called when the scene is destroyed. Base removes every stage listener. */
  dispose(): void {
    for (const { stage, listener } of this.listeners)
      this.scene._removeStageListener(stage, listener);

    this.listeners.length = 0;
  }
}

/** @internal Ordered listener list per stage. */
export class StageListeners {
  private readonly byStage = new Map<Stage, StageListener[]>();

  add(stage: Stage, listener: StageListener): void {
    const list = this.byStage.get(stage) ?? [];
    list.push(listener);
    list.sort((a, b) => a.order - b.order);
    this.byStage.set(stage, list);
  }

  remove(stage: Stage, listener: StageListener): void {
    const list = this.byStage.get(stage);
    if (!list)
      return;

    const index = list.indexOf(listener);
    if (index >= 0)
      list.splice(index, 1);
  }

  run(stage: Stage): void {
    const list = this.byStage.get(stage);
    if (!list)
      return;

    for (let i = 0; i < list.length; i++) {
      try {
        list[i].callback();
      } catch (error) {
        Log.error(`System ${list[i].name} failed during ${Stage[stage]}`, error);
      }
    }
  }
}
