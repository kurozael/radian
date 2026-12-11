import { Log } from "../core/log.ts";
import { BakeSliceDispatcher } from "./bake-slice.ts";
import { PipelineCompiles } from "./pipeline-cache.ts";
import type { SkyBox2D } from "../components/rendering.ts";
import type { Material } from "../resources/assets.ts";
import { ShaderRegistry, type CompiledShaderInfo } from "./shader-registry.ts";
import { materialParamsFloats, packAttributeSlots, packMaterialParams } from "./material-values.ts";
import type { TextureCache, TextureUsageToken } from "./textures.ts";

/** Per-SkyBox2D GPU state: its material's parameters, its object values and the bind group over them. */
interface SkyBinding {
  /** The shader the bind group was built for. */
  info: CompiledShaderInfo;
  /** The material the bind group was built for. */
  material: Material;
  /** Material version the parameters were packed from. */
  materialVersion: number;
  /** Texture cache version the texture views came from, while some were still loading. */
  textureVersion: number;
  /** {@link TextureCache.invalidationVersion} when {@link bindGroup} was built (detects eviction/hot-reload). */
  invalidationVersion: number;
  /** LRU usage handles for textures bound by this sky material. */
  textureTokens: (TextureUsageToken | null)[];
  /** {@link SkyShaderPass.pipelineVersion} when {@link bindGroup} was built. */
  pipelineVersion: number;
  /** Every texture was ready when the bind group was built. */
  complete: boolean;
  /** `MaterialParams` uniform. */
  params: GPUBuffer;
  /** The sky's `Instance` uniform. */
  object: GPUBuffer;
  /** CPU copy of {@link object}. */
  objectData: Float32Array;
  /** Last uploaded copy of {@link objectData} so static skies skip per-frame queue.writeBuffer calls. */
  objectUploaded: Float32Array;
  /** Group 1. */
  bindGroup: GPUBindGroup;
  /** Baked cubemap texture for shaders with `bakeSource`, or null. */
  bakedCube: GPUTexture | null;
  /** Cube view of {@link bakedCube}. */
  bakedView: GPUTextureView | null;
  /** Compute bind group for baking {@link bakedCube}, or null. */
  bakeGroup: GPUBindGroup | null;
  /** Snapshot of `objectData.subarray(16)` (tint + attributes) last baked into {@link bakedCube}. */
  bakedSnapshot: Float32Array | null;
  /** True when {@link bakedCube} needs a bake pass before the next draw. */
  bakedDirty: boolean;
  /** Monotonic generation counter incremented every time {@link bakedCube} finishes baking. */
  bakedVersion: number;
  /** Baked face size in texels, for reuse checks. */
  bakedSize: number;
  /** Next progressive slice index to dispatch for {@link bakedCube} (`=== bakedTotalSlices` when complete). */
  bakedSliceIndex: number;
  /** Total number of slices required for {@link bakedSize}. */
  bakedTotalSlices: number;
}

/** A procedural sky shader's baked `rgba16float` cubemap, ready for both sky drawing and IBL prefiltering. */
export interface BakedSkyCube {
  /** The sky component that owns this baked cubemap. */
  readonly sky: SkyBox2D;
  /** Cube view of the baked sky texture. */
  readonly view: GPUTextureView;
  /** Monotonic generation counter bumped whenever the cubemap is re-baked. */
  readonly version: number;
}

/** A compiled sky shader's pipeline and material layout. */
interface SkyPipeline {
  /** The pipeline. */
  pipeline: GPURenderPipeline;
  /** Group 1 layout: params, sampler, textures, sky object, optional baked cube. */
  layout: GPUBindGroupLayout;
  /** Optional compute pipeline for baking `bakeSource` into a cubemap. */
  bakePipeline: GPUComputePipeline | null;
  /** Optional group 0 layout for {@link bakePipeline}. */
  bakeLayout: GPUBindGroupLayout | null;
  /** Face size in texels of the baked cubemap when {@link bakePipeline} is present. */
  bakeSize: number;
}

/** Settings shared with the renderer's main pass. */
export interface SkyShaderPassOptions {
  /** Group 0 layout (frame uniform and instances). */
  frameLayout: GPUBindGroupLayout;
  /** Group 2 layout (the view's lighting). */
  lightingLayout: GPUBindGroupLayout;
  /** Main pass colour format. */
  colorFormat: GPUTextureFormat;
  /** Main pass depth format. */
  depthFormat: GPUTextureFormat;
  /** Main pass MSAA sample count. */
  sampleCount: number;
  /** Sampler bound as `materialSampler`. */
  materialSampler: GPUSampler;
  /** Optional cap on baked sky cubemap face size (e.g. 1024 on integrated GPUs to cut TDR risk and VRAM). */
  maxBakeSize?: number;
  /** Maximum horizontal band slices dispatched per frame (1 on integrated GPUs, 2 on discrete GPUs). */
  slicesPerFrame?: number;
}

/**
 * Draws a SkyBox2D whose material uses a sky shader (`ShaderDefinition.kind = "sky"`, see `shaders/sky.ts`), as the engine
 * draws a procedural sky material such as `atmosphere_sky.shader` on its SceneSkyBox. Skies with a plain textured
 * material are left to the renderer's built-in equirect sky.
 */
export class SkyShaderPass {
  /** The pipeline drawn with for each sky shader name, and the compiled shader it was built from. */
  private readonly pipelines = new Map<string, { info: CompiledShaderInfo; pipeline: SkyPipeline }>();
  /** Hotloaded shaders whose pipelines are being validated (or failed to). */
  private readonly pending = new WeakSet<CompiledShaderInfo>();
  /** GPU state by sky component. */
  private readonly bindings = new WeakMap<SkyBox2D, SkyBinding>();
  /** Bumped whenever sky pipelines and their bind group layouts are recreated (e.g. live MSAA switches). */
  private pipelineVersion = 0;
  /** True while the active sky's cubemap is still progressively baking across frames. */
  private _hasPendingBake = false;

  /** Whether a sky cubemap bake still has remaining slices to dispatch on subsequent frames. */
  get hasPendingBake(): boolean {
    return this._hasPendingBake;
  }

  /** Create the pass for a renderer's device and main pass settings. */
  constructor(
    private readonly device: GPUDevice,
    private readonly textures: TextureCache,
    private readonly options: SkyShaderPassOptions,
    private readonly bakeSlices: BakeSliceDispatcher = new BakeSliceDispatcher(device),
  ) {}

  /** Update the main pass MSAA sample count, dropping cached sky pipelines so they rebuild on next draw. */
  setSampleCount(sampleCount: number): void {
    if (this.options.sampleCount === sampleCount)
      return;

    this.options.sampleCount = sampleCount;
    this.pipelines.clear();
    this.pipelineVersion++;
  }

  /** The sky shader `material` uses, or null when it is not a sky shader. */
  static skyShader(material: Material | null): CompiledShaderInfo | null {
    if (!material?.isLoaded || !ShaderRegistry.has(material.shader))
      return null;

    const info = ShaderRegistry.resolve(material.shader);
    return info.definition.kind === "sky" ? info : null;
  }

  /**
   * Prepare `sky` before lighting and the main render pass: update its uniform buffer and, if its shader defines a
   * static cubemap `bakeSource` whose parameters or attributes changed, dispatch and submit the one-shot compute bake
   * into its cubemap so per-frame sky shading stays a single texture fetch and the lighting system can GGX-prefilter
   * the same cubemap for indirect reflections.
   */
  prepare(sky: SkyBox2D | undefined): BakedSkyCube | null {
    const material = sky?.skyMaterial ?? null;
    const info = SkyShaderPass.skyShader(material);
    if (!sky || !info || !material || !info.bakeCode) {
      this._hasPendingBake = false;
      return null;
    }

    const { info: drawn, pipeline } = this.pipeline(info);
    if (!pipeline.bakePipeline) {
      this._hasPendingBake = false;
      return null;
    }

    const binding = this.binding(sky, material, drawn, pipeline);
    this.writeObject(sky, material, drawn, binding);
    if (binding.bakedDirty && binding.bakeGroup) {
      binding.bakedSnapshot?.set(binding.objectData.subarray(16));
      binding.bakedDirty = false;
      binding.bakedSliceIndex = 0;
      binding.bakedTotalSlices = this.bakeSlices.totalSlices(binding.bakedSize);
    }

    if (binding.bakeGroup && binding.bakedSliceIndex < binding.bakedTotalSlices) {
      const budget = Math.max(1, this.options.slicesPerFrame ?? 2);
      const { nextSlice } = this.bakeSlices.dispatchSlices(
        pipeline.bakePipeline,
        binding.bakeGroup,
        binding.bakedSize,
        "sky bake",
        binding.bakedSliceIndex,
        budget,
      );
      binding.bakedSliceIndex = nextSlice;
      if (binding.bakedSliceIndex >= binding.bakedTotalSlices) {
        binding.bakedVersion++;
        this._hasPendingBake = false;
      } else {
        this._hasPendingBake = true;
      }
    } else {
      this._hasPendingBake = false;
    }

    return binding.bakedView && binding.bakedVersion > 0 ? { sky, view: binding.bakedView, version: binding.bakedVersion } : null;
  }

  /**
   * Draw `sky` with its material's sky shader into `pass` (bind group 0 must be the frame). Returns false, drawing
   * nothing, when the material is not a sky shader.
   */
  draw(pass: GPURenderPassEncoder, sky: SkyBox2D, lighting: GPUBindGroup): boolean {
    const material = sky.skyMaterial;
    const info = SkyShaderPass.skyShader(material);
    if (!info || !material)
      return false;

    const { info: drawn, pipeline } = this.pipeline(info);
    const binding = this.binding(sky, material, drawn, pipeline);
    if (!pipeline.bakePipeline)
      this.writeObject(sky, material, drawn, binding);

    pass.setPipeline(pipeline.pipeline);
    pass.setBindGroup(1, binding.bindGroup);
    pass.setBindGroup(2, lighting);
    pass.draw(3);
    return true;
  }

  /**
   * The pipeline to draw a sky shader with, and the compiled shader it belongs to. A hotloaded replacement keeps the
   * previous pipeline until its own validates, as the renderer does for mesh shaders, so a WGSL error is logged
   * instead of breaking every frame.
   */
  private pipeline(info: CompiledShaderInfo): { info: CompiledShaderInfo; pipeline: SkyPipeline } {
    const name = info.definition.name;
    const cached = this.pipelines.get(name);
    if (cached && cached.info === info)
      return cached;

    if (!cached) {
      const created = { info, pipeline: this.createPipeline(info) };
      this.pipelines.set(name, created);
      return created;
    }

    if (!this.pending.has(info)) {
      this.pending.add(info);
      this.device.pushErrorScope("validation");
      const pipeline = this.createPipeline(info);
      void this.device.popErrorScope().then((error) => {
        if (error)
          Log.error(`Shader ${name} failed to hotload: ${error.message}`);
        else
          this.pipelines.set(name, { info, pipeline });
      });
    }

    return cached;
  }

  /** Build a sky shader's material layout and pipeline (plus its optional cubemap bake compute pipeline). */
  private createPipeline(info: CompiledShaderInfo): SkyPipeline {
    const parts = this.describePipeline(info);
    return {
      pipeline: this.device.createRenderPipeline(parts.descriptor),
      layout: parts.layout,
      bakePipeline: parts.bakeDescriptor ? this.device.createComputePipeline(parts.bakeDescriptor) : null,
      bakeLayout: parts.bakeLayout,
      bakeSize: parts.bakeSize,
    };
  }

  /**
   * Compile a sky shader's pipelines ahead of the sky first showing (a system it is used in being entered), so the
   * first {@link draw} finds them ready. Resolves when they are.
   */
  warm(info: CompiledShaderInfo): Promise<void> {
    const name = info.definition.name;
    if (this.pipelines.has(name) || typeof this.device.createRenderPipelineAsync !== "function")
      return Promise.resolve();

    const sampleCount = this.options.sampleCount;
    const parts = this.describePipeline(info);
    const bake = parts.bakeDescriptor;
    PipelineCompiles.pending++;
    return Promise.all([
      this.device.createRenderPipelineAsync(parts.descriptor),
      bake ? this.device.createComputePipelineAsync(bake) : Promise.resolve(null),
    ])
      .then(([pipeline, bakePipeline]) => {
        if (!this.pipelines.has(name) && this.options.sampleCount === sampleCount)
          this.pipelines.set(name, { info, pipeline: { pipeline, layout: parts.layout, bakePipeline, bakeLayout: parts.bakeLayout, bakeSize: parts.bakeSize } });
      })
      .catch((error: unknown) => {
        Log.error(`Sky shader ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        PipelineCompiles.pending = Math.max(0, PipelineCompiles.pending - 1);
      });
  }

  /** A sky shader's layouts and pipeline descriptors, shared by the synchronous and the warming path. */
  private describePipeline(info: CompiledShaderInfo): { descriptor: GPURenderPipelineDescriptor; layout: GPUBindGroupLayout; bakeDescriptor: GPUComputePipelineDescriptor | null; bakeLayout: GPUBindGroupLayout | null; bakeSize: number } {
    const def = info.definition;
    const textureCount = def.textures.length;
    const hasBake = !!info.bakeCode;
    const entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      ...def.textures.map((_, i) => ({ binding: i + 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" as const } })),
      { binding: textureCount + 2, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
    ];
    if (hasBake)
      entries.push({ binding: textureCount + 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float", viewDimension: "cube" } });

    const layout = this.device.createBindGroupLayout({
      label: `${def.name} sky material`,
      entries,
    });

    const module = this.device.createShaderModule({ label: def.name, code: info.code });
    void module.getCompilationInfo().then((compilation) => {
      for (const message of compilation.messages)
        if (message.type === "error")
          Log.error(`WGSL ${def.name}:${message.lineNum}:${message.linePos} ${message.message}`);
    });

    const descriptor: GPURenderPipelineDescriptor = {
      label: `${def.name} sky`,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.options.frameLayout, layout, this.options.lightingLayout] }),
      vertex: { module, entryPoint: "vs" },
      fragment: { module, entryPoint: "fs", targets: [{ format: this.options.colorFormat }] },
      primitive: { topology: "triangle-list" },
      // At the far plane (reverse-Z 0): drawn after opaque, it only fills what nothing covered.
      depthStencil: { format: this.options.depthFormat, depthWriteEnabled: false, depthCompare: "greater-equal" },
      multisample: { count: this.options.sampleCount },
    };

    let bakeDescriptor: GPUComputePipelineDescriptor | null = null;
    let bakeLayout: GPUBindGroupLayout | null = null;
    const bakeSize = hasBake ? Math.max(64, Math.trunc(def.bakeSize ?? 512)) : 0;
    if (hasBake && info.bakeCode) {
      bakeLayout = this.device.createBindGroupLayout({
        label: `${def.name} sky bake`,
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
          ...def.textures.map((_, i) => ({ binding: i + 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" as const } })),
          { binding: textureCount + 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
          { binding: textureCount + 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "2d-array" } },
        ],
      });
      const bakeModule = this.device.createShaderModule({ label: `${def.name} bake`, code: info.bakeCode });
      void bakeModule.getCompilationInfo().then((compilation) => {
        for (const message of compilation.messages)
          if (message.type === "error")
            Log.error(`WGSL ${def.name} bake:${message.lineNum}:${message.linePos} ${message.message}`);
      });
      bakeDescriptor = {
        label: `${def.name} sky bake`,
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [bakeLayout, this.bakeSlices.layout] }),
        compute: { module: bakeModule, entryPoint: "bake" },
      };
    }

    return { descriptor, layout, bakeDescriptor, bakeLayout, bakeSize };
  }

  /** The sky's bind group, rebuilt when its shader, material or textures change. */
  private binding(sky: SkyBox2D, material: Material, info: CompiledShaderInfo, pipeline: SkyPipeline): SkyBinding {
    const current = this.bindings.get(sky);
    if (
      current &&
      current.info === info &&
      current.material === material &&
      current.materialVersion === material.version &&
      current.pipelineVersion === this.pipelineVersion &&
      current.invalidationVersion === this.textures.invalidationVersion &&
      (current.complete || current.textureVersion === this.textures.version)
    ) {
      this.textures.touch(current.textureTokens);
      return current;
    }

    const def = info.definition;
    const params = new Float32Array(materialParamsFloats(def));
    packMaterialParams(def, material, params);
    const paramsBuffer = current && current.params.size === params.byteLength ? current.params : this.device.createBuffer({ label: `${material.path} sky params`, size: params.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.device.queue.writeBuffer(paramsBuffer, 0, params);

    const objectData = new Float32Array(info.instanceStride / 4);
    const objectBuffer = current && current.object.size === objectData.byteLength ? current.object : this.device.createBuffer({ label: `${material.path} sky object`, size: objectData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

    let complete = true;
    const textureTokens: (TextureUsageToken | null)[] = new Array(def.textures.length);
    const textureEntries: GPUBindGroupEntry[] = def.textures.map((slot, i) => {
      let path: string | null = null;
      for (const name of [slot.name, ...(slot.aliases ?? [])]) {
        const value = material.textures[name] ?? material.params[name];
        if (typeof value === "string") {
          path = value;
          break;
        }
      }

      const { view, ready, token } = this.textures.get(path, slot.colorSpace, slot.fallback);
      complete &&= ready;
      textureTokens[i] = token;
      return { binding: i + 2, resource: view };
    });

    let bakedCube: GPUTexture | null = null;
    let bakedView: GPUTextureView | null = null;
    let bakeGroup: GPUBindGroup | null = null;
    let bakedSnapshot: Float32Array | null = null;
    let bakedDirty = false;
    const maxBake = this.options.maxBakeSize ?? 0;
    const bakedSize = maxBake > 0 && pipeline.bakeSize > maxBake ? maxBake : pipeline.bakeSize;
    if (pipeline.bakePipeline && pipeline.bakeLayout && bakedSize > 0) {
      const snapLen = Math.max(0, objectData.length - 16);
      const reuseBaked = Boolean(current?.bakedCube && current.bakedSize === bakedSize);
      if (reuseBaked && current?.bakedCube) {
        bakedCube = current.bakedCube;
        bakedView = current.bakedView;
      } else {
        current?.bakedCube?.destroy();
        bakedCube = this.device.createTexture({
          label: `${material.path} baked sky`,
          size: [bakedSize, bakedSize, 6],
          format: "rgba16float",
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
        });
        bakedView = bakedCube.createView({ dimension: "cube" });
      }
      bakeGroup = this.device.createBindGroup({
        label: `${material.path} sky bake`,
        layout: pipeline.bakeLayout,
        entries: [
          { binding: 0, resource: { buffer: paramsBuffer } },
          { binding: 1, resource: this.options.materialSampler },
          ...textureEntries,
          { binding: def.textures.length + 2, resource: { buffer: objectBuffer } },
          { binding: def.textures.length + 3, resource: bakedCube.createView({ dimension: "2d-array" }) },
        ],
      });
      const sameMaterial = reuseBaked && current!.info === info && current!.material === material && current!.materialVersion === material.version && !current!.bakedDirty && current!.bakedSnapshot?.length === snapLen;
      bakedSnapshot = sameMaterial ? current!.bakedSnapshot : new Float32Array(snapLen);
      bakedDirty = !sameMaterial;
    } else if (current?.bakedCube) {
      current.bakedCube.destroy();
    }

    const bindEntries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: paramsBuffer } },
      { binding: 1, resource: this.options.materialSampler },
      ...textureEntries,
      { binding: def.textures.length + 2, resource: { buffer: objectBuffer } },
    ];
    if (bakedView)
      bindEntries.push({ binding: def.textures.length + 3, resource: bakedView });

    const bindGroup = this.device.createBindGroup({
      label: `${material.path} sky`,
      layout: pipeline.layout,
      entries: bindEntries,
    });

    const binding: SkyBinding = {
      info,
      material,
      materialVersion: material.version,
      textureVersion: this.textures.version,
      invalidationVersion: this.textures.invalidationVersion,
      textureTokens,
      pipelineVersion: this.pipelineVersion,
      complete,
      params: paramsBuffer,
      object: objectBuffer,
      objectData,
      objectUploaded: new Float32Array(0),
      bindGroup,
      bakedCube,
      bakedView,
      bakeGroup,
      bakedSnapshot,
      bakedDirty,
      bakedVersion: current?.bakedVersion ?? 0,
      bakedSize,
      bakedSliceIndex: bakedDirty ? 0 : (current?.bakedSliceIndex ?? 0),
      bakedTotalSlices: bakedSize > 0 ? this.bakeSlices.totalSlices(bakedSize) : 0,
    };
    this.bindings.set(sky, binding);
    return binding;
  }

  /** Upload the sky's `Instance`: its rotation, tint and attributes, skipping unchanged writes and flagging cubemap bake on change. */
  private writeObject(sky: SkyBox2D, material: Material, info: CompiledShaderInfo, binding: SkyBinding): void {
    const data = binding.objectData;
    const rotation = sky.worldRotation;
    const forward = rotation.forward, left = rotation.left, up = rotation.up;
    data[0] = forward.x; data[1] = forward.y; data[2] = forward.z; data[3] = 0;
    data[4] = left.x; data[5] = left.y; data[6] = left.z; data[7] = 0;
    data[8] = up.x; data[9] = up.y; data[10] = up.z; data[11] = 0;
    data[12] = 0; data[13] = 0; data[14] = 0; data[15] = 1;
    data[16] = sky.tint.r; data[17] = sky.tint.g; data[18] = sky.tint.b; data[19] = sky.tint.a;
    data[20] = 0; data[21] = 0; data[22] = 0; data[23] = 0;
    packAttributeSlots(info, sky.sceneObject.attributes, material, data, 0);
    if (binding.bakedSnapshot && !binding.bakedDirty) {
      const snap = binding.bakedSnapshot;
      for (let i = 0; i < snap.length; i++) {
        if (data[16 + i] !== snap[i]) {
          binding.bakedDirty = true;
          break;
        }
      }
    }
    const prev = binding.objectUploaded;
    let changed = prev.length !== data.length;
    if (!changed) {
      for (let i = 0; i < data.length; i++) {
        if (data[i] !== prev[i]) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      if (prev.length !== data.length)
        binding.objectUploaded = new Float32Array(data.length);
      binding.objectUploaded.set(data);
      this.device.queue.writeBuffer(binding.object, 0, data);
    }
  }
}
