import { Particle } from "./particle.ts";

/** A slot with no particle. */
const FREE = -Infinity;

/** Steps kept for the renderer before further steps fold into the last one. */
const MAX_PENDING_STEPS = 1024;

/**
 * What an effect simulated on the GPU keeps on the CPU (see {@link ParticleGpuBackend}): which particle slots are in
 * use and until when, the steps the GPU still has to simulate, and the particles born since the renderer last
 * uploaded. The GPU integrates the particles; the CPU only needs their count, which follows from each particle's
 * lifetime: a particle born at effect clock `b` with lifetime `L` and per-particle time scale `k` is drawn while the
 * clock at the start of a step is below `b + L / k`, exactly when the CPU path would keep it.
 */
export class ParticleGpuState {
  /** Sum of the effect's scaled step deltas, seconds. */
  clock = 0;

  /** {@link clock} at the start of the latest step: particles born in that step were born at this time. */
  stepStart = 0;

  /** Per slot, the clock at which its particle stops being drawn; -Infinity for a free slot. */
  readonly deathClock: Float64Array;

  /** Particles drawn this step. */
  live = 0;

  /** The scaled delta of each step since the renderer last simulated this effect, oldest first. */
  readonly steps: number[] = [];

  /** Particles born since the renderer last uploaded, each with its slot in {@link Particle.gpuSlot} (-1 dropped). */
  readonly spawned: Particle[] = [];

  /** The step (index into {@link steps}) each particle in {@link spawned} was born in. */
  readonly spawnedStep: number[] = [];

  /** Renderer-side data for this effect (pool range, parameter slot). */
  backendData: unknown = null;

  /** Where the next free-slot search starts. */
  private cursor = 0;

  /** Bookkeeping for `capacity` particles at once (the effect's maxParticles). */
  constructor(readonly capacity: number) {
    this.deathClock = new Float64Array(Math.max(1, capacity)).fill(FREE);
  }

  /** Start a step of `delta` scaled seconds: particles emitted from now on are born at {@link stepStart}. */
  beginStep(delta: number): void {
    this.stepStart = this.clock;
    this.clock += delta;
    // Nobody simulated this effect for a long time (its scene isn't drawn): fold further steps into the last one.
    if (this.steps.length >= MAX_PENDING_STEPS)
      this.steps[this.steps.length - 1] += delta;
    else
      this.steps.push(delta);
  }

  /**
   * Claim a slot for a particle born now with `lifetime` seconds and per-particle time scale `timeScale`, and queue
   * `p` for upload. Returns the slot, or -1 when every slot is taken (the particle is dropped, as a full effect drops
   * emissions).
   */
  spawn(p: Particle, lifetime: number, timeScale: number): number {
    if (this.spawned.length > this.capacity * 2 + 64)
      this.compactSpawned();

    const slot = this.freeSlot();
    p.gpuSlot = slot;
    this.spawned.push(p);
    this.spawnedStep.push(Math.max(0, this.steps.length - 1));
    if (slot < 0)
      return -1;

    // remap01 returns 0 for a degenerate lifetime and a non-positive time scale never ages the particle: both live on.
    const forever = Math.abs(lifetime) < 0.0001 || timeScale <= 0;
    this.deathClock[slot] = forever ? Infinity : this.stepStart + lifetime / timeScale;
    this.live++;
    return slot;
  }

  /** Recount the live particles for the current step and free the slots of those that died. */
  recount(): void {
    const death = this.deathClock;
    const now = this.stepStart;
    let live = 0;
    for (let i = 0; i < death.length; i++) {
      const d = death[i];
      if (d === FREE)
        continue;

      if (d > now)
        live++;
      else
        death[i] = FREE;
    }

    this.live = live;
  }

  /** Forget every particle. */
  clear(): void {
    this.deathClock.fill(FREE);
    this.live = 0;
    this.releaseSpawned();
  }

  /** Return the queued spawn particles to the pool (after upload, or when clearing). */
  releaseSpawned(): void {
    const pool = Particle.pool;
    for (const p of this.spawned)
      if (pool.length < 4096)
        pool.push(p);

    this.spawned.length = 0;
    this.spawnedStep.length = 0;
  }

  /** Keep only the latest queued particle per slot (an earlier one in the same slot has died, unseen). */
  private compactSpawned(): void {
    const latest = new Map<number, number>();
    this.spawned.forEach((p, i) => latest.set(p.gpuSlot, i));
    let write = 0;
    const pool = Particle.pool;
    for (let i = 0; i < this.spawned.length; i++) {
      const p = this.spawned[i];
      if (p.gpuSlot >= 0 && latest.get(p.gpuSlot) === i) {
        this.spawned[write] = p;
        this.spawnedStep[write] = this.spawnedStep[i];
        write++;
      } else if (pool.length < 4096) {
        pool.push(p);
      }
    }

    this.spawned.length = write;
    this.spawnedStep.length = write;
  }

  /** A slot whose particle is gone, starting after the last one handed out; -1 when full. */
  private freeSlot(): number {
    const death = this.deathClock;
    const n = death.length;
    const now = this.stepStart;
    for (let i = 0; i < n; i++) {
      const slot = (this.cursor + i) % n;
      if (death[slot] === FREE || death[slot] <= now) {
        this.cursor = (slot + 1) % n;
        return slot;
      }
    }

    return -1;
  }
}

/**
 * Simulates particle effects on the GPU (the client renderer installs one in {@link ParticleEffect.gpuBackend}). An
 * accepted effect keeps no {@link Particle} objects: its emitters still run on the CPU, and each emitted particle's
 * initial state is handed to the backend, which integrates it, evaluates its curves and gradients and draws it
 * without the CPU touching it again.
 */
export interface ParticleGpuBackend {
  /**
   * Whether `effect` (which has no particles right now) should simulate on the GPU. Called every step while the
   * effect is empty, so it must be cheap.
   */
  accepts(effect: import("./particle-effect.ts").ParticleEffect): boolean;

  /** `effect` stopped simulating on the GPU (cleared, disabled or destroyed): free what it holds. */
  release(effect: import("./particle-effect.ts").ParticleEffect): void;
}
