import { Component } from "../../core/component.ts";
import { GameObject, GameObjectFlags } from "../../core/gameobject.ts";
import { Log } from "../../core/log.ts";
import type { Scene } from "../../core/scene.ts";
import type { TagSet } from "../../core/tags.ts";
import { Time } from "../../core/time.ts";
import { property, register } from "../../core/type-library.ts";
import { BBox } from "../../math/bbox.ts";
import { Color } from "../../math/color.ts";
import type { ColorOut } from "../../math/gradient.ts";
import { Rotation } from "../../math/rotation.ts";
import { Transform } from "../../math/transform.ts";
import { Vector3 } from "../../math/vector3.ts";
import { Particle } from "./particle.ts";
import { ParticleGpuState, type ParticleGpuBackend } from "./particle-gpu-state.ts";
import { ParticleFloat, ParticleFloatEvaluation, ParticleFloatType, ParticleGradient, ParticleVector3 } from "./particle-values.ts";

/** Which clock an effect simulates with (engine `ParticleEffect.TimingMode`). */
export enum ParticleTimingMode {
  /** Game time, affected by the time scale. */
  GameTime,
  /** Real time. */
  RealTime,
}

/** World or emitter-local space (engine `ParticleEffect.SimulationSpace`). */
export enum ParticleSimulationSpace {
  /** World space. */
  World,
  /** Relative to the emitter GameObject. */
  Local,
}

/** What a {@link ParticleTrace} reports about a swept sphere. */
export interface ParticleTraceResult {
  /** Something was hit. */
  hit: boolean;
  /** Where the sphere stopped. */
  endX: number;
  endY: number;
  endZ: number;
  /** The contact point. */
  hitX: number;
  hitY: number;
  hitZ: number;
  /** The surface normal. */
  normalX: number;
  normalY: number;
  normalZ: number;
}

/**
 * Sweeps a sphere for particle collisions (engine uses `Scene.Trace`). The engine has no physics world, so
 * a game installs one with {@link ParticleEffect.trace}; without it colliding particles move freely.
 */
export type ParticleTrace = (effect: ParticleEffect, fromX: number, fromY: number, fromZ: number, toX: number, toY: number, toZ: number, radius: number, out: ParticleTraceResult) => void;

/** Scratch for transform maths in the hot loop. */
const tmp = new Float64Array(8);

/** Scratch color. */
const color: ColorOut = { r: 0, g: 0, b: 0, a: 0 };

/** Scratch trace result. */
const traceResult: ParticleTraceResult = { hit: false, endX: 0, endY: 0, endZ: 0, hitX: 0, hitY: 0, hitZ: 0, normalX: 0, normalY: 0, normalZ: 0 };

/** Rotate (x, y, z) by quaternion `q` (or its inverse) into `tmp[o..o+2]`. */
function rotate(q: Rotation, x: number, y: number, z: number, o: number, inverse = false): void {
  const qx = inverse ? -q.x : q.x, qy = inverse ? -q.y : q.y, qz = inverse ? -q.z : q.z, qw = q.w;
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  tmp[o] = x + qw * tx + (qy * tz - qz * ty);
  tmp[o + 1] = y + qw * ty + (qz * tx - qx * tz);
  tmp[o + 2] = z + qw * tz + (qx * ty - qy * tx);
}

/** Particles that died this step, reused across steps. */
const deadScratch: Particle[] = [];

/** Active effects per scene, so the particle system never scans the scene. */
const activeEffects = new WeakMap<Scene, Set<ParticleEffect>>();

/** Remove `fn` from a callback list. */
export function removeCallback<T>(list: T[], fn: T): void {
  const index = list.indexOf(fn);
  if (index >= 0)
    list.splice(index, 1);
}

/**
 * Defines and holds particles: the core of the particle system, ported from the engine `Sandbox.ParticleEffect`
 * (MIT). Emitters create particles, this simulates them every frame (see `ParticleGameSystem`) and renderers
 * draw them. Particles are pooled; simulating allocates nothing per particle.
 */
@register("Sandbox.ParticleEffect", { title: "Particle Effect", icon: "shower", category: "Effects" })
export class ParticleEffect extends Component {
  static override executeInEditor = true;

  /** Installed by a game with a physics world; sweeps colliding particles. */
  static trace: ParticleTrace | null = null;

  /**
   * Simulates eligible effects on the GPU (see {@link ParticleGpuBackend}); installed by the client renderer, null on
   * servers and in tests, where every effect simulates on the CPU.
   */
  static gpuBackend: ParticleGpuBackend | null = null;

  /** The maximum number of particles that can exist in this effect at once. */
  @property({ kind: "int", group: "Limits" }) maxParticles = 1000;

  /** The lifetime of each particle, in seconds. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Limits" }) lifetime = ParticleFloat.constant(1);

  /** Scales the simulation time for this effect. */
  @property({ group: "Time", range: { min: 0, max: 1 } }) timeScale = 1;

  /** How many seconds to pre-warm this effect by when creating. */
  @property({ group: "Time", range: { min: 0, max: 1 } }) preWarm = 0;

  /** The delay before a particle starts after being emitted, in seconds. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Time" }) startDelay = ParticleFloat.constant(0);

  /** Per-particle time scale multiplier. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Time" }) perParticleTimeScale = ParticleFloat.constant(1);

  /** How time is updated for this effect. */
  @property({ enum: ParticleTimingMode, group: "Time" }) timing = ParticleTimingMode.GameTime;

  /** Initial velocity, applied before any forces. */
  @property({ kind: "value", codec: ParticleVector3.codec, group: "Move" }) initialVelocity = new ParticleVector3();

  /** Random velocity in a random direction, given at creation. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Move", title: "Random Velocity" }) startVelocity = ParticleFloat.constant(0);

  /** Velocity damping over time. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Move" }) damping = ParticleFloat.constant(0);

  /** Moved by this every second, ignoring velocity, collisions and drag. */
  @property({ kind: "value", codec: ParticleVector3.codec, group: "Move" }) constantMovement = new ParticleVector3();

  /** 1 moves particles with the emitter GameObject, 0 leaves them in world space. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Move" }) localSpace = ParticleFloat.constant(0);

  /** Enables particle rotation. */
  @property({ group: "Rotation" }) applyRotation = false;

  /** Pitch over life. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Rotation" }) pitch = ParticleFloat.constant(0);

  /** Yaw over life. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Rotation" }) yaw = ParticleFloat.constant(0);

  /** Roll over life. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Rotation" }) roll = ParticleFloat.constant(0);

  /** Pitch given at emission, added to {@link pitch}. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Rotation", title: "Initial Pitch", optional: true }) initialPitch = ParticleFloat.constant(0);

  /** Yaw given at emission, added to {@link yaw}. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Rotation", title: "Initial Yaw", optional: true }) initialYaw = ParticleFloat.constant(0);

  /** Roll given at emission, added to {@link roll}. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Rotation", title: "Initial Roll", optional: true }) initialRoll = ParticleFloat.constant(0);

  /** Enables color. */
  @property({ group: "Color" }) applyColor = false;

  /** Enables alpha. */
  @property({ group: "Color" }) applyAlpha = false;

  /** Tint multiplied with the gradient. */
  @property({ group: "Color" }) tint: Color = Color.white;

  /** Color over life. */
  @property({ kind: "value", codec: ParticleGradient.codec, group: "Color" }) gradient = ParticleGradient.constant(Color.white);

  /** Brightness multiplier. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Color" }) brightness = ParticleFloat.constant(1);

  /** Opacity over life. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Color" }) alpha = ParticleFloat.constant(1);

  /** Enables size. */
  @property({ group: "Shape" }) applyShape = false;

  /** Scale over life. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Shape" }) scale = ParticleFloat.constant(1);

  /** Scale given at emission, multiplied with {@link scale}. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Shape", title: "Initial Scale", optional: true }) initialScale = ParticleFloat.constant(1);

  /** Stretch: negative widens, positive lengthens. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Shape" }) stretch = ParticleFloat.constant(0);

  /** Enables forces. */
  @property({ group: "Force" }) force = false;

  /** Constant force direction. */
  @property({ group: "Force" }) forceDirection: Vector3 = Vector3.zero;

  /** Force multiplier. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Force" }) forceScale = ParticleFloat.constant(1);

  /** Orbit around the emitter: pitch, yaw and roll degrees per second. */
  @property({ kind: "value", codec: ParticleVector3.codec, group: "Force" }) orbitalForce = new ParticleVector3();

  /** Pull toward the emitter. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Force" }) orbitalPull = ParticleFloat.constant(0);

  /** The space {@link forceDirection} is in. */
  @property({ enum: ParticleSimulationSpace, group: "Force", title: "Space" }) forceSpace = ParticleSimulationSpace.World;

  /** Enables collision (needs {@link ParticleEffect.trace}). */
  @property({ group: "Collision" }) collision = false;

  /** Chance a particle dies when it collides. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Collision" }) dieOnCollisionChance = ParticleFloat.constant(0);

  /** Collision radius. */
  @property({ group: "Collision" }) collisionRadius = 1;

  /** Tags ignored by collision. */
  @property({ kind: "tags", group: "Collision" }) collisionIgnore: TagSet | null = null;

  /** Bounciness on collision. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Collision" }) bounce = ParticleFloat.constant(1);

  /** Friction on collision. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Collision" }) friction = ParticleFloat.constant(1);

  /** Randomizes the bounce normal. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Collision" }) bumpiness = ParticleFloat.constant(0);

  /** Pushes physics objects that are hit. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Collision" }) pushStrength = ParticleFloat.constant(0);

  /** Enables sprite sheet animation. */
  @property({ group: "Sheet", title: "Sheet" }) sheetSequence = false;

  /** Which sequence to use. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Sheet" }) sequenceId = ParticleFloat.constant(0);

  /** The sequence time; 0-1 is one loop. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Sheet" }) sequenceTime = ParticleFloat.constant(1);

  /** Added to the sequence time every second. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Sheet" }) sequenceSpeed = ParticleFloat.constant(1);

  /** Snap to the nearest frame instead of blending. */
  @property({ group: "Sheet", title: "Snap To Frame" }) snapToFrame = false;

  /** Scale the sequence speed by the particle's lifetime, so a speed of 1 plays the sequence once over its life. */
  @property({ group: "Sheet", title: "Fit To Lifetime", optional: true }) sequenceFitToLifetime = false;

  /** Enables follower and collision prefabs. */
  @property({ group: "Prefab" }) usePrefabFeature = false;

  /** Prefabs to follow particles; one is picked at random. */
  @property({ kind: "array", of: "gameobject", group: "Prefab" }) followerPrefab: GameObject[] | null = null;

  /** Chance a particle gets a follower. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Prefab", title: "Spawn Chance" }) followerPrefabChance = ParticleFloat.constant(1);

  /** Destroy the follower when its particle dies. */
  @property({ group: "Prefab", title: "Kill on death" }) followerPrefabKill = true;

  /** Prefabs spawned on collision; one is picked at random. */
  @property({ kind: "array", of: "gameobject", group: "Prefab" }) collisionPrefab: GameObject[] | null = null;

  /** Align collision prefabs with the surface. */
  @property({ group: "Prefab", title: "Align With Surface" }) collisionPrefabAlign = false;

  /** Yaw added to aligned collision prefabs. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Prefab", title: "Rotation" }) collisionPrefabRotation = ParticleFloat.constant(0);

  /** Chance a collision spawns a prefab. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Prefab", title: "Spawn Chance" }) collisionPrefabChance = ParticleFloat.constant(1);

  /** Live particles, simulated and drawn. */
  readonly particles: Particle[] = [];

  /** Emitted particles waiting for their start delay. */
  readonly delayedParticles: Particle[] = [];

  /** Pauses simulation. */
  paused = false;

  /** Called before particles are stepped, with the step's delta. Emitters hook this. */
  readonly onPreStep: Array<(delta: number) => void> = [];

  /** Called after particles are stepped. Renderers hook this. */
  readonly onPostStep: Array<(delta: number) => void> = [];

  /** Called for each particle after it is stepped, with its life delta. */
  readonly onStep: Array<(p: Particle, lifeDelta: number) => void> = [];

  /** Called when a particle becomes live. */
  readonly onParticleCreated: Array<(p: Particle) => void> = [];

  /** Called when a particle is destroyed. */
  readonly onParticleDestroyed: Array<(p: Particle) => void> = [];

  /** Center of {@link particleBounds}: the emitter's position at the last step. */
  boundsCenter = Vector3.zero;

  /** Half the size of {@link particleBounds}: the furthest particle's distance from the emitter. */
  boundsExtent = 16;

  /** The largest particle size at the last step. */
  maxParticleSize = 1;

  private isWarmed = false;
  private lastTransform = Transform.identity;
  private worldTx = Transform.identity;
  private timeDelta = 0;
  private parentMoved = false;
  private worldForceX = 0;
  private worldForceY = 0;
  private worldForceZ = 0;
  private maxDistance = 15;
  private maxSize = 1;
  private registeredIn: Scene | null = null;

  /** Editor-only follower/collision prefabs, destroyed by {@link clear}. */
  private spawnedObjects: GameObject[] | null = null;

  /** @internal Set while this effect's particles simulate on the GPU (see {@link gpuBackend}). */
  _gpu: ParticleGpuState | null = null;

  /** Total live and delayed particles. */
  get particleCount(): number {
    return this.particles.length + this.delayedParticles.length + (this._gpu?.live ?? 0);
  }

  /** Live particles, on the CPU ({@link particles}) or the GPU; delayed ones are not counted. */
  get liveParticleCount(): number {
    return this.particles.length + (this._gpu?.live ?? 0);
  }

  /** Whether this effect's particles are simulated on the GPU, so {@link particles} stays empty. */
  get isGpuSimulated(): boolean {
    return this._gpu !== null;
  }

  /** At {@link maxParticles}. */
  get isFull(): boolean {
    return this.particleCount >= this.maxParticles;
  }

  /** Box around every live particle (engine `ParticleBounds`). */
  get particleBounds(): BBox {
    return BBox.fromPositionAndSize(this.boundsCenter, this.boundsExtent * 2);
  }

  /** Engine `ITintable.Color`. */
  get color(): Color {
    return this.tint;
  }

  set color(value: Color) {
    this.tint = value;
  }

  /** Engine `ITemporaryEffect.IsActive`: there are particles. */
  get isTemporaryEffectActive(): boolean {
    return this.particleCount > 0;
  }

  /** Every active effect in `scene`, maintained as effects are enabled and disabled. */
  static activeIn(scene: Scene): ReadonlySet<ParticleEffect> | undefined {
    return activeEffects.get(scene);
  }

  protected override onEnabled(): void {
    this.isWarmed = false;
    this.lastTransform = this.worldTransform;

    const scene = this.scene;
    if (scene) {
      let set = activeEffects.get(scene);
      if (!set) {
        set = new Set();
        activeEffects.set(scene, set);
      }

      set.add(this);
      this.registeredIn = scene;
    }
  }

  protected override onDisabled(): void {
    if (this.registeredIn) {
      activeEffects.get(this.registeredIn)?.delete(this);
      this.registeredIn = null;
    }

    this.clear();
  }

  /** Remove every particle. */
  clear(): void {
    for (const p of [...this.particles])
      if (this.particles.includes(p))
        this.terminate(p);

    this.particles.length = 0;
    this.delayedParticles.length = 0;
    this.releaseGpu();

    if (this.spawnedObjects) {
      for (const go of this.spawnedObjects)
        if (go.isValid)
          go.destroy();

      this.spawnedObjects.length = 0;
    }
  }

  /** Restart every emitter on this object and its descendants. */
  resetEmitters(): void {
    this.gameObject.traverse((go) => {
      for (const c of go.components)
        if (c.active && typeof (c as { resetEmitter?: unknown }).resetEmitter === "function")
          (c as unknown as { resetEmitter(): void }).resetEmitter();
    });
  }

  /** Step the simulation by `timeDelta` seconds. */
  step(timeDelta: number): void {
    this._preStep(timeDelta);
    for (let i = 0; i < this.particles.length; i++)
      this._updateParticle(this.particles[i]);

    this._postStep();
  }

  /** @internal Pre-warm once after enabling (engine `TryPreWarm`). */
  _tryPreWarm(): void {
    if (this.isWarmed)
      return;

    this.isWarmed = true;
    let timeStep = 0.2;
    if (this.preWarm < timeStep)
      timeStep = this.preWarm;

    if (timeStep <= 0)
      return;

    for (let t = 0; t < this.preWarm; t += timeStep)
      this.step(timeStep);
  }

  /** @internal Begin a step: cache transforms, run emitters, promote delayed particles. */
  _preStep(timeDelta: number): void {
    this.maxDistance = 15;
    this.maxSize = 1;
    this.timeDelta = this.paused ? 0 : timeDelta * this.timeScale;
    const worldTx = this.worldTransform;
    this.worldTx = worldTx;

    if (this.forceSpace === ParticleSimulationSpace.Local) {
      const d = this.forceDirection;
      rotate(worldTx.rotation, d.x, d.y, d.z, 0);
      this.worldForceX = tmp[0];
      this.worldForceY = tmp[1];
      this.worldForceZ = tmp[2];
    }

    const last = this.lastTransform;
    this.parentMoved = !(last.position.equals(worldTx.position) && last.rotation.equals(worldTx.rotation) && last.scale.equals(worldTx.scale));

    this.updateGpuMode();
    this._gpu?.beginStep(this.timeDelta);

    const callbacks = this.onPreStep;
    for (let i = 0; i < callbacks.length; i++)
      callbacks[i](this.timeDelta);

    this.runDelayedParticles();
  }

  /** @internal Simulate one particle (engine `UpdateParticle`). */
  _updateParticle(p: Particle): void {
    // Re-evaluated every step to support live edits.
    p.deathTime = p.bornTime + this.lifetime.evaluate(p.rand(155, 100), p.rand(145, 100));

    const delta = remap01(p.bornTime + p.age, p.bornTime, p.deathTime);
    p.lifeDelta = delta;

    const timeScale = this.perParticleTimeScale.evaluateFor(p, 3355) * this.timeDelta * p.timeScale;
    const frame = p.frame;

    p.age += timeScale;
    p.frame++;

    if (p.lifeDelta < 0)
      return;

    const damping = this.damping.evaluateFor(p, 8234);
    const forceScale = this.forceScale.evaluateFor(p, 7723);
    let localSpace = this.localSpace.evaluateFor(p, 254);
    localSpace = localSpace < 0 ? 0 : localSpace > 1 ? 1 : localSpace;
    const worldTx = this.worldTx;

    if (this.parentMoved && frame > 0 && Math.abs(localSpace) > 0.0001)
      this.applyLocalSpaceMovement(p, localSpace, this.lastTransform, worldTx);

    p.applyDamping(damping * timeScale);

    const stepCallbacks = this.onStep;
    for (let i = 0; i < stepCallbacks.length; i++)
      stepCallbacks[i](p, p.lifeDelta);

    if (this.force && forceScale !== 0) {
      const dir = this.forceDirection;
      if (Math.abs(dir.x) > 0.0001 || Math.abs(dir.y) > 0.0001 || Math.abs(dir.z) > 0.0001) {
        const local = this.forceSpace === ParticleSimulationSpace.Local;
        const k = forceScale * timeScale;
        p.vx += k * (local ? this.worldForceX : dir.x);
        p.vy += k * (local ? this.worldForceY : dir.y);
        p.vz += k * (local ? this.worldForceZ : dir.z);
      }

      if (!this.orbitalForce.isNearlyZero()) {
        const orbital = this.orbitalForce;
        const fp = orbital.x.evaluate(delta, p.rand(8363));
        const fy = orbital.y.evaluate(delta, p.rand(5216));
        const fr = orbital.z.evaluate(delta, p.rand(2323));
        let ox = worldTx.position.x - p.px, oy = worldTx.position.y - p.py, oz = worldTx.position.z - p.pz;
        const len = Math.sqrt(ox * ox + oy * oy + oz * oz);
        if (len > 0.0001) {
          ox /= len;
          oy /= len;
          oz /= len;
        }

        quaternionFromAngles(fp, fy, fr, 4);
        rotateBy(tmp[4], tmp[5], tmp[6], tmp[7], ox, oy, oz, 0);
        const k = forceScale * timeScale;
        p.vx += k * (ox - tmp[0]);
        p.vy += k * (oy - tmp[1]);
        p.vz += k * (oz - tmp[2]);
      }

      if (!this.orbitalPull.isNearlyZero()) {
        const k = forceScale * timeScale * this.orbitalPull.evaluate(delta, p.rand(4333)) / 100;
        p.vx += (worldTx.position.x - p.px) * k;
        p.vy += (worldTx.position.y - p.py) * k;
        p.vz += (worldTx.position.z - p.pz) * k;
      }
    }

    if (!this.constantMovement.isNearlyZero()) {
      const movement = this.constantMovement;
      const cx = movement.x.evaluate(delta, p.rand(4395)) * this.timeDelta;
      const cy = movement.y.evaluate(delta, p.rand(4396)) * this.timeDelta;
      const cz = movement.z.evaluate(delta, p.rand(4397)) * this.timeDelta;
      const length = Math.sqrt(cx * cx + cy * cy + cz * cz);
      rotate(worldTx.rotation, cx, cy, cz, 0);
      p.px += cx + (tmp[0] * length - cx) * localSpace;
      p.py += cy + (tmp[1] * length - cy) * localSpace;
      p.pz += cz + (tmp[2] * length - cz) * localSpace;
    }

    if (this.collision && ParticleEffect.trace) {
      const bounce = this.bounce.evaluateFor(p, 3478);
      const friction = this.friction.evaluateFor(p, 7579);
      const bumpiness = this.bumpiness.evaluateFor(p, 2380);
      const die = this.dieOnCollisionChance.evaluateFor(p, 4582) > Math.random();
      this.moveWithCollision(p, bounce, friction, bumpiness, die, timeScale, Math.max(0.01, this.collisionRadius));
    } else {
      p.px += p.vx * timeScale;
      p.py += p.vy * timeScale;
      p.pz += p.vz * timeScale;
    }

    if (this.applyColor) {
      const brightness = this.brightness.evaluateFor(p, 4626);
      this.gradient.evaluateForInto(p, 8752, color);
      const tint = this.tint;
      p.r = tint.r * color.r * brightness;
      p.g = tint.g * color.g * brightness;
      p.b = tint.b * color.b * brightness;
      p.a = tint.a * color.a;
    }

    if (this.applyAlpha)
      p.alpha = this.alpha.evaluateFor(p, 8525);

    if (this.applyShape) {
      const size = p.startScale * this.scale.evaluateFor(p, 6211);
      p.sx = p.sy = p.sz = size;

      const aspect = this.stretch.evaluateFor(p, 62415);
      if (aspect < 0)
        p.sx *= remap(aspect, 0, -1, 1, 2, false);
      else if (aspect > 0)
        p.sy *= remap(aspect, 0, 1, 1, 2, false);
    }

    if (this.applyRotation) {
      p.pitch = p.startPitch + this.pitch.evaluateFor(p, 2363);
      p.yaw = p.startYaw + this.yaw.evaluateFor(p, 8762);
      p.roll = p.startRoll + this.roll.evaluateFor(p, 3675);
    }

    if (this.sheetSequence) {
      p.sequenceTimeX = this.sequenceTime.evaluateFor(p, 7234);

      let sequenceSpeed = this.sequenceSpeed.evaluateFor(p, 1351) * timeScale;
      const lifetime = p.lifeTimeRemaining;
      if (this.sequenceFitToLifetime && lifetime > 0)
        sequenceSpeed /= lifetime;

      p.sequenceTimeY += sequenceSpeed;
      p.sequence = Math.trunc(this.sequenceId.evaluateFor(p, 1051));
    }

    if (delta >= 1) {
      p.isDead = true;
      if (p.hasUpdated) {
        p.hasUpdated = false;
        p._onDisabled();
      }

      return;
    }

    if (!p.hasUpdated) {
      p.hasUpdated = true;
      p._onEnabled();
    }

    p._onUpdate(delta);

    if (p.follower?.isValid)
      p.follower.worldTransform = new Transform(new Vector3(p.px, p.py, p.pz), Rotation.from(p.pitch, p.yaw, p.roll), p.follower.worldScale);

    const ex = worldTx.position.x - p.px, ey = worldTx.position.y - p.py, ez = worldTx.position.z - p.pz;
    const distance = Math.trunc(Math.sqrt(ex * ex + ey * ey + ez * ez));
    if (this.maxDistance <= distance)
      this.maxDistance = distance;

    const size = Math.trunc(Math.max(p.sx, p.sy));
    if (this.maxSize <= size)
      this.maxSize = size;
  }

  /** @internal Finish a step: remove dead particles, update bounds, notify renderers. */
  _postStep(): void {
    this._gpu?.recount();
    const particles = this.particles;
    const dead = deadScratch;
    dead.length = 0;
    for (let i = 0; i < particles.length; i++)
      if (particles[i].isDead)
        dead.push(particles[i]);

    if (dead.length > 0) {
      // Release first (callbacks may inspect or terminate particles), then compact in one pass.
      for (let i = 0; i < dead.length; i++)
        this.releaseParticle(dead[i]);

      let write = 0;
      for (let read = 0; read < particles.length; read++) {
        const p = particles[read];
        if (!p.isReleased)
          particles[write++] = p;
      }

      particles.length = write;
      dead.length = 0;
    }

    this.boundsCenter = this.worldTx.position;
    this.boundsExtent = this.maxDistance;
    this.maxParticleSize = this.maxSize;

    const callbacks = this.onPostStep;
    for (let i = 0; i < callbacks.length; i++)
      callbacks[i](this.timeDelta);

    this.lastTransform = this.worldTransform;
  }

  /**
   * Emit a particle at `position` (engine `Emit`). `delta` is the emission's place in its burst or emitter life
   * (0 first, 1 last), used to evaluate start values. The caller obeys {@link maxParticles}.
   */
  emit(position: Vector3, delta: number): Particle {
    return this.emitAt(position.x, position.y, position.z, delta);
  }

  /** {@link emit} at scalar coordinates, without allocating. */
  emitAt(x: number, y: number, z: number, delta: number): Particle {
    let localSpace = this.localSpace.evaluate(0, 254);
    localSpace = localSpace < 0 ? 0 : localSpace > 1 ? 1 : localSpace;
    const delay = this.startDelay.evaluate(delta, Math.random());

    const p = Particle.create();
    p.px = p.startX = x;
    p.py = p.startY = y;
    p.pz = p.startZ = z;
    p.radius = 1;

    // Vector3.Random.Normal: a uniform random direction (scaled inside the unit sphere, then normalized).
    randomInSphere(0);
    let rx = tmp[0], ry = tmp[1], rz = tmp[2];
    const rl = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (rl > 0.0001) {
      rx /= rl;
      ry /= rl;
      rz /= rl;
    }

    const startVelocity = this.startVelocity.evaluate(delta, Math.random());
    p.vx = rx * startVelocity;
    p.vy = ry * startVelocity;
    p.vz = rz * startVelocity;

    const iv = this.initialVelocity;
    const ivx = iv.x.evaluate(delta, Math.random()), ivy = iv.y.evaluate(delta, Math.random()), ivz = iv.z.evaluate(delta, Math.random());
    if (ivx !== 0 || ivy !== 0 || ivz !== 0) {
      const length = Math.sqrt(ivx * ivx + ivy * ivy + ivz * ivz);
      rotate(this.worldRotation, ivx, ivy, ivz, 0);
      p.vx += ivx + (tmp[0] * length - ivx) * localSpace;
      p.vy += ivy + (tmp[1] * length - ivy) * localSpace;
      p.vz += ivz + (tmp[2] * length - ivz) * localSpace;
    }

    if (this.applyRotation) {
      p.startPitch = this.initialPitch.evaluate(delta, Math.random());
      p.startYaw = this.initialYaw.evaluate(delta, Math.random());
      p.startRoll = this.initialRoll.evaluate(delta, Math.random());
      p.pitch = p.startPitch;
      p.yaw = p.startYaw;
      p.roll = p.startRoll;
    }

    if (this.applyShape) {
      p.startScale = this.initialScale.evaluate(delta, Math.random());
      p.sx = p.sy = p.sz = p.startScale;
    }

    p.bornTime += delay;
    p.deathTime = p.bornTime + this.lifetime.evaluate(delta, p.rand(145, 100));

    if (this.usePrefabFeature && this.followerPrefabChance.evaluate(delta, Math.random()) > Math.random()) {
      const list = this.followerPrefab;
      const source = list && list.length ? list[Math.floor(Math.random() * list.length)] : null;
      if (source?.isValid) {
        const follower = source.clone({ parent: this.scene, position: new Vector3(x, y, z), rotation: Rotation.from(p.pitch, p.yaw, p.roll) });
        follower.flags |= GameObjectFlags.Hidden | GameObjectFlags.NotSaved;
        p.follower = follower;
        if (this.scene?.isEditor)
          (this.spawnedObjects ??= []).push(follower);
      }
    }

    if (delay > 0) {
      this.delayedParticles.push(p);
    } else {
      this.makeLive(p);
    }

    return p;
  }

  /**
   * Whether this effect can simulate on the GPU as far as the effect itself goes (the backend also checks its
   * renderer): nothing on the CPU watches individual particles (controllers, lights, models, trails and
   * `onStep`/`onParticleDestroyed` listeners), no collision, prefabs or local space, and lifetimes the CPU can
   * predict. Outside the editor only, so live edits keep their CPU preview.
   */
  _gpuCompatible(): boolean {
    if (this.scene?.isEditor || this.onStep.length > 0 || this.onParticleDestroyed.length > 0)
      return false;

    // Exactly the one renderer's created and post-step callbacks.
    if (this.onParticleCreated.length !== 1 || this.onPostStep.length !== 1)
      return false;

    if ((this.collision && ParticleEffect.trace) || this.usePrefabFeature)
      return false;

    const local = this.localSpace;
    if (local.type !== ParticleFloatType.Constant || local.constantA !== 0)
      return false;

    if (this.lifetime.evaluation === ParticleFloatEvaluation.Frame && this.lifetime.type !== ParticleFloatType.Constant)
      return false;

    const timeScale = this.perParticleTimeScale;
    return timeScale.type === ParticleFloatType.Constant || timeScale.evaluation === ParticleFloatEvaluation.Seed;
  }

  /** A born particle joins the simulation: the CPU list, or the GPU upload queue. */
  private makeLive(p: Particle): void {
    const gpu = this._gpu;
    if (gpu) {
      // _updateParticle's deathTime and time scale, which stay fixed for a GPU-eligible effect.
      const lifetime = this.lifetime.evaluate(p.rand(155, 100), p.rand(145, 100));
      p.deathTime = p.bornTime + lifetime;
      gpu.spawn(p, lifetime, this.perParticleTimeScale.evaluateFor(p, 3355) * p.timeScale);
      this.notifyCreated(p);
      return;
    }

    this.particles.push(p);
    this.notifyCreated(p);
  }

  /** Switch between CPU and GPU simulation while the effect has no particles. */
  private updateGpuMode(): void {
    const backend = ParticleEffect.gpuBackend;
    const gpu = this._gpu;
    if (gpu) {
      if (gpu.live > 0 || this.delayedParticles.length > 0)
        return;

      if (backend?.accepts(this) && gpu.capacity === Math.max(1, Math.trunc(this.maxParticles)))
        return;

      this.releaseGpu();
    }

    if (!backend || this.particles.length > 0 || this.delayedParticles.length > 0 || !backend.accepts(this))
      return;

    this._gpu = new ParticleGpuState(Math.max(1, Math.trunc(this.maxParticles)));
  }

  /** Stop simulating on the GPU: drop the GPU particles and let the backend free their slots. */
  private releaseGpu(): void {
    const gpu = this._gpu;
    if (!gpu)
      return;

    ParticleEffect.gpuBackend?.release(this);
    gpu.clear();
    this._gpu = null;
  }

  /** Remove a particle now. */
  terminate(p: Particle): void {
    if (!this.releaseParticle(p))
      return;

    const index = this.particles.indexOf(p);
    if (index >= 0)
      this.particles.splice(index, 1);
  }

  /** @internal Drop listeners a controller or renderer created (engine `OnControllerDisabled`). */
  _onControllerDisabled(source: Component): void {
    for (const p of this.particles)
      p._disableListenersFor(source);
  }

  private notifyCreated(p: Particle): void {
    const callbacks = this.onParticleCreated;
    for (let i = 0; i < callbacks.length; i++) {
      try {
        callbacks[i](p);
      } catch (error) {
        Log.warning("OnParticleCreated failed", error);
      }
    }
  }

  private runDelayedParticles(): void {
    const delayed = this.delayedParticles;
    for (let i = delayed.length - 1; i >= 0; i--) {
      const p = delayed[i];
      if (p.bornTime > Time.now)
        continue;

      delayed.splice(i, 1);
      this.makeLive(p);
    }
  }

  /** Tear down a particle and return it to the pool. Does not touch {@link particles}. */
  private releaseParticle(p: Particle): boolean {
    if (p.isReleased)
      return false;

    p.isReleased = true;
    if (p.hasUpdated) {
      p.hasUpdated = false;
      p._onDisabled();
    }

    if (p.follower) {
      if (p.follower.isValid)
        p.follower.destroy();

      p.follower = null;
    }

    const callbacks = this.onParticleDestroyed;
    for (let i = 0; i < callbacks.length; i++) {
      try {
        callbacks[i](p);
      } catch (error) {
        Log.warning("OnParticleDestroyed failed", error);
      }
    }

    if (Particle.pool.length < 4096)
      Particle.pool.push(p);

    return true;
  }

  /** Carry a particle from `lastTx` into `worldTx` and lerp toward it by `localSpace` (engine `ApplyLocalSpaceMovement`). */
  private applyLocalSpaceMovement(p: Particle, localSpace: number, lastTx: Transform, worldTx: Transform): void {
    const lp = lastTx.position, ls = lastTx.scale, wp = worldTx.position, ws = worldTx.scale;

    rotate(lastTx.rotation, p.px - lp.x, p.py - lp.y, p.pz - lp.z, 0, true);
    rotate(worldTx.rotation, (tmp[0] / ls.x) * ws.x, (tmp[1] / ls.y) * ws.y, (tmp[2] / ls.z) * ws.z, 0);
    const wx = wp.x + tmp[0], wy = wp.y + tmp[1], wz = wp.z + tmp[2];

    const speed = Math.sqrt(p.vx * p.vx + p.vy * p.vy + p.vz * p.vz);
    let nx = p.vx, ny = p.vy, nz = p.vz;
    if (speed > 0.0001) {
      nx /= speed;
      ny /= speed;
      nz /= speed;
    }

    rotate(lastTx.rotation, nx, ny, nz, 0, true);
    rotate(worldTx.rotation, tmp[0], tmp[1], tmp[2], 0);

    p.px += (wx - p.px) * localSpace;
    p.py += (wy - p.py) * localSpace;
    p.pz += (wz - p.pz) * localSpace;
    p.vx += (tmp[0] * speed - p.vx) * localSpace;
    p.vy += (tmp[1] * speed - p.vy) * localSpace;
    p.vz += (tmp[2] * speed - p.vz) * localSpace;
  }

  /** Move with collision through {@link ParticleEffect.trace} (engine `Particle.MoveWithCollision`). */
  private moveWithCollision(p: Particle, bounce: number, friction: number, bumpiness: number, die: boolean, dt: number, radius: number): void {
    const trace = ParticleEffect.trace!;
    const now = Time.now;
    const surfaceOffset = 0.1;

    if (p.hitTime > 0) {
      const dx = p.hitX - p.px, dy = p.hitY - p.py, dz = p.hitZ - p.pz;
      if (p.hitTime < now - 0.1 || dx * dx + dy * dy + dz * dz > 256) {
        trace(this, p.px, p.py, p.pz, p.px - p.hitNormalX * surfaceOffset * 2, p.py - p.hitNormalY * surfaceOffset * 2, p.pz - p.hitNormalZ * surfaceOffset * 2, radius * p.radius, traceResult);
        if (traceResult.hit) {
          p.hitX = traceResult.hitX;
          p.hitY = traceResult.hitY;
          p.hitZ = traceResult.hitZ;
          p.hitNormalX = traceResult.normalX;
          p.hitNormalY = traceResult.normalY;
          p.hitNormalZ = traceResult.normalZ;
          p.hitTime = now;
        } else {
          p.hitTime = 0;
          p.hitX = p.hitY = p.hitZ = 0;
          p.hitNormalX = p.hitNormalY = p.hitNormalZ = 0;
        }
      }

      if (p.hitTime > 0) {
        p.lastHitTime = now;
        const d = p.vx * p.hitNormalX + p.vy * p.hitNormalY + p.vz * p.hitNormalZ;
        p.vx -= p.hitNormalX * d;
        p.vy -= p.hitNormalY * d;
        p.vz -= p.hitNormalZ * d;
      }
    }

    if (p.lastHitTime > now - 0.03)
      p.applyDamping(friction * dt * 5);

    const tx = p.px + p.vx * dt, ty = p.py + p.vy * dt, tz = p.pz + p.vz * dt;
    trace(this, p.px, p.py, p.pz, tx, ty, tz, radius * p.radius, traceResult);
    if (!traceResult.hit) {
      p.px = tx;
      p.py = ty;
      p.pz = tz;
      return;
    }

    if (die)
      p.age = Number.MAX_VALUE;

    p.hitX = traceResult.hitX;
    p.hitY = traceResult.hitY;
    p.hitZ = traceResult.hitZ;
    p.hitNormalX = traceResult.normalX;
    p.hitNormalY = traceResult.normalY;
    p.hitNormalZ = traceResult.normalZ;
    p.hitTime = now;

    const speed = Math.sqrt(p.vx * p.vx + p.vy * p.vy + p.vz * p.vz);
    let sx = traceResult.normalX, sy = traceResult.normalY, sz = traceResult.normalZ;
    if (speed > 10 && bumpiness > 0) {
      randomInSphere(0);
      sx += tmp[0] * bumpiness * 0.5;
      sy += tmp[1] * bumpiness * 0.5;
      sz += tmp[2] * bumpiness * 0.5;
    }

    const d = (p.vx * sx + p.vy * sy + p.vz * sz) * (1 + bounce);
    let rx = p.vx - sx * d, ry = p.vy - sy * d, rz = p.vz - sz * d;
    const rl = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (rl > 0.0001) {
      rx /= rl;
      ry /= rl;
      rz /= rl;
    }

    p.vx = rx * speed;
    p.vy = ry * speed;
    p.vz = rz * speed;

    if (bounce > 0 && p.vx * traceResult.normalX + p.vy * traceResult.normalY + p.vz * traceResult.normalZ > 5)
      p.hitTime = 0;

    p.px = traceResult.endX;
    p.py = traceResult.endY;
    p.pz = traceResult.endZ;
  }
}

/** Engine `MathX.Remap( value, low, high )`: clamped 0-1, and 0 when the range is degenerate. */
function remap01(value: number, low: number, high: number): number {
  if (Math.abs(high - low) < 0.0001)
    return 0;

  const v = (value - low) / (high - low);
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Engine `MathX.Remap( value, oldLow, oldHigh, newLow, newHigh, clamp )`. */
export function remap(value: number, oldLow: number, oldHigh: number, newLow: number, newHigh: number, clamp: boolean): number {
  if (Math.abs(oldHigh - oldLow) < 0.0001)
    return clamp ? newLow : value;

  let v = newLow + ((value - oldLow) * (newHigh - newLow)) / (oldHigh - oldLow);
  if (clamp) {
    const lo = Math.min(newLow, newHigh), hi = Math.max(newLow, newHigh);
    v = v < lo ? lo : v > hi ? hi : v;
  }

  return v;
}

/** A uniform random point in the unit sphere into `tmp[o..o+2]` (engine `Vector3.Random`). */
export function randomInSphere(o: number): void {
  const z = Math.random() * 2 - 1;
  const angle = Math.random() * Math.PI * 2 - Math.PI;
  const xy = Math.sqrt(1 - z * z);
  const r = Math.cbrt(Math.random());
  tmp[o] = Math.cos(angle) * xy * r;
  tmp[o + 1] = Math.sin(angle) * xy * r;
  tmp[o + 2] = z * r;
}

/** Source `AngleQuaternion` into `tmp[o..o+3]` (x, y, z, w). */
function quaternionFromAngles(pitch: number, yaw: number, roll: number, o: number): void {
  const deg = Math.PI / 360;
  const sp = Math.sin(pitch * deg), cp = Math.cos(pitch * deg);
  const sy = Math.sin(yaw * deg), cy = Math.cos(yaw * deg);
  const sr = Math.sin(roll * deg), cr = Math.cos(roll * deg);
  tmp[o] = sr * cp * cy - cr * sp * sy;
  tmp[o + 1] = cr * sp * cy + sr * cp * sy;
  tmp[o + 2] = cr * cp * sy - sr * sp * cy;
  tmp[o + 3] = cr * cp * cy + sr * sp * sy;
}

/** Rotate (x, y, z) by quaternion components into `tmp[o..o+2]`. */
function rotateBy(qx: number, qy: number, qz: number, qw: number, x: number, y: number, z: number, o: number): void {
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  tmp[o] = x + qw * tx + (qy * tz - qz * ty);
  tmp[o + 1] = y + qw * ty + (qz * tx - qx * tz);
  tmp[o + 2] = z + qw * tz + (qx * ty - qy * tx);
}

/** Scratch shared with emitters: a random direction or point. */
export const particleScratch = tmp;
