import { Component } from "../core/component.ts";
import type { GameObject } from "../core/gameobject.ts";
import { property, register } from "../core/type-library.ts";

/** A component that can say whether it is still visibly playing (engine `Component.ITemporaryEffect`). */
interface TemporaryEffectSource {
  /** True while the effect is active in a visible way. */
  readonly isTemporaryEffectActive: boolean;
  /** Stop looping so the effect can finish. */
  disableLooping?(): void;
}

/** Whether `component` reports temporary-effect state. */
function isTemporaryEffectSource(component: Component): component is Component & TemporaryEffectSource {
  return "isTemporaryEffectActive" in component;
}

/**
 * Destroys its GameObject after a number of seconds, first waiting for any particles, emitters or sounds in it (or its
 * children) to finish. Ported from the engine `Sandbox.TemporaryEffect` (MIT).
 */
@register("Sandbox.TemporaryEffect", { title: "Temporary Effect", icon: "history_toggle_off", category: "Effects" })
export class TemporaryEffect extends Component {
  /** Number of seconds to wait before destroying. */
  @property() destroyAfterSeconds = 1;

  /** Wait for any temporary effects (particles, sounds) to finish before destroying. */
  @property() waitForChildEffects = true;

  /**
   * If the parent GameObject is destroyed, become an orphan instead of being destroyed with it, stop every looping
   * effect and wait to die.
   */
  @property() becomeOrphan = false;

  /** Scene time this component was enabled. */
  private enabledAt = 0;

  /** Start the countdown. */
  protected override onEnabled(): void {
    this.enabledAt = this.scene?.time ?? 0;
  }

  /** Destroy the object once the time is up and nothing in it is still playing. */
  protected override onUpdate(): void {
    const scene = this.scene;
    if (!scene || scene.isEditor)
      return;

    if (this.waitForChildEffects && TemporaryEffect.hasActiveEffects(this.gameObject))
      return;

    if (scene.time - this.enabledAt > this.destroyAfterSeconds)
      this.gameObject.destroy();
  }

  /** The parent is being destroyed: orphan this object (and stop its loops) when {@link becomeOrphan} is set. */
  override onParentDestroy(): void {
    if (this.scene?.isEditor)
      return;

    if (this.becomeOrphan)
      TemporaryEffect.createOrphans(this.gameObject, true);
  }

  /** Whether anything in `gameObject` or its enabled children is still visibly playing. Allocation-free. */
  static hasActiveEffects(gameObject: GameObject): boolean {
    if (!gameObject.enabled)
      return false;

    for (const component of gameObject.components.getAll()) {
      if (component.active && isTemporaryEffectSource(component) && component.isTemporaryEffectActive)
        return true;
    }

    for (const child of gameObject.children) {
      if (TemporaryEffect.hasActiveEffects(child))
        return true;
    }

    return false;
  }

  /** Detach every temporary effect under `gameObject` to the scene root, optionally stopping its looping effects. */
  static createOrphans(gameObject: GameObject, disableLooping = true): void {
    for (const effect of gameObject.getComponentsInChildren(TemporaryEffect)) {
      effect.gameObject.setParent(null, true);
      if (disableLooping)
        TemporaryEffect.disableLoopingEffects(effect.gameObject);
    }
  }

  /** Tell every temporary effect in `gameObject` and its descendants to stop looping (engine `DisableLoopingEffects`). */
  static disableLoopingEffects(gameObject: GameObject): void {
    for (const component of gameObject.getComponentsInChildren(Component, true)) {
      if (isTemporaryEffectSource(component))
        component.disableLooping?.();
    }
  }
}
