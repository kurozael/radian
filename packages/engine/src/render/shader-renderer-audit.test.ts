import { describe, expect, it, vi } from "vitest";
import { GameObject } from "../core/gameobject.ts";
import { Scene } from "../core/scene.ts";
import { Material, Model } from "../resources/assets.ts";
import { ModelRenderer } from "../components/rendering.ts";
import { RenderAttributes } from "../components/render-attributes.ts";
import { BBox } from "../math/bbox.ts";
import { Vector3 } from "../math/vector3.ts";
import { Renderer } from "./renderer.ts";
import { SceneLighting } from "./lighting.ts";
import { ShaderRegistry, type ShaderDefinition } from "./shader-registry.ts";
import { ggxDownsampleWgsl } from "./shaders/ssr.ts";
import type { GpuContext } from "./gpu.ts";
import type { GpuMesh } from "./mesh.ts";

/** Build a minimal mock GPUDevice + GpuContext capable of constructing a real `Renderer` in Node Vitest. */
function createMockRendererEnv(options: { deferAsyncPipelines?: boolean } = {}) {
  const g = globalThis as unknown as Record<string, unknown>;
  g.GPUBufferUsage ??= { MAP_READ: 0x01, MAP_WRITE: 0x02, COPY_SRC: 0x04, COPY_DST: 0x08, INDEX: 0x10, VERTEX: 0x20, UNIFORM: 0x40, STORAGE: 0x80, INDIRECT: 0x100 };
  g.GPUTextureUsage ??= { COPY_SRC: 0x01, COPY_DST: 0x02, TEXTURE_BINDING: 0x04, STORAGE_BINDING: 0x08, RENDER_ATTACHMENT: 0x10 };
  g.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
  g.GPUColorWrite ??= { RED: 0x1, GREEN: 0x2, BLUE: 0x4, ALPHA: 0x8, ALL: 0xf };

  const pendingPipelines: Array<{ label: string; resolve: () => void; reject: (err: Error) => void }> = [];
  const destroyedTextures: Array<{ label: string }> = [];

  const device = {
    features: new Set<string>(),
    limits: {
      minUniformBufferOffsetAlignment: 256,
      maxTextureDimension2D: 8192,
    },
    createBuffer: vi.fn((desc: { label?: string; size: number }) => ({
      label: desc.label ?? "",
      size: desc.size,
      destroy: vi.fn(),
    })),
    createSampler: vi.fn((desc?: { label?: string }) => ({ label: desc?.label ?? "" })),
    createShaderModule: vi.fn((desc: { label?: string; code: string }) => ({
      label: desc.label ?? "",
      code: desc.code,
      getCompilationInfo: vi.fn(() => Promise.resolve({ messages: [] })),
    })),
    createBindGroupLayout: vi.fn((desc?: { label?: string }) => ({ label: desc?.label ?? "" })),
    createPipelineLayout: vi.fn((desc?: { label?: string }) => ({ label: desc?.label ?? "" })),
    createBindGroup: vi.fn((desc: { label?: string; entries: unknown[] }) => ({ label: desc.label ?? "", entries: desc.entries })),
    createRenderPipeline: vi.fn((desc: { label?: string }) => ({ label: desc.label ?? "", getBindGroupLayout: vi.fn(() => ({})) })),
    createRenderPipelineAsync: vi.fn((desc: { label?: string }) => {
      const pipe = { label: desc.label ?? "", getBindGroupLayout: vi.fn(() => ({})) };
      if (!options.deferAsyncPipelines)
        return Promise.resolve(pipe);
      return new Promise((resolve, reject) => {
        pendingPipelines.push({
          label: desc.label ?? "",
          resolve: () => resolve(pipe),
          reject,
        });
      });
    }),
    createComputePipeline: vi.fn((desc: { label?: string }) => ({ label: desc.label ?? "", getBindGroupLayout: vi.fn(() => ({})) })),
    createComputePipelineAsync: vi.fn((desc: { label?: string }) => Promise.resolve({ label: desc.label ?? "", getBindGroupLayout: vi.fn(() => ({})) })),
    createTexture: vi.fn((desc: { label?: string; size: number[]; format?: string; mipLevelCount?: number }) => {
      const label = desc.label ?? "";
      return {
        label,
        width: desc.size[0] ?? 1,
        height: desc.size[1] ?? 1,
        depthOrArrayLayers: desc.size[2] ?? 1,
        format: desc.format ?? "rgba8unorm",
        mipLevelCount: desc.mipLevelCount ?? 1,
        createView: vi.fn(() => ({ label: `${label}-view` })),
        destroy: vi.fn(() => {
          destroyedTextures.push({ label });
        }),
      };
    }),
    createCommandEncoder: vi.fn(() => ({
      beginRenderPass: vi.fn(() => ({
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        setVertexBuffer: vi.fn(),
        setIndexBuffer: vi.fn(),
        draw: vi.fn(),
        drawIndexed: vi.fn(),
        end: vi.fn(),
      })),
      beginComputePass: vi.fn(() => ({
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        dispatchWorkgroups: vi.fn(),
        end: vi.fn(),
      })),
      finish: vi.fn(() => ({})),
    })),
    queue: {
      writeBuffer: vi.fn(),
      writeTexture: vi.fn(),
      copyExternalImageToTexture: vi.fn(),
      submit: vi.fn(),
      onSubmittedWorkDone: vi.fn(() => Promise.resolve()),
    },
  } as unknown as GPUDevice;

  const canvas = {
    width: 1280,
    height: 720,
    clientWidth: 1280,
    clientHeight: 720,
    isConnected: true,
    getContext: vi.fn(),
  } as unknown as HTMLCanvasElement;

  const gpu: GpuContext = {
    adapter: {} as GPUAdapter,
    device,
    canvas,
    context: {
      configure: vi.fn(),
      getCurrentTexture: vi.fn(() => ({
        width: 1280,
        height: 720,
        createView: vi.fn(() => ({})),
      })),
    } as unknown as GPUCanvasContext,
    canvasFormat: "bgra8unorm",
    alphaMode: "opaque",
    canvasUsage: GPUTextureUsage.RENDER_ATTACHMENT,
    hasShaderF16: false,
    hasSubgroups: false,
    hasIndirectFirstInstance: false,
    lost: false,
  };

  return { device, gpu, pendingPipelines, destroyedTextures };
}

async function createTestRenderer(options: { msaaSamples?: 1 | 4; deferAsyncPipelines?: boolean; secondary?: boolean } = {}) {
  const env = createMockRendererEnv(options);
  const g = globalThis as unknown as Record<string, unknown>;
  const prevBitmap = g.createImageBitmap;
  g.createImageBitmap = vi.fn(async () => ({ width: 256, height: 256, close: vi.fn() }));
  let lighting: SceneLighting;
  try {
    lighting = await SceneLighting.create(env.device);
  } finally {
    g.createImageBitmap = prevBitmap;
  }
  const Ctor = Renderer as unknown as new (
    gpu: GpuContext,
    lighting: SceneLighting,
    msaaSamples: number,
    sharedTextures?: unknown,
    sharedUploadQueue?: unknown,
  ) => Renderer;
  const renderer = new Ctor(
    env.gpu,
    lighting,
    options.msaaSamples ?? 1,
    options.secondary ? { beginFrame: vi.fn(), get: vi.fn(() => ({ view: {}, ready: true, token: null })), touch: vi.fn(), version: 1, invalidationVersion: 1, stats: { textures: 0, bytes: 0, pending: 0, evicted: 0 }, warmPipelines: vi.fn(() => Promise.resolve()) } : null,
  );
  return { renderer, ...env };
}

function makeFakeModel(meshId: number, submeshNames: string[], materialsByName: Record<string, Material>): { model: Model; mesh: GpuMesh } {
  const mesh: GpuMesh = {
    id: meshId,
    vertexBuffer: {} as GPUBuffer,
    indexBuffer: {} as GPUBuffer,
    indexFormat: "uint16",
    submeshes: submeshNames.map((material, idx) => ({ firstIndex: idx * 3, indexCount: 3, material })),
    bounds: new BBox(new Vector3(-1, -1, -1), new Vector3(1, 1, 1)),
    radius: 2,
  };
  const model = new Model(`procedural/test-mesh-${meshId}`);
  model.state = "loaded";
  model.isProcedural = true;
  model.proceduralMaterials = new Map(Object.entries(materialsByName));
  model.json = {
    version: 1,
    mesh: "",
    materials: Object.fromEntries(submeshNames.map((n) => [n, materialsByName[n]?.path ?? ""])),
    bounds: { mins: [-1, -1, -1], maxs: [1, 1, 1] },
    slots: submeshNames.map((n) => materialsByName[n]?.path ?? ""),
  };
  model.renderData = { status: "ready", mesh, version: model.version };
  return { model, mesh };
}

function makeSpatialRecord(meshId: number) {
  return {
    id: 0,
    handle: 0,
    minX: -1, minY: -1, minZ: -1, maxX: 1, maxY: 1, maxZ: 1,
    wx: 0, wy: 0, wz: 0, radius: 2,
    px: 0, py: 0, pz: 0, rx: 0, ry: 0, rz: 0, rw: 1, sx: 1, sy: 1, sz: 1,
    tintR: 1, tintG: 1, tintB: 1, tintA: 1,
    selected: 0, pickId: 1, meshId,
    transformVersion: 1, keptLod: 0,
    submeshSlotKeys: [] as object[],
    modelMat: new Float32Array(16),
    matAnchorX: 0, matAnchorY: 0, matAnchorZ: 0,
    kept: null as unknown,
    keptMaterialInvVersion: -1,
    seenFrame: 1, visibleFrame: 1, shadowFrame: 0, stillFrames: 0, isStatic: false,
  };
}

describe("SSR GGX downsample WGSL workgroup synchronization", () => {
  it("uses atomic<u32> TileActiveAtomic and single-thread copy to TileActive in both subgroup and non-subgroup paths", () => {
    for (const subgroups of [false, true]) {
      const code = ggxDownsampleWgsl(subgroups);
      expect(code).toContain("var<workgroup> TileActiveAtomic: atomic<u32>;");
      expect(code).toContain("var<workgroup> TileActive: u32;");
      expect(code).toContain("atomicStore(&TileActiveAtomic, 0u);");
      expect(code).toContain("atomicOr(&TileActiveAtomic, 1u);");
      expect(code).toContain("TileActive = atomicLoad(&TileActiveAtomic);");
      expect(code).toContain("workgroupUniformLoad(&TileActive)");
      // Must never perform concurrent non-atomic writes to TileActive.
      expect(code).not.toContain("TileActive = 1u;");
      expect(code).not.toContain("TileActive = 0u;");
    }
  });
});

describe("Renderer audit regressions", () => {
  it("invalidates rec.kept on ModelRenderer.materialOverride, SceneObject.materialOverride, renderer.materials, and Renderer.invalidate(material)", async () => {
    const { renderer } = await createTestRenderer();
    const internal = renderer as unknown as {
      frameNumber: number;
      drawCount: number;
      drawItems: Array<{ materialResource: Material; material: object; submesh: number; bin: { submesh: number }; sortKey: number }>;
      emitModelRenderer: (mr: ModelRenderer, rec: ReturnType<typeof makeSpatialRecord>, visible: boolean, caster: boolean) => void;
    };

    const scene = new Scene();
    const go = new GameObject(true, "Ship", scene);
    const mr = go.addComponent(ModelRenderer);

    const matA = Material.create("audit-mat-a", "shaders/complex.shader");
    const matB = Material.create("audit-mat-b", "shaders/complex.shader");
    const matC = Material.create("audit-mat-c", "shaders/complex.shader");
    const { model, mesh } = makeFakeModel(101, ["hull"], { hull: matA });
    mr.model = model;
    const rec = makeSpatialRecord(mesh.id);

    // Frame 1: base material matA caches rec.kept.
    internal.frameNumber = 1;
    internal.drawCount = 0;
    internal.emitModelRenderer(mr, rec, true, true);
    expect(internal.drawCount).toBe(1);
    expect(internal.drawItems[0].materialResource).toBe(matA);
    const firstMd = internal.drawItems[0].material;
    expect(rec.kept).not.toBeNull();

    // Frame 2: changing ModelRenderer.materialOverride invalidates rec.kept and renders matB.
    mr.materialOverride = matB;
    internal.frameNumber = 2;
    internal.drawCount = 0;
    internal.emitModelRenderer(mr, rec, true, true);
    expect(internal.drawItems[0].materialResource).toBe(matB);

    // Frame 3: clearing ModelRenderer.materialOverride and setting SceneObject.materialOverride renders matC.
    mr.materialOverride = null;
    mr.sceneObject.setMaterialOverride(matC);
    internal.frameNumber = 3;
    internal.drawCount = 0;
    internal.emitModelRenderer(mr, rec, true, true);
    expect(internal.drawItems[0].materialResource).toBe(matC);

    // Frame 4: back to matA, then Renderer.invalidate(matA) must rebuild non-baked MaterialRenderData.
    mr.sceneObject.setMaterialOverride(null);
    internal.frameNumber = 4;
    internal.drawCount = 0;
    internal.emitModelRenderer(mr, rec, true, true);
    expect(internal.drawItems[0].materialResource).toBe(matA);
    expect(internal.drawItems[0].material).toBe(firstMd);

    renderer.invalidate(matA);
    internal.frameNumber = 5;
    internal.drawCount = 0;
    internal.emitModelRenderer(mr, rec, true, true);
    expect(internal.drawItems[0].materialResource).toBe(matA);
    expect(internal.drawItems[0].material).not.toBe(firstMd);

    // Frame 6: per-slot renderer.materials bypasses rec.kept so slot edits take effect immediately.
    mr.materials = { indexed: { 0: { Path: matB.path } } };
    const slotSpy = vi.spyOn(mr, "slotMaterialOverride").mockReturnValue(matB);
    internal.frameNumber = 6;
    internal.drawCount = 0;
    internal.emitModelRenderer(mr, rec, true, true);
    expect(internal.drawItems[0].materialResource).toBe(matB);
    expect(rec.kept).toBeNull();
    slotSpy.mockRestore();
  });

  it("preserves true mesh submesh index when an earlier submesh material is not yet loaded", async () => {
    const { renderer } = await createTestRenderer();
    const internal = renderer as unknown as {
      frameNumber: number;
      drawCount: number;
      drawItems: Array<{ materialResource: Material; submesh: number; bin: { submesh: number }; sortKey: number }>;
      emitModelRenderer: (mr: ModelRenderer, rec: ReturnType<typeof makeSpatialRecord>, visible: boolean, caster: boolean) => void;
    };

    const scene = new Scene();
    const go = new GameObject(true, "MultiSubmesh", scene);
    const mr = go.addComponent(ModelRenderer);

    const unloaded = new Material("procedural/unloaded-sub0");
    unloaded.state = "loading";
    const loadedSub1 = Material.create("loaded-sub1", "shaders/complex.shader");
    const { model, mesh } = makeFakeModel(202, ["sub0", "sub1"], { sub0: unloaded, sub1: loadedSub1 });
    mr.model = model;
    const rec = makeSpatialRecord(mesh.id);

    internal.frameNumber = 1;
    internal.drawCount = 0;
    internal.emitModelRenderer(mr, rec, true, true);

    expect(internal.drawCount).toBe(1);
    const item = internal.drawItems[0];
    expect(item.materialResource).toBe(loadedSub1);
    expect(item.submesh).toBe(1);
    expect(item.bin.submesh).toBe(1);
    expect(item.sortKey & 0xf).toBe(1);
    expect(rec.kept).toBeNull();
  });

  it("prewarms triggerCombos, falls back to basePipelines while compiling, and matches WGSL AttrOrSlider", async () => {
    const triggerShader: ShaderDefinition = {
      name: "shaders/test_dynamic_clip_audit.shader",
      params: [{ name: "Damage", default: 0 }],
      textures: [],
      attributes: [{ name: "Damage", size: 1, default: 0 }],
      combos: [
        {
          feature: "F_DYNAMIC_CLIP",
          triggerAttributes: [{ name: "Damage", gt: 0.279 }],
          apply: { depthFragment: true },
        },
      ],
      source: /* wgsl */ `
        @fragment fn fsDepth(in: VertexOut) { discard; }
        @fragment fn fs(in: VertexOut) -> @location(0) vec4f { return vec4f(1.0); }
      `,
    };
    ShaderRegistry.register(triggerShader);

    // 1. runWarm() prewarms the F_DYNAMIC_CLIP variant alongside the base shader.
    const warmEnv = await createTestRenderer();
    const matWarm = Material.create("warm-trigger-mat", triggerShader.name);
    await warmEnv.renderer.warmPipelines([matWarm]);
    const warmPipes = (warmEnv.renderer as unknown as { shaderPipelines: Map<string, unknown> }).shaderPipelines;
    expect(warmPipes.has(triggerShader.name)).toBe(true);
    expect(warmPipes.has(`${triggerShader.name}#S_DYNAMIC_CLIP`)).toBe(true);

    // 2. Cold async compile: resolveTriggerPipelines falls back to basePipelines until triggered variant finishes compiling,
    //    and falls back to material.params slider when attribute === 0 (matching WGSL AttrOrSlider).
    const { renderer, pendingPipelines } = await createTestRenderer({ deferAsyncPipelines: true });
    const internal = renderer as unknown as {
      lastTriggerPending: boolean;
      pipelinesFor: (name: string) => { info: { comboMask: number }; color: object | null };
      resolveTriggerPipelines: (base: unknown, attrs: RenderAttributes, mat: Material) => { info: { comboMask: number } };
    };
    renderer.settings.screenSpaceReflectionQuality = -1; // Off -> requires color pipeline only

    const base = internal.pipelinesFor(triggerShader.name);
    // Complete base color compile so base is ready.
    while (pendingPipelines.length > 0)
      pendingPipelines.shift()!.resolve();
    await Promise.resolve();
    expect(base.color).not.toBeNull();

    const mat = Material.create("slider-trigger-mat", triggerShader.name);
    mat.set("Damage", 0.5); // Material slider > 0.279
    const attrs = new RenderAttributes();
    attrs.set("Damage", 0); // Explicit 0 attribute must fall back to material slider (0.5 > 0.279)!

    // First call triggers async compile and returns basePipelines (no pop-out) with lastTriggerPending = true.
    const duringCompile = internal.resolveTriggerPipelines(base, attrs, mat);
    expect(duringCompile).toBe(base);
    expect(internal.lastTriggerPending).toBe(true);
    expect(pendingPipelines.length).toBeGreaterThan(0);

    // Finish async compile of triggered variant -> switches cleanly to F_DYNAMIC_CLIP variant.
    while (pendingPipelines.length > 0)
      pendingPipelines.shift()!.resolve();
    await Promise.resolve();

    const afterCompile = internal.resolveTriggerPipelines(base, attrs, mat);
    expect(afterCompile).not.toBe(base);
    expect(afterCompile.info.comboMask).toBe(1);
    expect(internal.lastTriggerPending).toBe(false);

    // Pristine runtime sentinel (0.001 > 0) overrides slider (0.5) and stays on intact basePipelines!
    attrs.set("Damage", 0.001);
    const pristine = internal.resolveTriggerPipelines(base, attrs, mat);
    expect(pristine).toBe(base);
    expect(internal.lastTriggerPending).toBe(false);
  });

  it("ignores repeated setMsaaSamples calls targeting an already in-flight transition", async () => {
    const { renderer, pendingPipelines } = await createTestRenderer({ msaaSamples: 1, deferAsyncPipelines: true });
    const internal = renderer as unknown as {
      msaaTransitionGen: number;
      pendingMsaaSamples: number | null;
      shaderPipelines: Map<string, unknown>;
      pipelinesFor: (name: string) => unknown;
    };
    // Seed one shader pipeline so setMsaaSamples creates async tasks.
    internal.pipelinesFor("shaders/complex.shader");
    while (pendingPipelines.length > 0)
      pendingPipelines.shift()!.resolve();
    await Promise.resolve();

    renderer.setMsaaSamples(4);
    const gen1 = internal.msaaTransitionGen;
    const tasksAfterFirst = pendingPipelines.length;
    expect(internal.pendingMsaaSamples).toBe(4);
    expect(tasksAfterFirst).toBeGreaterThan(0);

    // Repeated call for 4x while still compiling must be a no-op (no gen bump, no restarted compiles).
    renderer.setMsaaSamples(4);
    expect(internal.msaaTransitionGen).toBe(gen1);
    expect(pendingPipelines.length).toBe(tasksAfterFirst);

    // Resolve all tasks -> MSAA commits to 4x and clears pendingMsaaSamples.
    while (pendingPipelines.length > 0)
      pendingPipelines.shift()!.resolve();
    await new Promise((r) => setTimeout(r, 0));

    expect(renderer.msaaSamples).toBe(4);
    expect(internal.pendingMsaaSamples).toBeNull();
  });

  it("releases baked cubemaps immediately on releaseMaterialBake / releaseTransientCaches and enforces LRU cap with 3-frame guard", async () => {
    const { renderer, destroyedTextures } = await createTestRenderer({ secondary: true });
    const internal = renderer as unknown as {
      frameNumber: number;
      frameTimeMs: number;
      meshBakes: Map<Material, {
        material: Material;
        destroyed: boolean;
        dirty: boolean;
        byteSize: number;
        lastUsedFrame: number;
        lastUsedAt: number;
        cube0: { destroy: () => void };
        cube1: { destroy: () => void } | null;
      }>;
      evictIdleMeshBakes: () => void;
    };

    const makeBake = (name: string, bytes: number, lastUsedFrame: number, lastUsedAt: number) => {
      const mat = Material.create(name, "shaders/complex.shader");
      const entry = {
        material: mat,
        destroyed: false,
        dirty: false,
        byteSize: bytes,
        lastUsedFrame,
        lastUsedAt,
        cube0: { destroy: vi.fn(() => destroyedTextures.push({ label: `${name}-c0` })) },
        cube1: { destroy: vi.fn(() => destroyedTextures.push({ label: `${name}-c1` })) },
      };
      internal.meshBakes.set(mat, entry);
      return { mat, entry };
    };

    // 1. Global symbol / static releaseMaterialBake frees a destroyed planet's bake immediately.
    const p1 = makeBake("planet-destroy", 100 * 1024 * 1024, 10, 1000);
    const hook = (globalThis as Record<symbol, (m: Material) => void>)[Symbol.for("vast.renderer.releaseMaterialBake")];
    expect(typeof hook).toBe("function");
    hook(p1.mat);
    expect(p1.entry.destroyed).toBe(true);
    expect(internal.meshBakes.has(p1.mat)).toBe(false);

    // 2. LRU cap evicts idle bakes (>3 frames old) when total > 350 MB, while protecting bakes used in last 3 frames.
    internal.frameNumber = 20;
    internal.frameTimeMs = 5000;
    const oldA = makeBake("old-a", 150 * 1024 * 1024, 10, 1000); // 10 frames idle -> eligible
    const oldB = makeBake("old-b", 150 * 1024 * 1024, 15, 2000); // 5 frames idle -> eligible
    const hotC = makeBake("hot-c", 150 * 1024 * 1024, 18, 4500); // 2 frames idle -> PROTECTED (in-flight guard!)
    const hotD = makeBake("hot-d", 150 * 1024 * 1024, 20, 5000); // current frame -> PROTECTED

    internal.evictIdleMeshBakes();
    expect(oldA.entry.destroyed).toBe(true);
    expect(oldB.entry.destroyed).toBe(true);
    expect(hotC.entry.destroyed).toBe(false);
    expect(hotD.entry.destroyed).toBe(false);
    expect(internal.meshBakes.size).toBe(2);

    // 3. releaseTransientCaches() destroys all remaining bakes when a pooled secondary renderer closes.
    renderer.releaseTransientCaches();
    expect(hotC.entry.destroyed).toBe(true);
    expect(hotD.entry.destroyed).toBe(true);
    expect(internal.meshBakes.size).toBe(0);
  });

  it("guards pipelinesForInfo async hotload commit against stale out-of-order shader versions", async () => {
    const shaderName = "shaders/test_hotload_race.shader";
    const defV1: ShaderDefinition = {
      name: shaderName,
      params: [],
      textures: [],
      attributes: [],
      source: "@fragment fn fs(in: VertexOut) -> @location(0) vec4f { return vec4f(1.0, 0.0, 0.0, 1.0); }",
    };
    const defV2: ShaderDefinition = { ...defV1, source: "@fragment fn fs(in: VertexOut) -> @location(0) vec4f { return vec4f(0.0, 1.0, 0.0, 1.0); }" };
    const defV3: ShaderDefinition = { ...defV1, source: "@fragment fn fs(in: VertexOut) -> @location(0) vec4f { return vec4f(0.0, 0.0, 1.0, 1.0); }" };

    const infoV1 = ShaderRegistry.register(defV1);
    const { renderer, pendingPipelines } = await createTestRenderer({ deferAsyncPipelines: true });
    const internal = renderer as unknown as {
      pipelinesForInfo: (info: unknown) => { info: unknown };
      shaderPipelines: Map<string, { info: unknown }>;
    };

    // Initial install of v1.
    internal.pipelinesForInfo(infoV1);
    while (pendingPipelines.length > 0)
      pendingPipelines.shift()!.resolve();
    await Promise.resolve();
    expect(internal.shaderPipelines.get(shaderName)?.info).toBe(infoV1);

    // Rapid double hotload: v2 starts compiling, then v3 replaces it and finishes first!
    const infoV2 = ShaderRegistry.register(defV2);
    internal.pipelinesForInfo(infoV2);
    const v2Task = pendingPipelines.shift()!;

    const infoV3 = ShaderRegistry.register(defV3);
    internal.pipelinesForInfo(infoV3);
    const v3Task = pendingPipelines.shift()!;

    // v3 completes first -> installs v3.
    v3Task.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(internal.shaderPipelines.get(shaderName)?.info).toBe(infoV3);

    // Stale v2 completes second -> must NOT overwrite v3!
    v2Task.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(internal.shaderPipelines.get(shaderName)?.info).toBe(infoV3);
  });
});
