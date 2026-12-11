// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Renderer, type CompositeFrame } from "../render/renderer.ts";
import { WorldOcclusion, type OccludedPanel } from "./world-occlusion.ts";

const originalGpuUsage = (globalThis as { GPUTextureUsage?: typeof GPUTextureUsage }).GPUTextureUsage;
const originalBufferUsage = (globalThis as { GPUBufferUsage?: typeof GPUBufferUsage }).GPUBufferUsage;
const originalShaderStage = (globalThis as { GPUShaderStage?: typeof GPUShaderStage }).GPUShaderStage;

afterEach(() => {
  WorldOcclusion.detach();
  WorldOcclusion.panels.clear();
  WorldOcclusion.failed = false;

  if (originalGpuUsage === undefined)
    delete (globalThis as { GPUTextureUsage?: typeof GPUTextureUsage }).GPUTextureUsage;
  else
    (globalThis as { GPUTextureUsage?: typeof GPUTextureUsage }).GPUTextureUsage = originalGpuUsage;

  if (originalBufferUsage === undefined)
    delete (globalThis as { GPUBufferUsage?: typeof GPUBufferUsage }).GPUBufferUsage;
  else
    (globalThis as { GPUBufferUsage?: typeof GPUBufferUsage }).GPUBufferUsage = originalBufferUsage;

  if (originalShaderStage === undefined)
    delete (globalThis as { GPUShaderStage?: typeof GPUShaderStage }).GPUShaderStage;
  else
    (globalThis as { GPUShaderStage?: typeof GPUShaderStage }).GPUShaderStage = originalShaderStage;
});

function installGpuGlobals(): void {
  (globalThis as { GPUTextureUsage?: unknown }).GPUTextureUsage = {
    RENDER_ATTACHMENT: 0x10,
    TEXTURE_BINDING: 0x04,
  };
  (globalThis as { GPUBufferUsage?: unknown }).GPUBufferUsage = {
    UNIFORM: 0x40,
    VERTEX: 0x20,
    COPY_DST: 0x08,
  };
  (globalThis as { GPUShaderStage?: unknown }).GPUShaderStage = {
    VERTEX: 0x1,
    FRAGMENT: 0x2,
  };
}

function makeFakeFrame(scene: object, usage: number): {
  frame: CompositeFrame;
  createBindGroup: ReturnType<typeof vi.fn>;
  beginRenderPass: ReturnType<typeof vi.fn>;
  writeBuffer: ReturnType<typeof vi.fn>;
} {
  const createBindGroup = vi.fn(() => ({}));
  const passEnd = vi.fn();
  const passDraw = vi.fn();
  const beginRenderPass = vi.fn(() => ({
    setPipeline: vi.fn(),
    setBindGroup: vi.fn(),
    setVertexBuffer: vi.fn(),
    draw: passDraw,
    end: passEnd,
  }));
  const writeBuffer = vi.fn();

  const device = {
    createBindGroupLayout: vi.fn(() => ({})),
    createPipelineLayout: vi.fn(() => ({})),
    createShaderModule: vi.fn(() => ({})),
    createRenderPipeline: vi.fn(() => ({})),
    createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
    createTexture: vi.fn((desc: { size: [number, number] }) => ({
      width: desc.size[0],
      height: desc.size[1],
      createView: vi.fn(() => ({})),
      destroy: vi.fn(),
    })),
    createBindGroup,
    queue: { writeBuffer },
  };

  const frame = {
    scene,
    device,
    encoder: { beginRenderPass },
    output: { usage, createView: vi.fn(() => ({})) },
    depth: {},
    format: "bgra8unorm",
    width: 2560,
    height: 1440,
    viewProjection: new Float32Array(16),
    cameraPosition: { x: 0, y: 0, z: 0 },
  } as unknown as CompositeFrame;

  return { frame, createBindGroup, beginRenderPass, writeBuffer };
}

describe("WorldOcclusion", () => {
  it("skips swapchain acquisition, bind group creation, and render pass completely when quads === 0", () => {
    installGpuGlobals();
    const host = document.createElement("div");
    const layer = document.createElement("div");
    host.append(layer);
    document.body.append(host);

    const scene = {};
    const hiddenPanel: OccludedPanel = {
      scene,
      occlusionCorners: new Float64Array(12),
      occlusionVisible: false,
    };
    const overlayPanel: OccludedPanel = {
      scene,
      occlusionCorners: new Float64Array(12),
      occlusionVisible: true,
      occlusionOverlay: true,
    };
    WorldOcclusion.panels.add(hiddenPanel);
    WorldOcclusion.panels.add(overlayPanel);

    WorldOcclusion.update(host, layer, true);
    const canvas = WorldOcclusion.canvas!;
    const getContextSpy = vi.spyOn(canvas, "getContext");

    const { frame, createBindGroup, beginRenderPass, writeBuffer } = makeFakeFrame(
      scene,
      GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    );
    WorldOcclusion.draw(frame);

    expect(getContextSpy).not.toHaveBeenCalled();
    expect(createBindGroup).not.toHaveBeenCalled();
    expect(beginRenderPass).not.toHaveBeenCalled();
    expect(writeBuffer).not.toHaveBeenCalled();
    expect(canvas.style.visibility).toBe("hidden");

    host.remove();
  });

  it("defers when frame.output lacks TEXTURE_BINDING and renders + unhides once quads > 0 with TEXTURE_BINDING", () => {
    installGpuGlobals();
    const host = document.createElement("div");
    const layer = document.createElement("div");
    host.append(layer);
    document.body.append(host);

    const scene = {};
    const visiblePanel: OccludedPanel = {
      scene,
      occlusionCorners: new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]),
      occlusionVisible: true,
    };
    WorldOcclusion.panels.add(visiblePanel);
    WorldOcclusion.update(host, layer, true);

    const canvas = WorldOcclusion.canvas!;
    const getCurrentTexture = vi.fn(() => ({ createView: vi.fn(() => ({})) }));
    vi.spyOn(canvas, "getContext").mockReturnValue({
      configure: vi.fn(),
      getCurrentTexture,
    } as unknown as GPUCanvasContext);

    // Frame without TEXTURE_BINDING: must not call beginRenderPass or createBindGroup.
    const noBinding = makeFakeFrame(scene, GPUTextureUsage.RENDER_ATTACHMENT);
    WorldOcclusion.draw(noBinding.frame);
    expect(noBinding.beginRenderPass).not.toHaveBeenCalled();
    expect(WorldOcclusion.needsTextureBinding).toBe(true);
    expect(canvas.style.visibility).toBe("hidden");

    // Frame with TEXTURE_BINDING: renders cleanly and unhides canvas.
    const withBinding = makeFakeFrame(scene, GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);
    WorldOcclusion.draw(withBinding.frame);
    expect(getCurrentTexture).toHaveBeenCalledTimes(1);
    expect(withBinding.createBindGroup).toHaveBeenCalledTimes(1);
    expect(withBinding.beginRenderPass).toHaveBeenCalledTimes(1);
    expect(canvas.style.visibility).toBe("");

    // Transition back to 0 quads: hides canvas and skips pass.
    (visiblePanel as { occlusionVisible: boolean }).occlusionVisible = false;
    WorldOcclusion.draw(withBinding.frame);
    expect(getCurrentTexture).toHaveBeenCalledTimes(1);
    expect(withBinding.beginRenderPass).toHaveBeenCalledTimes(1);
    expect(canvas.style.visibility).toBe("hidden");

    host.remove();
  });

  it("releases depth/uniform/vertices on renderer swap, detach, and draw() error and detaches listener + TEXTURE_BINDING on error", () => {
    installGpuGlobals();
    const origMain = Renderer.main;
    const host = document.createElement("div");
    const layer = document.createElement("div");
    host.append(layer);
    document.body.append(host);

    const makeFakeRenderer = () => {
      const configure = vi.fn();
      const gpu = {
        device: {},
        context: { configure },
        canvasFormat: "bgra8unorm",
        alphaMode: "premultiplied",
        canvasUsage: GPUTextureUsage.RENDER_ATTACHMENT,
        lost: false,
      };
      return {
        gpu,
        configure,
        compositeListeners: new Set<(frame: CompositeFrame) => void>(),
      };
    };

    try {
      const rendererA = makeFakeRenderer();
      const rendererB = makeFakeRenderer();
      (Renderer as unknown as { main: unknown }).main = rendererA;

      const scene = {};
      const visiblePanel: OccludedPanel = {
        scene,
        occlusionCorners: new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]),
        occlusionVisible: true,
      };
      WorldOcclusion.panels.add(visiblePanel);
      WorldOcclusion.update(host, layer, true);

      expect(rendererA.compositeListeners.size).toBe(1);
      expect((rendererA.gpu.canvasUsage & GPUTextureUsage.TEXTURE_BINDING) !== 0).toBe(true);

      const canvas = WorldOcclusion.canvas!;
      vi.spyOn(canvas, "getContext").mockReturnValue({
        configure: vi.fn(),
        getCurrentTexture: vi.fn(() => ({ createView: vi.fn(() => ({})) })),
      } as unknown as GPUCanvasContext);

      const first = makeFakeFrame(scene, GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);
      WorldOcclusion.draw(first.frame);

      const gpu1 = WorldOcclusion.gpu!;
      expect(gpu1).not.toBeNull();
      const depth1Destroy = gpu1.depth!.destroy as ReturnType<typeof vi.fn>;
      const uniform1Destroy = gpu1.uniform.destroy as ReturnType<typeof vi.fn>;
      const vertices1Destroy = gpu1.vertices.destroy as ReturnType<typeof vi.fn>;

      // Renderer swap destroys depth, uniform, and vertices and clears old renderer's listener + TEXTURE_BINDING.
      (Renderer as unknown as { main: unknown }).main = rendererB;
      WorldOcclusion.update(host, layer, true);
      expect(depth1Destroy).toHaveBeenCalledTimes(1);
      expect(uniform1Destroy).toHaveBeenCalledTimes(1);
      expect(vertices1Destroy).toHaveBeenCalledTimes(1);
      expect(rendererA.compositeListeners.size).toBe(0);
      expect((rendererA.gpu.canvasUsage & GPUTextureUsage.TEXTURE_BINDING) !== 0).toBe(false);
      expect(rendererB.compositeListeners.size).toBe(1);
      expect((rendererB.gpu.canvasUsage & GPUTextureUsage.TEXTURE_BINDING) !== 0).toBe(true);

      // Draw once on rendererB, then force a draw error and verify full cleanup.
      const second = makeFakeFrame(scene, GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);
      WorldOcclusion.draw(second.frame);
      const gpu2 = WorldOcclusion.gpu!;
      const depth2Destroy = gpu2.depth!.destroy as ReturnType<typeof vi.fn>;
      const uniform2Destroy = gpu2.uniform.destroy as ReturnType<typeof vi.fn>;
      const vertices2Destroy = gpu2.vertices.destroy as ReturnType<typeof vi.fn>;

      second.beginRenderPass.mockImplementationOnce(() => {
        throw new Error("Simulated GPU device loss");
      });
      WorldOcclusion.draw(second.frame);

      expect(WorldOcclusion.failed).toBe(true);
      expect(WorldOcclusion.gpu).toBeNull();
      expect(depth2Destroy).toHaveBeenCalledTimes(1);
      expect(uniform2Destroy).toHaveBeenCalledTimes(1);
      expect(vertices2Destroy).toHaveBeenCalledTimes(1);
      expect(rendererB.compositeListeners.size).toBe(0);
      expect((rendererB.gpu.canvasUsage & GPUTextureUsage.TEXTURE_BINDING) !== 0).toBe(false);

      // Same failed renderer stays disabled, while swapping to a fresh renderer recovers cleanly.
      WorldOcclusion.update(host, layer, true);
      expect(WorldOcclusion.failed).toBe(true);
      expect(rendererB.compositeListeners.size).toBe(0);

      const rendererC = makeFakeRenderer();
      (Renderer as unknown as { main: unknown }).main = rendererC;
      WorldOcclusion.update(host, layer, true);
      expect(WorldOcclusion.failed).toBe(false);
      expect(rendererC.compositeListeners.size).toBe(1);
      expect((rendererC.gpu.canvasUsage & GPUTextureUsage.TEXTURE_BINDING) !== 0).toBe(true);

      // Detach destroys all GPU buffers as well.
      const third = makeFakeFrame(scene, GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);
      WorldOcclusion.draw(third.frame);
      const gpu3 = WorldOcclusion.gpu!;
      const uniform3Destroy = gpu3.uniform.destroy as ReturnType<typeof vi.fn>;
      const vertices3Destroy = gpu3.vertices.destroy as ReturnType<typeof vi.fn>;
      WorldOcclusion.detach();
      expect(uniform3Destroy).toHaveBeenCalledTimes(1);
      expect(vertices3Destroy).toHaveBeenCalledTimes(1);
    } finally {
      (Renderer as unknown as { main: unknown }).main = origMain;
      host.remove();
    }
  });
});
