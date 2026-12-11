/**
 * Writes coverage alpha into a premultiplied canvas after post-processing, for renders that should let the page
 * show through where nothing was drawn (a UI ScenePanel whose camera background is transparent, like the engine's). The
 * post pipeline writes opaque colour; this pass reads the frame's resolved depth (reverse-Z, 0 where nothing drew)
 * and blends `rgb * alpha, alpha` into the output, alpha being 1 over geometry and the background colour's alpha
 * elsewhere. Edges are as sharp as the depth buffer.
 */
const OUTPUT_ALPHA_WGSL = /* wgsl */ `
@group(0) @binding(0) var depthTexture: texture_depth_2d;
@group(0) @binding(1) var<uniform> background: vec4f;

@vertex
fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let corner = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4f(corner * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let depth = textureLoad(depthTexture, vec2i(position.xy), 0);
  return vec4f(0.0, 0.0, 0.0, select(background.a, 1.0, depth > 0.0));
}
`;

/** The pipeline and its per-depth-target bind group. */
export class OutputAlphaPass {
  /** The device everything is created on. */
  private readonly device: GPUDevice;

  /** Blends coverage into the output: colour times alpha, alpha replaced. */
  private readonly pipeline: GPURenderPipeline;

  /** Bind group layout: depth texture and background uniform. */
  private readonly layout: GPUBindGroupLayout;

  /** Holds the background alpha. */
  private readonly uniform: GPUBuffer;

  /** Uniform staging, reused. */
  private readonly data = new Float32Array(4);

  /** The bind group and the depth view it was made for. */
  private bound: { view: GPUTextureView; group: GPUBindGroup } | null = null;

  /** A pass writing to canvases of `format`. */
  constructor(device: GPUDevice, format: GPUTextureFormat) {
    this.device = device;
    this.layout = device.createBindGroupLayout({
      label: "output alpha",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
      ],
    });
    const module = device.createShaderModule({ label: "output alpha", code: OUTPUT_ALPHA_WGSL });
    this.pipeline = device.createRenderPipeline({
      label: "output alpha",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      vertex: { module, entryPoint: "vs" },
      fragment: {
        module,
        entryPoint: "fs",
        targets: [{
          format,
          blend: {
            color: { srcFactor: "zero", dstFactor: "src-alpha", operation: "add" },
            alpha: { srcFactor: "one", dstFactor: "zero", operation: "add" },
          },
        }],
      },
      primitive: { topology: "triangle-list" },
    });
    this.uniform = device.createBuffer({ label: "output alpha", size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }

  /** Record the pass: `output` gets coverage from `depth`, with `backgroundAlpha` where nothing drew. */
  record(encoder: GPUCommandEncoder, output: GPUTextureView, depth: GPUTextureView, backgroundAlpha: number): void {
    if (!this.bound || this.bound.view !== depth) {
      this.bound = {
        view: depth,
        group: this.device.createBindGroup({
          label: "output alpha",
          layout: this.layout,
          entries: [{ binding: 0, resource: depth }, { binding: 1, resource: { buffer: this.uniform } }],
        }),
      };
    }

    this.data[3] = backgroundAlpha;
    this.device.queue.writeBuffer(this.uniform, 0, this.data);
    const pass = encoder.beginRenderPass({
      label: "output alpha",
      colorAttachments: [{ view: output, loadOp: "load", storeOp: "store" }],
    });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.bound.group);
    pass.draw(3);
    pass.end();
  }
}
