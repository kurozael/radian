import { Log } from "../core/log.ts";
import { CONTACT_SHADOWS_HALF_WGSL, CONTACT_SHADOWS_WGSL, SssConstantsLayout } from "./shaders/contact-shadows.ts";
import { buildDispatchList, createDispatchList, SSS_MAX_DISPATCHES, useHalfResContactShadows } from "./contact-shadow-dispatch.ts";

/** The inputs of one light's contact shadows. */
export interface ContactShadowsInput {
  /** The screen-space view uniform (for the depth range and linearization). */
  view: GPUBuffer;
  /** The depth chain mip view matching the contact shadow resolution (mip 0 full-res, mip 1 half-res). */
  depthChain: GPUTextureView;
  /** Viewport width. */
  width: number;
  /** Viewport height. */
  height: number;
  /** Camera-relative view-projection, column major, reverse-Z. */
  viewProjection: ArrayLike<number>;
  /** The directional light. */
  light: { direction: { x: number; y: number; z: number }; hardness: number };
}

/**
 * Contact shadows for a directional light, ported from the engine `engine/Sandbox.Engine/Systems/Render/Shadows/
 * ContactShadows.cs` (engine, MIT): clear a shadow mask to lit, then march the depth chain toward the light with Bend
 * Studio's wavefront shadows (`shaders/contact-shadows.ts`). High-resolution views (>= 1600px) trace at half
 * resolution with 32 steps (matching 64 full-res pixels of reach) and smooth bilinear lookup in lit shaders.
 */
export class ContactShadowsPass {
  /** The mask (r32float, 1 lit, 0 shadowed), or null before the first render. */
  mask: GPUTexture | null = null;

  /** Full-resolution Bend wavefront compute pipeline (60 samples). */
  private readonly pipeline: GPUComputePipeline;
  /** Half-resolution Bend wavefront compute pipeline (32 samples). */
  private readonly halfPipeline: GPUComputePipeline;
  /** Its bind group layout (view, depth, mask, per-dispatch constants). */
  private readonly layout: GPUBindGroupLayout;
  /** One 256 byte `SssConstants` slot per dispatch. */
  private readonly constants: GPUBuffer;
  /** CPU copy of {@link constants}. */
  private readonly constantData = new ArrayBuffer(SSS_MAX_DISPATCHES * 256);
  /** {@link constantData} as floats. */
  private readonly constantFloats = new Float32Array(this.constantData);
  /** {@link constantData} as ints. */
  private readonly constantInts = new Int32Array(this.constantData);
  /** This frame's dispatch list, reused. */
  private readonly list = createDispatchList();
  /** The light direction through the view-projection. */
  private readonly lightProjection = new Float64Array(4);
  /** {@link mask}'s view. */
  private maskView: GPUTextureView | null = null;
  /** One bind group per dispatch slot. */
  private bindGroups: GPUBindGroup[] = [];
  /** The depth chain {@link bindGroups} were made for. */
  private boundChain: GPUTextureView | null = null;
  /** The view uniform {@link bindGroups} were made for. */
  private boundView: GPUBuffer | null = null;

  /** Create the pipelines and constant buffer. */
  constructor(private readonly device: GPUDevice) {
    this.layout = device.createBindGroupLayout({
      label: "screen_space_shadows_cs",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "r32float" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: SssConstantsLayout.size } },
      ],
    });

    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
    const makePipeline = (label: string, code: string) => {
      const module = device.createShaderModule({ label, code });
      void module.getCompilationInfo().then((info) => {
        for (const message of info.messages) {
          if (message.type === "error")
            Log.error(`WGSL ${label}:${message.lineNum}:${message.linePos} ${message.message}`);
        }
      });
      return device.createComputePipeline({ label, layout: pipelineLayout, compute: { module, entryPoint: "main" } });
    };

    this.pipeline = makePipeline("screen_space_shadows_cs", CONTACT_SHADOWS_WGSL);
    this.halfPipeline = makePipeline("screen_space_shadows_half_cs", CONTACT_SHADOWS_HALF_WGSL);
    this.constants = device.createBuffer({ label: "SssConstants", size: this.constantData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }

  /** Draw the light's contact shadows into {@link mask} and return its view. */
  render(encoder: GPUCommandEncoder, input: ContactShadowsInput): GPUTextureView {
    const halfRes = useHalfResContactShadows(input.width, input.height);
    const traceW = halfRes ? Math.max(1, input.width >> 1) : input.width;
    const traceH = halfRes ? Math.max(1, input.height >> 1) : input.height;
    this.ensureMask(input.width, input.height);
    this.ensureBindGroups(input.view, input.depthChain);

    // Sparse wavefront writes: unwritten pixels stay lit.
    encoder.beginRenderPass({ label: "contact shadow clear", colorAttachments: [{ view: this.maskView!, clearValue: { r: 1, g: 1, b: 1, a: 1 }, loadOp: "clear", storeOp: "store" }] }).end();

    const m = input.viewProjection;
    const d = input.light.direction;
    const p = this.lightProjection;
    for (let r = 0; r < 4; r++)
      p[r] = m[r] * d.x + m[4 + r] * d.y + m[8 + r] * d.z;

    const list = buildDispatchList(p, traceW, traceH, this.list);
    if (list.count <= 0)
      return this.maskView!;

    const L = SssConstantsLayout;
    const f = this.constantFloats;
    const i = this.constantInts;
    for (let k = 0; k < list.count; k++) {
      const base = k * 64;
      const dispatch = list.dispatches[k];
      f.set(list.lightCoordinate, base + L.lightCoordinate);
      i[base + L.waveOffset] = dispatch.waveOffsetX;
      i[base + L.waveOffset + 1] = dispatch.waveOffsetY;
      f[base + L.invDepthTextureSize] = 1 / traceW;
      f[base + L.invDepthTextureSize + 1] = 1 / traceH;
      f[base + L.depthBounds] = 0;
      f[base + L.depthBounds + 1] = 1;
      f[base + L.surfaceThickness] = 0.01;
      f[base + L.bilinearThreshold] = 0.02;
      // Same as the cascades' penumbra.
      f[base + L.shadowContrast] = 1 + input.light.hardness * 4;
      // Reverse-Z.
      f[base + L.farDepthValue] = 0;
      f[base + L.nearDepthValue] = 1;
      i[base + L.ignoreEdgePixels] = 0;
      i[base + L.usePrecisionOffset] = 0;
      i[base + L.bilinearSamplingOffsetMode] = 0;
      i[base + L.useEarlyOut] = 1;
    }

    this.device.queue.writeBuffer(this.constants, 0, this.constantData, 0, list.count * 256);

    const pass = encoder.beginComputePass({ label: "Contact shadows" });
    pass.setPipeline(halfRes ? this.halfPipeline : this.pipeline);
    for (let k = 0; k < list.count; k++) {
      const dispatch = list.dispatches[k];
      pass.setBindGroup(0, this.bindGroups[k]);
      pass.dispatchWorkgroups(dispatch.waveCount0, dispatch.waveCount1, dispatch.waveCount2);
    }

    pass.end();
    return this.maskView!;
  }

  /** Release screen-sized shadow mask while keeping the constant buffer reusable. */
  releaseTargets(): void {
    this.mask?.destroy();
    this.mask = null;
    this.maskView = null;
  }

  /** Release GPU resources. */
  destroy(): void {
    this.releaseTargets();
    this.constants.destroy();
  }

  /** The mask for a view this size (engine `light.GetShadowMask( view )`), created or resized as needed. */
  ensureMask(width: number, height: number): GPUTextureView {
    const halfRes = useHalfResContactShadows(width, height);
    const maskW = halfRes ? Math.max(1, width >> 1) : width;
    const maskH = halfRes ? Math.max(1, height >> 1) : height;
    if (this.mask && this.maskView && this.mask.width === maskW && this.mask.height === maskH)
      return this.maskView;

    this.mask?.destroy();
    this.mask = this.device.createTexture({
      label: "contact shadow mask",
      size: [maskW, maskH],
      format: "r32float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    this.maskView = this.mask.createView();
    return this.maskView;
  }

  /** The mask {@link bindGroups} were made for. */
  private boundMask: GPUTextureView | null = null;

  /** Rebuild the per-dispatch bind groups when their inputs change. */
  private ensureBindGroups(view: GPUBuffer, chain: GPUTextureView): void {
    if (this.boundChain === chain && this.boundView === view && this.boundMask === this.maskView)
      return;

    this.boundChain = chain;
    this.boundView = view;
    this.boundMask = this.maskView;
    this.bindGroups = [];
    for (let k = 0; k < SSS_MAX_DISPATCHES; k++) {
      this.bindGroups.push(this.device.createBindGroup({
        label: `contact shadows ${k}`,
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: view } },
          // The chain's first mip is the depth (engine binds the chain typed as Texture2D<float>).
          { binding: 1, resource: chain },
          { binding: 2, resource: this.maskView! },
          { binding: 3, resource: { buffer: this.constants, offset: k * 256, size: SssConstantsLayout.size } },
        ],
      }));
    }
  }
}
