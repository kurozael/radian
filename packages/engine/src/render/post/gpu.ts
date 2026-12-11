import { Log } from "../../core/log.ts";

/** Format of the HDR colour the post stages before tonemapping work in. */
export const POST_HDR_FORMAT: GPUTextureFormat = "rgba16float";

/**
 * Format of the display-referred buffer after tonemapping. Stored as linear half-float (`rgba16float`) clamped to
 * [0, 1] so AfterPostProcess passes (Sharpen, ColorGrading) operate without intermediate 8-bit quantization banding
 * or sharpened dither noise, before final sRGB encoding and <= 0.5 LSB post-gamma dithering at swap-chain output.
 */
export const POST_LDR_FORMAT: GPUTextureFormat = "rgba16float";

/** Bytes of the uniform window every pass binds at its dynamic offset. Uniform structs must fit in it. */
export const UNIFORM_WINDOW = 512;

/** A binding in a post pass's single bind group. Binding 0 is always the pass's uniform block. */
export type PostBinding =
  | "texture"
  | "texture-unfilterable"
  | "texture-depth"
  | "texture-3d"
  | "sampler"
  | "storage-read"
  | "storage"
  | { storageTexture: GPUTextureFormat; dimension?: "2d" | "3d" };

/** Per-frame uniform storage: passes allocate 256-byte aligned blocks and bind them by dynamic offset. */
export class UniformArena {
  /** The GPU buffer the blocks live in. */
  buffer: GPUBuffer;

  /** Bumped when {@link buffer} is replaced, so cached bind groups are rebuilt. */
  version = 0;

  /** CPU staging copy of the buffer. */
  private data: ArrayBuffer;
  /** Float view of {@link data}. */
  private f32: Float32Array;
  /** Uint view of {@link data}. */
  private u32: Uint32Array;
  /** Bytes allocated this frame. */
  private cursor = 0;

  /** Create the arena and its buffer. */
  constructor(private readonly device: GPUDevice, private capacity = 128 * 1024) {
    this.data = new ArrayBuffer(capacity);
    this.f32 = new Float32Array(this.data);
    this.u32 = new Uint32Array(this.data);
    this.buffer = this.createBuffer();
  }

  /** Create the GPU buffer at the current capacity. */
  private createBuffer(): GPUBuffer {
    return this.device.createBuffer({ label: "post uniforms", size: this.capacity, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }

  /** Start a new frame. */
  begin(): void {
    this.cursor = 0;
  }

  /**
   * Reserve a zeroed block and return its byte offset. Write it through {@link floats} / {@link uints} at
   * `offset / 4`.
   */
  alloc(bytes: number): number {
    const offset = this.cursor;
    if (offset + Math.max(bytes, UNIFORM_WINDOW) > this.capacity)
      this.grow(Math.max(this.capacity * 2, offset + UNIFORM_WINDOW * 2));

    this.f32.fill(0, offset / 4, (offset + Math.max(bytes, 16)) / 4);
    this.cursor = offset + Math.ceil(Math.max(bytes, 16) / 256) * 256;
    return offset;
  }

  /** Float view over the staging data. */
  get floats(): Float32Array {
    return this.f32;
  }

  /** Unsigned int view over the staging data. */
  get uints(): Uint32Array {
    return this.u32;
  }

  /** Upload everything allocated this frame. */
  flush(): void {
    if (this.cursor > 0)
      this.device.queue.writeBuffer(this.buffer, 0, this.data, 0, Math.min(this.capacity, this.cursor + UNIFORM_WINDOW));
  }

  /** Grow the staging data and buffer, keeping this frame's blocks. */
  private grow(capacity: number): void {
    const data = new ArrayBuffer(capacity);
    new Uint8Array(data).set(new Uint8Array(this.data));
    this.data = data;
    this.f32 = new Float32Array(data);
    this.u32 = new Uint32Array(data);
    this.capacity = capacity;
    // Passes encoded earlier this frame still reference the old buffer, so it is left to the garbage collector.
    this.buffer = this.createBuffer();
    this.version++;
  }
}

/** Options for {@link PostGpu.renderPipeline}. */
export interface PostRenderPipelineOptions {
  /** WGSL module source; must contain `vsFullscreen` (see `wgsl.ts`). */
  code: string;
  /** Fragment entry point. */
  entry: string;
  /** Bindings after the uniform at binding 0. */
  bindings: readonly PostBinding[];
  /** Colour target format. */
  format: GPUTextureFormat;
  /** Optional blend state. */
  blend?: GPUBlendState;
}

/** Options for {@link PostGpu.computePipeline}. */
export interface PostComputePipelineOptions {
  /** WGSL module source. */
  code: string;
  /** Compute entry point. */
  entry: string;
  /** Bindings after the uniform at binding 0. */
  bindings: readonly PostBinding[];
}

/** A pipeline and the layout of its one bind group. */
export interface PostPipeline<T extends GPURenderPipeline | GPUComputePipeline> {
  /** The pipeline. */
  pipeline: T;
  /** Group 0 layout. */
  layout: GPUBindGroupLayout;
}

/** A resource bound at bindings 1.. of a post bind group. */
export type PostResource = GPUTextureView | GPUSampler | GPUBuffer;

/**
 * Device-level helpers shared by every post effect: cached shader modules, pipelines and bind groups, the common
 * samplers and the per-frame {@link UniformArena}.
 */
export class PostGpu {
  /** Per-frame uniforms. */
  readonly uniforms: UniformArena;
  /** Texture format for the bloom mip pyramid (`rg11b10ufloat` when renderable, saving 50% bandwidth/VRAM). */
  readonly bloomFormat: GPUTextureFormat;
  /** True when the device enabled WebGPU subgroups. */
  readonly hasSubgroups: boolean;

  /** Bilinear, clamp to edge. */
  readonly bilinearClamp: GPUSampler;
  /** Bilinear, mirrored repeat (engine `g_sBilinearMirror`). */
  readonly bilinearMirror: GPUSampler;
  /** Trilinear, mirrored repeat (engine `g_sTrilinearMirror`). */
  readonly trilinearMirror: GPUSampler;
  /** Trilinear, clamp to edge (engine `g_sTrilinearClamp`). */
  readonly trilinearClamp: GPUSampler;
  /** Point, clamp to edge. */
  readonly pointClamp: GPUSampler;

  /** Shader modules by source. */
  private readonly modules = new Map<string, GPUShaderModule>();
  /** Bind group layouts by binding list. */
  private readonly layouts = new Map<string, GPUBindGroupLayout>();
  /** Render pipelines by key. */
  private readonly renderPipelines = new Map<string, PostPipeline<GPURenderPipeline>>();
  /** In-flight async render pipeline compilations by key. */
  private readonly pendingRenderPipelines = new Map<string, Promise<PostPipeline<GPURenderPipeline>>>();
  /** Compute pipelines by key. */
  private readonly computePipelines = new Map<string, PostPipeline<GPUComputePipeline>>();
  /** In-flight async compute pipeline compilations by key. */
  private readonly pendingComputePipelines = new Map<string, Promise<PostPipeline<GPUComputePipeline>>>();
  /** Bind groups by layout and resource identities. */
  private readonly bindGroups = new Map<string, GPUBindGroup>();
  /** Reverse index from resource id -> cached bind group keys referencing it, for fine-grained invalidation. */
  private readonly keysByResource = new Map<number, Set<string>>();
  /** Forward index from bind group key -> resource ids referenced by it. */
  private readonly resourceIdsByKey = new Map<string, number[]>();
  /** Identity numbers for GPU objects, for bind group keys. */
  private readonly ids = new WeakMap<object, number>();
  /** Next identity number. */
  private nextId = 1;
  /** Uniform buffer version the cached bind groups reference. */
  private bindGroupsVersion = -1;
  /** Reusable single-element dynamic offset array for {@link fullscreen} and {@link dispatch}. */
  private readonly scratchDynamicOffset: [number] = [0];

  /** Create the helpers and common samplers. */
  constructor(readonly device: GPUDevice) {
    this.uniforms = new UniformArena(device);
    const features = device.features;
    this.bloomFormat = features?.has?.("rg11b10ufloat-renderable") ? "rg11b10ufloat" : POST_HDR_FORMAT;
    this.hasSubgroups = features?.has?.("subgroups") ?? false;
    const sampler = (label: string, filter: GPUFilterMode, address: GPUAddressMode, mip: GPUMipmapFilterMode = "nearest") =>
      device.createSampler({ label, magFilter: filter, minFilter: filter, mipmapFilter: mip, addressModeU: address, addressModeV: address, addressModeW: address });

    this.bilinearClamp = sampler("post bilinear clamp", "linear", "clamp-to-edge");
    this.bilinearMirror = sampler("post bilinear mirror", "linear", "mirror-repeat");
    this.trilinearMirror = sampler("post trilinear mirror", "linear", "mirror-repeat", "linear");
    this.trilinearClamp = sampler("post trilinear clamp", "linear", "clamp-to-edge", "linear");
    this.pointClamp = sampler("post point clamp", "nearest", "clamp-to-edge");
  }

  /** Drop every cached bind group (e.g. when the uniform arena grows). */
  clearBindGroups(): void {
    this.bindGroups.clear();
    this.keysByResource.clear();
    this.resourceIdsByKey.clear();
  }

  /**
   * Fine-grained bind group invalidation: remove only cached bind groups that reference `resource` (e.g. when a
   * pooled texture is resized or evicted), keeping unrelated passes' bind groups warm. Returns how many were removed.
   */
  invalidateResource(resource: PostResource): number {
    const id = this.ids.get(resource);
    if (id === undefined)
      return 0;

    const keys = this.keysByResource.get(id);
    if (!keys || keys.size === 0)
      return 0;

    let removed = 0;
    for (const key of keys) {
      if (this.bindGroups.delete(key))
        removed++;

      const siblingIds = this.resourceIdsByKey.get(key);
      if (siblingIds) {
        for (const siblingId of siblingIds) {
          if (siblingId === id)
            continue;
          const siblingKeys = this.keysByResource.get(siblingId);
          if (siblingKeys) {
            siblingKeys.delete(key);
            if (siblingKeys.size === 0)
              this.keysByResource.delete(siblingId);
          }
        }
        this.resourceIdsByKey.delete(key);
      }
    }

    this.keysByResource.delete(id);
    return removed;
  }

  /** Number of currently cached bind groups (for diagnostics and tests). */
  get cachedBindGroupCount(): number {
    return this.bindGroups.size;
  }

  /** A cached shader module, logging WGSL errors. */
  private module(code: string, label: string): GPUShaderModule {
    let module = this.modules.get(code);
    if (!module) {
      module = this.device.createShaderModule({ label, code });
      void module.getCompilationInfo().then((info) => {
        for (const message of info.messages)
          if (message.type === "error")
            Log.error(`WGSL post ${label}:${message.lineNum}:${message.linePos} ${message.message}`);
      });

      this.modules.set(code, module);
    }

    return module;
  }

  /** The bind group layout for a binding list (uniform at 0, then `bindings`). */
  layout(bindings: readonly PostBinding[], compute: boolean): GPUBindGroupLayout {
    const key = `${compute ? "c" : "r"}:${JSON.stringify(bindings)}`;
    let layout = this.layouts.get(key);
    if (layout)
      return layout;

    const visibility = compute ? GPUShaderStage.COMPUTE : GPUShaderStage.FRAGMENT;
    const entries: GPUBindGroupLayoutEntry[] = [{ binding: 0, visibility: visibility | (compute ? 0 : GPUShaderStage.VERTEX), buffer: { type: "uniform", hasDynamicOffset: true } }];
    bindings.forEach((binding, i) => {
      const entry: GPUBindGroupLayoutEntry = { binding: i + 1, visibility };
      if (typeof binding === "object")
        entry.storageTexture = { access: "write-only", format: binding.storageTexture, viewDimension: binding.dimension ?? "2d" };
      else if (binding === "texture")
        entry.texture = { sampleType: "float" };
      else if (binding === "texture-unfilterable")
        entry.texture = { sampleType: "unfilterable-float" };
      else if (binding === "texture-depth")
        entry.texture = { sampleType: "depth" };
      else if (binding === "texture-3d")
        entry.texture = { sampleType: "float", viewDimension: "3d" };
      else if (binding === "sampler")
        entry.sampler = { type: "filtering" };
      else if (binding === "storage-read")
        entry.buffer = { type: "read-only-storage" };
      else
        entry.buffer = { type: "storage" };

      entries.push(entry);
    });

    layout = this.device.createBindGroupLayout({ label: `post ${key}`, entries });
    this.layouts.set(key, layout);
    return layout;
  }

  /** Build a render pipeline descriptor and bind group layout for `options`. */
  private renderPipelineDescriptor(key: string, options: PostRenderPipelineOptions): { descriptor: GPURenderPipelineDescriptor; layout: GPUBindGroupLayout } {
    const layout = this.layout(options.bindings, false);
    const module = this.module(options.code, key);
    const descriptor: GPURenderPipelineDescriptor = {
      label: `post ${key}`,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module, entryPoint: "vsFullscreen" },
      fragment: { module, entryPoint: options.entry, targets: [{ format: options.format, blend: options.blend }] },
      primitive: { topology: "triangle-list" },
    };
    return { descriptor, layout };
  }

  /** Build a compute pipeline descriptor and bind group layout for `options`. */
  private computePipelineDescriptor(key: string, options: PostComputePipelineOptions): { descriptor: GPUComputePipelineDescriptor; layout: GPUBindGroupLayout } {
    const layout = this.layout(options.bindings, true);
    const module = this.module(options.code, key);
    const descriptor: GPUComputePipelineDescriptor = {
      label: `post ${key}`,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module, entryPoint: options.entry },
    };
    return { descriptor, layout };
  }

  /** A cached fullscreen render pipeline (sync fallback when needed immediately). `key` must be unique per (code, entry, format, blend). */
  renderPipeline(key: string, options: PostRenderPipelineOptions): PostPipeline<GPURenderPipeline> {
    let cached = this.renderPipelines.get(key);
    if (cached)
      return cached;

    const { descriptor, layout } = this.renderPipelineDescriptor(key, options);
    const pipeline = this.device.createRenderPipeline(descriptor);
    cached = { pipeline, layout };
    this.renderPipelines.set(key, cached);
    this.pendingRenderPipelines.delete(key);
    return cached;
  }

  /** Asynchronously compile and cache a fullscreen render pipeline without stalling the main thread. */
  renderPipelineAsync(key: string, options: PostRenderPipelineOptions): Promise<PostPipeline<GPURenderPipeline>> {
    const cached = this.renderPipelines.get(key);
    if (cached)
      return Promise.resolve(cached);

    const pending = this.pendingRenderPipelines.get(key);
    if (pending)
      return pending;

    const { descriptor, layout } = this.renderPipelineDescriptor(key, options);
    const createAsync = typeof this.device.createRenderPipelineAsync === "function"
      ? this.device.createRenderPipelineAsync(descriptor)
      : Promise.resolve(this.device.createRenderPipeline(descriptor));

    const promise = createAsync.then(
      (pipeline) => {
        const entry: PostPipeline<GPURenderPipeline> = { pipeline, layout };
        this.renderPipelines.set(key, entry);
        this.pendingRenderPipelines.delete(key);
        return entry;
      },
      (err) => {
        this.pendingRenderPipelines.delete(key);
        Log.error(`Post render pipeline async compilation failed (${key}): ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      },
    );

    this.pendingRenderPipelines.set(key, promise);
    return promise;
  }

  /**
   * Non-blocking pipeline lookup: returns the cached render pipeline if ready, otherwise triggers async compilation
   * in the background and returns null so optional cold passes skip instead of stalling gameplay.
   */
  tryRenderPipeline(key: string, options: PostRenderPipelineOptions): PostPipeline<GPURenderPipeline> | null {
    const cached = this.renderPipelines.get(key);
    if (cached)
      return cached;

    void this.renderPipelineAsync(key, options).catch(() => {});
    return null;
  }

  /** A cached compute pipeline (sync fallback when needed immediately). */
  computePipeline(key: string, options: PostComputePipelineOptions): PostPipeline<GPUComputePipeline> {
    let cached = this.computePipelines.get(key);
    if (cached)
      return cached;

    const { descriptor, layout } = this.computePipelineDescriptor(key, options);
    const pipeline = this.device.createComputePipeline(descriptor);
    cached = { pipeline, layout };
    this.computePipelines.set(key, cached);
    this.pendingComputePipelines.delete(key);
    return cached;
  }

  /** Asynchronously compile and cache a compute pipeline without stalling the main thread. */
  computePipelineAsync(key: string, options: PostComputePipelineOptions): Promise<PostPipeline<GPUComputePipeline>> {
    const cached = this.computePipelines.get(key);
    if (cached)
      return Promise.resolve(cached);

    const pending = this.pendingComputePipelines.get(key);
    if (pending)
      return pending;

    const { descriptor, layout } = this.computePipelineDescriptor(key, options);
    const createAsync = typeof this.device.createComputePipelineAsync === "function"
      ? this.device.createComputePipelineAsync(descriptor)
      : Promise.resolve(this.device.createComputePipeline(descriptor));

    const promise = createAsync.then(
      (pipeline) => {
        const entry: PostPipeline<GPUComputePipeline> = { pipeline, layout };
        this.computePipelines.set(key, entry);
        this.pendingComputePipelines.delete(key);
        return entry;
      },
      (err) => {
        this.pendingComputePipelines.delete(key);
        Log.error(`Post compute pipeline async compilation failed (${key}): ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      },
    );

    this.pendingComputePipelines.set(key, promise);
    return promise;
  }

  /**
   * Non-blocking compute pipeline lookup: returns the cached compute pipeline if ready, otherwise triggers async
   * compilation in the background and returns null.
   */
  tryComputePipeline(key: string, options: PostComputePipelineOptions): PostPipeline<GPUComputePipeline> | null {
    const cached = this.computePipelines.get(key);
    if (cached)
      return cached;

    void this.computePipelineAsync(key, options).catch(() => {});
    return null;
  }

  /** The identity number of a GPU object. */
  private idOf(value: object): number {
    let id = this.ids.get(value);
    if (!id) {
      id = this.nextId++;
      this.ids.set(value, id);
    }

    return id;
  }

  /** A cached bind group: the uniform window at 0, then `resources` at 1... */
  bindGroup(layout: GPUBindGroupLayout, resources: readonly PostResource[]): GPUBindGroup {
    if (this.bindGroupsVersion !== this.uniforms.version || this.bindGroups.size > 512) {
      this.clearBindGroups();
      this.bindGroupsVersion = this.uniforms.version;
    }

    let key = String(this.idOf(layout));
    for (const resource of resources)
      key += `,${this.idOf(resource)}`;

    let group = this.bindGroups.get(key);
    if (!group) {
      const entries: GPUBindGroupEntry[] = [{ binding: 0, resource: { buffer: this.uniforms.buffer, size: UNIFORM_WINDOW } }];
      const resIds: number[] = [];
      resources.forEach((resource, i) => {
        const id = this.idOf(resource);
        resIds.push(id);
        let set = this.keysByResource.get(id);
        if (!set) {
          set = new Set();
          this.keysByResource.set(id, set);
        }
        set.add(key);
        entries.push({ binding: i + 1, resource: typeof GPUBuffer !== "undefined" && resource instanceof GPUBuffer ? { buffer: resource } : resource });
      });

      group = this.device.createBindGroup({ label: "post", layout, entries });
      this.bindGroups.set(key, group);
      this.resourceIdsByKey.set(key, resIds);
    }

    return group;
  }

  /** Draw a fullscreen triangle into `target` with `pipeline`. */
  fullscreen(encoder: GPUCommandEncoder, label: string, pipeline: PostPipeline<GPURenderPipeline>, uniformOffset: number, resources: readonly PostResource[], target: GPUTextureView, load = false): void {
    const pass = encoder.beginRenderPass({
      label,
      colorAttachments: [{ view: target, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: load ? "load" : "clear", storeOp: "store" }],
    });

    pass.setPipeline(pipeline.pipeline);
    this.scratchDynamicOffset[0] = uniformOffset;
    pass.setBindGroup(0, this.bindGroup(pipeline.layout, resources), this.scratchDynamicOffset);
    pass.draw(3);
    pass.end();
  }

  /** Run a compute pipeline over `x * y * z` workgroups. */
  dispatch(encoder: GPUCommandEncoder, label: string, pipeline: PostPipeline<GPUComputePipeline>, uniformOffset: number, resources: readonly PostResource[], x: number, y = 1, z = 1): void {
    const pass = encoder.beginComputePass({ label });
    pass.setPipeline(pipeline.pipeline);
    this.scratchDynamicOffset[0] = uniformOffset;
    pass.setBindGroup(0, this.bindGroup(pipeline.layout, resources), this.scratchDynamicOffset);
    pass.dispatchWorkgroups(Math.max(1, x), Math.max(1, y), Math.max(1, z));
    pass.end();
  }
}
