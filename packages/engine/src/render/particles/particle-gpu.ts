import { Log } from "../../core/log.ts";
import type { Scene } from "../../core/scene.ts";
import type { Curve } from "../../math/curve.ts";
import { GradientBlendMode, type Gradient } from "../../math/gradient.ts";
import type { Rotation } from "../../math/rotation.ts";
import type { Vector3 } from "../../math/vector3.ts";
import { ParticleEffect, ParticleSimulationSpace } from "../../components/particles/particle-effect.ts";
import type { ParticleGpuBackend } from "../../components/particles/particle-gpu-state.ts";
import { BillboardAlignment, ParticleRenderer, ParticleSpriteRenderer } from "../../components/particles/particle-renderers.ts";
import { floatDeterministic, ParticleFloatType, ParticleGradientType, type ParticleFloat, type ParticleGradient } from "../../components/particles/particle-values.ts";
import type { SpriteSheet } from "./sprite-sheets.ts";
import {
  GPU_DYNAMIC_FLOATS,
  GPU_FLOAT_STRIDE,
  GPU_NONE,
  GPU_PARTICLE_FLOATS,
  GPU_SORT_BLOCK,
  GPU_SORT_PARAMS_STRIDE,
  GPU_STATIC_FLOATS,
  GpuDynamic,
  GpuFlag,
  GpuFloat,
  GpuStatic,
  PARTICLE_SIMULATE_WGSL,
  PARTICLE_SORT_WGSL,
} from "./particle-gpu-shaders.ts";

/** Pool slots per range size class step: ranges are powers of two from 1 up. */
const MAX_RANGE_CLASS = 20;

/** Sort dispatch parameter records one frame can use. */
const MAX_SORT_DISPATCHES = 256;

/** Scenes a renderer has not drawn for this long stop getting new GPU effects (their steps would pile up). */
const SCENE_TIMEOUT_MS = 2000;

/** What the simulator keeps per GPU effect (`ParticleGpuState.backendData`). */
interface GpuEffect {
  /** The simulator whose buffers hold this effect. */
  owner: ParticleGpuSimulator;
  /** The effect. */
  effect: ParticleEffect;
  /** Its parameter slot (index into the static and dynamic buffers). */
  slot: number;
  /** First pool slot of its range. */
  base: number;
  /** Pool slots in its range (a power of two at least its capacity). */
  rangeSize: number;
  /** Particles it can hold (its maxParticles). */
  capacity: number;
  /** World X the pool stores its particles relative to (f64, for precision far from the origin). */
  anchorX: number;
  /** World Y of the anchor. */
  anchorY: number;
  /** World Z of the anchor. */
  anchorZ: number;
  /** The values its static parameters were encoded from, compared every frame to catch edits. */
  signature: unknown[];
  /** This frame's draw: the first sprite instance it writes (-1 when not drawn) and the renderer's values. */
  outBase: number;
  /** The renderer drawing it this frame. */
  renderer: ParticleSpriteRenderer | null;
  /** The sheet table offset of this frame's texture, or {@link GPU_NONE}. */
  sheet: number;
  /** Texture aspect applied to sprite widths this frame (1 for none). */
  aspect: number;
}

/** A sorted range the particle pass asked for this frame. */
interface SortRequest {
  /** First sprite instance. */
  first: number;
  /** Sprite instances. */
  count: number;
}

/** The scalars a static parameter block depends on besides its ParticleFloats. */
function signatureOf(effect: ParticleEffect, renderer: ParticleSpriteRenderer | null, out: unknown[]): unknown[] {
  out.length = 0;
  out.push(
    effect.damping, effect.forceScale, effect.orbitalForce, effect.orbitalPull, effect.constantMovement, effect.brightness, effect.alpha,
    effect.scale, effect.stretch, effect.pitch, effect.yaw, effect.roll, effect.sequenceTime, effect.sequenceSpeed, effect.sequenceId,
    effect.gradient, effect.tint, effect.applyColor, effect.applyAlpha, effect.applyShape, effect.applyRotation, effect.force,
    effect.forceDirection, effect.forceSpace, effect.sheetSequence, effect.sequenceFitToLifetime, effect.snapToFrame,
  );
  if (renderer) {
    out.push(renderer, renderer.alignment, renderer.faceVelocity, renderer.rotationOffset, renderer.pivot.x, renderer.pivot.y, renderer.depthFeather,
      renderer.fogStrength, renderer.cameraFadeNear, renderer.cameraFadeFar, renderer.lighting, renderer.additive);
  }
  return out;
}

/** Whether two signatures hold the same values. */
function sameSignature(a: unknown[], b: unknown[]): boolean {
  if (a.length !== b.length)
    return false;

  for (let i = 0; i < a.length; i++)
    if (a[i] !== b[i])
      return false;

  return true;
}

/**
 * Simulates and writes the sprites of GPU particle effects (the {@link ParticleGpuBackend} the renderer installs).
 * Each accepted effect owns a range of a pool of particle slots, a static parameter block (its ParticleFloats,
 * gradient, flags and sprite renderer settings, encoded when they change) and a per-frame block. Curves, gradients
 * and sprite sheets live in one append-only table buffer, deduplicated by content. Every frame the CPU uploads the
 * particles born since the last frame and the steps each effect took; one compute dispatch steps every particle and
 * writes its sprite instance where the particle pass draws it, and sorted groups are ordered with a bitonic sort.
 */
export class ParticleGpuSimulator implements ParticleGpuBackend {
  /** Simulate eligible effects on the GPU. When false every effect simulates on the CPU. */
  enabled = true;

  /** When this simulator last drew a scene (performance.now()). */
  lastDrawn = 0;

  /** Live GPU particles at the last frame, summed over effects. */
  liveParticles = 0;

  /** GPU effects at the last frame. */
  effectCount = 0;

  /** The device every buffer lives on. */
  private readonly device: GPUDevice;
  /** Every effect simulating here. */
  private readonly effects = new Set<GpuEffect>();
  /** When each scene was last drawn (performance.now()), so only drawn scenes get GPU effects. */
  private readonly scenes = new Map<Scene, number>();

  /** Particle slots the pool buffer holds. */
  private poolCapacity = 0;
  /** Slots handed out so far (the simulation dispatches over these). */
  private poolUsed = 0;
  /** The particle states (`GpuParticle`, {@link GPU_PARTICLE_FLOATS} floats each). */
  private pool: GPUBuffer | null = null;
  /** Per pool slot, the owning effect's parameter slot or {@link GPU_NONE}. */
  private owners: GPUBuffer | null = null;
  /** Free pool ranges by size class (power of two), as base slots. */
  private readonly freeRanges: number[][] = [];

  /** Parameter slots the static and dynamic buffers hold. */
  private slotCapacity = 0;
  /** Parameter slots handed out so far. */
  private nextSlot = 0;
  /** Parameter slots released by finished effects. */
  private readonly freeSlots: number[] = [];
  /** Per effect, its encoded ParticleFloats, gradient, flags and renderer settings. */
  private statics: GPUBuffer | null = null;
  /** Per effect, this frame's values (pool range, sprite range, steps, anchor, transforms). */
  private dynamics: GPUBuffer | null = null;
  /** CPU copy of {@link dynamics}, uploaded every frame. */
  private dynamicData = new Float32Array(0);
  /** {@link dynamicData} as u32. */
  private dynamicU32 = new Uint32Array(this.dynamicData.buffer);

  /** Every effect's step deltas for this frame. */
  private steps: GPUBuffer;
  /** CPU copy of {@link steps}. */
  private stepData = new Float32Array(1024);

  /** Curves, gradients and sprite sheets, appended as effects first use them. */
  private tables: GPUBuffer;
  /** CPU copy of {@link tables}. */
  private tableData = new Float32Array(4096);
  /** Floats of {@link tableData} in use. */
  private tableUsed = 0;
  /** Floats of {@link tableData} already uploaded. */
  private tableUploaded = 0;
  /** Table offsets by curve object. */
  private readonly curveOffsets = new WeakMap<Curve, number>();
  /** Table offsets by gradient object. */
  private readonly gradientOffsets = new WeakMap<Gradient, number>();
  /** Table offsets by record content, so equal curves from different prefab instances share one record. */
  private readonly contentOffsets = new Map<string, number>();
  /** Table offsets by sprite sheet. */
  private readonly sheetOffsets = new WeakMap<SpriteSheet, number>();

  /** the engine's deterministic random table (`floatDeterministic`). */
  private readonly randoms: GPUBuffer;
  /** The simulation's per-frame uniform: upload batch, pool slots, frame seed. */
  private readonly globals: GPUBuffer;
  /** CPU copy of {@link globals}. */
  private readonly globalData = new Uint32Array(4);
  /** One uniform record per sort dispatch, bound with dynamic offsets. */
  private readonly sortParams: GPUBuffer;
  /** CPU copy of {@link sortParams}. */
  private readonly sortParamData = new Uint32Array((MAX_SORT_DISPATCHES * GPU_SORT_PARAMS_STRIDE) / 4);
  /** Sort keys between dispatches of a range longer than one block. */
  private sortKeys: GPUBuffer | null = null;
  /** Sort indices between dispatches of a range longer than one block. */
  private sortIndices: GPUBuffer | null = null;
  /** Elements the sort scratch holds. */
  private sortCapacity = 0;
  /** The ranges to sort this frame. */
  private readonly sorts: SortRequest[] = [];

  /** Steps every particle and writes its sprite. */
  private readonly simulatePipeline: GPUComputePipeline;
  /** Bitonic sort of 2048-element blocks in shared memory. */
  private readonly sortBlockPipeline: GPUComputePipeline;
  /** One bitonic compare-exchange step across blocks. */
  private readonly sortGlobalPipeline: GPUComputePipeline;
  /** The simulation's bind group, rebuilt when a buffer is replaced. */
  private simulateGroup: GPUBindGroup | null = null;
  /** The sort's bind group, rebuilt when a buffer is replaced. */
  private sortGroup: GPUBindGroup | null = null;
  /** The sprite buffer the bind groups point at. */
  private boundSprites: GPUBuffer | null = null;
  /** The order buffer the sort bind group points at. */
  private boundOrder: GPUBuffer | null = null;

  /** This frame's upload batch: particles born in it skip the steps before their birth. */
  private batch = 1;
  /** One effect's static parameters while encoding. */
  private readonly staticScratch = new Float32Array(GPU_STATIC_FLOATS);
  /** {@link staticScratch} as u32. */
  private readonly staticU32 = new Uint32Array(this.staticScratch.buffer);
  /** Born particles' states while uploading. */
  private spawnScratch = new Float32Array(GPU_PARTICLE_FLOATS * 64);
  /** {@link spawnScratch} as u32. */
  private spawnU32 = new Uint32Array(this.spawnScratch.buffer);
  /** The signature being compared, reused between effects. */
  private readonly signatureScratch: unknown[] = [];

  /** Create the pipelines and the fixed buffers. */
  constructor(device: GPUDevice) {
    this.device = device;
    const simulate = device.createShaderModule({ label: "particle simulate", code: PARTICLE_SIMULATE_WGSL });
    const sort = device.createShaderModule({ label: "particle sort", code: PARTICLE_SORT_WGSL });
    reportCompilation(simulate, "particle simulate");
    reportCompilation(sort, "particle sort");
    this.simulatePipeline = device.createComputePipeline({ label: "particle simulate", layout: "auto", compute: { module: simulate, entryPoint: "simulate" } });

    const sortLayout = device.createBindGroupLayout({
      label: "particle sort",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 32 } },
      ],
    });
    const sortPipelineLayout = device.createPipelineLayout({ label: "particle sort", bindGroupLayouts: [sortLayout] });
    this.sortBlockPipeline = device.createComputePipeline({ label: "particle sort block", layout: sortPipelineLayout, compute: { module: sort, entryPoint: "sortBlock" } });
    this.sortGlobalPipeline = device.createComputePipeline({ label: "particle sort global", layout: sortPipelineLayout, compute: { module: sort, entryPoint: "sortGlobal" } });

    const table = new Float32Array(8192);
    for (let i = 0; i < table.length; i++)
      table[i] = floatDeterministic(i);
    this.randoms = device.createBuffer({ label: "particle randoms", size: table.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.randoms, 0, table);

    this.globals = device.createBuffer({ label: "particle globals", size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.sortParams = device.createBuffer({ label: "particle sort params", size: this.sortParamData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.steps = this.createStorage("particle steps", this.stepData.byteLength);
    this.tables = this.createStorage("particle tables", this.tableData.byteLength);
    this.ensurePool(1024);
    this.ensureSlots(64);
  }

  /** Install this simulator as the engine's particle GPU backend (the first renderer to ask gets it). */
  install(): void {
    if (!ParticleEffect.gpuBackend)
      ParticleEffect.gpuBackend = this;
  }

  /** Remove this simulator as the backend; its effects return to the CPU as they empty. */
  uninstall(): void {
    if (ParticleEffect.gpuBackend === this)
      ParticleEffect.gpuBackend = null;
  }

  /**
   * Note that `scene` is being drawn, so its effects may simulate on the GPU. A simulator that draws takes over as the
   * backend from one that stopped drawing (a renderer created first for thumbnails, or a closed view).
   */
  markScene(scene: Scene): void {
    const now = performance.now();
    this.scenes.set(scene, now);
    this.lastDrawn = now;
    const current = ParticleEffect.gpuBackend;
    if (current !== this && current instanceof ParticleGpuSimulator && now - current.lastDrawn > SCENE_TIMEOUT_MS)
      ParticleEffect.gpuBackend = this;
  }

  /**
   * Whether `effect` simulates here: enabled, installed, a scene this renderer draws, nothing on the CPU watching
   * its particles (see `ParticleEffect._gpuCompatible`) and exactly one sprite renderer without motion blur copies.
   */
  accepts(effect: ParticleEffect): boolean {
    if (!this.enabled || ParticleEffect.gpuBackend !== this || !effect._gpuCompatible())
      return false;

    const scene = effect.scene;
    const seen = scene ? this.scenes.get(scene) : undefined;
    if (seen === undefined || performance.now() - seen > SCENE_TIMEOUT_MS)
      return false;

    // Exactly one renderer, a sprite renderer drawing this effect without motion blur copies.
    let sprite: ParticleSpriteRenderer | null = null;
    for (const c of effect.gameObject.components) {
      if (!(c instanceof ParticleRenderer))
        continue;

      if (sprite || !(c instanceof ParticleSpriteRenderer))
        return false;

      sprite = c;
    }

    return !!sprite && !sprite.motionBlur && !sprite.refraction;
  }

  /** Free `effect`'s pool range and parameter slot; its particles stop drawing. */
  release(effect: ParticleEffect): void {
    const handle = effect._gpu?.backendData as GpuEffect | null | undefined;
    if (!handle)
      return;

    effect._gpu!.backendData = null;
    // The effect may have been simulating in a simulator that has since handed over as the backend.
    const owner = handle.owner;
    owner.effects.delete(handle);
    owner.freeRange(handle);
    owner.freeSlots.push(handle.slot);
  }

  /**
   * This frame's GPU effect for `effect`, created (pool range, parameter slot) on first use; null when the effect
   * does not simulate here.
   */
  handle(effect: ParticleEffect): GpuEffect | null {
    const state = effect._gpu;
    if (!state || ParticleEffect.gpuBackend !== this)
      return null;

    let handle = state.backendData as GpuEffect | null;
    if (handle)
      return handle.owner === this ? handle : null;

    const capacity = state.capacity;
    const slot = this.allocateSlot();
    const range = this.allocateRange(capacity);
    const position = effect.worldPosition;
    handle = {
      owner: this,
      effect,
      slot,
      base: range.base,
      rangeSize: range.size,
      capacity,
      anchorX: position.x,
      anchorY: position.y,
      anchorZ: position.z,
      signature: [],
      outBase: -1,
      renderer: null,
      sheet: GPU_NONE,
      aspect: 1,
    };

    state.backendData = handle;
    this.effects.add(handle);

    // The range's slots belong to this effect, all dead until spawned.
    const owners = new Uint32Array(range.size).fill(GPU_NONE);
    owners.fill(slot, 0, capacity);
    this.device.queue.writeBuffer(this.owners!, range.base * 4, owners);
    this.device.queue.writeBuffer(this.pool!, range.base * GPU_PARTICLE_FLOATS * 4, new Float32Array(range.size * GPU_PARTICLE_FLOATS));
    return handle;
  }

  /**
   * Draw `handle`'s particles this frame as sprite instances `outBase` to `outBase + capacity` (dead slots become
   * invisible instances), with `renderer`'s settings, the sheet of `sheet` and the texture aspect `aspect`.
   */
  draw(handle: GpuEffect, renderer: ParticleSpriteRenderer, outBase: number, sheet: SpriteSheet | null, aspect: number): void {
    handle.outBase = outBase;
    handle.renderer = renderer;
    handle.sheet = sheet ? this.sheetOffset(sheet) : GPU_NONE;
    handle.aspect = aspect;
  }

  /**
   * Order sprite instances `first` to `first + count` back to front this frame, through the sprite lookup table.
   * Returns false (draw them unsorted) when there is nothing to sort or the frame's sort dispatches are used up.
   */
  sort(first: number, count: number): boolean {
    if (count < 2)
      return false;

    const dispatches = sortDispatches(nextPowerOfTwo(count));
    if (this.sortDispatches + dispatches > MAX_SORT_DISPATCHES)
      return false;

    this.sortDispatches += dispatches;
    this.sorts.push({ first, count });
    return true;
  }

  /** Sort dispatches requested this frame. */
  private sortDispatches = 0;

  /**
   * Upload this frame's births, steps and parameters, then record the simulation and the requested sorts into
   * `encoder`, writing sprite instances into `sprites` and sorted orders into `order`. `cam` is the camera position.
   */
  run(encoder: GPUCommandEncoder, sprites: GPUBuffer, order: GPUBuffer, cam: Vector3): void {
    this.batch = (this.batch + 1) >>> 0 || 1;
    this.effectCount = this.effects.size;
    if (this.effects.size === 0) {
      this.sorts.length = 0;
      this.sortDispatches = 0;
      this.liveParticles = 0;
      return;
    }

    let stepCount = 0;
    for (const handle of this.effects)
      stepCount += handle.effect._gpu?.steps.length ?? 0;
    this.ensureStepData(stepCount);

    let stepOffset = 0;
    let live = 0;
    const d = this.dynamicData;
    const u = this.dynamicU32;
    for (const handle of this.effects) {
      const effect = handle.effect;
      const state = effect._gpu!;
      live += state.live;
      this.updateStatics(handle);
      this.uploadSpawns(handle);

      const o = handle.slot * GPU_DYNAMIC_FLOATS;
      const steps = state.steps;
      u[o + GpuDynamic.base] = handle.base;
      u[o + GpuDynamic.outBase] = handle.outBase >= 0 ? handle.outBase : GPU_NONE;
      u[o + GpuDynamic.stepOffset] = stepOffset;
      u[o + GpuDynamic.stepCount] = steps.length;
      for (let i = 0; i < steps.length; i++)
        this.stepData[stepOffset + i] = steps[i];
      stepOffset += steps.length;
      steps.length = 0;

      d[o + GpuDynamic.anchor] = handle.anchorX - cam.x;
      d[o + GpuDynamic.anchor + 1] = handle.anchorY - cam.y;
      d[o + GpuDynamic.anchor + 2] = handle.anchorZ - cam.z;
      const renderer = handle.renderer;
      d[o + GpuDynamic.anchor + 3] = renderer ? Math.abs((renderer.scale / 2) * renderer.worldScale.x) : 1;

      const world = effect.worldTransform;
      d[o + GpuDynamic.emitter] = world.position.x - handle.anchorX;
      d[o + GpuDynamic.emitter + 1] = world.position.y - handle.anchorY;
      d[o + GpuDynamic.emitter + 2] = world.position.z - handle.anchorZ;
      d[o + GpuDynamic.emitter + 3] = handle.aspect;

      if (effect.forceSpace === ParticleSimulationSpace.Local) {
        const f = world.rotation.rotate(effect.forceDirection);
        d[o + GpuDynamic.worldForce] = f.x;
        d[o + GpuDynamic.worldForce + 1] = f.y;
        d[o + GpuDynamic.worldForce + 2] = f.z;
      }
      u[o + GpuDynamic.worldForce + 3] = handle.sheet;

      const rotation: Rotation | null = renderer && renderer.alignment === BillboardAlignment.Object ? renderer.worldRotation : null;
      d[o + GpuDynamic.objectRotation] = rotation?.x ?? 0;
      d[o + GpuDynamic.objectRotation + 1] = rotation?.y ?? 0;
      d[o + GpuDynamic.objectRotation + 2] = rotation?.z ?? 0;
      d[o + GpuDynamic.objectRotation + 3] = rotation?.w ?? 1;
      u[o + GpuDynamic.capacity] = handle.capacity;

      // Next frame's draw is set by the particle pass again.
      handle.outBase = -1;
      handle.renderer = null;
    }

    this.liveParticles = live;
    const device = this.device;
    device.queue.writeBuffer(this.dynamics!, 0, d.buffer, 0, this.nextSlot * GPU_DYNAMIC_FLOATS * 4);
    if (stepOffset > 0)
      device.queue.writeBuffer(this.steps, 0, this.stepData.buffer, 0, stepOffset * 4);
    this.uploadTables();

    this.globalData[0] = this.batch;
    this.globalData[1] = this.poolUsed;
    this.globalData[2] = (Math.random() * 0xffffffff) >>> 0;
    device.queue.writeBuffer(this.globals, 0, this.globalData);

    if (!this.simulateGroup || this.boundSprites !== sprites) {
      this.boundSprites = sprites;
      this.simulateGroup = this.createSimulateGroup(sprites);
    }

    const pass = encoder.beginComputePass({ label: "Particle Simulate" });
    pass.setPipeline(this.simulatePipeline);
    pass.setBindGroup(0, this.simulateGroup);
    pass.dispatchWorkgroups(Math.ceil(this.poolUsed / 64));
    pass.end();

    this.recordSorts(encoder, sprites, order);
  }

  /** Encode the effect's static parameters again when anything they depend on changed. */
  private updateStatics(handle: GpuEffect): void {
    const effect = handle.effect;
    const renderer = handle.renderer;
    const signature = signatureOf(effect, renderer, this.signatureScratch);
    if (sameSignature(signature, handle.signature))
      return;

    // A frame without a renderer keeps the renderer values of the last encoding.
    if (!renderer && handle.signature.length > signature.length)
      return;

    handle.signature = signature.slice();
    const s = this.staticScratch;
    s.fill(0);
    const floats: Array<[GpuFloat, ParticleFloat]> = [
      [GpuFloat.Damping, effect.damping],
      [GpuFloat.ForceScale, effect.forceScale],
      [GpuFloat.OrbitX, effect.orbitalForce.x],
      [GpuFloat.OrbitY, effect.orbitalForce.y],
      [GpuFloat.OrbitZ, effect.orbitalForce.z],
      [GpuFloat.OrbitPull, effect.orbitalPull],
      [GpuFloat.MoveX, effect.constantMovement.x],
      [GpuFloat.MoveY, effect.constantMovement.y],
      [GpuFloat.MoveZ, effect.constantMovement.z],
      [GpuFloat.Brightness, effect.brightness],
      [GpuFloat.Alpha, effect.alpha],
      [GpuFloat.Scale, effect.scale],
      [GpuFloat.Stretch, effect.stretch],
      [GpuFloat.Pitch, effect.pitch],
      [GpuFloat.Yaw, effect.yaw],
      [GpuFloat.Roll, effect.roll],
      [GpuFloat.SequenceTime, effect.sequenceTime],
      [GpuFloat.SequenceSpeed, effect.sequenceSpeed],
      [GpuFloat.SequenceId, effect.sequenceId],
    ];
    for (const [index, value] of floats)
      this.encodeFloat(index * GPU_FLOAT_STRIDE, value);

    this.encodeGradient(effect.gradient);
    const tint = effect.tint;
    s[GpuStatic.tint] = tint.r;
    s[GpuStatic.tint + 1] = tint.g;
    s[GpuStatic.tint + 2] = tint.b;
    s[GpuStatic.tint + 3] = tint.a;

    const dir = effect.forceDirection;
    s[GpuStatic.forceDirection] = dir.x;
    s[GpuStatic.forceDirection + 1] = dir.y;
    s[GpuStatic.forceDirection + 2] = dir.z;

    let flags = 0;
    if (effect.applyColor) flags |= GpuFlag.ApplyColor;
    if (effect.applyAlpha) flags |= GpuFlag.ApplyAlpha;
    if (effect.applyShape) flags |= GpuFlag.ApplyShape;
    if (effect.applyRotation) flags |= GpuFlag.ApplyRotation;
    if (effect.force) flags |= GpuFlag.Force;
    if (effect.sheetSequence) flags |= GpuFlag.SheetSequence;
    if (effect.sequenceFitToLifetime) flags |= GpuFlag.FitToLifetime;
    if (effect.forceSpace === ParticleSimulationSpace.Local) flags |= GpuFlag.ForceLocal;
    if (effect.snapToFrame) flags |= GpuFlag.SnapToFrame;
    if (!effect.orbitalForce.isNearlyZero()) flags |= GpuFlag.Orbit;
    if (!effect.orbitalPull.isNearlyZero()) flags |= GpuFlag.OrbitPull;
    if (!effect.constantMovement.isNearlyZero()) flags |= GpuFlag.ConstantMovement;
    if (Math.abs(dir.x) > 0.0001 || Math.abs(dir.y) > 0.0001 || Math.abs(dir.z) > 0.0001) flags |= GpuFlag.ForceDirection;

    if (renderer) {
      const alignment = renderer.alignment;
      if (alignment === BillboardAlignment.LookAtCamera || alignment === BillboardAlignment.RotateToCamera) flags |= GpuFlag.FixVelocity;
      if (alignment === BillboardAlignment.Object) flags |= GpuFlag.ObjectAlignment;
      const pivot = renderer.pivot;
      s[GpuStatic.render] = alignment;
      s[GpuStatic.render + 1] = renderer.faceVelocity ? renderer.rotationOffset : -1;
      s[GpuStatic.render + 2] = pivot.x;
      s[GpuStatic.render + 3] = pivot.y;
      s[GpuStatic.render2] = renderer.depthFeather;
      s[GpuStatic.render2 + 1] = Math.min(Math.max(renderer.fogStrength, 0), 1);
      s[GpuStatic.render2 + 2] = Math.max(renderer.cameraFadeNear, 0);
      s[GpuStatic.render2 + 3] = Math.max(renderer.cameraFadeFar, 0);
      s[GpuStatic.render3] = renderer.lighting ? 1 : 0;
      s[GpuStatic.render3 + 1] = renderer.additive ? 1 : 0;
    }

    this.staticU32[GpuStatic.flags] = flags;
    this.device.queue.writeBuffer(this.statics!, handle.slot * GPU_STATIC_FLOATS * 4, s);
  }

  /** Write a ParticleFloat's type, evaluation, constants and curve offsets at `o` of the static scratch. */
  private encodeFloat(o: number, value: ParticleFloat): void {
    const s = this.staticScratch;
    s[o] = value.type;
    s[o + 1] = value.evaluation;
    s[o + 2] = value.constantA;
    s[o + 3] = value.constantB;
    const curves = value.type === ParticleFloatType.Curve || value.type === ParticleFloatType.CurveRange;
    this.staticU32[o + 4] = curves && value.curveA ? this.curveOffset(value.curveA) : GPU_NONE;
    this.staticU32[o + 5] = curves && value.curveB ? this.curveOffset(value.curveB) : GPU_NONE;
  }

  /** Write the effect gradient's type, evaluation, constants and gradient offset. */
  private encodeGradient(value: ParticleGradient): void {
    const s = this.staticScratch;
    const o = GpuStatic.gradient;
    s[o] = value.type;
    s[o + 1] = value.evaluation;
    this.staticU32[o + 2] = value.type === ParticleGradientType.Gradient ? this.gradientOffset(value.gradientA) : GPU_NONE;
    const a = value.constantA, b = value.constantB;
    s[o + 4] = a.r;
    s[o + 5] = a.g;
    s[o + 6] = a.b;
    s[o + 7] = a.a;
    s[o + 8] = b.r;
    s[o + 9] = b.g;
    s[o + 10] = b.b;
    s[o + 11] = b.a;
  }

  /** The table offset of a curve: frame count, time range, value range, then (time, value, in, out, mode) frames. */
  private curveOffset(curve: Curve): number {
    const known = this.curveOffsets.get(curve);
    if (known !== undefined)
      return known;

    const values = [curve.frames.length, curve.timeRange.x, curve.timeRange.y, curve.valueRange.x, curve.valueRange.y];
    for (const f of curve.frames)
      values.push(f.time, f.value, f.in, f.out, f.mode);

    const offset = this.appendTable(values);
    this.curveOffsets.set(curve, offset);
    return offset;
  }

  /** The table offset of a gradient: stop counts and blending, then (time, rgba) colours and (time, alpha) alphas. */
  private gradientOffset(gradient: Gradient): number {
    const known = this.gradientOffsets.get(gradient);
    if (known !== undefined)
      return known;

    const values = [gradient.colors.length, gradient.alphas.length, gradient.blending === GradientBlendMode.Stepped ? 1 : 0];
    for (const c of gradient.colors)
      values.push(c.time, c.value.r, c.value.g, c.value.b, c.value.a);
    for (const a of gradient.alphas)
      values.push(a.time, a.value);

    const offset = this.appendTable(values);
    this.gradientOffsets.set(gradient, offset);
    return offset;
  }

  /**
   * The table offset of a sprite sheet: sequence count, then per sequence (clamp, duration, frame count, offset of its
   * frames from the record's start), then each sequence's (duration, u0, v0, u1, v1) frames.
   */
  private sheetOffset(sheet: SpriteSheet): number {
    const known = this.sheetOffsets.get(sheet);
    if (known !== undefined)
      return known;

    const sequences = sheet.sequences;
    const values = [sequences.length];
    let frame = 1 + sequences.length * 4;
    for (const seq of sequences) {
      values.push(seq.clamp ? 1 : 0, seq.duration, seq.frames.length, frame);
      frame += seq.frames.length * 5;
    }

    for (const seq of sequences)
      for (const f of seq.frames)
        values.push(f.duration, f.rect[0], f.rect[1], f.rect[2], f.rect[3]);

    const offset = this.appendTable(values);
    this.sheetOffsets.set(sheet, offset);
    return offset;
  }

  /** Append `values` to the table (reusing an identical earlier record) and return its offset. */
  private appendTable(values: number[]): number {
    const key = values.join(",");
    const known = this.contentOffsets.get(key);
    if (known !== undefined)
      return known;

    if (this.tableUsed + values.length > this.tableData.length) {
      let size = this.tableData.length;
      while (this.tableUsed + values.length > size)
        size *= 2;

      const data = new Float32Array(size);
      data.set(this.tableData.subarray(0, this.tableUsed));
      this.tableData = data;
      this.tables.destroy();
      this.tables = this.createStorage("particle tables", size * 4);
      this.tableUploaded = 0;
      this.simulateGroup = null;
    }

    const offset = this.tableUsed;
    this.tableData.set(values, offset);
    this.tableUsed += values.length;
    this.contentOffsets.set(key, offset);
    return offset;
  }

  /** Upload table records appended since the last frame. */
  private uploadTables(): void {
    if (this.tableUploaded === this.tableUsed)
      return;

    this.device.queue.writeBuffer(this.tables, this.tableUploaded * 4, this.tableData.buffer, this.tableUploaded * 4, (this.tableUsed - this.tableUploaded) * 4);
    this.tableUploaded = this.tableUsed;
  }

  /** Write the particles `handle`'s effect emitted since the last frame into their pool slots. */
  private uploadSpawns(handle: GpuEffect): void {
    const state = handle.effect._gpu!;
    const spawned = state.spawned;
    if (spawned.length === 0)
      return;

    if (this.spawnScratch.length < spawned.length * GPU_PARTICLE_FLOATS) {
      this.spawnScratch = new Float32Array(spawned.length * GPU_PARTICLE_FLOATS * 2);
      this.spawnU32 = new Uint32Array(this.spawnScratch.buffer);
    }

    // Runs of consecutive slots go up in one write each.
    const f = this.spawnScratch;
    const u = this.spawnU32;
    let runStart = -1;
    let runSlot = -1;
    let runLength = 0;
    const flush = () => {
      if (runLength > 0)
        this.device.queue.writeBuffer(this.pool!, (handle.base + runSlot) * GPU_PARTICLE_FLOATS * 4, f.buffer, runStart * GPU_PARTICLE_FLOATS * 4, runLength * GPU_PARTICLE_FLOATS * 4);
      runLength = 0;
    };

    // A slot reused within one frame keeps only its latest particle.
    const lastFor = new Map<number, number>();
    for (let i = 0; i < spawned.length; i++)
      if (spawned[i].gpuSlot >= 0)
        lastFor.set(spawned[i].gpuSlot, i);

    let written = 0;
    for (let i = 0; i < spawned.length; i++) {
      const p = spawned[i];
      const slot = p.gpuSlot;
      if (slot < 0 || lastFor.get(slot) !== i)
        continue;

      if (runLength > 0 && slot !== runSlot + runLength)
        flush();

      if (runLength === 0) {
        runStart = written;
        runSlot = slot;
      }

      const o = written * GPU_PARTICLE_FLOATS;
      f[o] = p.px - handle.anchorX;
      f[o + 1] = p.py - handle.anchorY;
      f[o + 2] = p.pz - handle.anchorZ;
      f[o + 3] = 0;
      f[o + 4] = p.vx;
      f[o + 5] = p.vy;
      f[o + 6] = p.vz;
      f[o + 7] = p.deathTime - p.bornTime;
      f[o + 8] = 0;
      f[o + 9] = 0;
      f[o + 10] = 0;
      f[o + 11] = 1;
      f[o + 12] = p.startScale;
      f[o + 13] = p.startPitch;
      f[o + 14] = p.startYaw;
      f[o + 15] = p.startRoll;
      f[o + 16] = 0;
      u[o + 17] = 0;
      u[o + 18] = p.randomSeed;
      u[o + 19] = 1;
      u[o + 20] = this.batch;
      u[o + 21] = state.spawnedStep[i];
      u[o + 22] = 0;
      u[o + 23] = 0;
      written++;
      runLength++;
    }

    flush();
    state.releaseSpawned();
  }

  /** Record the sort dispatches the particle pass asked for, then forget them. */
  private recordSorts(encoder: GPUCommandEncoder, sprites: GPUBuffer, order: GPUBuffer): void {
    const sorts = this.sorts;
    if (sorts.length === 0)
      return;

    let scratch = 0;
    for (const s of sorts)
      scratch += nextPowerOfTwo(s.count);
    this.ensureSortScratch(scratch);

    if (!this.sortGroup || this.boundOrder !== order || this.boundSprites !== sprites) {
      this.boundOrder = order;
      this.sortGroup = this.device.createBindGroup({
        label: "particle sort",
        layout: this.sortBlockPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: sprites } },
          { binding: 1, resource: { buffer: order } },
          { binding: 2, resource: { buffer: this.sortKeys! } },
          { binding: 3, resource: { buffer: this.sortIndices! } },
          { binding: 4, resource: { buffer: this.sortParams, size: 32 } },
        ],
      });
    }

    // Each dispatch's parameters: (first, count, n, scratch), (k, j, mode, first stage).
    const records: Array<{ pipeline: GPUComputePipeline; groups: number }> = [];
    const p = this.sortParamData;
    const push = (first: number, count: number, n: number, offset: number, k: number, j: number, mode: number, kStart: number, pipeline: GPUComputePipeline, groups: number): void => {
      if (records.length >= MAX_SORT_DISPATCHES)
        return;

      const o = (records.length * GPU_SORT_PARAMS_STRIDE) / 4;
      p[o] = first;
      p[o + 1] = count;
      p[o + 2] = n;
      p[o + 3] = offset;
      p[o + 4] = k;
      p[o + 5] = j;
      p[o + 6] = mode;
      p[o + 7] = kStart;
      records.push({ pipeline, groups });
    };

    let offset = 0;
    for (const s of sorts) {
      const n = nextPowerOfTwo(s.count);
      const blocks = Math.max(1, n / GPU_SORT_BLOCK);
      if (n <= GPU_SORT_BLOCK) {
        push(s.first, s.count, n, offset, 0, 0, 3, 2, this.sortBlockPipeline, 1);
      } else {
        push(s.first, s.count, n, offset, 0, 0, 1, 2, this.sortBlockPipeline, blocks);
        for (let k = GPU_SORT_BLOCK * 2; k <= n; k *= 2) {
          for (let j = k / 2; j >= GPU_SORT_BLOCK; j /= 2)
            push(s.first, s.count, n, offset, k, j, 0, k, this.sortGlobalPipeline, Math.ceil(n / 2 / 256));
          push(s.first, s.count, n, offset, k, 0, k === n ? 2 : 0, k, this.sortBlockPipeline, blocks);
        }
      }

      offset += n;
    }

    sorts.length = 0;
    this.sortDispatches = 0;
    this.device.queue.writeBuffer(this.sortParams, 0, p.buffer, 0, records.length * GPU_SORT_PARAMS_STRIDE);
    const pass = encoder.beginComputePass({ label: "Particle Sort" });
    records.forEach((record, i) => {
      pass.setPipeline(record.pipeline);
      pass.setBindGroup(0, this.sortGroup!, [i * GPU_SORT_PARAMS_STRIDE]);
      pass.dispatchWorkgroups(record.groups);
    });
    pass.end();
  }

  /** Grow the sort scratch to `count` keys and indices. */
  private ensureSortScratch(count: number): void {
    if (count <= this.sortCapacity)
      return;

    this.sortCapacity = Math.max(count, this.sortCapacity * 2, 4096);
    this.sortKeys?.destroy();
    this.sortIndices?.destroy();
    this.sortKeys = this.createStorage("particle sort keys", this.sortCapacity * 4);
    this.sortIndices = this.createStorage("particle sort indices", this.sortCapacity * 4);
    this.sortGroup = null;
  }

  /** The simulation bind group over the current buffers. */
  private createSimulateGroup(sprites: GPUBuffer): GPUBindGroup {
    return this.device.createBindGroup({
      label: "particle simulate",
      layout: this.simulatePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.pool! } },
        { binding: 1, resource: { buffer: this.owners! } },
        { binding: 2, resource: { buffer: this.statics! } },
        { binding: 3, resource: { buffer: this.dynamics! } },
        { binding: 4, resource: { buffer: this.steps } },
        { binding: 5, resource: { buffer: this.tables } },
        { binding: 6, resource: { buffer: this.randoms } },
        { binding: 7, resource: { buffer: sprites } },
        { binding: 8, resource: { buffer: this.globals } },
      ],
    });
  }

  /** A parameter slot, growing the parameter buffers when needed. */
  private allocateSlot(): number {
    const free = this.freeSlots.pop();
    if (free !== undefined)
      return free;

    if (this.nextSlot >= this.slotCapacity)
      this.ensureSlots(this.slotCapacity * 2);

    return this.nextSlot++;
  }

  /** Room for `count` parameter slots (keeping the static parameters already written). */
  private ensureSlots(count: number): void {
    if (count <= this.slotCapacity)
      return;

    const old = this.statics;
    const statics = this.createStorage("particle statics", count * GPU_STATIC_FLOATS * 4);
    if (old) {
      const encoder = this.device.createCommandEncoder({ label: "particle statics grow" });
      encoder.copyBufferToBuffer(old, 0, statics, 0, old.size);
      this.device.queue.submit([encoder.finish()]);
      old.destroy();
    }

    this.statics = statics;
    this.dynamics?.destroy();
    this.dynamics = this.createStorage("particle dynamics", count * GPU_DYNAMIC_FLOATS * 4);
    const data = new Float32Array(count * GPU_DYNAMIC_FLOATS);
    data.set(this.dynamicData);
    this.dynamicData = data;
    this.dynamicU32 = new Uint32Array(data.buffer);
    this.slotCapacity = count;
    this.simulateGroup = null;
  }

  /** Room for `count` step deltas this frame. */
  private ensureStepData(count: number): void {
    if (count <= this.stepData.length)
      return;

    let size = this.stepData.length;
    while (size < count)
      size *= 2;

    this.stepData = new Float32Array(size);
    this.steps.destroy();
    this.steps = this.createStorage("particle steps", size * 4);
    this.simulateGroup = null;
  }

  /** A pool range of at least `capacity` slots (a power of two), from the free lists or the end of the pool. */
  private allocateRange(capacity: number): { base: number; size: number } {
    let size = 1;
    let sizeClass = 0;
    while (size < capacity && sizeClass < MAX_RANGE_CLASS) {
      size *= 2;
      sizeClass++;
    }

    const free = this.freeRanges[sizeClass]?.pop();
    if (free !== undefined)
      return { base: free, size };

    // Keep ranges aligned to their size so the pool never fragments below a class.
    const base = Math.ceil(this.poolUsed / size) * size;
    this.ensurePool(base + size);
    this.poolUsed = base + size;
    return { base, size };
  }

  /** Return an effect's range to its free list, marking every slot unowned and dead. */
  private freeRange(handle: GpuEffect): void {
    let sizeClass = 0;
    while (1 << sizeClass < handle.rangeSize)
      sizeClass++;

    (this.freeRanges[sizeClass] ??= []).push(handle.base);
    this.device.queue.writeBuffer(this.owners!, handle.base * 4, new Uint32Array(handle.rangeSize).fill(GPU_NONE));
  }

  /** Room for `slots` particles in the pool (keeping the particles already there). */
  private ensurePool(slots: number): void {
    if (slots <= this.poolCapacity)
      return;

    let capacity = Math.max(this.poolCapacity, 1024);
    while (capacity < slots)
      capacity *= 2;

    const pool = this.createStorage("particle pool", capacity * GPU_PARTICLE_FLOATS * 4);
    const owners = this.createStorage("particle owners", capacity * 4);
    this.device.queue.writeBuffer(owners, 0, new Uint32Array(capacity).fill(GPU_NONE));
    if (this.pool && this.owners) {
      const encoder = this.device.createCommandEncoder({ label: "particle pool grow" });
      encoder.copyBufferToBuffer(this.pool, 0, pool, 0, this.pool.size);
      encoder.copyBufferToBuffer(this.owners, 0, owners, 0, this.owners.size);
      this.device.queue.submit([encoder.finish()]);
      this.pool.destroy();
      this.owners.destroy();
    }

    this.pool = pool;
    this.owners = owners;
    this.poolCapacity = capacity;
    this.simulateGroup = null;
  }

  /** A storage buffer that can also be written from the CPU and copied. */
  private createStorage(label: string, bytes: number): GPUBuffer {
    return this.device.createBuffer({ label, size: Math.max(16, bytes), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
  }
}

/** Dispatches `recordSorts` uses for `n` padded elements: a block sort, then per longer stage its global steps and a merge. */
function sortDispatches(n: number): number {
  let count = 1;
  for (let k = GPU_SORT_BLOCK * 2; k <= n; k *= 2)
    count += Math.log2(k / GPU_SORT_BLOCK) + 1;
  return count;
}

/** The smallest power of two at or above `n`. */
function nextPowerOfTwo(n: number): number {
  let p = 1;
  while (p < n)
    p *= 2;
  return p;
}

/** Log the WGSL compiler errors of `module` (named `name`). */
function reportCompilation(module: GPUShaderModule, name: string): void {
  void module.getCompilationInfo().then((info) => {
    for (const message of info.messages)
      if (message.type === "error")
        Log.error(`WGSL ${name}:${message.lineNum}:${message.linePos} ${message.message}`);
  });
}

export type { GpuEffect };
