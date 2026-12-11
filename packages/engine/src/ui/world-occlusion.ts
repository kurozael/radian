import { Log } from "../core/log.ts";
import { setCanvasTextureBinding } from "../render/gpu.ts";
import { Renderer, type CompositeFrame } from "../render/renderer.ts";

/**
 * Redraws scene pixels that are nearer than a world panel. Each panel quad is rasterised with the frame's camera;
 * the nearest quad at a pixel wins the overlay's own depth test, and where the scene depth there is nearer still the
 * pass copies the finished scene colour, otherwise it writes nothing (transparent).
 */
const OCCLUSION_WGSL = /* wgsl */ `
struct Uniforms {
  viewProjection: mat4x4f,
  bias: f32,
}

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var sceneDepth: texture_depth_2d;
@group(0) @binding(2) var sceneColor: texture_2d<f32>;

@vertex
fn vs(@location(0) position: vec3f) -> @builtin(position) vec4f {
  return uniforms.viewProjection * vec4f(position, 1.0);
}

@fragment
fn fs(@builtin(position) fragment: vec4f) -> @location(0) vec4f {
  let pixel = vec2i(fragment.xy);
  let depth = textureLoad(sceneDepth, pixel, 0);
  if (depth > fragment.z * (1.0 + uniforms.bias)) {
    return vec4f(textureLoad(sceneColor, pixel, 0).rgb, 1.0);
  }
  return vec4f(0.0);
}
`;

/** Floats per panel: two triangles of camera-relative positions. */
const FLOATS_PER_QUAD = 18;

/** A world panel's placement as the occlusion pass needs it. */
export interface OccludedPanel {
  /** The scene the panel is in, to match the frame being drawn. */
  readonly scene: unknown;
  /** World-space corners (origin, +right, +down, +right+down) as x, y, z triples; valid when {@link occlusionVisible}. */
  readonly occlusionCorners: Float64Array;
  /** Whether the panel was placed in front of the camera on its last update. */
  readonly occlusionVisible: boolean;
  /** Whether the panel is in the overlay layer (engine `RenderOptions.Overlay`): drawn over scene geometry, never hidden. */
  readonly occlusionOverlay?: boolean;
}

/** GPU state for one device. */
interface OcclusionGpu {
  /** The device. */
  readonly device: GPUDevice;
  /** The overlay canvas's context. */
  readonly context: GPUCanvasContext;
  /** The canvas format the pipeline targets. */
  readonly format: GPUTextureFormat;
  /** Nearest-quad depth test plus the scene comparison. */
  readonly pipeline: GPURenderPipeline;
  /** Uniforms, depth texture and colour texture. */
  readonly layout: GPUBindGroupLayout;
  /** View-projection and bias. */
  readonly uniform: GPUBuffer;
  /** Quad vertices, grown as panels are added. */
  vertices: GPUBuffer;
  /** Capacity of {@link vertices} in quads. */
  capacity: number;
  /** The overlay's own depth target, sized like the frame. */
  depth: GPUTexture | null;
}

/** Depth format of the overlay's nearest-quad test. */
const DEPTH_FORMAT: GPUTextureFormat = "depth32float";

/**
 * World panel occlusion (engine draws world panels inside the scene, depth tested against it). The DOM world layer
 * cannot read the depth buffer, so a second WebGPU canvas sits just above it and repaints the scene wherever scene
 * geometry is nearer than the panel at that pixel: hulls in front of a range ring hide it, the ring shows where
 * nothing is in front. Runs from the main renderer's composite hook while any world panel exists, at the cost of one
 * small draw per panel.
 */
export const WorldOcclusion = {
  /** Panels to occlude, registered by the world layer. */
  panels: new Set<OccludedPanel>(),

  /** The overlay canvas, once created. */
  canvas: null as HTMLCanvasElement | null,

  /** The renderer whose frames the overlay follows. */
  renderer: null as Renderer | null,

  /** GPU state, created on the first frame. */
  gpu: null as OcclusionGpu | null,

  /** Scratch vertex data (camera-relative). */
  vertexData: new Float32Array(FLOATS_PER_QUAD * 8),

  /** Uniform staging: view-projection then bias. */
  uniformData: new Float32Array(20),

  /** UI ticks since the overlay was last drawn; it hides when frames stop arriving. */
  ticksSinceDraw: 0,

  /** True when the most recent draw had at least one visible occluded quad. */
  hasActiveQuads: false,

  /** Whether the CSS world layer itself was visible on the most recent update. */
  layerVisible: false,

  /** Set if draw() saw active quads before the swap chain had TEXTURE_BINDING enabled; applied on next update(). */
  needsTextureBinding: false,

  /** Consecutive idle update ticks with no occluded quads, used to hysteresis-drop swapchain TEXTURE_BINDING. */
  idleUpdateTicks: 0,

  /** Bound composite listener. */
  listener: null as ((frame: CompositeFrame) => void) | null,

  /** Disabled after a GPU error so a broken device does not spam every frame. */
  failed: false,

  /** True when at least one non-overlay registered panel is currently visible in front of the camera. */
  hasAnyVisibleOccludedPanel(): boolean {
    for (const panel of this.panels) {
      if (panel.occlusionVisible && !panel.occlusionOverlay)
        return true;
    }
    return false;
  },

  /** Count visible non-overlay panels belonging to `scene`. */
  countQuads(scene: unknown): number {
    let count = 0;
    for (const panel of this.panels) {
      if (panel.occlusionVisible && !panel.occlusionOverlay && panel.scene === scene)
        count++;
    }
    return count;
  },

  /** Destroy owned GPU buffers and depth texture and clear the cached device state. */
  releaseGpu(): void {
    const gpu = this.gpu;
    if (!gpu)
      return;
    this.gpu = null;
    gpu.depth?.destroy();
    gpu.uniform.destroy();
    gpu.vertices.destroy();
  },

  /** Keep the overlay canvas directly above `layer` in `host`, and follow the main renderer. */
  update(host: HTMLElement, layer: HTMLElement, visible: boolean): void {
    const main = Renderer.main;
    if (this.failed) {
      if (main === this.renderer)
        return;
      this.failed = false;
    }

    this.layerVisible = visible;
    const canvas = this.canvas ??= createCanvas();
    if (canvas.parentElement !== host || canvas.previousElementSibling !== layer)
      layer.after(canvas);

    if (main !== this.renderer) {
      if (this.renderer) {
        if (this.listener)
          this.renderer.compositeListeners.delete(this.listener);
        setCanvasTextureBinding(this.renderer.gpu, false);
      }

      this.releaseGpu();
      this.renderer = main;
      this.failed = false;
      this.hasActiveQuads = false;
      this.needsTextureBinding = false;
      this.idleUpdateTicks = 0;
      if (main) {
        this.listener ??= (frame) => this.draw(frame);
        main.compositeListeners.add(this.listener);
      }
    }

    if (this.renderer) {
      const wantsBinding = visible && (this.needsTextureBinding || this.hasAnyVisibleOccludedPanel());
      if (wantsBinding) {
        this.idleUpdateTicks = 0;
        this.needsTextureBinding = false;
        setCanvasTextureBinding(this.renderer.gpu, true);
      } else if (++this.idleUpdateTicks >= 60) {
        setCanvasTextureBinding(this.renderer.gpu, false);
      }
    }

    this.ticksSinceDraw++;
    const show = visible && this.hasActiveQuads && this.ticksSinceDraw <= 2;
    const visibility = show ? "" : "hidden";
    if (canvas.style.visibility !== visibility)
      canvas.style.visibility = visibility;
  },

  /** Stop following the renderer and remove the overlay (no world panels left). */
  detach(): void {
    if (this.renderer) {
      if (this.listener)
        this.renderer.compositeListeners.delete(this.listener);
      setCanvasTextureBinding(this.renderer.gpu, false);
    }

    this.renderer = null;
    this.releaseGpu();
    this.canvas?.remove();
    this.canvas = null;
    this.hasActiveQuads = false;
    this.layerVisible = false;
    this.needsTextureBinding = false;
    this.idleUpdateTicks = 0;
    this.ticksSinceDraw = 0;
  },

  /** Draw this frame's occluders into the overlay. */
  draw(frame: CompositeFrame): void {
    const canvas = this.canvas;
    if (!canvas || this.failed)
      return;

    // Skip the second WebGPU swapchain, bind group, and render pass completely when no occluded quads are active.
    const quads = this.countQuads(frame.scene);
    if (quads === 0) {
      this.hasActiveQuads = false;
      if (canvas.style.visibility !== "hidden")
        canvas.style.visibility = "hidden";
      return;
    }

    // If the main swap chain does not yet carry TEXTURE_BINDING (first transition frame from idle), defer
    // reconfiguration to update() so we never destroy frame.output while frame.encoder is still open.
    if (typeof frame.output.usage === "number" && (frame.output.usage & GPUTextureUsage.TEXTURE_BINDING) === 0) {
      this.needsTextureBinding = true;
      this.hasActiveQuads = false;
      if (canvas.style.visibility !== "hidden")
        canvas.style.visibility = "hidden";
      return;
    }

    try {
      if (canvas.width !== frame.width || canvas.height !== frame.height) {
        canvas.width = frame.width;
        canvas.height = frame.height;
      }

      const gpu = this.ensureGpu(frame, canvas);
      this.writeQuads(frame, gpu, quads);
      this.uniformData.set(frame.viewProjection, 0);
      this.uniformData[16] = 1e-4;
      gpu.device.queue.writeBuffer(gpu.uniform, 0, this.uniformData);

      if (!gpu.depth || gpu.depth.width !== frame.width || gpu.depth.height !== frame.height) {
        gpu.depth?.destroy();
        gpu.depth = gpu.device.createTexture({ label: "world occlusion depth", size: [frame.width, frame.height], format: DEPTH_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT });
      }

      // The canvas textures change every frame, so the bind group does too.
      const group = gpu.device.createBindGroup({
        label: "world occlusion",
        layout: gpu.layout,
        entries: [
          { binding: 0, resource: { buffer: gpu.uniform } },
          { binding: 1, resource: frame.depth },
          { binding: 2, resource: frame.output.createView() },
        ],
      });

      const pass = frame.encoder.beginRenderPass({
        label: "world occlusion",
        colorAttachments: [{ view: gpu.context.getCurrentTexture().createView(), clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: "clear", storeOp: "store" }],
        depthStencilAttachment: { view: gpu.depth.createView(), depthClearValue: 0, depthLoadOp: "clear", depthStoreOp: "discard" },
      });
      pass.setPipeline(gpu.pipeline);
      pass.setBindGroup(0, group);
      pass.setVertexBuffer(0, gpu.vertices);
      pass.draw(quads * 6);
      pass.end();
      this.hasActiveQuads = true;
      this.ticksSinceDraw = 0;
      const visibility = this.layerVisible ? "" : "hidden";
      if (canvas.style.visibility !== visibility)
        canvas.style.visibility = visibility;
    } catch (error) {
      this.failed = true;
      this.hasActiveQuads = false;
      this.needsTextureBinding = false;
      this.idleUpdateTicks = 0;
      if (this.renderer) {
        if (this.listener)
          this.renderer.compositeListeners.delete(this.listener);
        setCanvasTextureBinding(this.renderer.gpu, false);
      }
      this.releaseGpu();
      this.canvas?.remove();
      Log.error("World panel occlusion disabled", error);
    }
  },

  /** Write the camera-relative quads of the frame's scene's visible panels. */
  writeQuads(frame: CompositeFrame, gpu: OcclusionGpu, count: number): number {
    if (count > gpu.capacity) {
      gpu.vertices.destroy();
      gpu.capacity = Math.max(count, gpu.capacity * 2);
      gpu.vertices = createVertexBuffer(gpu.device, gpu.capacity);
    }

    if (this.vertexData.length < count * FLOATS_PER_QUAD)
      this.vertexData = new Float32Array(gpu.capacity * FLOATS_PER_QUAD);

    const data = this.vertexData;
    const camera = frame.cameraPosition;
    let offset = 0;
    for (const panel of this.panels) {
      if (!panel.occlusionVisible || panel.occlusionOverlay || panel.scene !== frame.scene)
        continue;

      // Triangles (0, 1, 2) and (2, 1, 3) over origin, right, down, right+down.
      const c = panel.occlusionCorners;
      for (const corner of QUAD_ORDER) {
        data[offset++] = c[corner * 3] - camera.x;
        data[offset++] = c[corner * 3 + 1] - camera.y;
        data[offset++] = c[corner * 3 + 2] - camera.z;
      }
    }

    if (count > 0)
      gpu.device.queue.writeBuffer(gpu.vertices, 0, data, 0, count * FLOATS_PER_QUAD);

    return count;
  },

  /** Configure the overlay for the frame's device and build the pipeline. */
  ensureGpu(frame: CompositeFrame, canvas: HTMLCanvasElement): OcclusionGpu {
    const current = this.gpu;
    if (current && current.device === frame.device && current.format === frame.format)
      return current;

    this.releaseGpu();
    const device = frame.device;
    const context = canvas.getContext("webgpu");
    if (!context)
      throw new Error("No WebGPU context for the world panel occlusion canvas");

    context.configure({ device, format: frame.format, alphaMode: "premultiplied" });
    const layout = device.createBindGroupLayout({
      label: "world occlusion",
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth" } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      ],
    });
    const module = device.createShaderModule({ label: "world occlusion", code: OCCLUSION_WGSL });
    const pipeline = device.createRenderPipeline({
      label: "world occlusion",
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module, entryPoint: "vs", buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] }] },
      fragment: { module, entryPoint: "fs", targets: [{ format: frame.format }] },
      primitive: { topology: "triangle-list" },
      // Reverse-Z: the nearest panel at a pixel decides it.
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: "greater" },
    });

    const capacity = 8;
    this.gpu = {
      device,
      context,
      format: frame.format,
      pipeline,
      layout,
      uniform: device.createBuffer({ label: "world occlusion", size: this.uniformData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      vertices: createVertexBuffer(device, capacity),
      capacity,
      depth: null,
    };
    return this.gpu;
  },
};

/** Corner indices of a quad's two triangles. */
const QUAD_ORDER = [0, 1, 2, 2, 1, 3] as const;

/** A vertex buffer for `quads` panels. */
function createVertexBuffer(device: GPUDevice, quads: number): GPUBuffer {
  return device.createBuffer({ label: "world occlusion quads", size: quads * FLOATS_PER_QUAD * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
}

/** The overlay canvas, covering the game view above the world layer. */
function createCanvas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.className = "vast-world-occlusion";
  canvas.style.visibility = "hidden";
  return canvas;
}
