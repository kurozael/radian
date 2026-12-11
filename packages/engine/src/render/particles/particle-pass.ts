import { Log } from "../../core/log.ts";
import type { Scene } from "../../core/scene.ts";
import type { ColorOut } from "../../math/gradient.ts";
import type { Rotation } from "../../math/rotation.ts";
import type { Vector3 } from "../../math/vector3.ts";
import { lineRenderers, SpriteBillboardMode, spriteRenderers, type LineRenderer, type SpriteRenderer } from "../../components/rendering.ts";
import { FilterMode } from "../../components/sprite.ts";
import { BillboardAlignment, ParticleSortMode, particleSpriteRenderers, type ParticleSpriteRenderer } from "../../components/particles/particle-renderers.ts";
import type { TextureCache } from "../textures.ts";
import { FROXEL_ATLAS, FROXEL_WGSL, FROXELS, LINE_VERTEX_FLOATS, LINE_WGSL, PARTICLE_VIEW_FLOATS, SPRITE_FLOATS, SPRITE_WGSL } from "./particle-shaders.ts";
import { sampleSheet, SpriteSheetCache, type SheetSample } from "./sprite-sheets.ts";
import { ParticleGpuSimulator, type GpuEffect } from "./particle-gpu.ts";
import type { RenderTagFilter } from "../render-tags.ts";
import { lazyRenderPipelines, shaderModules, type LazyPipelines } from "../pipeline-cache.ts";
import { LineGeometry } from "./line-geometry.ts";

/** How a draw blends into the HDR target. */
const enum Blend {
  Alpha,
  Additive,
  Opaque,
}

/** The targets the pass draws into: the resolved HDR colour and the resolved scene depth (read only). */
export interface ParticlePassTargets {
  /** Target width in pixels. */
  width: number;
  /** Target height in pixels. */
  height: number;
  /** Single-sample HDR colour after the main pass. */
  hdrView: GPUTextureView;
  /** Single-sample scene depth (reverse-Z), bound read-only and sampled for soft particles. */
  depth: GPUTexture;
  /** View of {@link depth}. */
  depthView: GPUTextureView;
}

/** The camera the pass draws for. */
export interface ParticlePassView {
  position: Vector3;
  rotation: Rotation;
  /** Near plane distance, where the particle lighting froxels start. */
  zNear?: number;
  /** Far plane distance, where they end (engine slices its light clusters between the two). */
  zFar?: number;
  /** The camera's render tag filter; renderers it rejects are not drawn. */
  tags?: RenderTagFilter | null;
  /**
   * The view's camera-relative frustum planes (left, right, bottom, top, near: normalized xyz normal and w distance),
   * which lines wholly outside are skipped against; absent draws every line.
   */
  frustum?: Float64Array | null;
}

/** One draw call. */
interface Draw {
  kind: "sprite" | "line";
  blend: Blend;
  texture: GPUTextureView;
  /** Sampler key: the FilterMode, plus {@link SINGLE_MIP} for textures engine samples at full resolution. */
  filter: number;
  first: number;
  count: number;
  /** Squared camera distance, for back-to-front ordering. */
  distance: number;
  /** Drawn in the game layer (engine `RenderOptions.Game` or `Overlay`). */
  game: boolean;
  /** Also drawn into the effects bloom layer (engine `RenderOptions.Bloom`). */
  bloom: boolean;
  /** Instances read through the GPU sort's order (a sorted group with GPU-written sprites). */
  lookup: boolean;
}

/**
 * Particle sprite renderers drawn together in one instanced draw, like the engine's sprite render groups
 * (`SceneSpriteSystem.GetRenderGroupKey`): same blending, sorting, render layers, texture and sampler. A sorted group
 * is ordered back to front across all its renderers' particles, as the engine sorts a whole batch.
 */
interface SpriteGroup {
  /** The group key. */
  key: string;
  /** Blending. */
  blend: Blend;
  /** The shared texture. */
  texture: GPUTextureView;
  /** Sampler key. */
  filter: number;
  /** Sorted back to front. */
  sorted: boolean;
  /** Drawn in the game layer. */
  game: boolean;
  /** Drawn into the bloom layer. */
  bloom: boolean;
  /** The renderers in the group, in scene order. */
  renderers: ParticleSpriteRenderer[];
  /** Each renderer's texture path. */
  paths: string[];
  /** Each renderer's GPU effect, or null for one simulated on the CPU. */
  gpu: Array<GpuEffect | null>;
  /** Bounds of the effect centres, for ordering the group among other draws. */
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

/** Sampler key bit: sample only mip 0 (the compiled texture had no mips). */
const SINGLE_MIP = 0x100;

/** Sampler key bit: wrap texture V for scrolling world-space line and trail ribbons. */
const WRAP_V = 0x200;

/**
 * The effects bloom layer's format. engine renders that layer in `RENDER_SRGB` colour space, so what it holds is
 * clamped to 1: a bright effect glows like a white one there, and its HDR excess blooms only through the threshold.
 */
export const BLOOM_LAYER_FORMAT: GPUTextureFormat = "rgba8unorm-srgb";

/** Right-shift applied to viewport dimensions for the quarter-res selective particle bloom layer (Borealis `BloomLayer`). */
export const BLOOM_LAYER_SCALE_SHIFT = 2;

/** Idle frames with 0 visible bloom-flagged particles before reclaiming quarter-res bloom layer textures. */
export const BLOOM_LAYER_IDLE_FRAMES = 60;

/** Fullscreen reverse-Z conservative depth downsample (4x4 -> 1x1 max depth) for quarter-res particle bloom depth testing. */
const BLOOM_DEPTH_DOWNSAMPLE_WGSL = /* wgsl */ `
@group(0) @binding(0) var srcDepth: texture_depth_2d;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @builtin(frag_depth) f32 {
  let maxCoord = vec2i(textureDimensions(srcDepth)) - vec2i(1);
  let base = vec2i(floor(pos.xy)) * 4;
  // Reverse-Z: max depth is the nearest occluder across the 4x4 block so glow never bleeds through solid hulls.
  let d0 = textureLoad(srcDepth, clamp(base + vec2i(1, 1), vec2i(0), maxCoord), 0);
  let d1 = textureLoad(srcDepth, clamp(base + vec2i(3, 1), vec2i(0), maxCoord), 0);
  let d2 = textureLoad(srcDepth, clamp(base + vec2i(1, 3), vec2i(0), maxCoord), 0);
  let d3 = textureLoad(srcDepth, clamp(base + vec2i(3, 3), vec2i(0), maxCoord), 0);
  return max(max(d0, d1), max(d2, d3));
}
`;

const BLENDS: Record<Blend, GPUBlendState | undefined> = {
  [Blend.Alpha]: { color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" }, alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" } },
  [Blend.Additive]: { color: { srcFactor: "src-alpha", dstFactor: "one" }, alpha: { srcFactor: "zero", dstFactor: "one" } },
  [Blend.Opaque]: undefined,
};

/**
 * Draws particle sprites, SpriteRenderers and LineRenderers after the main pass, into the resolved HDR target with
 * the scene depth bound read-only (depth tested, and sampled for soft particles). Ported from the engine's sprite
 * batching (`SceneSpriteSystem`, `SpriteBatchSceneObject`, `IBatchedParticleSpriteRenderer.ProcessParticlesDirectly`,
 * `sprite_ps.shader`, `sprite_cs.shader`) and line rendering (`LineRenderer`, `line.shader`, `line_cs.shader`).
 *
 * Each renderer is one instanced draw; draws are ordered back to front by the effect's distance, and a renderer
 * sorted ByDistance sorts its own particles. Sprite instance data and line vertices are written into reused typed
 * arrays: drawing allocates nothing per particle.
 */
export class ParticlePass {
  /** Sprite sheets of particle textures. */
  readonly sheets = new SpriteSheetCache();

  private readonly device: GPUDevice;
  private readonly textures: TextureCache;
  private readonly particleLayout: GPUBindGroupLayout;
  private readonly textureLayout: GPUBindGroupLayout;
  private readonly pipelineLayout: GPUPipelineLayout;
  private readonly spritePipelines: GPURenderPipeline[];
  private readonly linePipelines: GPURenderPipeline[];
  /** {@link spritePipelines} drawing into the bloom layer's {@link BLOOM_LAYER_FORMAT}. */
  private readonly spriteLayerPipelines: GPURenderPipeline[];
  /** {@link linePipelines} drawing into the bloom layer's {@link BLOOM_LAYER_FORMAT}. */
  private readonly lineLayerPipelines: GPURenderPipeline[];
  private readonly samplers = new Map<number, GPUSampler>();
  private readonly textureGroups = new WeakMap<GPUTextureView, Map<number, GPUBindGroup>>();
  private readonly viewBuffer: GPUBuffer;
  private readonly viewData = new Float32Array(PARTICLE_VIEW_FLOATS);

  private spriteData = new Float32Array(SPRITE_FLOATS * 1024);
  private spriteBuffer: GPUBuffer;
  private spriteCount = 0;
  /** Sprite ranges the GPU simulation writes this frame (first, count pairs): not uploaded from the CPU. */
  private readonly gpuRanges: number[] = [];
  /** This frame's LineRenderer ribbons, culled against {@link ParticlePassView.frustum}. */
  readonly lines = new LineGeometry();
  private lineBuffer: GPUBuffer;
  /** {@link lines}' triangle-list indices. */
  private lineIndexBuffer: GPUBuffer;
  private particleGroup: GPUBindGroup | null = null;
  private particleGroupDepth: GPUTexture | null = null;

  private readonly draws: Draw[] = [];
  private drawCount = 0;
  private orderBuffer: GPUBuffer;
  private readonly groups = new Map<string, SpriteGroup>();
  private readonly groupPool: SpriteGroup[] = [];
  private readonly textureIds = new WeakMap<GPUTextureView, number>();
  private nextTextureId = 1;

  /** Simulates eligible particle effects on the GPU and writes their sprites (see `particle-gpu.ts`). */
  readonly gpu: ParticleGpuSimulator;

  /** Lit sprites' light per froxel (engine `ParticleLightingSystem`), as an atlas of depth slices. */
  private readonly froxelAtlas: GPUTexture;
  private readonly froxelView: GPUTextureView;
  private readonly froxelSampler: GPUSampler;
  private readonly froxelPipeline: GPURenderPipeline;
  /** Whether a lit sprite is drawn this frame, so the froxels need lighting. */
  private litSprites = false;
  private readonly drawOrder: Draw[] = [];
  private readonly sortIndices: number[] = [];
  private sortDistances = new Float32Array(1024);
  private sortScratch = new Float32Array(SPRITE_FLOATS * 1024);
  private readonly sheetSample: SheetSample = { a0: 0, a1: 0, a2: 1, a3: 1, b0: 0, b1: 0, b2: 1, b3: 1, blend: 0 };
  private readonly color: ColorOut = { r: 0, g: 0, b: 0, a: 0 };
  private readonly compareDistance = (a: number, b: number) => this.sortDistances[b] - this.sortDistances[a];
  private readonly compareDraws = (a: Draw, b: Draw) => (a.blend === Blend.Opaque ? 0 : 1) - (b.blend === Blend.Opaque ? 0 : 1) || b.distance - a.distance;

  /** Draw calls issued last frame. */
  drawCalls = 0;

  /**
   * This frame's effects bloom layer (engine `BloomLayer`): bloom-flagged sprites and lines drawn on their own for the
   * Bloom post effect to add without its threshold. Null when nothing drew into it this frame.
   */
  bloomLayerView: GPUTextureView | null = null;

  private bloomLayer: GPUTexture | null = null;
  private bloomLayerTarget: GPUTextureView | null = null;
  private bloomDepth: GPUTexture | null = null;
  private bloomDepthView: GPUTextureView | null = null;
  private bloomParticleGroup: GPUBindGroup | null = null;
  private bloomParticleGroupSpriteBuf: GPUBuffer | null = null;
  /** The bloom layer's quarter-resolution depth downsample, compiled on first use or by {@link warmPipelines}. */
  private readonly bloomDepthDownsamplePipelines: LazyPipelines<number, GPURenderPipeline>;
  private bloomDepthDownsampleGroup: GPUBindGroup | null = null;
  private bloomDepthDownsampleSource: GPUTexture | null = null;
  private bloomIdleFrames = 0;
  private readonly colorFormat: GPUTextureFormat;
  private readonly depthFormat: GPUTextureFormat;

  /** Sprite instances drawn last frame, motion blur copies and GPU slots included. */
  sprites = 0;

  /** Particle sprite renderers drawn last frame, before batching. */
  renderers = 0;

  constructor(device: GPUDevice, frameLayout: GPUBindGroupLayout, lightingLayout: GPUBindGroupLayout, textures: TextureCache, colorFormat: GPUTextureFormat, depthFormat: GPUTextureFormat) {
    this.device = device;
    this.textures = textures;
    this.colorFormat = colorFormat;
    this.depthFormat = depthFormat;
    const bloomDepthModule = shaderModules<number>(device, () => "particle bloom depth downsample", () => BLOOM_DEPTH_DOWNSAMPLE_WGSL);
    this.bloomDepthDownsamplePipelines = lazyRenderPipelines(device, "particle bloom depth downsample", () => ({
      label: "particle bloom depth downsample",
      layout: "auto",
      vertex: { module: bloomDepthModule(0), entryPoint: "vs" },
      fragment: { module: bloomDepthModule(0), entryPoint: "fs", targets: [] },
      primitive: { topology: "triangle-list" },
      depthStencil: { format: depthFormat, depthWriteEnabled: true, depthCompare: "always" },
    }));

    this.particleLayout = device.createBindGroupLayout({
      label: "particles",
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth" } },
        { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
      ],
    });

    this.textureLayout = device.createBindGroupLayout({
      label: "particle texture",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      ],
    });

    this.pipelineLayout = device.createPipelineLayout({ label: "particles", bindGroupLayouts: [frameLayout, this.particleLayout, lightingLayout, this.textureLayout] });
    this.viewBuffer = device.createBuffer({ label: "particle view", size: PARTICLE_VIEW_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.spriteBuffer = this.createSpriteBuffer(this.spriteData.byteLength);
    this.orderBuffer = this.createOrderBuffer(this.spriteBuffer.size);
    this.lineBuffer = this.createLineBuffer(this.lines.data.byteLength);
    this.lineIndexBuffer = this.createLineIndexBuffer(this.lines.indices.byteLength);
    this.gpu = new ParticleGpuSimulator(device);
    this.gpu.install();

    this.froxelAtlas = device.createTexture({ label: "particle lighting froxels", size: [FROXEL_ATLAS.width, FROXEL_ATLAS.height], format: "rgba16float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    this.froxelView = this.froxelAtlas.createView();
    this.froxelSampler = device.createSampler({ label: "particle lighting", magFilter: "linear", minFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
    const froxelModule = device.createShaderModule({ label: "particle lighting froxels", code: FROXEL_WGSL });
    reportCompilation(froxelModule, "particle lighting froxels");
    this.froxelPipeline = device.createRenderPipeline({
      label: "particle lighting froxels",
      layout: device.createPipelineLayout({ label: "particle lighting froxels", bindGroupLayouts: [frameLayout, this.particleLayout, lightingLayout] }),
      vertex: { module: froxelModule, entryPoint: "vs" },
      fragment: { module: froxelModule, entryPoint: "fs", targets: [{ format: "rgba16float" }] },
      primitive: { topology: "triangle-list" },
    });

    const spriteModule = device.createShaderModule({ label: "particle sprites", code: SPRITE_WGSL });
    const lineModule = device.createShaderModule({ label: "particle lines", code: LINE_WGSL });
    reportCompilation(spriteModule, "particle sprites");
    reportCompilation(lineModule, "particle lines");

    const depthStencil: GPUDepthStencilState = { format: depthFormat, depthWriteEnabled: false, depthCompare: "greater-equal" };
    const blends = [Blend.Alpha, Blend.Additive, Blend.Opaque];
    // Per blend: direct instances, then instances through the GPU sort's order; once for the scene's colour target and
    // once for the bloom layer's.
    const spritePipelines = (format: GPUTextureFormat) => blends.flatMap((blend) => [false, true].map((lookup) => device.createRenderPipeline({
      label: `particle sprites ${blend}${lookup ? " sorted" : ""} ${format}`,
      layout: this.pipelineLayout,
      vertex: { module: spriteModule, entryPoint: "vs", constants: { SORTED_LOOKUP: lookup ? 1 : 0 } },
      fragment: { module: spriteModule, entryPoint: "fs", targets: [{ format, blend: BLENDS[blend] }] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil,
    })));
    this.spritePipelines = spritePipelines(colorFormat);
    this.spriteLayerPipelines = spritePipelines(BLOOM_LAYER_FORMAT);

    const linePipelines = (format: GPUTextureFormat) => blends.map((blend) => device.createRenderPipeline({
      label: `particle lines ${blend} ${format}`,
      layout: this.pipelineLayout,
      vertex: {
        module: lineModule,
        entryPoint: "vs",
        buffers: [{
          arrayStride: LINE_VERTEX_FLOATS * 4,
          attributes: [
            { shaderLocation: 0, offset: 0, format: "float32x4" },
            { shaderLocation: 1, offset: 16, format: "float32x4" },
            { shaderLocation: 2, offset: 32, format: "float32x4" },
            { shaderLocation: 3, offset: 48, format: "float32x4" },
          ],
        }],
      },
      fragment: { module: lineModule, entryPoint: "fs", targets: [{ format, blend: BLENDS[blend] }] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil,
    }));
    this.linePipelines = linePipelines(colorFormat);
    this.lineLayerPipelines = linePipelines(BLOOM_LAYER_FORMAT);
  }

  /** Return whether `scene` currently has any registered particle, sprite, or line renderers. */
  hasSceneObjects(scene: Scene): boolean {
    const ps = particleSpriteRenderers.get(scene);
    if (ps && ps.size > 0)
      return true;
    const sr = spriteRenderers.get(scene);
    if (sr && sr.size > 0)
      return true;
    const lr = lineRenderers.get(scene);
    return !!(lr && lr.size > 0);
  }

  /**
   * Gather this frame's sprites and lines and draw them over `targets.hdrView`. Call after the main pass, before
   * post processing. Returns the number of draw calls.
   */
  render(encoder: GPUCommandEncoder, scene: Scene, view: ParticlePassView, frameGroup: GPUBindGroup, lightingGroup: GPUBindGroup, targets: ParticlePassTargets): number {
    this.drawCount = 0;
    this.spriteCount = 0;
    this.lines.reset();
    this.lines.frustum = view.frustum ?? null;
    this.drawCalls = 0;
    this.bloomLayerView = null;
    this.litSprites = false;
    this.gpuRanges.length = 0;
    this.gpu.markScene(scene);

    this.collectParticleSprites(scene, view);
    this.collectSpriteRenderers(scene, view);
    this.collectLines(scene, view);
    this.sprites = this.spriteCount;

    // GPU effects step every frame, drawn or not.
    this.upload(targets);
    this.gpu.run(encoder, this.spriteBuffer, this.orderBuffer, view.position);
    if (this.drawCount === 0) {
      this.tickBloomIdle();
      return 0;
    }

    this.writeView(view);
    if (this.litSprites)
      this.lightFroxels(encoder, frameGroup, lightingGroup);

    const order = this.drawOrder;
    order.length = 0;
    for (let i = 0; i < this.drawCount; i++)
      order.push(this.draws[i]);

    order.sort(this.compareDraws);

    let game = false, bloom = false;
    for (const draw of order) {
      game ||= draw.game;
      bloom ||= draw.bloom;
    }

    if (game)
      this.drawPass(encoder, "Particles", targets.hdrView, "load", false, frameGroup, lightingGroup, targets.depthView, this.particleGroup!);

    if (bloom) {
      this.bloomIdleFrames = 0;
      const bloomTarget = this.ensureBloomLayer(targets);
      this.downsampleBloomDepth(encoder, targets);
      this.drawPass(encoder, "Particle Bloom Layer", bloomTarget, "clear", true, frameGroup, lightingGroup, this.bloomDepthView!, this.ensureBloomParticleGroup());
      this.bloomLayerView = bloomTarget;
    } else {
      this.tickBloomIdle();
    }

    return this.drawCalls;
  }

  /** Draw the game-layer draws, or with `bloomLayer` the bloom-flagged ones, into `target`. */
  private drawPass(encoder: GPUCommandEncoder, label: string, target: GPUTextureView, loadOp: GPULoadOp, bloomLayer: boolean, frameGroup: GPUBindGroup, lightingGroup: GPUBindGroup, depthView: GPUTextureView, particleGroup: GPUBindGroup): void {
    const pass = encoder.beginRenderPass({
      label,
      colorAttachments: [{ view: target, loadOp, clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
      depthStencilAttachment: { view: depthView, depthReadOnly: true },
    });

    pass.setBindGroup(0, frameGroup);
    pass.setBindGroup(1, particleGroup);
    pass.setBindGroup(2, lightingGroup);
    pass.setVertexBuffer(0, this.lineBuffer);
    pass.setIndexBuffer(this.lineIndexBuffer, "uint32");

    let pipeline: GPURenderPipeline | null = null;
    let textureGroup: GPUBindGroup | null = null;
    for (const draw of this.drawOrder) {
      if (bloomLayer ? !draw.bloom : !draw.game)
        continue;

      const sprites = bloomLayer ? this.spriteLayerPipelines : this.spritePipelines;
      const next = draw.kind === "sprite" ? sprites[draw.blend * 2 + (draw.lookup ? 1 : 0)] : (bloomLayer ? this.lineLayerPipelines : this.linePipelines)[draw.blend];
      if (next !== pipeline) {
        pipeline = next;
        pass.setPipeline(next);
      }

      const group = this.textureGroup(draw.texture, draw.filter);
      if (group !== textureGroup) {
        textureGroup = group;
        pass.setBindGroup(3, group);
      }

      if (draw.kind === "sprite")
        pass.draw(6, draw.count, 0, draw.first);
      else
        pass.drawIndexed(draw.count, 1, draw.first, 0, 0);

      this.drawCalls++;
    }

    pass.end();
  }

  /** Quarter-resolution selective bloom layer color + depth targets (Borealis `BloomLayer` 1/4 res). */
  private ensureBloomLayer(targets: ParticlePassTargets): GPUTextureView {
    const bw = Math.max(1, targets.width >> BLOOM_LAYER_SCALE_SHIFT);
    const bh = Math.max(1, targets.height >> BLOOM_LAYER_SCALE_SHIFT);
    const current = this.bloomLayer;
    if (current && current.width === bw && current.height === bh && this.bloomDepth)
      return this.bloomLayerTarget!;

    current?.destroy();
    this.bloomDepth?.destroy();
    this.bloomLayer = this.device.createTexture({
      label: "particle bloom layer (1/4)",
      size: [bw, bh],
      format: BLOOM_LAYER_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.bloomLayerTarget = this.bloomLayer.createView();
    this.bloomDepth = this.device.createTexture({
      label: "particle bloom depth (1/4)",
      size: [bw, bh],
      format: this.depthFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.bloomDepthView = this.bloomDepth.createView({ aspect: "depth-only" });
    this.bloomParticleGroup = null;
    return this.bloomLayerTarget;
  }

  /** Bind group for quarter-res particle bloom pass (binds quarter-res depth so soft-particle feathering aligns). */
  private ensureBloomParticleGroup(): GPUBindGroup {
    if (this.bloomParticleGroup && this.bloomParticleGroupSpriteBuf === this.spriteBuffer)
      return this.bloomParticleGroup;

    this.bloomParticleGroupSpriteBuf = this.spriteBuffer;
    this.bloomParticleGroup = this.device.createBindGroup({
      label: "particles bloom",
      layout: this.particleLayout,
      entries: [
        { binding: 0, resource: { buffer: this.viewBuffer } },
        { binding: 1, resource: { buffer: this.spriteBuffer } },
        { binding: 2, resource: this.bloomDepthView! },
        { binding: 3, resource: { buffer: this.orderBuffer } },
      ],
    });
    return this.bloomParticleGroup;
  }

  /** Compile the pipelines this pass creates on first use (the bloom layer's depth downsample) ahead of play. */
  warmPipelines(): Promise<void> {
    return this.bloomDepthDownsamplePipelines.warm(0);
  }

  /** Downsample full-res scene depth into quarter-res `bloomDepth` before rendering bloom-flagged particles. */
  private downsampleBloomDepth(encoder: GPUCommandEncoder, targets: ParticlePassTargets): void {
    const pipeline = this.bloomDepthDownsamplePipelines.get(0);

    if (!this.bloomDepthDownsampleGroup || this.bloomDepthDownsampleSource !== targets.depth) {
      this.bloomDepthDownsampleSource = targets.depth;
      this.bloomDepthDownsampleGroup = this.device.createBindGroup({
        label: "particle bloom depth downsample",
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: targets.depthView }],
      });
    }

    const pass = encoder.beginRenderPass({
      label: "Particle Bloom Depth Downsample",
      colorAttachments: [],
      depthStencilAttachment: { view: this.bloomDepthView!, depthClearValue: 0, depthLoadOp: "clear", depthStoreOp: "store" },
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.bloomDepthDownsampleGroup);
    pass.draw(3);
    pass.end();
  }

  /** Release quarter-res bloom targets after sustained frames with zero bloom-flagged particles. */
  private tickBloomIdle(): void {
    if (!this.bloomLayer)
      return;
    this.bloomIdleFrames++;
    if (this.bloomIdleFrames >= BLOOM_LAYER_IDLE_FRAMES) {
      this.bloomLayer.destroy();
      this.bloomDepth?.destroy();
      this.bloomLayer = null;
      this.bloomLayerTarget = null;
      this.bloomDepth = null;
      this.bloomDepthView = null;
      this.bloomParticleGroup = null;
      this.bloomIdleFrames = 0;
    }
  }

  /** The camera basis and froxel slicing uniform. */
  private writeView(view: ParticlePassView): void {
    const r = view.rotation;
    const d = this.viewData;
    const f = r.forward, u = r.up, rt = r.right;
    d[0] = f.x; d[1] = f.y; d[2] = f.z; d[3] = 0;
    d[4] = u.x; d[5] = u.y; d[6] = u.z; d[7] = 0;
    d[8] = rt.x; d[9] = rt.y; d[10] = rt.z; d[11] = 0;

    // ClusteredCullingLayer's ClusterZParams: slice = logScale * log(depth) + logBias.
    const near = Math.max(view.zNear ?? 10, 0.0001);
    const far = Math.max(view.zFar ?? 100000, near + 0.01);
    const logScale = FROXELS.clustersZ / Math.log(far / near);
    d[12] = logScale;
    d[13] = -Math.log(near) * logScale;
    d[14] = near;
    d[15] = far;
    this.device.queue.writeBuffer(this.viewBuffer, 0, d);
  }

  /** Light every froxel for this frame's lit sprites (engine `ParticleLightingSystem`'s light pass). */
  private lightFroxels(encoder: GPUCommandEncoder, frameGroup: GPUBindGroup, lightingGroup: GPUBindGroup): void {
    const pass = encoder.beginRenderPass({
      label: "Particle Lighting",
      colorAttachments: [{ view: this.froxelView, loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
    });
    pass.setPipeline(this.froxelPipeline);
    pass.setBindGroup(0, frameGroup);
    pass.setBindGroup(1, this.particleGroup!);
    pass.setBindGroup(2, lightingGroup);
    pass.draw(3);
    pass.end();
  }

  /** Grow the GPU buffers to fit, rebuild the bind group when needed and upload this frame's data. */
  private upload(targets: ParticlePassTargets): void {
    const spriteBytes = Math.max(1, this.spriteCount) * SPRITE_FLOATS * 4;
    let rebuild = this.particleGroupDepth !== targets.depth || !this.particleGroup;
    if (spriteBytes > this.spriteBuffer.size) {
      this.spriteBuffer.destroy();
      this.orderBuffer.destroy();
      this.spriteBuffer = this.createSpriteBuffer(this.spriteData.byteLength);
      this.orderBuffer = this.createOrderBuffer(this.spriteBuffer.size);
      rebuild = true;
    }

    const lineBytes = this.lines.vertexCount * LINE_VERTEX_FLOATS * 4;
    if (lineBytes > this.lineBuffer.size) {
      this.lineBuffer.destroy();
      this.lineBuffer = this.createLineBuffer(this.lines.data.byteLength);
    }

    const lineIndexBytes = this.lines.indexCount * 4;
    if (lineIndexBytes > this.lineIndexBuffer.size) {
      this.lineIndexBuffer.destroy();
      this.lineIndexBuffer = this.createLineIndexBuffer(this.lines.indices.byteLength);
    }

    if (rebuild) {
      this.particleGroupDepth = targets.depth;
      this.particleGroup = this.device.createBindGroup({
        label: "particles",
        layout: this.particleLayout,
        entries: [
          { binding: 0, resource: { buffer: this.viewBuffer } },
          { binding: 1, resource: { buffer: this.spriteBuffer } },
          { binding: 2, resource: targets.depthView },
          { binding: 3, resource: { buffer: this.orderBuffer } },
        ],
      });
    }

    // Upload what the CPU wrote, skipping the ranges the GPU simulation fills.
    let start = 0;
    const ranges = this.gpuRanges;
    for (let i = 0; i <= ranges.length; i += 2) {
      const end = i < ranges.length ? ranges[i] : this.spriteCount;
      if (end > start)
        this.device.queue.writeBuffer(this.spriteBuffer, start * SPRITE_FLOATS * 4, this.spriteData.buffer, start * SPRITE_FLOATS * 4, (end - start) * SPRITE_FLOATS * 4);
      if (i < ranges.length)
        start = ranges[i] + ranges[i + 1];
    }

    if (lineBytes > 0) {
      this.device.queue.writeBuffer(this.lineBuffer, 0, this.lines.data.buffer, 0, lineBytes);
      this.device.queue.writeBuffer(this.lineIndexBuffer, 0, this.lines.indices.buffer, 0, lineIndexBytes);
    }
  }

  private createSpriteBuffer(bytes: number): GPUBuffer {
    return this.device.createBuffer({ label: "particle sprites", size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
  }

  /** The sorted-order lookup for a sprite buffer of `spriteBytes`: one index per sprite. */
  private createOrderBuffer(spriteBytes: number): GPUBuffer {
    return this.device.createBuffer({ label: "particle sprite order", size: Math.max(16, (spriteBytes / (SPRITE_FLOATS * 4)) * 4), usage: GPUBufferUsage.STORAGE });
  }

  private createLineBuffer(bytes: number): GPUBuffer {
    return this.device.createBuffer({ label: "particle lines", size: bytes, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
  }

  /** The index buffer for {@link lines}' triangles. */
  private createLineIndexBuffer(bytes: number): GPUBuffer {
    return this.device.createBuffer({ label: "particle line indices", size: bytes, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
  }

  /** The sampler for a {@link samplerKey}: U is clamped, V repeats when {@link WRAP_V} is set. */
  private sampler(key: number): GPUSampler {
    let sampler = this.samplers.get(key);
    if (!sampler) {
      const filter = (key & 0xff) as FilterMode;
      const point = filter === FilterMode.Point;
      const fullResolution = (key & SINGLE_MIP) !== 0;
      const wrapV = (key & WRAP_V) !== 0;
      sampler = this.device.createSampler({
        label: `particle ${FilterMode[filter]}${fullResolution ? " mip 0" : ""}${wrapV ? " wrapV" : ""}`,
        addressModeU: "clamp-to-edge",
        addressModeV: wrapV ? "repeat" : "clamp-to-edge",
        magFilter: point ? "nearest" : "linear",
        minFilter: point ? "nearest" : "linear",
        mipmapFilter: filter === FilterMode.Trilinear || filter === FilterMode.Anisotropic ? "linear" : "nearest",
        maxAnisotropy: filter === FilterMode.Anisotropic && !fullResolution ? 8 : 1,
        lodMaxClamp: fullResolution ? 0 : 32,
      });
      this.samplers.set(key, sampler);
    }

    return sampler;
  }

  /** The sampler key for `filter` and the texture at `path`. */
  private samplerKey(filter: FilterMode, path: string): number {
    return filter | (this.sheets.isSingleMip(path) ? SINGLE_MIP : 0);
  }

  /** The texture bind group for a view and {@link samplerKey}. */
  private textureGroup(view: GPUTextureView, filter: number): GPUBindGroup {
    let byFilter = this.textureGroups.get(view);
    if (!byFilter) {
      byFilter = new Map();
      this.textureGroups.set(view, byFilter);
    }

    let group = byFilter.get(filter);
    if (!group) {
      group = this.device.createBindGroup({
        label: "particle texture",
        layout: this.textureLayout,
        entries: [{ binding: 0, resource: view }, { binding: 1, resource: this.sampler(filter) }, { binding: 2, resource: this.froxelView }, { binding: 3, resource: this.froxelSampler }],
      });
      byFilter.set(filter, group);
    }

    return group;
  }

  private nextDraw(): Draw {
    let draw = this.draws[this.drawCount];
    if (!draw) {
      draw = { kind: "sprite", blend: Blend.Alpha, texture: null!, filter: FilterMode.Bilinear, first: 0, count: 0, distance: 0, game: true, bloom: false, lookup: false };
      this.draws.push(draw);
    }

    this.drawCount++;
    draw.lookup = false;
    return draw;
  }

  /** Make room for `count` more sprite instances. */
  private reserveSprites(count: number): void {
    const needed = (this.spriteCount + count) * SPRITE_FLOATS;
    if (needed <= this.spriteData.length)
      return;

    let size = this.spriteData.length;
    while (size < needed)
      size *= 2;

    const data = new Float32Array(size);
    data.set(this.spriteData.subarray(0, this.spriteCount * SPRITE_FLOATS));
    this.spriteData = data;
  }

  /**
   * Every ParticleSpriteRenderer's live particles (engine `ProcessParticlesDirectly`), batched into render groups:
   * renderers sharing blending, sorting, layers, texture and sampler draw as one instanced draw. CPU-simulated
   * effects write their sprites here; GPU-simulated ones get a range the particle simulation writes into.
   */
  private collectParticleSprites(scene: Scene, view: ParticlePassView): void {
    const renderers = particleSpriteRenderers.get(scene);
    this.renderers = 0;
    if (!renderers)
      return;

    const groups = this.groups;
    for (const group of groups.values())
      this.groupPool.push(group);
    groups.clear();

    for (const renderer of renderers) {
      if (!renderer.active)
        continue;

      renderer._advanceFrame();
      if (view.tags && !view.tags.passes(renderer.gameObject))
        continue;

      const effect = renderer.particleEffect;
      const options = renderer.renderOptions;
      if (!effect?.active || effect.liveParticleCount === 0 || (options.excludesGameLayer && !options.bloom))
        continue;

      const path = renderer.renderTexture;
      if (!path)
        continue;

      const gpu = effect.isGpuSimulated ? this.gpu.handle(effect) : null;
      if (effect.isGpuSimulated && !gpu)
        continue;

      const { view: texture } = this.textures.get(path, "srgb", "transparent");
      const blend = renderer.opaque ? Blend.Opaque : renderer.additive ? Blend.Additive : Blend.Alpha;
      const filter = this.samplerKey(renderer.textureFilter, path);
      const sorted = renderer.sortMode === ParticleSortMode.ByDistance;
      const game = !options.excludesGameLayer;
      const bloom = options.bloom;
      const key = `${this.textureId(texture)}|${filter}|${blend}|${sorted ? 1 : 0}|${game ? 1 : 0}|${bloom ? 1 : 0}`;

      let group = groups.get(key);
      if (!group) {
        group = this.groupPool.pop() ?? { key, blend, texture, filter, sorted, game, bloom, renderers: [], paths: [], gpu: [], minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 };
        group.key = key;
        group.blend = blend;
        group.texture = texture;
        group.filter = filter;
        group.sorted = sorted;
        group.game = game;
        group.bloom = bloom;
        group.renderers.length = 0;
        group.paths.length = 0;
        group.gpu.length = 0;
        group.minX = group.minY = group.minZ = Infinity;
        group.maxX = group.maxY = group.maxZ = -Infinity;
        groups.set(key, group);
      }

      const center = effect.boundsCenter;
      this.litSprites ||= renderer.lighting;
      group.renderers.push(renderer);
      group.paths.push(path);
      group.gpu.push(gpu);
      group.minX = Math.min(group.minX, center.x);
      group.minY = Math.min(group.minY, center.y);
      group.minZ = Math.min(group.minZ, center.z);
      group.maxX = Math.max(group.maxX, center.x);
      group.maxY = Math.max(group.maxY, center.y);
      group.maxZ = Math.max(group.maxZ, center.z);
      this.renderers++;
    }

    const cam = view.position;
    for (const group of groups.values()) {
      const first = this.spriteCount;
      let gpuSprites = false;
      for (let i = 0; i < group.renderers.length; i++) {
        const renderer = group.renderers[i];
        const path = group.paths[i];
        const gpu = group.gpu[i];
        if (!gpu) {
          this.writeParticles(renderer, path, cam);
          continue;
        }

        // The simulation writes one instance per slot, invisible for dead ones.
        const sheet = this.sheets.get(path);
        const texture = this.textures.peekTexture(path, "srgb");
        const aspect = texture ? texture.width / texture.height : 1;
        this.reserveSprites(gpu.capacity);
        this.gpu.draw(gpu, renderer, this.spriteCount, sheet, !sheet && aspect !== 1 ? aspect : 1);
        const ranges = this.gpuRanges;
        if (ranges.length > 0 && ranges[ranges.length - 2] + ranges[ranges.length - 1] === this.spriteCount)
          ranges[ranges.length - 1] += gpu.capacity;
        else
          ranges.push(this.spriteCount, gpu.capacity);
        this.spriteCount += gpu.capacity;
        gpuSprites = true;
      }

      const count = this.spriteCount - first;
      if (count === 0)
        continue;

      let lookup = false;
      if (group.sorted) {
        if (gpuSprites) {
          lookup = this.gpu.sort(first, count);
        } else {
          this.sortSprites(first, count);
        }
      }

      const cx = (group.minX + group.maxX) / 2, cy = (group.minY + group.maxY) / 2, cz = (group.minZ + group.maxZ) / 2;
      const draw = this.nextDraw();
      draw.kind = "sprite";
      draw.blend = group.blend;
      draw.texture = group.texture;
      draw.filter = group.filter;
      draw.first = first;
      draw.count = count;
      draw.distance = (cx - cam.x) ** 2 + (cy - cam.y) ** 2 + (cz - cam.z) ** 2;
      draw.game = group.game;
      draw.bloom = group.bloom;
      draw.lookup = lookup;
    }
  }

  /** A small number identifying a texture view, for group keys. */
  private textureId(view: GPUTextureView): number {
    let id = this.textureIds.get(view);
    if (id === undefined) {
      id = this.nextTextureId++;
      this.textureIds.set(view, id);
    }

    return id;
  }

  /** Write one renderer's particles (plus motion blur copies) as sprite instances. */
  private writeParticles(renderer: ParticleSpriteRenderer, path: string, cam: Vector3): void {
    const effect = renderer.particleEffect!;
    const particles = effect.particles;
    const n = particles.length;
    this.reserveSprites(n);

    const worldScale = renderer.worldScale.x;
    const scale = Math.abs((renderer.scale / 2) * worldScale);
    const alignment = renderer.alignment;
    const isObject = alignment === BillboardAlignment.Object;
    const fixVelocity = alignment === BillboardAlignment.LookAtCamera || alignment === BillboardAlignment.RotateToCamera;
    const objectRotation = isObject ? renderer.worldRotation : null;

    const motionBlur = renderer.motionBlur;
    const blurAmount = renderer.blurAmount * 6;
    const blurSpacing = renderer.blurSpacing;
    const blurOpacity = renderer.blurOpacity;
    const leading = renderer.leadingTrail ? 2 : 1;
    const rotationOffset = renderer.faceVelocity ? renderer.rotationOffset : -1;
    const pivot = renderer.pivot;
    const fogStrength = Math.min(Math.max(renderer.fogStrength, 0), 1);
    const fadeNear = Math.max(renderer.cameraFadeNear, 0), fadeFar = Math.max(renderer.cameraFadeFar, 0);
    const lit = renderer.lighting ? 1 : 0;
    const additive = renderer.additive ? 1 : 0;
    const snap = effect.snapToFrame;

    const sheet = this.sheets.get(path);
    const gpu = this.textures.peekTexture(path, "srgb");
    const aspect = gpu ? gpu.width / gpu.height : 1;
    const applyAspect = !sheet && aspect !== 1;
    const sample = this.sheetSample;

    for (let i = 0; i < n; i++) {
      const p = particles[i];

      let pitch = p.pitch, yaw = p.yaw, roll = p.roll;
      if (objectRotation) {
        objectAngles(objectRotation, pitch, yaw, roll, anglesScratch);
        pitch = anglesScratch[0];
        yaw = anglesScratch[1];
        roll = anglesScratch[2];
      }

      let sequenceTime = p.sequenceTimeY + p.sequenceTimeZ;
      if (p.sequenceTimeX > 0)
        sequenceTime += p.sequenceTimeX;

      let vx = p.vx, vy = p.vy, vz = p.vz;
      if (fixVelocity) {
        if (vx * vx + vy * vy + vz * vz > 0.001) {
          p.lvx = vx;
          p.lvy = vy;
          p.lvz = vz;
        } else {
          vx = p.lvx;
          vy = p.lvy;
          vz = p.lvz;
        }
      }

      let splots = 0;
      if (motionBlur) {
        const speed = Math.sqrt(p.vx * p.vx + p.vy * p.vy + p.vz * p.vz) * blurAmount;
        splots = Math.min(Math.max(Math.trunc(speed * 0.02), 0), 8);
        if (splots > 0)
          this.reserveSprites(n - i + splots * leading);
      }

      let scaleX = p.sx * scale;
      const scaleY = p.sy * scale;
      if (applyAspect)
        scaleX *= aspect;

      if (sheet) {
        sampleSheet(sheet, p.sequence & 255, sequenceTime, sample);
        if (snap) {
          // Sheet::Single: the nearer frame, no blending.
          if (sample.blend > 0.5) {
            sample.a0 = sample.b0;
            sample.a1 = sample.b1;
            sample.a2 = sample.b2;
            sample.a3 = sample.b3;
          } else {
            sample.b0 = sample.a0;
            sample.b1 = sample.a1;
            sample.b2 = sample.a2;
            sample.b3 = sample.a3;
          }
          sample.blend = 0;
        }
      } else {
        sample.a0 = sample.a1 = sample.b0 = sample.b1 = 0;
        sample.a2 = sample.a3 = sample.b2 = sample.b3 = 1;
        sample.blend = 0;
      }

      const alpha = Math.min(Math.max(p.a * p.alpha, 0), 1);
      const o = this.spriteCount * SPRITE_FLOATS;
      const d = this.spriteData;
      d[o] = p.px - cam.x;
      d[o + 1] = p.py - cam.y;
      d[o + 2] = p.pz - cam.z;
      d[o + 3] = alignment;
      d[o + 4] = pitch;
      d[o + 5] = yaw;
      d[o + 6] = roll;
      d[o + 7] = rotationOffset;
      d[o + 8] = scaleX;
      d[o + 9] = scaleY;
      d[o + 10] = pivot.x;
      d[o + 11] = pivot.y;
      d[o + 12] = p.r;
      d[o + 13] = p.g;
      d[o + 14] = p.b;
      d[o + 15] = alpha;
      d[o + 16] = p.overlayR;
      d[o + 17] = p.overlayG;
      d[o + 18] = p.overlayB;
      d[o + 19] = Math.min(Math.max(p.overlayA, 0), 1);
      d[o + 20] = vx;
      d[o + 21] = vy;
      d[o + 22] = vz;
      d[o + 23] = 0;
      d[o + 24] = sample.a0;
      d[o + 25] = sample.a1;
      d[o + 26] = sample.a2;
      d[o + 27] = sample.a3;
      d[o + 28] = sample.b0;
      d[o + 29] = sample.b1;
      d[o + 30] = sample.b2;
      d[o + 31] = sample.b3;
      d[o + 32] = sample.blend;
      d[o + 33] = renderer.depthFeather;
      d[o + 34] = fogStrength;
      d[o + 35] = 0.001;
      d[o + 36] = fadeNear;
      d[o + 37] = fadeFar;
      d[o + 38] = lit;
      d[o + 39] = additive;
      this.spriteCount++;

      if (splots > 0)
        this.writeSplots(o, splots, leading, blurSpacing, blurOpacity, vx, vy, vz);
    }
  }

  /**
   * Motion blur copies of the sprite at float offset `source` (engine `sprite_cs`): `splots` steps back along the
   * velocity (and forward too with a leading trail), each a little more transparent.
   */
  private writeSplots(source: number, splots: number, leading: number, spacing: number, opacity: number, vx: number, vy: number, vz: number): void {
    const d = this.spriteData;
    const step = spacing * 0.002;
    const sx = vx * step, sy = vy * step, sz = vz * step;
    let alpha = d[source + 15] * opacity;

    for (let f = 0; f < splots; f++) {
      alpha *= opacity;
      alpha = Math.min(Math.max(alpha, 0.001), 1);

      for (let side = leading > 1 ? 1 : -1; side >= -1; side -= 2) {
        const o = this.spriteCount * SPRITE_FLOATS;
        d.copyWithin(o, source, source + SPRITE_FLOATS);
        d[o] += sx * f * side;
        d[o + 1] += sy * f * side;
        d[o + 2] += sz * f * side;
        d[o + 15] = alpha;
        this.spriteCount++;
      }
    }
  }

  /** Reorder `count` instances from `first` back to front. */
  private sortSprites(first: number, count: number): void {
    if (count < 2)
      return;

    if (this.sortDistances.length < count)
      this.sortDistances = new Float32Array(Math.max(count, this.sortDistances.length * 2));

    const d = this.spriteData;
    const indices = this.sortIndices;
    indices.length = count;
    for (let i = 0; i < count; i++) {
      const o = (first + i) * SPRITE_FLOATS;
      this.sortDistances[i] = d[o] * d[o] + d[o + 1] * d[o + 1] + d[o + 2] * d[o + 2];
      indices[i] = i;
    }

    indices.sort(this.compareDistance);

    const floats = count * SPRITE_FLOATS;
    if (this.sortScratch.length < floats)
      this.sortScratch = new Float32Array(Math.max(floats, this.sortScratch.length * 2));

    const scratch = this.sortScratch;
    for (let i = 0; i < count; i++) {
      const src = (first + indices[i]) * SPRITE_FLOATS;
      scratch.set(d.subarray(src, src + SPRITE_FLOATS), i * SPRITE_FLOATS);
    }

    d.set(scratch.subarray(0, floats), first * SPRITE_FLOATS);
  }

  /** Every SpriteRenderer (engine `SpriteBatchSceneObject.UploadOnHost`). */
  private collectSpriteRenderers(scene: Scene, view: ParticlePassView): void {
    const renderers = spriteRenderers.get(scene);
    if (!renderers)
      return;

    const cam = view.position;
    for (const renderer of renderers) {
      const options = renderer.renderOptions;
      if (!renderer.active || (options.excludesGameLayer && !options.bloom))
        continue;

      if (view.tags && !view.tags.passes(renderer.gameObject))
        continue;

      const path = renderer.texture;
      if (!path)
        continue;

      const { view: texture } = this.textures.get(path, "srgb", "transparent");
      this.reserveSprites(1);
      this.writeSprite(renderer, path, cam);

      const position = renderer.worldPosition;
      const draw = this.nextDraw();
      draw.kind = "sprite";
      draw.blend = renderer.opaque ? Blend.Opaque : renderer.additive ? Blend.Additive : Blend.Alpha;
      draw.texture = texture;
      draw.filter = this.samplerKey(renderer.textureFilter, path);
      draw.first = this.spriteCount - 1;
      draw.count = 1;
      draw.distance = (position.x - cam.x) ** 2 + (position.y - cam.y) ** 2 + (position.z - cam.z) ** 2;
      draw.game = !options.excludesGameLayer;
      draw.bloom = options.bloom;
    }
  }

  private writeSprite(renderer: SpriteRenderer, path: string, cam: Vector3): void {
    const tx = renderer.worldTransform;
    const gpu = this.textures.peekTexture(path, "srgb");
    const aspect = gpu ? gpu.width / gpu.height : 1;
    const sizeX = Math.abs(renderer.size.x) / 2, sizeY = Math.abs(renderer.size.y) / 2;
    let scaleX = tx.scale.x * sizeX, scaleZ = tx.scale.z * sizeY;
    if (aspect < 1)
      scaleX *= aspect;
    else
      scaleZ /= aspect;

    const billboard = renderer.billboard;
    const angles = tx.rotation.angles();
    const faceCamera = billboard === SpriteBillboardMode.Always || billboard === SpriteBillboardMode.YOnly;
    const color = renderer.color, overlay = renderer.overlayColor, pivot = renderer.pivot;

    const o = this.spriteCount * SPRITE_FLOATS;
    const d = this.spriteData;
    d[o] = tx.position.x - cam.x;
    d[o + 1] = tx.position.y - cam.y;
    d[o + 2] = tx.position.z - cam.z;
    d[o + 3] = billboard;
    d[o + 4] = faceCamera ? 0 : angles.pitch;
    d[o + 5] = faceCamera ? 0 : angles.yaw;
    d[o + 6] = angles.roll;
    d[o + 7] = -1;
    d[o + 8] = scaleX;
    d[o + 9] = scaleZ;
    d[o + 10] = pivot.x;
    d[o + 11] = pivot.y;
    d[o + 12] = color.r;
    d[o + 13] = color.g;
    d[o + 14] = color.b;
    d[o + 15] = Math.min(Math.max(color.a, 0), 1);
    d[o + 16] = overlay.r;
    d[o + 17] = overlay.g;
    d[o + 18] = overlay.b;
    d[o + 19] = Math.min(Math.max(overlay.a, 0), 1);
    d[o + 20] = 0;
    d[o + 21] = 0;
    d[o + 22] = 0;
    d[o + 23] = (renderer.flipHorizontal ? 1 : 0) | (renderer.flipVertical ? 2 : 0);
    d[o + 24] = 0;
    d[o + 25] = 0;
    d[o + 26] = 1;
    d[o + 27] = 1;
    d[o + 28] = 0;
    d[o + 29] = 0;
    d[o + 30] = 1;
    d[o + 31] = 1;
    d[o + 32] = 0;
    d[o + 33] = renderer.depthFeather;
    d[o + 34] = Math.min(Math.max(renderer.fogStrength, 0), 1);
    d[o + 35] = renderer.alphaCutoff;
    d[o + 36] = Math.max(renderer.cameraFadeNear, 0);
    d[o + 37] = Math.max(renderer.cameraFadeFar, 0);
    d[o + 38] = renderer.lighting ? 1 : 0;
    this.litSprites ||= renderer.lighting;
    d[o + 39] = renderer.additive ? 1 : 0;
    this.spriteCount++;
  }

  /** Every LineRenderer as a ribbon (engine `LineRenderer.OnPreRender` and `line_cs`). */
  private collectLines(scene: Scene, view: ParticlePassView): void {
    const renderers = lineRenderers.get(scene);
    if (!renderers)
      return;

    const cam = view.position;
    for (const line of renderers) {
      const options = line.renderOptions;
      if (!line.active || (options.excludesGameLayer && !options.bloom))
        continue;

      if (view.tags && !view.tags.passes(line.gameObject))
        continue;

      const lines = this.lines;
      const first = lines.indexCount;
      const texturePath = typeof line.texturing?.Texture === "string" ? (line.texturing.Texture as string) : null;
      if (!lines.write(line, cam)) {
        // A culled line still uses its texture this frame, so it stays loaded for when the line comes into view.
        if (lines.lastCulled)
          this.textures.get(texturePath, "srgb", "white");
        continue;
      }

      const count = lines.indexCount - first;
      if (count === 0)
        continue;

      const { view: texture } = this.textures.get(texturePath, "srgb", "white");
      const clampV = line.texturing?.Clamp === true || line.texturing?.TextureAddressMode === "Clamp";
      const position = line.worldPosition;
      const draw = this.nextDraw();
      draw.kind = "line";
      draw.blend = line.opaque ? Blend.Opaque : line.additive || line._additiveBlend ? Blend.Additive : Blend.Alpha;
      draw.texture = texture;
      draw.filter = FilterMode.Anisotropic | (clampV ? 0 : WRAP_V);
      draw.first = first;
      draw.count = count;
      draw.distance = (position.x - cam.x) ** 2 + (position.y - cam.y) ** 2 + (position.z - cam.z) ** 2;
      draw.game = !options.excludesGameLayer;
      draw.bloom = options.bloom;
    }
  }
}

const anglesScratch = new Float64Array(3);

/**
 * `( objectRotation * angles.ToRotation() ).Angles()` without allocating, for Object-aligned particles: the
 * quaternion product, then Source's QuaternionAngles.
 */
function objectAngles(q: Rotation, pitch: number, yaw: number, roll: number, out: Float64Array): void {
  const deg = Math.PI / 360;
  const sp = Math.sin(pitch * deg), cp = Math.cos(pitch * deg);
  const sy = Math.sin(yaw * deg), cy = Math.cos(yaw * deg);
  const sr = Math.sin(roll * deg), cr = Math.cos(roll * deg);
  const bx = sr * cp * cy - cr * sp * sy;
  const by = cr * sp * cy + sr * cp * sy;
  const bz = cr * cp * sy - sr * sp * cy;
  const bw = cr * cp * cy + sr * sp * sy;

  const x = q.w * bx + q.x * bw + q.y * bz - q.z * by;
  const y = q.w * by - q.x * bz + q.y * bw + q.z * bx;
  const z = q.w * bz + q.x * by - q.y * bx + q.z * bw;
  const w = q.w * bw - q.x * bx - q.y * by - q.z * bz;

  // Matrix terms of the product, then Source MatrixAngles.
  const m00 = 1 - 2 * (y * y + z * z);
  const m10 = 2 * (x * y + w * z);
  const m20 = 2 * (x * z - w * y);
  const m21 = 2 * (y * z + w * x);
  const m22 = 1 - 2 * (x * x + y * y);
  const m11 = 1 - 2 * (x * x + z * z);
  const xy = Math.sqrt(m00 * m00 + m10 * m10);
  const toDeg = 180 / Math.PI;
  if (xy > 0.001) {
    out[0] = Math.atan2(-m20, xy) * toDeg;
    out[1] = Math.atan2(m10, m00) * toDeg;
    out[2] = Math.atan2(m21, m22) * toDeg;
  } else {
    out[0] = Math.atan2(-m20, xy) * toDeg;
    out[1] = Math.atan2(-(2 * (x * y - w * z)), m11) * toDeg;
    out[2] = 0;
  }
}

function reportCompilation(module: GPUShaderModule, name: string): void {
  void module.getCompilationInfo().then((info) => {
    for (const message of info.messages)
      if (message.type === "error")
        Log.error(`WGSL ${name}:${message.lineNum}:${message.linePos} ${message.message}`);
  });
}
