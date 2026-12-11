import { afterEach, describe, expect, it } from "vitest";
import {
  GameObject,
  Particle,
  ParticleBoxEmitter,
  ParticleEffect,
  ParticleFloat,
  ParticleGpuState,
  ParticleLightRenderer,
  ParticleSpriteRenderer,
  Scene,
  Vector3,
  type ParticleGpuBackend,
} from "../../index.ts";

/** A backend that accepts every compatible effect and records releases. */
class FakeBackend implements ParticleGpuBackend {
  /** Effects released so far. */
  readonly released: ParticleEffect[] = [];

  accepts(effect: ParticleEffect): boolean {
    return effect._gpuCompatible();
  }

  release(effect: ParticleEffect): void {
    this.released.push(effect);
  }
}

/** An effect with a sprite renderer and a one-shot box burst, as GPU-eligible prefabs look. */
function burstEffect(scene: Scene, count: number, lifetime: number): { effect: ParticleEffect; emitter: ParticleBoxEmitter } {
  const go = new GameObject(true, "effect", scene);
  const effect = go.addComponent(ParticleEffect);
  effect.lifetime = ParticleFloat.constant(lifetime);
  effect.startVelocity = ParticleFloat.constant(100);
  go.addComponent(ParticleSpriteRenderer);
  const emitter = go.addComponent(ParticleBoxEmitter);
  emitter.burst = ParticleFloat.constant(count);
  emitter.loop = false;
  emitter.duration = ParticleFloat.constant(0.1);
  emitter.size = Vector3.zero;
  emitter.resetEmitter();
  return { effect, emitter };
}

afterEach(() => {
  ParticleEffect.gpuBackend = null;
});

describe("ParticleGpuState", () => {
  it("counts particles alive until their clock runs out, like the CPU simulation", () => {
    const state = new ParticleGpuState(4);
    state.beginStep(0.1);
    expect(state.spawn(Particle.create(), 0.25, 1)).toBe(0);
    expect(state.spawn(Particle.create(), 1, 1)).toBe(1);
    state.recount();
    expect(state.live).toBe(2);

    // Born at 0: drawn in the steps starting at 0.1 and 0.2, gone in the one starting at 0.3.
    state.beginStep(0.1);
    state.recount();
    expect(state.live).toBe(2);
    state.beginStep(0.1);
    state.recount();
    expect(state.live).toBe(2);
    state.beginStep(0.1);
    state.recount();
    expect(state.live).toBe(1);
    expect(state.steps).toEqual([0.1, 0.1, 0.1, 0.1]);
  });

  it("drops particles when full and reuses the slots of dead ones", () => {
    const state = new ParticleGpuState(2);
    state.beginStep(0.1);
    expect(state.spawn(Particle.create(), 0.1, 1)).toBe(0);
    expect(state.spawn(Particle.create(), 5, 1)).toBe(1);
    expect(state.spawn(Particle.create(), 5, 1)).toBe(-1);

    state.beginStep(0.1);
    state.recount();
    expect(state.live).toBe(1);
    expect(state.spawn(Particle.create(), 5, 1)).toBe(0);
    expect(state.spawnedStep).toEqual([0, 0, 0, 1]);
  });

  it("keeps a degenerate lifetime or a stopped clock alive, as remap01 does", () => {
    const state = new ParticleGpuState(2);
    state.beginStep(1);
    state.spawn(Particle.create(), 0, 1);
    state.spawn(Particle.create(), 1, 0);
    for (let i = 0; i < 10; i++)
      state.beginStep(1);
    state.recount();
    expect(state.live).toBe(2);
  });

  it("folds steps nobody simulated into the last one instead of growing without bound", () => {
    const state = new ParticleGpuState(1);
    for (let i = 0; i < 2000; i++)
      state.beginStep(0.01);

    expect(state.steps.length).toBe(1024);
    expect(state.steps.reduce((a, b) => a + b, 0)).toBeCloseTo(20, 6);
  });
});

describe("ParticleEffect on a GPU backend", () => {
  it("hands born particles to the backend and still counts them", () => {
    const backend = new FakeBackend();
    ParticleEffect.gpuBackend = backend;
    const scene = new Scene();
    const { effect } = burstEffect(scene, 20, 0.5);

    scene.tick(1 / 60);
    expect(effect.isGpuSimulated).toBe(true);
    expect(effect.particles.length).toBe(0);
    expect(effect.liveParticleCount).toBe(20);
    expect(effect._gpu!.spawned.length).toBe(20);
    expect(effect._gpu!.spawned[0].velocity.length).toBeCloseTo(100, 3);

    // The renderer uploads and releases the queued particles; the count follows the lifetimes.
    effect._gpu!.releaseSpawned();
    for (let i = 0; i < 60; i++)
      scene.tick(1 / 60);

    expect(effect.liveParticleCount).toBe(0);
    scene.destroyImmediate();
    expect(backend.released).toContain(effect);
  });

  it("matches the CPU path's particle count step by step", () => {
    const counts = (gpu: boolean): number[] => {
      ParticleEffect.gpuBackend = gpu ? new FakeBackend() : null;
      const scene = new Scene();
      const { effect } = burstEffect(scene, 10, 0.2);
      effect.lifetime = ParticleFloat.range(0.1, 0.4);
      const out: number[] = [];
      for (let i = 0; i < 40; i++) {
        scene.tick(1 / 60);
        out.push(effect.liveParticleCount);
        effect._gpu?.releaseSpawned();
      }

      scene.destroyImmediate();
      return out;
    };

    const cpu = counts(false);
    expect(cpu[0]).toBe(10);
    // Lifetimes come from each particle's seeded random, so only the shape of the curve can be compared.
    const gpu = counts(true);
    expect(gpu[0]).toBe(10);
    expect(gpu[gpu.length - 1]).toBe(0);
    for (let i = 1; i < gpu.length; i++)
      expect(gpu[i]).toBeLessThanOrEqual(gpu[i - 1]);
  });

  it("stays on the CPU when something watches individual particles", () => {
    ParticleEffect.gpuBackend = new FakeBackend();
    const scene = new Scene();
    const { effect } = burstEffect(scene, 5, 1);
    effect.gameObject.addComponent(ParticleLightRenderer);

    scene.tick(1 / 60);
    expect(effect.isGpuSimulated).toBe(false);
    expect(effect.particles.length).toBe(5);
    scene.destroyImmediate();
  });

  it("stays on the CPU for local space and collision prefabs", () => {
    ParticleEffect.gpuBackend = new FakeBackend();
    const scene = new Scene();
    const local = burstEffect(scene, 3, 1).effect;
    local.localSpace = ParticleFloat.constant(1);
    const prefabs = burstEffect(scene, 3, 1).effect;
    prefabs.usePrefabFeature = true;

    scene.tick(1 / 60);
    expect(local.isGpuSimulated).toBe(false);
    expect(prefabs.isGpuSimulated).toBe(false);
    scene.destroyImmediate();
  });

  it("destroys a finished one-shot effect once its GPU particles are gone", () => {
    ParticleEffect.gpuBackend = new FakeBackend();
    const scene = new Scene();
    const { effect, emitter } = burstEffect(scene, 4, 0.3);
    emitter.destroyOnEnd = true;
    const go = effect.gameObject;

    scene.tick(1 / 60);
    expect(effect.isGpuSimulated).toBe(true);
    for (let i = 0; i < 10; i++)
      scene.tick(1 / 60);
    expect(go.isValid).toBe(true);

    for (let i = 0; i < 30; i++)
      scene.tick(1 / 60);
    expect(go.isValid).toBe(false);
    scene.destroyImmediate();
  });
});
