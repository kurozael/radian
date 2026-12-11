import { CurveHandleMode } from "../../math/curve.ts";
import { SPRITE_FLOATS } from "./particle-shaders.ts";

/** Floats per particle in the GPU pool, mirrored by `GpuParticle` in {@link PARTICLE_SIMULATE_WGSL}. */
export const GPU_PARTICLE_FLOATS = 24;

/** Floats per effect in the static parameter buffer (curves, flags, renderer settings), see {@link GpuStatic}. */
export const GPU_STATIC_FLOATS = 192;

/** Floats per effect in the per-frame parameter buffer, see {@link GpuDynamic}. */
export const GPU_DYNAMIC_FLOATS = 24;

/** Floats per encoded ParticleFloat in the static parameters: type, evaluation, constants a and b, curves a and b. */
export const GPU_FLOAT_STRIDE = 8;

/** A slot no effect owns, an effect that draws nothing this frame, or a missing curve, gradient or sheet. */
export const GPU_NONE = 0xffffffff;

/** Elements one workgroup sorts in shared memory. */
export const GPU_SORT_BLOCK = 2048;

/** Bytes between sort parameter records (the minimum uniform buffer offset alignment). */
export const GPU_SORT_PARAMS_STRIDE = 256;

/** Indices of the ParticleFloats in the static parameters, each {@link GPU_FLOAT_STRIDE} floats from the start. */
export const enum GpuFloat {
  /** ParticleEffect.Damping. */
  Damping,
  /** ParticleEffect.ForceScale. */
  ForceScale,
  /** ParticleEffect.OrbitalForce.x (pitch). */
  OrbitX,
  /** ParticleEffect.OrbitalForce.y (yaw). */
  OrbitY,
  /** ParticleEffect.OrbitalForce.z (roll). */
  OrbitZ,
  /** ParticleEffect.OrbitalPull. */
  OrbitPull,
  /** ParticleEffect.ConstantMovement.x. */
  MoveX,
  /** ParticleEffect.ConstantMovement.y. */
  MoveY,
  /** ParticleEffect.ConstantMovement.z. */
  MoveZ,
  /** ParticleEffect.Brightness. */
  Brightness,
  /** ParticleEffect.Alpha. */
  Alpha,
  /** ParticleEffect.Scale. */
  Scale,
  /** ParticleEffect.Stretch. */
  Stretch,
  /** ParticleEffect.Pitch. */
  Pitch,
  /** ParticleEffect.Yaw. */
  Yaw,
  /** ParticleEffect.Roll. */
  Roll,
  /** ParticleEffect.SequenceTime. */
  SequenceTime,
  /** ParticleEffect.SequenceSpeed. */
  SequenceSpeed,
  /** ParticleEffect.SequenceId. */
  SequenceId,
  /** How many floats there are. */
  Count,
}

/** Float offsets of the static parameters after the ParticleFloats. */
export const GpuStatic = {
  /** The gradient: type, evaluation, gradient offset, unused, constant a (rgba), constant b (rgba). */
  gradient: GpuFloat.Count * GPU_FLOAT_STRIDE,
  /** Effect tint, rgba. */
  tint: GpuFloat.Count * GPU_FLOAT_STRIDE + 12,
  /** {@link GpuFlag} bits. */
  flags: GpuFloat.Count * GPU_FLOAT_STRIDE + 16,
  /** World force direction, xyz. */
  forceDirection: GpuFloat.Count * GPU_FLOAT_STRIDE + 17,
  /** Sprite renderer: alignment, rotation offset (-1 none), pivot x, pivot y. */
  render: GpuFloat.Count * GPU_FLOAT_STRIDE + 20,
  /** Depth feather, fog strength, camera fade near, camera fade far. */
  render2: GpuFloat.Count * GPU_FLOAT_STRIDE + 24,
  /** Lit, additive. */
  render3: GpuFloat.Count * GPU_FLOAT_STRIDE + 28,
} as const;

/** Bits of {@link GpuStatic.flags}. */
export const enum GpuFlag {
  /** ParticleEffect.ApplyColor. */
  ApplyColor = 1,
  /** ParticleEffect.ApplyAlpha. */
  ApplyAlpha = 2,
  /** ParticleEffect.ApplyShape. */
  ApplyShape = 4,
  /** ParticleEffect.ApplyRotation. */
  ApplyRotation = 8,
  /** ParticleEffect.Force. */
  Force = 16,
  /** ParticleEffect.SheetSequence. */
  SheetSequence = 32,
  /** ParticleEffect.SequenceFitToLifetime. */
  FitToLifetime = 64,
  /** Force direction in the effect's local space. */
  ForceLocal = 128,
  /** ParticleEffect.SnapToFrame. */
  SnapToFrame = 256,
  /** A non-zero orbital force. */
  Orbit = 512,
  /** A non-zero orbital pull. */
  OrbitPull = 1024,
  /** Non-zero constant movement. */
  ConstantMovement = 2048,
  /** Camera-facing sprites keep their last non-zero velocity for facing. */
  FixVelocity = 4096,
  /** Sprites aligned to the renderer's rotation. */
  ObjectAlignment = 8192,
  /** A non-zero force direction. */
  ForceDirection = 16384,
}

/** Float offsets of the per-frame effect parameters. */
export const GpuDynamic = {
  /** First pool slot of the effect. */
  base: 0,
  /** First sprite instance it writes, or {@link GPU_NONE} when it draws nothing this frame. */
  outBase: 1,
  /** First of its step deltas in the step buffer. */
  stepOffset: 2,
  /** Steps to simulate this frame. */
  stepCount: 3,
  /** The effect's anchor relative to the camera, xyz, and the renderer's sprite scale. */
  anchor: 4,
  /** The emitter's position relative to the anchor, xyz, and the texture aspect applied to x. */
  emitter: 8,
  /** The force direction rotated into world space for local-space forces, xyz, and the sheet's table offset. */
  worldForce: 12,
  /** The renderer's world rotation (Object alignment), xyzw. */
  objectRotation: 16,
  /** Slots of the effect: particles at or past this local index are not drawn. */
  capacity: 20,
} as const;

/**
 * GPU particle simulation, ported from the engine `ParticleEffect.UpdateParticle` and `ParticleSpriteRenderer`'s
 * `ProcessParticlesDirectly` (MIT; see `components/particles/particle-effect.ts` and `particle-pass.ts`, which this
 * mirrors line for line). One thread per pool slot: it steps its particle through every step the effect took since
 * the last frame, then writes the particle's sprite instance (or an invisible one) where the particle pass draws it.
 * ParticleFloats, curves, gradients and sprite sheets are evaluated exactly as on the CPU, from the static parameter
 * and table buffers; per-particle randoms read the engine's deterministic table, and `Frame` evaluation hashes the step.
 */
export const PARTICLE_SIMULATE_WGSL = /* wgsl */ `
const NONE: u32 = 0xffffffffu;
const FLOAT_STRIDE: u32 = ${GPU_FLOAT_STRIDE}u;
const STATIC_FLOATS: u32 = ${GPU_STATIC_FLOATS}u;
const DYNAMIC_FLOATS: u32 = ${GPU_DYNAMIC_FLOATS}u;
const GRADIENT: u32 = ${GpuStatic.gradient}u;
const TINT: u32 = ${GpuStatic.tint}u;
const FLAGS: u32 = ${GpuStatic.flags}u;
const FORCE_DIRECTION: u32 = ${GpuStatic.forceDirection}u;
const RENDER: u32 = ${GpuStatic.render}u;
const RENDER2: u32 = ${GpuStatic.render2}u;
const RENDER3: u32 = ${GpuStatic.render3}u;

const F_DAMPING: u32 = ${GpuFloat.Damping}u;
const F_FORCE_SCALE: u32 = ${GpuFloat.ForceScale}u;
const F_ORBIT_X: u32 = ${GpuFloat.OrbitX}u;
const F_ORBIT_Y: u32 = ${GpuFloat.OrbitY}u;
const F_ORBIT_Z: u32 = ${GpuFloat.OrbitZ}u;
const F_ORBIT_PULL: u32 = ${GpuFloat.OrbitPull}u;
const F_MOVE_X: u32 = ${GpuFloat.MoveX}u;
const F_MOVE_Y: u32 = ${GpuFloat.MoveY}u;
const F_MOVE_Z: u32 = ${GpuFloat.MoveZ}u;
const F_BRIGHTNESS: u32 = ${GpuFloat.Brightness}u;
const F_ALPHA: u32 = ${GpuFloat.Alpha}u;
const F_SCALE: u32 = ${GpuFloat.Scale}u;
const F_STRETCH: u32 = ${GpuFloat.Stretch}u;
const F_PITCH: u32 = ${GpuFloat.Pitch}u;
const F_YAW: u32 = ${GpuFloat.Yaw}u;
const F_ROLL: u32 = ${GpuFloat.Roll}u;
const F_SEQ_TIME: u32 = ${GpuFloat.SequenceTime}u;
const F_SEQ_SPEED: u32 = ${GpuFloat.SequenceSpeed}u;
const F_SEQ_ID: u32 = ${GpuFloat.SequenceId}u;

const APPLY_COLOR: u32 = ${GpuFlag.ApplyColor}u;
const APPLY_ALPHA: u32 = ${GpuFlag.ApplyAlpha}u;
const APPLY_SHAPE: u32 = ${GpuFlag.ApplyShape}u;
const APPLY_ROTATION: u32 = ${GpuFlag.ApplyRotation}u;
const FORCE: u32 = ${GpuFlag.Force}u;
const SHEET_SEQUENCE: u32 = ${GpuFlag.SheetSequence}u;
const FIT_TO_LIFETIME: u32 = ${GpuFlag.FitToLifetime}u;
const FORCE_LOCAL: u32 = ${GpuFlag.ForceLocal}u;
const SNAP_TO_FRAME: u32 = ${GpuFlag.SnapToFrame}u;
const ORBIT: u32 = ${GpuFlag.Orbit}u;
const ORBIT_PULL: u32 = ${GpuFlag.OrbitPull}u;
const CONSTANT_MOVEMENT: u32 = ${GpuFlag.ConstantMovement}u;
const FIX_VELOCITY: u32 = ${GpuFlag.FixVelocity}u;
const OBJECT_ALIGNMENT: u32 = ${GpuFlag.ObjectAlignment}u;
const FORCE_DIRECTION_SET: u32 = ${GpuFlag.ForceDirection}u;

struct GpuParticle {
  // Position relative to the effect's anchor, and seconds simulated (Particle.Age).
  position: vec3f,
  age: f32,
  velocity: vec3f,
  lifetime: f32,
  // The last velocity the sprite faced along (Particle.lvx), and the per-particle time scale.
  lastVelocity: vec3f,
  timeScale: f32,
  // StartScale, StartPitch, StartYaw, StartRoll.
  start: vec4f,
  // SequenceTime.y, Frame, RandomSeed, flags (1 alive).
  sequenceTimeY: f32,
  frame: u32,
  seed: u32,
  flags: u32,
  // The upload batch and step the particle was born in: earlier steps of that batch skip it.
  bornBatch: u32,
  bornStep: u32,
  pad0: u32,
  pad1: u32,
};

struct Sprite {
  position: vec4f,
  rotation: vec4f,
  scalePivot: vec4f,
  tint: vec4f,
  overlay: vec4f,
  velocity: vec4f,
  rectA: vec4f,
  rectB: vec4f,
  params: vec4f,
  fade: vec4f,
};

struct Globals {
  // x upload batch, y pool slots, z frame seed.
  batch: vec4u,
};

@group(0) @binding(0) var<storage, read_write> particles: array<GpuParticle>;
@group(0) @binding(1) var<storage, read> owners: array<u32>;
@group(0) @binding(2) var<storage, read> statics: array<f32>;
@group(0) @binding(3) var<storage, read> dynamics: array<f32>;
@group(0) @binding(4) var<storage, read> steps: array<f32>;
@group(0) @binding(5) var<storage, read> tables: array<f32>;
@group(0) @binding(6) var<storage, read> randoms: array<f32>;
@group(0) @binding(7) var<storage, read_write> sprites: array<Sprite>;
@group(0) @binding(8) var<uniform> globals: Globals;

// floatDeterministic: the engine's table of 8192 fixed randoms.
fn FloatDeterministic(i: u32) -> f32 {
  return randoms[i & 8191u];
}

// Particle.Rand( seed ): randomSeed + seed (line 0).
fn Rand(p: GpuParticle, seed: u32) -> f32 {
  return FloatDeterministic(p.seed + seed);
}

// ParticleFloat.Evaluate( p, seed ): randomSeed ^ seed (line 0).
fn RandXor(p: GpuParticle, seed: u32) -> f32 {
  return FloatDeterministic(p.seed ^ seed);
}

// A fresh 0-1 random per particle, step and call site, for ParticleFloat's Frame evaluation (Random.Shared).
fn FrameRandom(p: GpuParticle, site: u32) -> f32 {
  var h = p.seed * 747796405u + p.frame * 2891336453u + site * 277803737u + globals.batch.z;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  h = (h >> 22u) ^ h;
  return f32(h >> 8u) / 16777216.0;
}

// Curve.Evaluate: the time range, Curve.EvaluateDelta's keyframe search and Hermite segments, the value range.
fn EvaluateCurve(offset: u32, time: f32) -> f32 {
  if (offset == NONE) {
    return 0.0;
  }

  let n = u32(tables[offset]);
  let timeRange = vec2f(tables[offset + 1u], tables[offset + 2u]);
  let valueRange = vec2f(tables[offset + 3u], tables[offset + 4u]);
  var span = timeRange.y - timeRange.x;
  if (span == 0.0) {
    span = 1.0;
  }

  let t = (time - timeRange.x) / span;
  let frames = offset + 5u;
  var delta = 0.0;
  if (n == 1u) {
    delta = tables[frames + 1u];
  } else if (n > 1u) {
    var index = 0u;
    while (index < n && tables[frames + index * 5u] < t) {
      index++;
    }

    if (index < n && tables[frames + index * 5u] == t) {
      delta = tables[frames + index * 5u + 1u];
    } else if (index == 0u) {
      delta = tables[frames + 1u];
    } else if (index >= n) {
      delta = tables[frames + (n - 1u) * 5u + 1u];
    } else {
      let a = frames + (index - 1u) * 5u;
      let b = frames + index * 5u;
      let aTime = tables[a];
      let aValue = tables[a + 1u];
      let aOut = tables[a + 3u];
      let aMode = u32(tables[a + 4u]);
      let bTime = tables[b];
      let bValue = tables[b + 1u];
      let bIn = tables[b + 2u];
      let bMode = u32(tables[b + 4u]);
      if (aMode == ${CurveHandleMode.Stepped}u) {
        delta = aValue;
      } else if (aMode == ${CurveHandleMode.Linear}u) {
        delta = aValue + (bValue - aValue) * ((t - aTime) / (bTime - aTime));
      } else {
        let s = (t - aTime) / (bTime - aTime);
        var it = -bIn;
        var ot = aOut;
        if (aMode == ${CurveHandleMode.Flat}u) {
          ot = 0.0;
        }
        if (bMode == ${CurveHandleMode.Flat}u) {
          it = 0.0;
        }
        let dx = bTime - aTime;
        let dy = bValue - aValue;
        delta = aValue + s * (s * (s * ((it + ot) * dx - 2.0 * dy) + (-it - 2.0 * ot) * dx + 3.0 * dy) + ot * dx);
      }
    }
  }

  return valueRange.x + (valueRange.y - valueRange.x) * delta;
}

// ParticleFloat.Evaluate( delta, randomFixed ), with the effect's encoded float at index f.
fn EvaluateFloat(effect: u32, f: u32, delta: f32, randomFixed: f32, frameRandom: f32) -> f32 {
  let o = effect * STATIC_FLOATS + f * FLOAT_STRIDE;
  let kind = u32(statics[o]);
  let evaluation = u32(statics[o + 1u]);
  let a = statics[o + 2u];
  var d = delta;
  if (evaluation == 1u) {
    d = frameRandom;
  } else if (evaluation == 2u) {
    d = randomFixed;
  }

  switch (kind) {
    case 1u: {
      return a + (statics[o + 3u] - a) * clamp(d, 0.0, 1.0);
    }
    case 2u: {
      return EvaluateCurve(bitcast<u32>(statics[o + 4u]), d);
    }
    case 3u: {
      let ca = EvaluateCurve(bitcast<u32>(statics[o + 4u]), d);
      let cb = EvaluateCurve(bitcast<u32>(statics[o + 5u]), d);
      return ca + (cb - ca) * clamp(randomFixed, 0.0, 1.0);
    }
    default: {
      return a;
    }
  }
}

// ParticleFloat.Evaluate( p, seed ) for float f: the particle's life delta and a fixed random from randomSeed ^ seed.
fn ParticleFloatFor(effect: u32, f: u32, p: GpuParticle, delta: f32, seed: u32) -> f32 {
  return EvaluateFloat(effect, f, delta, RandXor(p, seed), FrameRandom(p, seed));
}

// Engine LerpInverse as Gradient uses it: coincident stops give 1.
fn GradientInverseLerp(value: f32, a: f32, b: f32) -> f32 {
  if (b == a) {
    return 1.0;
  }
  return clamp((value - a) / (b - a), 0.0, 1.0);
}

// Gradient.Evaluate: surrounding colour and alpha stops, linear or stepped.
fn EvaluateGradient(offset: u32, time: f32) -> vec4f {
  let cn = u32(tables[offset]);
  let an = u32(tables[offset + 1u]);
  let linear = tables[offset + 2u] < 0.5;
  let colors = offset + 3u;
  let alphas = colors + cn * 5u;

  if (cn == 0u && an == 0u) {
    return vec4f(1.0);
  }
  if (cn == 1u && an == 0u) {
    return vec4f(tables[colors + 1u], tables[colors + 2u], tables[colors + 3u], tables[colors + 4u]);
  }
  if (cn == 1u && an == 1u) {
    return vec4f(tables[colors + 1u], tables[colors + 2u], tables[colors + 3u], tables[colors + 4u] * tables[alphas + 1u]);
  }
  if (cn == 0u && an == 1u) {
    return vec4f(1.0, 1.0, 1.0, tables[alphas + 1u]);
  }

  var c0 = vec4f(0.0);
  var c1 = vec4f(0.0);
  var cd = 0.0;
  var c1Time = 0.0;
  if (cn == 0u) {
    cd = 0.0;
  } else if (cn == 1u || time <= tables[colors]) {
    c0 = vec4f(tables[colors + 1u], tables[colors + 2u], tables[colors + 3u], tables[colors + 4u]);
    c1 = c0;
    c1Time = tables[colors];
  } else if (time > tables[colors + (cn - 1u) * 5u]) {
    let o = colors + (cn - 1u) * 5u;
    c0 = vec4f(tables[o + 1u], tables[o + 2u], tables[o + 3u], tables[o + 4u]);
    c1 = c0;
    cd = 1.0;
    c1Time = tables[o];
  } else {
    var prev = 0u;
    var i = 0u;
    for (; i < cn; i++) {
      if (tables[colors + i * 5u] < time) {
        prev = i;
        continue;
      }
      break;
    }
    let a = colors + prev * 5u;
    let b = colors + i * 5u;
    c0 = vec4f(tables[a + 1u], tables[a + 2u], tables[a + 3u], tables[a + 4u]);
    c1 = vec4f(tables[b + 1u], tables[b + 2u], tables[b + 3u], tables[b + 4u]);
    c1Time = tables[b];
    cd = GradientInverseLerp(time, tables[a], tables[b]);
  }

  var a0 = 1.0;
  var a1 = 1.0;
  var ad = 0.0;
  var a1Time = 0.0;
  if (an == 0u) {
    ad = 0.0;
  } else if (an == 1u || time <= tables[alphas]) {
    a0 = tables[alphas + 1u];
    a1 = a0;
    a1Time = tables[alphas];
  } else if (time > tables[alphas + (an - 1u) * 2u]) {
    a0 = tables[alphas + (an - 1u) * 2u + 1u];
    a1 = a0;
    ad = 1.0;
    a1Time = tables[alphas + (an - 1u) * 2u];
  } else {
    var prev = 0u;
    var i = 0u;
    for (; i < an; i++) {
      if (tables[alphas + i * 2u] < time) {
        prev = i;
        continue;
      }
      break;
    }
    a0 = tables[alphas + prev * 2u + 1u];
    a1 = tables[alphas + i * 2u + 1u];
    a1Time = tables[alphas + i * 2u];
    ad = GradientInverseLerp(time, tables[alphas + prev * 2u], tables[alphas + i * 2u]);
  }

  if (linear) {
    let alpha = a0 + (a1 - a0) * clamp(ad, 0.0, 1.0);
    let c = mix(c0, c1, clamp(cd, 0.0, 1.0));
    return vec4f(c.rgb, c.a * alpha);
  }

  let stepAlpha = select(a0, a1, a1Time <= time);
  let c = select(c0, c1, c1Time <= time);
  return vec4f(c.rgb, c.a * stepAlpha);
}

// ParticleGradient.Evaluate( p, 8752 ): constant, range or gradient, Life/Frame/Particle driven.
fn EvaluateParticleGradient(effect: u32, p: GpuParticle, delta: f32) -> vec4f {
  let o = effect * STATIC_FLOATS + GRADIENT;
  let kind = u32(statics[o]);
  let evaluation = u32(statics[o + 1u]);
  let constantA = vec4f(statics[o + 4u], statics[o + 5u], statics[o + 6u], statics[o + 7u]);
  var d = delta;
  if (evaluation == 1u) {
    d = FrameRandom(p, 8752u);
  } else if (evaluation == 2u) {
    d = Rand(p, 8752u);
  }

  if (kind == 1u) {
    let constantB = vec4f(statics[o + 8u], statics[o + 9u], statics[o + 10u], statics[o + 11u]);
    return mix(constantA, constantB, clamp(d, 0.0, 1.0));
  }
  if (kind == 2u) {
    return EvaluateGradient(bitcast<u32>(statics[o + 2u]), d);
  }
  return constantA;
}

// MathX.Remap( value, low, high ), clamped, 0 for a degenerate range: the particle's life delta.
fn LifeDelta(age: f32, lifetime: f32) -> f32 {
  if (abs(lifetime) < 0.0001) {
    return 0.0;
  }
  return clamp(age / lifetime, 0.0, 1.0);
}

// Particle.ApplyDamping: Velocity.WithFriction( amount, 100 ).
fn ApplyDamping(velocity: vec3f, amount: f32) -> vec3f {
  let speed = length(velocity);
  if (speed < 0.01) {
    return velocity;
  }
  let control = max(speed, 100.0);
  let newSpeed = max(speed - control * amount, 0.0);
  if (newSpeed == speed) {
    return velocity;
  }
  return velocity * (newSpeed / speed);
}

// Source AngleQuaternion.
fn QuaternionFromAngles(pitch: f32, yaw: f32, roll: f32) -> vec4f {
  let deg = 3.14159265358979 / 360.0;
  let sp = sin(pitch * deg); let cp = cos(pitch * deg);
  let sy = sin(yaw * deg); let cy = cos(yaw * deg);
  let sr = sin(roll * deg); let cr = cos(roll * deg);
  return vec4f(sr * cp * cy - cr * sp * sy, cr * sp * cy + sr * cp * sy, cr * cp * sy - sr * sp * cy, cr * cp * cy + sr * sp * sy);
}

fn RotateByQuaternion(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}

// ParticleEffect.UpdateParticle for one step of dt seconds. Returns false once the particle has died.
fn Step(effect: u32, p: ptr<function, GpuParticle>, dt: f32, emitter: vec3f, worldForce: vec3f, lastDelta: ptr<function, f32>) -> bool {
  let flags = bitcast<u32>(statics[effect * STATIC_FLOATS + FLAGS]);
  let delta = LifeDelta((*p).age, (*p).lifetime);
  *lastDelta = delta;
  let ts = (*p).timeScale * dt;
  (*p).age += ts;
  (*p).frame += 1u;

  let q = *p;
  let damping = ParticleFloatFor(effect, F_DAMPING, q, delta, 8234u);
  let forceScale = ParticleFloatFor(effect, F_FORCE_SCALE, q, delta, 7723u);
  var velocity = ApplyDamping(q.velocity, damping * ts);
  var position = q.position;

  if ((flags & FORCE) != 0u && forceScale != 0.0) {
    if ((flags & FORCE_DIRECTION_SET) != 0u) {
      let k = forceScale * ts;
      if ((flags & FORCE_LOCAL) != 0u) {
        velocity += worldForce * k;
      } else {
        let o = effect * STATIC_FLOATS + FORCE_DIRECTION;
        velocity += vec3f(statics[o], statics[o + 1u], statics[o + 2u]) * k;
      }
    }

    if ((flags & ORBIT) != 0u) {
      let fp = EvaluateFloat(effect, F_ORBIT_X, delta, Rand(q, 8363u), FrameRandom(q, 8363u));
      let fy = EvaluateFloat(effect, F_ORBIT_Y, delta, Rand(q, 5216u), FrameRandom(q, 5216u));
      let fr = EvaluateFloat(effect, F_ORBIT_Z, delta, Rand(q, 2323u), FrameRandom(q, 2323u));
      var o = emitter - position;
      let len = length(o);
      if (len > 0.0001) {
        o /= len;
      }
      let r = RotateByQuaternion(QuaternionFromAngles(fp, fy, fr), o);
      velocity += (o - r) * (forceScale * ts);
    }

    if ((flags & ORBIT_PULL) != 0u) {
      let k = forceScale * ts * EvaluateFloat(effect, F_ORBIT_PULL, delta, Rand(q, 4333u), FrameRandom(q, 4333u)) / 100.0;
      velocity += (emitter - position) * k;
    }
  }

  if ((flags & CONSTANT_MOVEMENT) != 0u) {
    let cx = EvaluateFloat(effect, F_MOVE_X, delta, Rand(q, 4395u), FrameRandom(q, 4395u));
    let cy = EvaluateFloat(effect, F_MOVE_Y, delta, Rand(q, 4396u), FrameRandom(q, 4396u));
    let cz = EvaluateFloat(effect, F_MOVE_Z, delta, Rand(q, 4397u), FrameRandom(q, 4397u));
    position += vec3f(cx, cy, cz) * dt;
  }

  position += velocity * ts;
  (*p).position = position;
  (*p).velocity = velocity;

  if ((flags & SHEET_SEQUENCE) != 0u) {
    var speed = ParticleFloatFor(effect, F_SEQ_SPEED, q, delta, 1351u) * ts;
    if ((flags & FIT_TO_LIFETIME) != 0u && q.lifetime > 0.0) {
      speed /= q.lifetime;
    }
    (*p).sequenceTimeY += speed;
  }

  return delta < 1.0;
}

// Source MatrixAngles of ( objectRotation * angles.ToRotation() ), for Object-aligned sprites.
fn ObjectAngles(q: vec4f, angles: vec3f) -> vec3f {
  let b = QuaternionFromAngles(angles.x, angles.y, angles.z);
  let x = q.w * b.x + q.x * b.w + q.y * b.z - q.z * b.y;
  let y = q.w * b.y - q.x * b.z + q.y * b.w + q.z * b.x;
  let z = q.w * b.z + q.x * b.y - q.y * b.x + q.z * b.w;
  let w = q.w * b.w - q.x * b.x - q.y * b.y - q.z * b.z;
  let m00 = 1.0 - 2.0 * (y * y + z * z);
  let m10 = 2.0 * (x * y + w * z);
  let m20 = 2.0 * (x * z - w * y);
  let m21 = 2.0 * (y * z + w * x);
  let m22 = 1.0 - 2.0 * (x * x + y * y);
  let m11 = 1.0 - 2.0 * (x * x + z * z);
  let xy = sqrt(m00 * m00 + m10 * m10);
  if (xy > 0.001) {
    return degrees(vec3f(atan2(-m20, xy), atan2(m10, m00), atan2(m21, m22)));
  }
  return vec3f(degrees(atan2(-m20, xy)), degrees(atan2(-(2.0 * (x * y - w * z)), m11)), 0.0);
}

// sampleSheet: the two frames around the sequence time and the blend between them (engine Sheet::Blended).
fn SampleSheet(offset: u32, sequence: i32, time: f32, rectA: ptr<function, vec4f>, rectB: ptr<function, vec4f>) -> f32 {
  let count = i32(tables[offset]);
  let s = u32(((sequence % count) + count) % count);
  let seq = offset + 1u + s * 4u;
  let clampLast = tables[seq] > 0.5;
  let duration = tables[seq + 1u];
  let n = u32(tables[seq + 2u]);
  let frames = offset + u32(tables[seq + 3u]);

  var t = time - floor(time);
  t *= duration;

  var index = 0u;
  var start = 0.0;
  while (index + 1u < n && start + tables[frames + index * 5u] <= t) {
    start += tables[frames + index * 5u];
    index++;
  }

  let frameDuration = tables[frames + index * 5u];
  var blend = 0.0;
  if (frameDuration > 0.0) {
    blend = clamp((t - start) / frameDuration, 0.0, 1.0);
  }

  var next = index + 1u;
  if (next >= n) {
    next = select(0u, n - 1u, clampLast);
  }

  let a = frames + index * 5u;
  let b = frames + next * 5u;
  *rectA = vec4f(tables[a + 1u], tables[a + 2u], tables[a + 3u], tables[a + 4u]);
  *rectB = vec4f(tables[b + 1u], tables[b + 2u], tables[b + 3u], tables[b + 4u]);
  return blend;
}

fn Dynamic(effect: u32, i: u32) -> f32 {
  return dynamics[effect * DYNAMIC_FLOATS + i];
}

@compute @workgroup_size(64) fn simulate(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if (slot >= globals.batch.y) {
    return;
  }

  let effect = owners[slot];
  if (effect == NONE) {
    return;
  }

  let base = bitcast<u32>(Dynamic(effect, ${GpuDynamic.base}u));
  let outBase = bitcast<u32>(Dynamic(effect, ${GpuDynamic.outBase}u));
  let stepOffset = bitcast<u32>(Dynamic(effect, ${GpuDynamic.stepOffset}u));
  let stepCount = bitcast<u32>(Dynamic(effect, ${GpuDynamic.stepCount}u));
  let emitter = vec3f(Dynamic(effect, ${GpuDynamic.emitter}u), Dynamic(effect, ${GpuDynamic.emitter + 1}u), Dynamic(effect, ${GpuDynamic.emitter + 2}u));
  let worldForce = vec3f(Dynamic(effect, ${GpuDynamic.worldForce}u), Dynamic(effect, ${GpuDynamic.worldForce + 1}u), Dynamic(effect, ${GpuDynamic.worldForce + 2}u));

  var p = particles[slot];
  var alive = (p.flags & 1u) != 0u;
  var delta = 0.0;
  var simulated = false;
  if (alive) {
    for (var s = 0u; s < stepCount; s++) {
      if (p.bornBatch == globals.batch.x && s < p.bornStep) {
        continue;
      }
      simulated = true;
      if (!Step(effect, &p, steps[stepOffset + s], emitter, worldForce, &delta)) {
        alive = false;
        break;
      }
    }
    if (!simulated) {
      delta = LifeDelta(p.age, p.lifetime);
    }
  }

  let local = slot - base;
  let drawn = outBase != NONE && local < bitcast<u32>(Dynamic(effect, ${GpuDynamic.capacity}u));
  if (!alive) {
    if ((p.flags & 1u) != 0u) {
      particles[slot].flags = 0u;
    }
    if (drawn) {
      sprites[outBase + local] = Sprite();
    }
    return;
  }

  // ParticleEffect's per-step colour, alpha, shape, rotation and sheet values for the final step.
  let so = effect * STATIC_FLOATS;
  let flags = bitcast<u32>(statics[so + FLAGS]);
  var color = vec4f(1.0);
  if ((flags & APPLY_COLOR) != 0u) {
    let brightness = ParticleFloatFor(effect, F_BRIGHTNESS, p, delta, 4626u);
    let g = EvaluateParticleGradient(effect, p, delta);
    let tint = vec4f(statics[so + TINT], statics[so + TINT + 1u], statics[so + TINT + 2u], statics[so + TINT + 3u]);
    color = vec4f(tint.rgb * g.rgb * brightness, tint.a * g.a);
  }

  var alpha = 1.0;
  if ((flags & APPLY_ALPHA) != 0u) {
    alpha = ParticleFloatFor(effect, F_ALPHA, p, delta, 8525u);
  }

  var size = vec2f(5.0);
  if ((flags & APPLY_SHAPE) != 0u) {
    size = vec2f(p.start.x * ParticleFloatFor(effect, F_SCALE, p, delta, 6211u));
    let aspect = ParticleFloatFor(effect, F_STRETCH, p, delta, 62415u);
    if (aspect < 0.0) {
      size.x *= 1.0 - aspect;
    } else if (aspect > 0.0) {
      size.y *= 1.0 + aspect;
    }
  }

  var angles = p.start.yzw;
  if ((flags & APPLY_ROTATION) != 0u) {
    angles += vec3f(ParticleFloatFor(effect, F_PITCH, p, delta, 2363u), ParticleFloatFor(effect, F_YAW, p, delta, 8762u), ParticleFloatFor(effect, F_ROLL, p, delta, 3675u));
  }

  var sequenceTimeX = 0.0;
  var sequence = 0;
  if ((flags & SHEET_SEQUENCE) != 0u) {
    sequenceTimeX = ParticleFloatFor(effect, F_SEQ_TIME, p, delta, 7234u);
    sequence = i32(trunc(ParticleFloatFor(effect, F_SEQ_ID, p, delta, 1051u)));
  }

  // ParticlePass.writeParticles.
  var velocity = p.velocity;
  if ((flags & FIX_VELOCITY) != 0u) {
    if (dot(velocity, velocity) > 0.001) {
      p.lastVelocity = velocity;
    } else {
      velocity = p.lastVelocity;
    }
  }

  particles[slot] = p;

  if (!drawn) {
    return;
  }

  if ((flags & OBJECT_ALIGNMENT) != 0u) {
    let q = vec4f(Dynamic(effect, ${GpuDynamic.objectRotation}u), Dynamic(effect, ${GpuDynamic.objectRotation + 1}u), Dynamic(effect, ${GpuDynamic.objectRotation + 2}u), Dynamic(effect, ${GpuDynamic.objectRotation + 3}u));
    angles = ObjectAngles(q, angles);
  }

  var sequenceTime = p.sequenceTimeY;
  if (sequenceTimeX > 0.0) {
    sequenceTime += sequenceTimeX;
  }

  let scale = Dynamic(effect, ${GpuDynamic.anchor + 3}u);
  let aspect = Dynamic(effect, ${GpuDynamic.emitter + 3}u);
  let sheet = bitcast<u32>(Dynamic(effect, ${GpuDynamic.worldForce + 3}u));
  var rectA = vec4f(0.0, 0.0, 1.0, 1.0);
  var rectB = rectA;
  var blend = 0.0;
  if (sheet != NONE) {
    blend = SampleSheet(sheet, sequence & 255, sequenceTime, &rectA, &rectB);
    if ((flags & SNAP_TO_FRAME) != 0u) {
      if (blend > 0.5) {
        rectA = rectB;
      } else {
        rectB = rectA;
      }
      blend = 0.0;
    }
  }

  let anchor = vec3f(Dynamic(effect, ${GpuDynamic.anchor}u), Dynamic(effect, ${GpuDynamic.anchor + 1}u), Dynamic(effect, ${GpuDynamic.anchor + 2}u));
  let render = vec4f(statics[so + RENDER], statics[so + RENDER + 1u], statics[so + RENDER + 2u], statics[so + RENDER + 3u]);
  let render2 = vec4f(statics[so + RENDER2], statics[so + RENDER2 + 1u], statics[so + RENDER2 + 2u], statics[so + RENDER2 + 3u]);
  let render3 = vec2f(statics[so + RENDER3], statics[so + RENDER3 + 1u]);

  var sprite: Sprite;
  sprite.position = vec4f(anchor + p.position, render.x);
  sprite.rotation = vec4f(angles, render.y);
  sprite.scalePivot = vec4f(size.x * scale * aspect, size.y * scale, render.z, render.w);
  sprite.tint = vec4f(color.rgb, clamp(color.a * alpha, 0.0, 1.0));
  sprite.overlay = vec4f(1.0, 1.0, 1.0, 0.0);
  sprite.velocity = vec4f(velocity, 0.0);
  sprite.rectA = rectA;
  sprite.rectB = rectB;
  sprite.params = vec4f(blend, render2.x, render2.y, 0.001);
  sprite.fade = vec4f(render2.z, render2.w, render3.x, render3.y);
  sprites[outBase + local] = sprite;
}
`;

/**
 * Back-to-front ordering of a sprite range for sorted particle groups whose sprites the GPU wrote (engine sorts its
 * sprite batches with `sort_cs`, a bitonic sort). Keys are squared camera distances (camera-relative positions), and
 * invisible sprites sort last. `sortBlock` sorts or merges 2048-element blocks in shared memory; `sortGlobal` runs one
 * compare-exchange step across blocks for ranges longer than a block. The result is a lookup table the sprite vertex
 * shader reads its instance through.
 */
export const PARTICLE_SORT_WGSL = /* wgsl */ `
const BLOCK: u32 = ${GPU_SORT_BLOCK}u;
const SPRITE_FLOATS: u32 = ${SPRITE_FLOATS}u;

struct SortParams {
  // First sprite, sprite count, padded (power of two) count, scratch offset.
  range: vec4u,
  // Stage size k, step j, mode bits (1 load keys from the sprites, 2 write the lookup table), first stage to run.
  step: vec4u,
};

@group(0) @binding(0) var<storage, read> sprites: array<f32>;
@group(0) @binding(1) var<storage, read_write> order: array<u32>;
@group(0) @binding(2) var<storage, read_write> keys: array<f32>;
@group(0) @binding(3) var<storage, read_write> indices: array<u32>;
@group(0) @binding(4) var<uniform> params: SortParams;

var<workgroup> sharedKeys: array<f32, BLOCK>;
var<workgroup> sharedIndices: array<u32, BLOCK>;

// Squared camera distance of sprite i of the range; -1 for an invisible sprite, -inf for padding.
fn KeyOf(i: u32) -> f32 {
  if (i >= params.range.y) {
    return -3.0e38;
  }
  let o = (params.range.x + i) * SPRITE_FLOATS;
  let p = vec3f(sprites[o], sprites[o + 1u], sprites[o + 2u]);
  if (sprites[o + 8u] == 0.0 && sprites[o + 9u] == 0.0) {
    return -1.0;
  }
  return dot(p, p);
}

// One compare-exchange of elements i and i ^ j in stage k: descending where (i & k) == 0, so the whole range ends
// farthest first.
fn Exchange(i: u32, l: u32, k: u32, ki: ptr<function, f32>, kl: ptr<function, f32>) -> bool {
  let descending = (i & k) == 0u;
  return select(*ki > *kl, *ki < *kl, descending);
}

@compute @workgroup_size(256) fn sortBlock(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) t: u32) {
  let n = params.range.z;
  let scratch = params.range.w;
  let mode = params.step.z;
  let blockStart = group.x * BLOCK;
  let count = min(BLOCK, n - blockStart);

  for (var e = t; e < count; e += 256u) {
    let i = blockStart + e;
    if ((mode & 1u) != 0u) {
      sharedKeys[e] = KeyOf(i);
      sharedIndices[e] = i;
    } else {
      sharedKeys[e] = keys[scratch + i];
      sharedIndices[e] = indices[scratch + i];
    }
  }
  workgroupBarrier();

  // Every stage up to the block size, or (for a stage longer than a block) just the steps shorter than a block.
  var k = params.step.w;
  let kEnd = min(n, select(BLOCK, params.step.x, params.step.x > BLOCK));
  loop {
    if (k > kEnd) {
      break;
    }
    var j = select(k >> 1u, BLOCK >> 1u, k > BLOCK);
    loop {
      if (j == 0u) {
        break;
      }
      for (var pair = t; pair < count / 2u; pair += 256u) {
        let lo = (pair / j) * 2u * j + (pair % j);
        let hi = lo + j;
        var ka = sharedKeys[lo];
        var kb = sharedKeys[hi];
        if (Exchange(blockStart + lo, blockStart + hi, k, &ka, &kb)) {
          sharedKeys[lo] = kb;
          sharedKeys[hi] = ka;
          let ia = sharedIndices[lo];
          sharedIndices[lo] = sharedIndices[hi];
          sharedIndices[hi] = ia;
        }
      }
      workgroupBarrier();
      j >>= 1u;
    }
    k <<= 1u;
  }

  for (var e = t; e < count; e += 256u) {
    let i = blockStart + e;
    if ((mode & 2u) != 0u) {
      if (i < params.range.y) {
        order[params.range.x + i] = params.range.x + sharedIndices[e];
      }
    } else {
      keys[scratch + i] = sharedKeys[e];
      indices[scratch + i] = sharedIndices[e];
    }
  }
}

@compute @workgroup_size(256) fn sortGlobal(@builtin(global_invocation_id) id: vec3u) {
  let n = params.range.z;
  let scratch = params.range.w;
  let k = params.step.x;
  let j = params.step.y;
  let pair = id.x;
  if (pair >= n / 2u) {
    return;
  }
  let lo = (pair / j) * 2u * j + (pair % j);
  let hi = lo + j;
  var ka = keys[scratch + lo];
  var kb = keys[scratch + hi];
  if (Exchange(lo, hi, k, &ka, &kb)) {
    keys[scratch + lo] = kb;
    keys[scratch + hi] = ka;
    let ia = indices[scratch + lo];
    indices[scratch + lo] = indices[scratch + hi];
    indices[scratch + hi] = ia;
  }
}
`;
