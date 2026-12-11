import { Component } from "../../core/component.ts";
import type { GameObject } from "../../core/gameobject.ts";
import { Log } from "../../core/log.ts";
import { property, register } from "../../core/type-library.ts";
import { BBox } from "../../math/bbox.ts";
import { Color } from "../../math/color.ts";
import { Rotation } from "../../math/rotation.ts";
import { Transform } from "../../math/transform.ts";
import { Vector3 } from "../../math/vector3.ts";
import { Gizmo } from "../../render/gizmo.ts";
import { ModelRenderer } from "../rendering.ts";
import { ParticleEffect, particleScratch, randomInSphere, remap, removeCallback } from "./particle-effect.ts";
import { ParticleFloat } from "./particle-values.ts";
import type { Particle } from "./particle.ts";

const tmp = particleScratch;

/** Seconds a finished one-shot effect rests before the editor replays it. */
const EDITOR_REPLAY_DELAY = 1;

/** Rotate (x, y, z) by `q` into `out[0..2]`. */
function rotateInto(q: Rotation, x: number, y: number, z: number, out: Float64Array, o = 0): void {
  const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  out[o] = x + qw * tx + (qy * tz - qz * ty);
  out[o + 1] = y + qw * ty + (qz * tx - qx * tz);
  out[o + 2] = z + qw * tz + (qx * ty - qy * tx);
}

/** A random float in [min, max) (engine `Random.Shared.Float( min, max )`). */
function randomFloat(min = 0, max = 1): number {
  return min + (max - min) * Math.random();
}

/**
 * Creates particles for the {@link ParticleEffect} on its GameObject or an ancestor, ported from the engine
 * `Sandbox.ParticleEmitter` (MIT): an initial burst, a rate over time and a rate over distance, for a duration,
 * optionally looping. In the editor a finished one-shot effect replays after a short rest so it keeps previewing.
 */
export abstract class ParticleEmitter extends Component {
  static override executeInEditor = true;

  /** Restart after finishing. */
  @property({ group: "Emitter" }) loop = true;

  /** Destroy the GameObject when a non-looping emitter finishes and its particles are gone. */
  @property({ group: "Emitter" }) destroyOnEnd = false;

  /** How long the emitter runs for, after the delay. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Emitter" }) duration = ParticleFloat.constant(10);

  /** Seconds to wait before starting. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Emitter" }) delay = ParticleFloat.constant(0);

  /** Particles emitted at once when the emitter starts. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Emitter", title: "Initial Burst", range: { min: 0, max: 1000 } }) burst = ParticleFloat.constant(100);

  /** Particles emitted per second. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Emitter", range: { min: 0, max: 1000 } }) rate = ParticleFloat.constant(0);

  /** Particles emitted per 100 units moved. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Emitter", range: { min: 0, max: 1000 } }) rateOverDistance = ParticleFloat.constant(0);

  /** 0-1 through the emitter's life. */
  delta = 0;

  /** True while emitting a burst. */
  isBursting = false;

  /** A random 0-1 value for this loop of the emitter. */
  emitRandom = 0;

  /** The evaluated duration for this loop. */
  evaluatedDuration = 0;

  /** The evaluated delay for this loop. */
  evaluatedDelay = 0;

  /** Seconds since this loop started. */
  time = 0;

  /** The evaluated rate over distance this step. */
  protected evaluatedRateOverDistance = 0;

  private emitted = 0;
  private burstPending = true;
  private suspended = false;
  private evaluatedBurst = 0;
  private effectTarget: ParticleEffect | null = null;
  private hasLastPosition = false;
  private lastX = 0;
  private lastY = 0;
  private lastZ = 0;
  private distanceTravelled = 0;
  private editorIdle = 0;
  private readonly stepCallback = (delta: number) => this.onParticleStep(delta);

  /** The effect this emits into. */
  get particleEffect(): ParticleEffect | null {
    return this.effectTarget;
  }

  protected override onEnabled(): void {
    this.suspended = false;
    this.resetEmitter();

    this.effectTarget = this.getComponentInParent(ParticleEffect, false, true);
    if (this.effectTarget)
      this.effectTarget.onPreStep.push(this.stepCallback);
    else
      Log.warning(`No particle effect found for ${this.gameObject.name}`);

    this.hasLastPosition = false;
  }

  protected override onDisabled(): void {
    if (this.effectTarget)
      removeCallback(this.effectTarget.onPreStep, this.stepCallback);

    this.effectTarget = null;
  }

  /** Start the emitter over (engine `ResetEmitter`). */
  resetEmitter(): void {
    this.emitted = 0;
    this.time = 0;
    this.emitRandom = Math.random();
    this.burstPending = true;
    this.editorIdle = 0;

    this.evaluatedDuration = this.duration.evaluate(0, Math.random());
    this.evaluatedDelay = this.delay.evaluate(0, Math.random());
    this.evaluatedBurst = this.burst.evaluate(0, Math.random());
  }

  /** Past the delay. */
  private get isStarted(): boolean {
    return this.time - this.evaluatedDelay >= 0;
  }

  /** Burst done and the duration has passed. */
  private get isFinished(): boolean {
    return !this.burstPending && this.time > this.evaluatedDuration + this.evaluatedDelay;
  }

  private onParticleStep(delta: number): void {
    const target = this.effectTarget;
    if (!target?.isValid || !target.active || this.suspended)
      return;

    this.time += delta;
    const runTime = this.time - this.evaluatedDelay;
    this.delta = 0;

    if (!this.isStarted)
      return;

    if (this.isFinished) {
      if (!this.loop) {
        const scene = this.scene;
        if (this.destroyOnEnd && scene && !scene.isEditor && target.liveParticleCount === 0)
          this.gameObject.destroy();

        // Editor preview: replay one-shot effects once everything has died away.
        if (scene?.isEditor && target.particleCount === 0) {
          this.editorIdle += delta;
          if (this.editorIdle > EDITOR_REPLAY_DELAY)
            this.resetEmitter();
        }

        return;
      }

      this.resetEmitter();
      return;
    }

    if (this.burstPending) {
      this.burstPending = false;
      if (this.getBurstCount() > 0) {
        this.isBursting = true;
        this.onBurst();
        this.isBursting = false;
      }
    }

    this.delta = remap(this.time, this.evaluatedDelay, this.evaluatedDuration + this.evaluatedDelay, 0, 1, true);

    this.evaluatedRateOverDistance = this.rateOverDistance.evaluate(this.delta, this.emitRandom);
    if (this.evaluatedRateOverDistance > 0)
      this.emitOverDistance();

    const targetEmission = this.getRateCount() * runTime;
    while (!target.isFull && this.emitted < targetEmission) {
      this.emitted++;
      this.emit(target);
    }
  }

  /** Emit one particle into `target`. */
  abstract emit(target: ParticleEffect): boolean;

  /** How many particles the burst emits. */
  protected getBurstCount(): number {
    return Math.trunc(this.evaluatedBurst);
  }

  /** Particles per second right now. */
  protected getRateCount(): number {
    return Math.trunc(this.rate.evaluate(this.delta, this.emitRandom));
  }

  /** Emit the burst, spreading {@link delta} over it. */
  protected onBurst(): void {
    const target = this.effectTarget!;
    const count = this.getBurstCount();
    for (let i = 0; i < count; i++) {
      if (target.isFull)
        return;

      this.delta = i / count;
      this.emit(target);
    }
  }

  /** Emit for the distance moved since the last step. */
  protected emitOverDistance(): void {
    const target = this.effectTarget!;
    const pos = this.worldPosition;
    if (!this.hasLastPosition) {
      this.hasLastPosition = true;
      this.lastX = pos.x;
      this.lastY = pos.y;
      this.lastZ = pos.z;
      return;
    }

    const dx = this.lastX - pos.x, dy = this.lastY - pos.y, dz = this.lastZ - pos.z;
    const moved = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const perParticle = 100 / this.evaluatedRateOverDistance;
    this.lastX = pos.x;
    this.lastY = pos.y;
    this.lastZ = pos.z;
    this.distanceTravelled += moved;

    while (this.distanceTravelled > perParticle) {
      this.distanceTravelled -= perParticle;
      if (!target.isFull)
        this.emit(target);
    }
  }

  /** Engine `ITemporaryEffect.IsActive`: still going to emit. */
  get isTemporaryEffectActive(): boolean {
    if (this.suspended)
      return false;

    if (this.loop || this.burstPending || !this.isFinished)
      return true;

    return false;
  }

  /** Engine `ITemporaryEffect.DisableLooping`: stop a looping emitter so its effect can finish. */
  disableLooping(): void {
    if (this.loop)
      this.suspended = true;
  }
}

/** Warm amber gizmo color for particle emitter volumes. */
function emitterGizmoColor(selected: boolean): Color {
  return selected ? new Color(1, 0.66, 0.2, 0.94) : new Color(1, 0.62, 0.2, 0.34);
}

/** Emits particles within a box (engine `ParticleBoxEmitter`). */
@register("Sandbox.ParticleBoxEmitter", { title: "Box Emitter", icon: "check_box_outline_blank", category: "Effects" })
export class ParticleBoxEmitter extends ParticleEmitter {
  /** Box size. */
  @property size: Vector3 = Vector3.all(50);

  /** Emit on the faces only. */
  @property onEdge = false;

  /** Draw the box emission volume in local space. */
  protected override drawGizmos(): void {
    const sx = Math.abs(this.size.x);
    const sy = Math.abs(this.size.y);
    const sz = Math.abs(this.size.z);
    if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz))
      return;

    const selected = Gizmo.isSelected;
    Gizmo.draw.color = emitterGizmoColor(selected);
    Gizmo.draw.lineBBox(BBox.fromPositionAndSize(Vector3.zero, new Vector3(sx, sy, sz)));

    if (selected) {
      const arm = Math.min(10, Math.max(2, Math.min(sx, sy, sz) * 0.12));
      Gizmo.draw.line(new Vector3(-arm, 0, 0), new Vector3(arm, 0, 0));
      Gizmo.draw.line(new Vector3(0, -arm, 0), new Vector3(0, arm, 0));
      Gizmo.draw.line(new Vector3(0, 0, -arm), new Vector3(0, 0, arm));
    }
  }

  override emit(target: ParticleEffect): boolean {
    const size = this.size;
    let x = randomFloat(-0.5, 0.5) * size.x, y = randomFloat(-0.5, 0.5) * size.y, z = randomFloat(-0.5, 0.5) * size.z;

    if (this.onEdge) {
      const face = Math.floor(Math.random() * 6);
      if (face === 0) x = -size.x * 0.5;
      else if (face === 1) y = -size.y * 0.5;
      else if (face === 2) z = -size.z * 0.5;
      else if (face === 3) x = size.x * 0.5;
      else if (face === 4) y = size.y * 0.5;
      else z = size.z * 0.5;
    }

    const tx = this.worldTransform;
    rotateInto(tx.rotation, x * tx.scale.x, y * tx.scale.y, z * tx.scale.z, tmp);
    target.emitAt(tx.position.x + tmp[0], tx.position.y + tmp[1], tx.position.z + tmp[2], this.delta);
    return true;
  }
}

/** Emits particles within or along a cone (engine `ParticleConeEmitter`). */
@register("Sandbox.ParticleConeEmitter", { title: "Cone Emitter", icon: "change_history", category: "Effects" })
export class ParticleConeEmitter extends ParticleEmitter {
  /** Emit on the cone's surface. */
  @property({ group: "Placement" }) onEdge = false;

  /** Emit anywhere between the start and end caps. */
  @property({ group: "Placement" }) inVolume = false;

  /** Half-angle, degrees. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Cone", title: "Angle", range: { min: 0, max: 45 } }) coneAngle = ParticleFloat.constant(30);

  /** Distance of the start cap from the apex. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Cone", title: "Start" }) coneNear = ParticleFloat.constant(1);

  /** Distance of the end cap from the apex. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Cone", title: "End" }) coneFar = ParticleFloat.constant(50);

  /** 0 keeps the cone direction, 1 fully randomizes it. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Cone", range: { min: 0, max: 1 } }) velocityRandom = ParticleFloat.constant(0);

  /** Bias the distribution toward the center. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Cone", range: { min: 0, max: 1 } }) centerBias = ParticleFloat.constant(0);

  /** Give particles near the center more velocity. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Cone", range: { min: 0, max: 1 } }) centerBiasVelocity = ParticleFloat.constant(0);

  /** Velocity multiplier. */
  @property({ kind: "value", codec: ParticleFloat.codec, group: "Cone" }) velocityMultiplier = ParticleFloat.constant(1);

  /** Draw the truncated cone emission volume along local `+X`. */
  protected override drawGizmos(): void {
    const ca = Math.min(89, Math.max(0, this.coneAngle.evaluate(0, 0.5)));
    const cn = Math.max(0, this.coneNear.evaluate(0, 0.5));
    const cf = Math.max(cn, this.coneFar.evaluate(0, 0.5));
    if (!Number.isFinite(ca) || !Number.isFinite(cn) || !Number.isFinite(cf))
      return;

    const selected = Gizmo.isSelected;
    Gizmo.draw.color = emitterGizmoColor(selected);

    const tanAngle = Math.tan((ca * Math.PI) / 180);
    const rNear = tanAngle * cn;
    const rFar = tanAngle * cf;
    const length = cf - cn;
    const segments = selected ? 28 : 16;

    if (rNear > 1e-4)
      Gizmo.draw.lineCircle(Vector3.zero, Vector3.forward, rNear, segments);

    if (rFar > 1e-4 && (length > 1e-4 || rNear <= 1e-4))
      Gizmo.draw.lineCircle(new Vector3(length, 0, 0), Vector3.forward, rFar, segments);

    if (length > 1e-4) {
      if (rNear <= 1e-4 && rFar <= 1e-4) {
        Gizmo.draw.line(Vector3.zero, new Vector3(length, 0, 0));
      } else {
        const ribs = selected ? 8 : 4;
        for (let i = 0; i < ribs; i++) {
          const angle = (i / ribs) * Math.PI * 2;
          const cos = Math.cos(angle);
          const sin = Math.sin(angle);
          Gizmo.draw.line(
            new Vector3(0, cos * rNear, sin * rNear),
            new Vector3(length, cos * rFar, sin * rFar),
          );
        }
      }
    }

    if (selected) {
      const arrowLen = length > 1e-4 ? Math.min(length, 24) : 16;
      Gizmo.draw.arrow(Vector3.zero, new Vector3(arrowLen, 0, 0), Math.min(6, arrowLen * 0.35), Math.min(3, arrowLen * 0.18));
    }
  }

  override emit(target: ParticleEffect): boolean {
    const d = this.delta;
    const ca = this.coneAngle.evaluate(d, Math.random());
    const cf = this.coneFar.evaluate(d, Math.random());
    const cn = this.coneNear.evaluate(d, Math.random());

    let len = cn;
    if (this.inVolume || this.onEdge)
      len = randomFloat(cn, cf);

    const maxRadius = Math.tan((ca * Math.PI) / 180) * len;
    let radius = maxRadius;
    if (!this.onEdge)
      radius = Math.sqrt(Math.random()) * radius;

    const centerBias = this.centerBias.evaluate(d, Math.random());
    if (centerBias > 0)
      radius *= Math.pow(Math.random(), centerBias);

    // Local space: apex at -cn on X, the start cap at the origin.
    const angle = randomFloat(0, Math.PI * 2);
    const lx = len - cn;
    const ly = Math.sin(angle) * radius;
    const lz = Math.cos(angle) * radius;

    const tx = this.worldTransform;
    rotateInto(tx.rotation, lx * tx.scale.x, ly * tx.scale.y, lz * tx.scale.z, tmp);
    const p = target.emitAt(tx.position.x + tmp[0], tx.position.y + tmp[1], tx.position.z + tmp[2], d);

    // Direction from the apex through the emit point.
    let dx = lx + cn, dy = ly, dz = lz;
    const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dl > 0.0001) {
      dx /= dl;
      dy /= dl;
      dz /= dl;
    }

    const speed = Math.sqrt(p.vx * p.vx + p.vy * p.vy + p.vz * p.vz);
    rotateInto(tx.rotation, dx, dy, dz, tmp);
    p.vx = tmp[0] * speed;
    p.vy = tmp[1] * speed;
    p.vz = tmp[2] * speed;

    const centerBiasVelocity = this.centerBiasVelocity.evaluate(d, Math.random());
    if (centerBiasVelocity > 0) {
      const k = Math.pow(1 - radius / maxRadius, centerBiasVelocity);
      p.vx *= k;
      p.vy *= k;
      p.vz *= k;
    }

    const velocityRandom = this.velocityRandom.evaluate(d, Math.random());
    if (velocityRandom > 0)
      randomizeDirection(p, velocityRandom);

    const multiplier = this.velocityMultiplier.evaluate(d, Math.random());
    p.vx *= multiplier;
    p.vy *= multiplier;
    p.vz *= multiplier;
    return true;
  }
}

/** `p.Velocity = p.Velocity.LerpTo( Vector3.Random, amount, false ).Normal * p.Velocity.Length`. */
function randomizeDirection(p: Particle, amount: number): void {
  const speed = Math.sqrt(p.vx * p.vx + p.vy * p.vy + p.vz * p.vz);
  randomInSphere(0);
  let x = p.vx + (tmp[0] - p.vx) * amount;
  let y = p.vy + (tmp[1] - p.vy) * amount;
  let z = p.vz + (tmp[2] - p.vz) * amount;
  const l = Math.sqrt(x * x + y * y + z * z);
  if (l > 0.0001) {
    x /= l;
    y /= l;
    z /= l;
  }

  p.vx = x * speed;
  p.vy = y * speed;
  p.vz = z * speed;
}

/** Local axes for {@link ParticleSphereEmitter.oneSidedAxes} (engine `ParticleSphereEmitter.EmitAxes`). */
export enum ParticleEmitAxes {
  None = 0,
  X = 1,
  Y = 2,
  Z = 4,
}

/** Emits particles within a sphere (engine `ParticleSphereEmitter`). */
@register("Sandbox.ParticleSphereEmitter", { title: "Sphere Emitter", icon: "radio_button_unchecked", category: "Effects" })
export class ParticleSphereEmitter extends ParticleEmitter {
  /** Sphere radius. */
  @property({ range: { min: 0, max: 100 } }) radius = 20;

  /** Outward velocity. */
  @property({ range: { min: -1000, max: 1000 } }) velocity = 100;

  /** Emit on the surface only. */
  @property onEdge = false;

  /** Scales the random direction per axis: (0,0,1) spawns along a line, (0,0,0) at the center. */
  @property({ optional: true }) distanceBias: Vector3 = Vector3.one;

  /** Axes restricted to their positive side (a dome for Z); flip with a negative {@link distanceBias}. */
  @property({ kind: "flags", enum: ParticleEmitAxes, optional: true }) oneSidedAxes = ParticleEmitAxes.None;

  /** Draw the sphere emission volume in local space. */
  protected override drawGizmos(): void {
    const r = Math.abs(this.radius);
    if (!Number.isFinite(r) || r <= 0)
      return;

    const selected = Gizmo.isSelected;
    const bx = Number.isFinite(this.distanceBias.x) ? Math.abs(this.distanceBias.x) : 1;
    const by = Number.isFinite(this.distanceBias.y) ? Math.abs(this.distanceBias.y) : 1;
    const bz = Number.isFinite(this.distanceBias.z) ? Math.abs(this.distanceBias.z) : 1;
    const color = emitterGizmoColor(selected);

    if (bx <= 1e-4 && by <= 1e-4 && bz <= 1e-4) {
      Gizmo.draw.color = color;
      Gizmo.draw.line(new Vector3(-4, 0, 0), new Vector3(4, 0, 0));
      Gizmo.draw.line(new Vector3(0, -4, 0), new Vector3(0, 4, 0));
      Gizmo.draw.line(new Vector3(0, 0, -4), new Vector3(0, 0, 4));
      return;
    }

    const segments = selected ? 32 : 16;
    if (Math.abs(bx - 1) < 1e-4 && Math.abs(by - 1) < 1e-4 && Math.abs(bz - 1) < 1e-4) {
      Gizmo.draw.color = color;
      Gizmo.draw.lineSphere(Vector3.zero, r, segments);
      return;
    }

    const biasedTransform = Gizmo.transform.toWorld(new Transform(Vector3.zero, Rotation.identity, new Vector3(bx, by, bz)));
    Gizmo.scope(biasedTransform, () => {
      Gizmo.draw.color = color;
      Gizmo.draw.lineSphere(Vector3.zero, r, segments);
    });
  }

  override emit(target: ParticleEffect): boolean {
    randomInSphere(0);
    let rx = tmp[0], ry = tmp[1], rz = tmp[2];
    const axes = this.oneSidedAxes;
    if (axes & ParticleEmitAxes.X) rx = Math.abs(rx);
    if (axes & ParticleEmitAxes.Y) ry = Math.abs(ry);
    if (axes & ParticleEmitAxes.Z) rz = Math.abs(rz);

    const bias = this.distanceBias;
    rx *= bias.x;
    ry *= bias.y;
    rz *= bias.z;

    const tx = this.worldTransform;
    const s = tx.scale;
    let ox = rx, oy = ry, oz = rz;
    const length = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (this.onEdge && length > 0.0001) {
      ox /= length;
      oy /= length;
      oz /= length;
    }

    const p = target.emitAt(tx.position.x + ox * this.radius * s.x, tx.position.y + oy * this.radius * s.y, tx.position.z + oz * this.radius * s.z, this.delta);
    if (this.velocity !== 0) {
      p.vx += rx * this.velocity;
      p.vy += ry * this.velocity;
      p.vz += rz * this.velocity;
    }

    return true;
  }
}

/** Emits particles in a ring, flat or tube-like (engine `ParticleRingEmitter`). */
@register("Sandbox.ParticleRingEmitter", { title: "Ring Emitter", icon: "check_box_outline_blank", category: "Effects" })
export class ParticleRingEmitter extends ParticleEmitter {
  /** Ring radius. */
  @property({ kind: "value", codec: ParticleFloat.codec }) radius = ParticleFloat.constant(50);

  /** Tube thickness. */
  @property({ kind: "value", codec: ParticleFloat.codec }) thickness = ParticleFloat.constant(10);

  /** Start angle, degrees. */
  @property({ kind: "value", codec: ParticleFloat.codec, range: { min: 0, max: 360 } }) angleStart = ParticleFloat.constant(0);

  /** Arc length, degrees. */
  @property({ kind: "value", codec: ParticleFloat.codec, range: { min: 0, max: 360 } }) angle = ParticleFloat.constant(360);

  /** 1 flattens the tube onto the ring's plane. */
  @property({ kind: "value", codec: ParticleFloat.codec, range: { min: 0, max: 1 } }) flatness = ParticleFloat.constant(0);

  /** Velocity away from the center. */
  @property({ kind: "value", codec: ParticleFloat.codec, range: { min: -100, max: 100 } }) velocityFromCenter = ParticleFloat.constant(0);

  /** Velocity away from the ring line. */
  @property({ kind: "value", codec: ParticleFloat.codec, range: { min: -100, max: 100 } }) velocityFromRing = ParticleFloat.constant(0);

  /** Draw the ring emission radius and tube thickness in local space. */
  protected override drawGizmos(): void {
    const r = Math.abs(this.radius.evaluate(0, 0.5));
    const thickness = Math.max(0, this.thickness.evaluate(0, 0.5));
    if (!Number.isFinite(r) || !Number.isFinite(thickness) || (r <= 0 && thickness <= 0))
      return;

    const selected = Gizmo.isSelected;
    const segments = selected ? 32 : 18;
    Gizmo.draw.color = emitterGizmoColor(selected);
    if (r > 0)
      Gizmo.draw.lineCircle(Vector3.zero, Vector3.up, r, segments);

    if (selected && thickness > 0) {
      Gizmo.draw.color = new Color(1, 0.66, 0.2, 0.55);
      Gizmo.draw.lineCircle(Vector3.zero, Vector3.up, r + thickness, segments);
      if (r > thickness)
        Gizmo.draw.lineCircle(Vector3.zero, Vector3.up, r - thickness, segments);
    }
  }

  override emit(target: ParticleEffect): boolean {
    const d = this.delta, r = this.emitRandom;
    let angle = randomFloat(0, (this.angle.evaluate(d, r) * Math.PI) / 180);
    angle += (this.angleStart.evaluate(d, r) * Math.PI) / 180;

    const radius = this.radius.evaluate(d, r);
    let x = Math.sin(angle) * radius, y = Math.cos(angle) * radius, z = 0;
    let ox = 0, oy = 0, oz = 0;

    const thickness = this.thickness.evaluate(d, r);
    if (thickness > 0) {
      randomInSphere(0);
      ox = tmp[0] * thickness;
      oy = tmp[1] * thickness;
      oz = tmp[2] * thickness * (1 - this.flatness.evaluate(d, r));
      x += ox;
      y += oy;
      z += oz;
    }

    const tx = this.worldTransform;
    const s = tx.scale;
    rotateInto(tx.rotation, x * s.x, y * s.y, z * s.z, tmp);
    const wx = tmp[0], wy = tmp[1], wz = tmp[2];
    const p = target.emitAt(tx.position.x + wx, tx.position.y + wy, tx.position.z + wz, d);

    const fromCenter = this.velocityFromCenter.evaluate(d, r);
    if (fromCenter !== 0) {
      const l = Math.sqrt(wx * wx + wy * wy + wz * wz) || 1;
      p.vx += (wx / l) * fromCenter;
      p.vy += (wy / l) * fromCenter;
      p.vz += (wz / l) * fromCenter;
    }

    const fromRing = this.velocityFromRing.evaluate(d, r);
    if (fromRing !== 0) {
      rotateInto(tx.rotation, ox * s.x, oy * s.y, oz * s.z, tmp);
      const l = Math.sqrt(tmp[0] * tmp[0] + tmp[1] * tmp[1] + tmp[2] * tmp[2]);
      if (l > 0.0001) {
        p.vx += (tmp[0] / l) * fromRing;
        p.vy += (tmp[1] / l) * fromRing;
        p.vz += (tmp[2] / l) * fromRing;
      }
    }

    return true;
  }
}

/** Emits particles on a model's bounds (engine `ParticleModelEmitter`; hitboxes and physics shapes are not ported). */
@register("Sandbox.ParticleModelEmitter", { title: "Model Emitter", icon: "soap", category: "Effects" })
export class ParticleModelEmitter extends ParticleEmitter {
  /** Object whose model to emit from; defaults to a ModelRenderer on this object or a parent. */
  @property({ kind: "gameobject" }) target: GameObject | null = null;

  /** Emit on the surface of the bounds. */
  @property onEdge = false;

  override emit(effect: ParticleEffect): boolean {
    const model = this.target?.isValid ? this.target.getComponentInChildren(ModelRenderer) : this.getComponentInParent(ModelRenderer);
    if (!model?.model?.isLoaded)
      return false;

    const bounds = model.model.bounds;
    const mins = bounds.mins, maxs = bounds.maxs;
    let x = randomFloat(mins.x, maxs.x), y = randomFloat(mins.y, maxs.y), z = randomFloat(mins.z, maxs.z);
    if (this.onEdge) {
      const face = Math.floor(Math.random() * 6);
      if (face === 0) x = mins.x;
      else if (face === 1) y = mins.y;
      else if (face === 2) z = mins.z;
      else if (face === 3) x = maxs.x;
      else if (face === 4) y = maxs.y;
      else z = maxs.z;
    }

    const tx = model.worldTransform;
    rotateInto(tx.rotation, x * tx.scale.x, y * tx.scale.y, z * tx.scale.z, tmp);
    effect.emitAt(tx.position.x + tmp[0], tx.position.y + tmp[1], tx.position.z + tmp[2], this.delta);
    return true;
  }
}
