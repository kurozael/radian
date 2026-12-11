import { GameObjectSystem, Stage } from "../../core/system.ts";
import type { Scene } from "../../core/scene.ts";
import { RealTime, Time } from "../../core/time.ts";
import { register } from "../../core/type-library.ts";
import { ParticleEffect, ParticleTimingMode } from "./particle-effect.ts";

/** Longest step particles take in one frame (engine clamps to 1/30s). */
const MAX_STEP = 1 / 30;

/**
 * Steps every active {@link ParticleEffect} once per frame, at the end of the update (engine
 * `Sandbox.ParticleGameSystem`, MIT). Runs in editor scenes too, so effects preview in the editor. engine steps
 * particles in parallel chunks; here they step on the main thread without allocating.
 */
@register("Sandbox.ParticleGameSystem")
export class ParticleGameSystem extends GameObjectSystem {
  /** Effects stepped this frame, reused between frames. */
  private readonly effects: ParticleEffect[] = [];

  constructor(scene: Scene) {
    super(scene);
    this.listen(Stage.FinishUpdate, 0, () => this.updateParticles(), "UpdateParticles");
  }

  private updateParticles(): void {
    const active = ParticleEffect.activeIn(this.scene);
    if (!active || active.size === 0)
      return;

    const timeDelta = Math.min(Math.max(Time.delta, 0), MAX_STEP);
    const realTimeDelta = Math.min(Math.max(RealTime.delta, 0), MAX_STEP);

    // Snapshot: emitters may destroy objects (DestroyOnEnd) and disable effects mid-step.
    const effects = this.effects;
    effects.length = 0;
    for (const effect of active)
      effects.push(effect);

    for (const effect of effects) {
      effect._tryPreWarm();
      effect._preStep(effect.timing === ParticleTimingMode.RealTime ? realTimeDelta : timeDelta);
    }

    for (const effect of effects) {
      const particles = effect.particles;
      for (let i = 0; i < particles.length; i++)
        effect._updateParticle(particles[i]);
    }

    for (const effect of effects)
      effect._postStep();

    effects.length = 0;
  }
}
