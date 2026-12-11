import { describe, expect, it, vi } from "vitest";
import { lazyComputePipelines, lazyRenderPipelines, PipelineCompiles, shaderModules } from "./pipeline-cache.ts";
import { ScreenSpaceEffects } from "./screen-space.ts";
import { VolumetricFogRenderer } from "./post/volumetric-fog.ts";
import { VolumetricFogVolume } from "../components/post-processing.ts";
import { GameObject } from "../core/gameobject.ts";
import { Scene } from "../core/scene.ts";
import { BBox } from "../math/bbox.ts";
import { Rotation } from "../math/rotation.ts";
import { Vector3 } from "../math/vector3.ts";

/** A pipeline-shaped stand-in remembering the descriptor label it was made from. */
function fakePipeline(desc: { label?: string }): { label?: string; getBindGroupLayout: () => object } {
  return { label: desc.label, getBindGroupLayout: () => ({}) };
}

/** A device whose async pipeline creation resolves only when `flush` is called, counting sync and async creations. */
function deferredDevice() {
  // The usage flag globals WebGPU pages have, which Node lacks.
  const g = globalThis as Record<string, unknown>;
  g.GPUBufferUsage ??= { UNIFORM: 0x40, COPY_DST: 0x08, STORAGE: 0x80, INDIRECT: 0x100, COPY_SRC: 0x04, MAP_READ: 0x01 };
  g.GPUTextureUsage ??= { TEXTURE_BINDING: 0x04, RENDER_ATTACHMENT: 0x10, STORAGE_BINDING: 0x08, COPY_SRC: 0x01, COPY_DST: 0x02 };
  g.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
  const waiting: Array<() => void> = [];
  const device = {
    createShaderModule: vi.fn((desc: { label?: string; code: string }) => ({ label: desc.label, code: desc.code, getCompilationInfo: () => Promise.resolve({ messages: [] }) })),
    createComputePipeline: vi.fn(fakePipeline),
    createRenderPipeline: vi.fn(fakePipeline),
    createComputePipelineAsync: vi.fn((desc: { label?: string }) => new Promise((resolve) => waiting.push(() => resolve(fakePipeline(desc))))),
    createRenderPipelineAsync: vi.fn((desc: { label?: string }) => new Promise((resolve) => waiting.push(() => resolve(fakePipeline(desc))))),
    createBuffer: vi.fn((desc: { label?: string; size: number }) => ({ label: desc.label, size: desc.size, destroy: vi.fn() })),
    createSampler: vi.fn(() => ({})),
    createTexture: vi.fn((desc: { label?: string }) => ({ label: desc.label, createView: () => ({}), destroy: vi.fn() })),
    createBindGroup: vi.fn(() => ({})),
    createBindGroupLayout: vi.fn(() => ({})),
    createPipelineLayout: vi.fn(() => ({})),
    queue: { writeBuffer: vi.fn() },
  };
  const flush = async () => {
    while (waiting.length > 0)
      waiting.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { device: device as unknown as GPUDevice & typeof device, flush };
}

describe("LazyPipelines", () => {
  it("compiles a key once: a warmed pipeline is what get returns, with no synchronous compile", async () => {
    const { device, flush } = deferredDevice();
    const describe = vi.fn((key: number) => ({ label: `p${key}`, layout: "auto" as const, compute: { module: {} as GPUShaderModule, entryPoint: "main" } }));
    const pipelines = lazyComputePipelines(device, "test", describe);

    const before = PipelineCompiles.pending;
    const warm = pipelines.warm(1);
    expect(pipelines.warm(1)).toBe(warm);
    expect(PipelineCompiles.pending).toBe(before + 1);
    expect(pipelines.has(1)).toBe(false);

    await flush();
    await warm;
    expect(PipelineCompiles.pending).toBe(before);
    expect(pipelines.has(1)).toBe(true);
    expect((pipelines.get(1) as unknown as { label: string }).label).toBe("p1");
    expect(device.createComputePipeline).not.toHaveBeenCalled();
    expect(device.createComputePipelineAsync).toHaveBeenCalledTimes(1);
    expect(describe).toHaveBeenCalledTimes(1);
  });

  it("falls back to a synchronous compile on first use, and keeps that pipeline when a warm lands later", async () => {
    const { device, flush } = deferredDevice();
    const pipelines = lazyRenderPipelines(device, "test", (key: string) => ({ label: key, layout: "auto" as const, vertex: { module: {} as GPUShaderModule } }));

    const warm = pipelines.warm("a");
    const now = pipelines.get("a");
    expect(device.createRenderPipeline).toHaveBeenCalledTimes(1);
    await flush();
    await warm;
    expect(pipelines.get("a")).toBe(now);
    expect(pipelines.warm("a")).toBeInstanceOf(Promise);
    expect(device.createRenderPipelineAsync).toHaveBeenCalledTimes(1);
  });

  it("shares one shader module per key", () => {
    const { device } = deferredDevice();
    const module = shaderModules<number>(device, (key) => `m${key}`, (key) => `// ${key}`);
    expect(module(1)).toBe(module(1));
    expect(module(2)).not.toBe(module(1));
    expect(device.createShaderModule).toHaveBeenCalledTimes(2);
  });
});

describe("warming the engine's first-use pipelines", () => {
  it("ScreenSpaceEffects.warmPipelines compiles the depth chain and reflection pipelines asynchronously", async () => {
    const { device, flush } = deferredDevice();
    const effects = new ScreenSpaceEffects(device);
    const syncBefore = device.createComputePipeline.mock.calls.length;
    const warm = effects.warmPipelines(4);
    await flush();
    await warm;

    const labels = device.createComputePipelineAsync.mock.calls.map(([desc]) => desc.label);
    expect(labels).toEqual(expect.arrayContaining(["depthresolve_cs", "depthresolve_half_cs", "depthresolve4_cs", "depth chain downsample 1", "depth chain downsample 4", "ssr classify", "ssr intersect", "ssr upscale"]));
    expect(device.createComputePipeline.mock.calls.length).toBe(syncBefore);

    // Warming again finds everything compiled.
    await effects.warmPipelines(4);
    expect(device.createComputePipelineAsync.mock.calls.length).toBe(labels.length);
  });

  it("VolumetricFogRenderer uses its warmed froxel pipeline instead of compiling on the first fogged frame", async () => {
    const { device, flush } = deferredDevice();
    const fog = new VolumetricFogRenderer();
    const warm = fog.warmPipelines(device, [1, 4]);
    await flush();
    await warm;
    expect(device.createComputePipelineAsync.mock.calls.map(([desc]) => desc.label)).toEqual(["fog froxels"]);
    expect(device.createRenderPipelineAsync).toHaveBeenCalledTimes(2);

    const scene = new Scene();
    const go = new GameObject(true, "Fog", scene);
    go.worldPosition = new Vector3(1000, 0, 0);
    const volume = go.addComponent(VolumetricFogVolume);
    volume.strength = 0.5;
    volume.bounds = new BBox(new Vector3(-100, -50, -20), new Vector3(100, 50, 60));
    const pass = { setPipeline: vi.fn(), setBindGroup: vi.fn(), dispatchWorkgroups: vi.fn(), end: vi.fn() };
    const encoder = { beginComputePass: vi.fn(() => pass) } as unknown as GPUCommandEncoder;
    const input = {
      scene,
      position: Vector3.zero,
      rotation: Rotation.identity,
      verticalFov: 90,
      aspect: 1,
      zNear: 1,
      sunDirection: [0, 0, -1] as [number, number, number],
      sunColor: [1, 1, 1] as [number, number, number],
      textures: { get: () => ({ view: {} }) } as never,
    };
    expect(fog.prepare(device, encoder, input)).toBe(true);
    expect(device.createComputePipeline).not.toHaveBeenCalled();
    expect(pass.setPipeline).toHaveBeenCalledWith(expect.objectContaining({ label: "fog froxels" }));
    fog.destroy();
  });
});
