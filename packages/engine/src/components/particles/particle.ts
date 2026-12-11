import { Log } from "../../core/log.ts";
import { Time } from "../../core/time.ts";
import type { Component } from "../../core/component.ts";
import type { GameObject } from "../../core/gameobject.ts";
import { Angles } from "../../math/angles.ts";
import { Color } from "../../math/color.ts";
import { Vector3 } from "../../math/vector3.ts";
import { floatDeterministic, type DynamicFloatContext } from "./particle-values.ts";

/**
 * Lives as long as a particle and is told when it starts, updates and dies (engine `Particle.BaseListener`).
 * Renderers use these to attach lights, models and trails to particles.
 */
export abstract class ParticleListener {
  /** The component that created this listener. May be null. */
  source: Component | null = null;

  /** The particle reached its first position. */
  abstract onEnabled(p: Particle): void;

  /** Called every step after {@link onEnabled}. */
  abstract onUpdate(p: Particle, dt: number): void;

  /** The particle died or the listener was removed; {@link onUpdate} won't be called again. */
  abstract onDisabled(p: Particle): void;
}

/**
 * One particle, ported from the engine `Sandbox.Particle` (MIT). Particles are pooled and their vectors are stored as
 * scalar fields (`px`, `py`, `pz` for Position...) so simulating and drawing them never allocates; the
 * `position`/`velocity`/... accessors build {@link Vector3}s for gameplay code.
 */
export class Particle implements DynamicFloatContext {
  /** Position X. */
  px = 0;
  /** Position Y. */
  py = 0;
  /** Position Z. */
  pz = 0;

  /** Size X (sprite width scale). */
  sx = 5;
  /** Size Y (sprite height scale). */
  sy = 5;
  /** Size Z. */
  sz = 5;

  /** Velocity X, units per second. */
  vx = 0;
  /** Velocity Y. */
  vy = 0;
  /** Velocity Z. */
  vz = 0;

  /** Last non-zero velocity X, kept so velocity-aligned sprites keep their orientation when they stop. */
  lvx = 0;
  /** Last non-zero velocity Y. */
  lvy = 0;
  /** Last non-zero velocity Z. */
  lvz = 0;

  /** Color red (linear, may exceed 1). */
  r = 1;
  /** Color green. */
  g = 1;
  /** Color blue. */
  b = 1;
  /** Color alpha. */
  a = 1;

  /** Overlay color red. */
  overlayR = 1;
  /** Overlay color green. */
  overlayG = 1;
  /** Overlay color blue. */
  overlayB = 1;
  /** Overlay color alpha; 0 disables the overlay. */
  overlayA = 0;

  /** Opacity multiplier. */
  alpha = 1;

  /** When the particle was born (or will be, while delayed), in scene time. */
  bornTime = 0;

  /** Seconds simulated, scaled by the effect's time scales. */
  age = 0;

  /** Collision radius multiplier. */
  radius = 1;

  /** Pitch, degrees. */
  pitch = 0;
  /** Yaw, degrees. */
  yaw = 0;
  /** Roll, degrees. */
  roll = 0;

  /** Sprite sheet sequence index. */
  sequence = 0;

  /** Sheet time: x is the authored time, y accumulates speed, z is an extra offset. */
  sequenceTimeX = 0;
  /** Accumulated sheet time. */
  sequenceTimeY = 0;
  /** Sheet time offset. */
  sequenceTimeZ = 0;

  /** Steps simulated. */
  frame = 0;

  /** Pitch given at emission. */
  startPitch = 0;
  /** Yaw given at emission. */
  startYaw = 0;
  /** Roll given at emission. */
  startRoll = 0;

  /** Scale given at emission. */
  startScale = 1;

  /** Last collision position X. */
  hitX = 0;
  /** Last collision position Y. */
  hitY = 0;
  /** Last collision position Z. */
  hitZ = 0;

  /** Last collision normal X. */
  hitNormalX = 0;
  /** Last collision normal Y. */
  hitNormalY = 0;
  /** Last collision normal Z. */
  hitNormalZ = 0;

  /** When the particle last hit something. */
  hitTime = -1000;

  /** Last time the particle was resting on a surface. */
  lastHitTime = -1000;

  /** Emission position X. */
  startX = 0;
  /** Emission position Y. */
  startY = 0;
  /** Emission position Z. */
  startZ = 0;

  /** 0-1, how far through its life the particle is. */
  lifeDelta = 0;

  /** When the particle is scheduled to die. */
  deathTime = 0;

  /** Per-particle time scale. */
  timeScale = 1;

  /** Seed for per-particle randomness. */
  randomSeed = 0;

  /** A GameObject following the particle (follower prefab). */
  follower: GameObject | null = null;

  /** @internal Listeners have been enabled. */
  hasUpdated = false;

  /** @internal Reached the end of its life this step; removed in PostStep. */
  isDead = false;

  /** @internal Returned to the pool. */
  isReleased = false;

  /** @internal Bumped on every reuse so stale references can be detected. */
  generation = 0;

  /** @internal The particle's slot in its effect's GPU range while it waits for upload (see `ParticleGpuState`). */
  gpuSlot = -1;

  private data: Map<string, unknown> | null = null;
  private listeners: ParticleListener[] | null = null;

  /** Pooled particles waiting for reuse. */
  static readonly pool: Particle[] = [];

  /** Take a particle from the pool (or make one) and reset it (engine `Particle.Create`). */
  static create(): Particle {
    const p = Particle.pool.pop() ?? new Particle();
    p.randomSeed = Math.floor(Math.random() * 10001);
    p.bornTime = Time.now;
    p.age = 0;
    p.pitch = p.yaw = p.roll = 0;
    p.startPitch = p.startYaw = p.startRoll = 0;
    p.frame = 0;
    p.vx = p.vy = p.vz = 0;
    p.lvx = p.lvy = p.lvz = 0;
    p.r = p.g = p.b = p.a = 1;
    p.overlayR = p.overlayG = p.overlayB = 1;
    p.overlayA = 0;
    p.alpha = 1;
    p.sequence = 0;
    p.sequenceTimeX = p.sequenceTimeY = p.sequenceTimeZ = 0;
    p.sx = p.sy = p.sz = 5;
    p.startScale = 1;
    p.hitTime = -1000;
    p.lastHitTime = -1000;
    p.timeScale = 1;
    p.radius = 1;
    p.data?.clear();
    if (p.listeners)
      p.listeners.length = 0;

    p.follower = null;
    p.hasUpdated = false;
    p.isDead = false;
    p.isReleased = false;
    p.gpuSlot = -1;
    p.generation++;
    return p;
  }

  /** Position. */
  get position(): Vector3 {
    return new Vector3(this.px, this.py, this.pz);
  }

  set position(v: Vector3) {
    this.px = v.x;
    this.py = v.y;
    this.pz = v.z;
  }

  /** Velocity, units per second. */
  get velocity(): Vector3 {
    return new Vector3(this.vx, this.vy, this.vz);
  }

  set velocity(v: Vector3) {
    this.vx = v.x;
    this.vy = v.y;
    this.vz = v.z;
  }

  /** Size (x width, y height for sprites). */
  get size(): Vector3 {
    return new Vector3(this.sx, this.sy, this.sz);
  }

  set size(v: Vector3) {
    this.sx = v.x;
    this.sy = v.y;
    this.sz = v.z;
  }

  /** Rotation. */
  get angles(): Angles {
    return new Angles(this.pitch, this.yaw, this.roll);
  }

  set angles(v: Angles) {
    this.pitch = v.pitch;
    this.yaw = v.yaw;
    this.roll = v.roll;
  }

  /** Color (linear; HDR values above 1 are allowed). */
  get color(): Color {
    return new Color(this.r, this.g, this.b, this.a);
  }

  set color(c: Color) {
    this.r = c.r;
    this.g = c.g;
    this.b = c.b;
    this.a = c.a;
  }

  /** Overlay color, blended over the texture by its alpha. */
  get overlayColor(): Color {
    return new Color(this.overlayR, this.overlayG, this.overlayB, this.overlayA);
  }

  set overlayColor(c: Color) {
    this.overlayR = c.r;
    this.overlayG = c.g;
    this.overlayB = c.b;
    this.overlayA = c.a;
  }

  /** Where the particle was emitted. */
  get startPosition(): Vector3 {
    return new Vector3(this.startX, this.startY, this.startZ);
  }

  /** Last collision point. */
  get hitPosition(): Vector3 {
    return new Vector3(this.hitX, this.hitY, this.hitZ);
  }

  /** Last collision normal. */
  get hitNormal(): Vector3 {
    return new Vector3(this.hitNormalX, this.hitNormalY, this.hitNormalZ);
  }

  /** The particle's total lifetime: `deathTime - bornTime` (engine `LifeTimeRemaining`). */
  get lifeTimeRemaining(): number {
    return this.deathTime - this.bornTime;
  }

  /** Get an arbitrary data value. */
  get<T>(key: string): T | undefined {
    return this.data?.get(key.toLowerCase()) as T | undefined;
  }

  /** Set an arbitrary data value. */
  set<T>(key: string, value: T): void {
    this.data ??= new Map();
    this.data.set(key.toLowerCase(), value);
  }

  /** Bleed velocity off like ground friction (engine `ApplyDamping`: `Velocity.WithFriction( amount, 100 )`). */
  applyDamping(amount: number): void {
    const speed = Math.sqrt(this.vx * this.vx + this.vy * this.vy + this.vz * this.vz);
    if (speed < 0.01)
      return;

    const control = speed < 100 ? 100 : speed;
    let newSpeed = speed - control * amount;
    if (newSpeed < 0)
      newSpeed = 0;

    if (newSpeed === speed)
      return;

    const scale = newSpeed / speed;
    this.vx *= scale;
    this.vy *= scale;
    this.vz *= scale;
  }

  /** A fixed random 0-1 value for this particle and `seed` (engine `Particle.Rand`). */
  rand(seed = 0, line = 0): number {
    return floatDeterministic(this.randomSeed + line * 20 + seed);
  }

  /** Add a listener (engine `AddListener`). Enabled immediately when the particle is already running. */
  addListener(listener: ParticleListener, source: Component | null): void {
    if (source)
      listener.source = source;

    this.listeners ??= [];
    this.listeners.push(listener);

    if (this.hasUpdated) {
      listener.onEnabled(this);
      listener.onUpdate(this, 0.01);
    }
  }

  /** Remove a listener. */
  removeListener(listener: ParticleListener): void {
    const list = this.listeners;
    if (!list)
      return;

    const index = list.indexOf(listener);
    if (index >= 0)
      list.splice(index, 1);
  }

  /** @internal Enable every listener. */
  _onEnabled(): void {
    const list = this.listeners;
    if (!list)
      return;

    for (let i = 0; i < list.length; i++) {
      try {
        list[i].onEnabled(this);
      } catch (error) {
        Log.error("Particle listener failed in onEnabled", error);
      }
    }
  }

  /** @internal Update every listener. */
  _onUpdate(dt: number): void {
    const list = this.listeners;
    if (!list)
      return;

    for (let i = 0; i < list.length; i++) {
      try {
        list[i].onUpdate(this, dt);
      } catch (error) {
        Log.error("Particle listener failed in onUpdate", error);
      }
    }
  }

  /** @internal Disable and drop every listener. */
  _onDisabled(): void {
    const list = this.listeners;
    if (!list)
      return;

    for (let i = 0; i < list.length; i++) {
      try {
        list[i].onDisabled(this);
      } catch (error) {
        Log.error("Particle listener failed in onDisabled", error);
      }
    }

    list.length = 0;
  }

  /** @internal Disable the listeners `source` created (engine `DisableListenersForComponent`). */
  _disableListenersFor(source: Component): void {
    const list = this.listeners;
    if (!list)
      return;

    for (let i = 0; i < list.length; i++) {
      if (list[i].source !== source)
        continue;

      try {
        list[i].onDisabled(this);
      } catch (error) {
        Log.error("Particle listener failed in onDisabled", error);
      }

      list.splice(i, 1);
      i--;
    }
  }
}
