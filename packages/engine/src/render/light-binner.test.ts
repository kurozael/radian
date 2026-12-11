import { describe, expect, it, vi } from "vitest";
import { Scene } from "../core/scene.ts";
import { DirectionalLight, PointLight } from "../components/rendering.ts";
import { Rotation } from "../math/rotation.ts";
import { Vector3 } from "../math/vector3.ts";
import { BINNED_LIGHT_FLOATS, packBinnedLight } from "./light-packing.ts";
import { LOCAL_SHADOW_DEFAULT_VRAM_BUDGET_BYTES, LOCAL_SHADOW_DEPTH_FORMAT, LOCAL_SHADOW_SHRINK_FRAMES } from "./local-shadows.ts";
import { SceneLighting } from "./lighting.ts";
import type { TextureCache } from "./textures.ts";
import {
  CLUSTER_COUNT,
  CLUSTER_COUNT_X,
  CLUSTER_COUNT_Y,
  CLUSTER_COUNT_Z,
  CLUSTER_CULL_WGSL,
  clusterCapacity,
  clusterDepthSlice,
  clusterIndex,
  clusterSliceDepthBounds,
  computeClusterZParams,
  computeLightScreenSize,
  cpuTestLightCluster,
  LightClusterBinner,
  MAX_LIGHTS_PER_CLUSTER,
  shouldResizeClusterIndices,
  sortLightsByImportance,
  type ClusterCullView,
} from "./light-binner.ts";

function forwardCullView(): ClusterCullView {
  const tanHalfY = Math.tan((60 * Math.PI) / 360);
  const aspect = 16 / 9;
  return {
    right: { x: 0, y: -1, z: 0 },
    up: { x: 0, y: 0, z: 1 },
    forward: { x: 1, y: 0, z: 0 },
    tanHalfX: tanHalfY * aspect,
    tanHalfY,
    zNear: 10,
    zFar: 10000,
    viewportWidth: 1920,
    viewportHeight: 1080,
  };
}

/** Minimal mock GPUDevice and GPUCommandEncoder to verify GPU buffer lifecycle & fast paths. */
function createMockGpu() {
  const g = globalThis as unknown as Record<string, unknown>;
  g.GPUBufferUsage ??= { UNIFORM: 0x40, STORAGE: 0x80, COPY_DST: 0x08 };
  g.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
  g.GPUTextureUsage ??= { COPY_SRC: 0x01, COPY_DST: 0x02, TEXTURE_BINDING: 0x04, STORAGE_BINDING: 0x08, RENDER_ATTACHMENT: 0x10 };

  let nextId = 1;
  const createdBuffers: Array<{ id: number; label: string; size: number; destroyed: boolean }> = [];
  const createdTextures: Array<{ id: number; label: string; format: string; size: number[]; destroyed: boolean }> = [];
  const bindGroupLayouts: Array<{ label: string; entryBindings: number[] }> = [];
  const clearedBuffers: number[] = [];
  const dispatched: Array<[number, number, number]> = [];
  const writes: Array<{ bufferId: number; byteLength: number }> = [];

  const device = {
    createBuffer: vi.fn((desc: { label?: string; size: number; usage: number }) => {
      const rec = { id: nextId++, label: desc.label ?? "", size: desc.size, destroyed: false };
      createdBuffers.push(rec);
      return {
        id: rec.id,
        size: desc.size,
        destroy: vi.fn(() => {
          rec.destroyed = true;
        }),
      };
    }),
    createTexture: vi.fn((desc: { label?: string; size: number[]; format: string }) => {
      const rec = { id: nextId++, label: desc.label ?? "", format: desc.format, size: [...desc.size], destroyed: false };
      createdTextures.push(rec);
      return {
        id: rec.id,
        width: desc.size[0],
        height: desc.size[1] ?? 1,
        format: desc.format,
        createView: vi.fn(() => ({ textureId: rec.id })),
        destroy: vi.fn(() => {
          rec.destroyed = true;
        }),
      };
    }),
    createSampler: vi.fn(() => ({})),
    createBindGroupLayout: vi.fn((desc: { label?: string; entries: Array<{ binding: number }> }) => {
      bindGroupLayouts.push({ label: desc.label ?? "", entryBindings: desc.entries.map((e) => e.binding) });
      return {};
    }),
    createPipelineLayout: vi.fn(() => ({})),
    createShaderModule: vi.fn(() => ({})),
    createComputePipeline: vi.fn(() => ({})),
    createComputePipelineAsync: vi.fn(async () => ({})),
    createRenderPipeline: vi.fn(() => ({})),
    createBindGroup: vi.fn(() => ({})),
    queue: {
      writeBuffer: vi.fn((buf: { id: number }, _offset: number, data: ArrayBufferLike | ArrayBufferView, _dataOffset?: number, size?: number) => {
        const len = size ?? (data instanceof ArrayBuffer ? data.byteLength : data.byteLength);
        writes.push({ bufferId: buf.id, byteLength: len });
      }),
      writeTexture: vi.fn(),
      copyExternalImageToTexture: vi.fn(),
      submit: vi.fn(),
    },
  };

  const encoder = {
    clearBuffer: vi.fn((buf: { id: number }) => {
      clearedBuffers.push(buf.id);
    }),
    beginComputePass: vi.fn(() => ({
      setPipeline: vi.fn(),
      setBindGroup: vi.fn(),
      dispatchWorkgroups: vi.fn((x: number, y: number, z: number) => {
        dispatched.push([x, y, z]);
      }),
      end: vi.fn(),
    })),
  };

  return {
    device: device as unknown as GPUDevice,
    encoder: encoder as unknown as GPUCommandEncoder,
    createdBuffers,
    createdTextures,
    bindGroupLayouts,
    clearedBuffers,
    dispatched,
    writes,
  };
}

describe("clustered light grid math (LightBinnerFeature)", () => {
  it("maps linear depth monotonically across log-Z slices and matches slice bounds", () => {
    const z = computeClusterZParams(10, 10000, CLUSTER_COUNT_Z);
    expect(clusterDepthSlice(10, z.logScale, z.logBias, CLUSTER_COUNT_Z)).toBe(0);
    expect(clusterDepthSlice(1, z.logScale, z.logBias, CLUSTER_COUNT_Z)).toBe(0);
    expect(clusterDepthSlice(10000, z.logScale, z.logBias, CLUSTER_COUNT_Z)).toBe(CLUSTER_COUNT_Z - 1);

    for (let s = 0; s < CLUSTER_COUNT_Z; s++) {
      const [z0, z1] = clusterSliceDepthBounds(s, z.near, z.far, CLUSTER_COUNT_Z);
      expect(z1).toBeGreaterThan(z0);
      const mid = Math.sqrt(z0 * z1);
      expect(clusterDepthSlice(mid, z.logScale, z.logBias, CLUSTER_COUNT_Z)).toBe(s);
    }
  });

  it("computes power-of-2 cluster capacities and 4x shrink hysteresis", () => {
    expect(clusterCapacity(0)).toBe(0);
    expect(clusterCapacity(1)).toBe(1);
    expect(clusterCapacity(3)).toBe(4);
    expect(clusterCapacity(17)).toBe(32);
    expect(clusterCapacity(500)).toBe(MAX_LIGHTS_PER_CLUSTER);

    // Grows immediately when current < needed.
    expect(shouldResizeClusterIndices(1, 3456)).toBe(true);
    // Holds steady when needed is between 1/4 and 1x capacity.
    expect(shouldResizeClusterIndices(3456 * 8, 3456 * 4)).toBe(false);
    expect(shouldResizeClusterIndices(3456 * 8, 3456 * 3)).toBe(false);
    // Shrinks once capacity is >= 4x needed.
    expect(shouldResizeClusterIndices(3456 * 8, 3456 * 2)).toBe(true);
    expect(shouldResizeClusterIndices(3456 * 8, 1)).toBe(true);
  });

  it("sorts lights by screen importance descending, then distance ascending", () => {
    const tanHalfFov = Math.tan((60 * Math.PI) / 360);
    const entries = [
      { size: computeLightScreenSize(500, 50, tanHalfFov), distance: 500, light: "farSmall" },
      { size: computeLightScreenSize(50, 200, tanHalfFov), distance: 50, light: "insideClose" },
      { size: computeLightScreenSize(100, 200, tanHalfFov), distance: 100, light: "insideFurther" },
      { size: computeLightScreenSize(200, 50, tanHalfFov), distance: 200, light: "midSmall" },
    ];
    sortLightsByImportance(entries);
    expect(entries.map((e) => e.light)).toEqual(["insideClose", "insideFurther", "midSmall", "farSmall"]);
  });

  it("assigns point and spot lights to the exact matching clusters with top-down Y polarity", () => {
    const view = forwardCullView();
    const z = computeClusterZParams(view.zNear, view.zFar, CLUSTER_COUNT_Z);
    const depth = 200;
    const slice = clusterDepthSlice(depth, z.logScale, z.logBias, CLUSTER_COUNT_Z);

    // Light dead center at depth 200, small radius 5: hits center tiles only, not corners or far slices.
    expect(cpuTestLightCluster(8, 4, slice, CLUSTER_COUNT_X, CLUSTER_COUNT_Y, CLUSTER_COUNT_Z, view, depth, 0, 0, 5)).toBe(true);
    expect(cpuTestLightCluster(0, 0, slice, CLUSTER_COUNT_X, CLUSTER_COUNT_Y, CLUSTER_COUNT_Z, view, depth, 0, 0, 5)).toBe(false);
    expect(cpuTestLightCluster(8, 4, 0, CLUSTER_COUNT_X, CLUSTER_COUNT_Y, CLUSTER_COUNT_Z, view, depth, 0, 0, 5)).toBe(false);

    // Light above camera (+Z -> NDC +Y -> cy = 0 top row!).
    const topZ = depth * view.tanHalfY * 0.9;
    expect(cpuTestLightCluster(8, 0, slice, CLUSTER_COUNT_X, CLUSTER_COUNT_Y, CLUSTER_COUNT_Z, view, depth, 0, topZ, 5)).toBe(true);
    expect(cpuTestLightCluster(8, CLUSTER_COUNT_Y - 1, slice, CLUSTER_COUNT_X, CLUSTER_COUNT_Y, CLUSTER_COUNT_Z, view, depth, 0, topZ, 5)).toBe(false);

    // Narrow spot light at depth 200 pointing +X (away from camera) should NOT hit clusters behind it at depth 120.
    const behindSlice = clusterDepthSlice(120, z.logScale, z.logBias, CLUSTER_COUNT_Z);
    const cos15 = Math.cos((15 * Math.PI) / 180);
    expect(cpuTestLightCluster(8, 4, behindSlice, CLUSTER_COUNT_X, CLUSTER_COUNT_Y, CLUSTER_COUNT_Z, view, 200, 0, 0, 150, 1, 0, 0, cos15)).toBe(false);
    // And SHOULD hit clusters ahead of it at depth 280.
    const aheadSlice = clusterDepthSlice(280, z.logScale, z.logBias, CLUSTER_COUNT_Z);
    expect(cpuTestLightCluster(8, 4, aheadSlice, CLUSTER_COUNT_X, CLUSTER_COUNT_Y, CLUSTER_COUNT_Z, view, 200, 0, 0, 150, 1, 0, 0, cos15)).toBe(true);
  });

  it("computes linear cluster indices consistently with CLUSTER_CULL_WGSL", () => {
    expect(clusterIndex(0, 0, 0)).toBe(0);
    expect(clusterIndex(CLUSTER_COUNT_X - 1, CLUSTER_COUNT_Y - 1, CLUSTER_COUNT_Z - 1)).toBe(CLUSTER_COUNT - 1);
    expect(CLUSTER_CULL_WGSL).toContain("let clusterIdx = (cz * dims.y + cy) * dims.x + cx;");
    expect(CLUSTER_CULL_WGSL).toContain("@workgroup_size(4, 4, 4)");
  });
});

describe("LightClusterBinner GPU fast path and hysteresis resizing", () => {
  it("uses encoder.clearBuffer() empty-view fast path when zero lights are active", () => {
    const { device, encoder, clearedBuffers, dispatched } = createMockGpu();
    const binner = new LightClusterBinner(device);
    const view = forwardCullView();

    binner.uploadLights(new Float32Array(0), 0);
    binner.cull(encoder, view);

    expect(clearedBuffers.length).toBe(1);
    expect(dispatched.length).toBe(0);
    expect(binner.stats.usedClearFastPath).toBe(true);
    expect(binner.stats.indexBufferElements).toBe(1);
  });

  it("dispatches compute culling and applies power-of-2 hysteresis to clusterIndicesBuffer", () => {
    const { device, encoder, dispatched, clearedBuffers } = createMockGpu();
    const binner = new LightClusterBinner(device);
    const view = forwardCullView();
    const packed = new Float32Array(20 * BINNED_LIGHT_FLOATS);
    for (let i = 0; i < 20; i++)
      packBinnedLight(packed, i * BINNED_LIGHT_FLOATS, { x: 100 + i * 10, y: 0, z: 0 }, null, 200, 1, 0, 0);

    // 20 lights -> capacity 32 -> grows index buffer to 3456 * 32.
    const v1 = binner.bufferVersion;
    expect(binner.uploadLights(packed, 20)).toBe(true);
    expect(binner.bufferVersion).toBe(v1 + 1);
    expect(binner.stats.lightCapacity).toBe(32);
    expect(binner.stats.indexBufferElements).toBe(CLUSTER_COUNT * 32);

    binner.cull(encoder, view);
    expect(clearedBuffers.length).toBe(0);
    expect(dispatched).toEqual([[Math.ceil(16 / 4), Math.ceil(9 / 4), Math.ceil(24 / 4)]]);
    expect(binner.stats.usedClearFastPath).toBe(false);

    // Drop to 12 lights -> capacity 16 (> 32/4 = 8) -> NO reallocation (hysteresis holds!).
    expect(binner.uploadLights(packed, 12)).toBe(false);
    expect(binner.bufferVersion).toBe(v1 + 1);

    // Drop to 6 lights -> capacity 8 (<= 32/4 = 8) -> shrinks cleanly!
    expect(binner.uploadLights(packed, 6)).toBe(true);
    expect(binner.bufferVersion).toBe(v1 + 2);
    expect(binner.stats.indexBufferElements).toBe(CLUSTER_COUNT * 8);

    binner.dispose();
  });
});

describe("SceneLighting depth16unorm, empty-cascade skip, ShadowCache, and cluster integration", () => {
  async function createTestLighting() {
    const mock = createMockGpu();
    const g = globalThis as unknown as Record<string, unknown>;
    const prevBitmap = g.createImageBitmap;
    g.createImageBitmap = vi.fn(async () => ({ width: 256, height: 256, close: vi.fn() }));
    try {
      const lighting = await SceneLighting.create(mock.device);
      return { lighting, ...mock };
    } finally {
      g.createImageBitmap = prevBitmap;
    }
  }

  it("allocates depth16unorm local shadows under VRAM budget, shrinks after hysteresis, and binds clusters at 12..15", async () => {
    const { lighting, encoder, createdTextures, bindGroupLayouts, dispatched, clearedBuffers } = await createTestLighting();
    const lightingLayout = bindGroupLayouts.find((l) => l.label === "lighting");
    expect(lightingLayout?.entryBindings).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);

    const scene = new Scene();
    const sunObj = scene.createObject(true, "Sun");
    const sun = sunObj.addComponent(DirectionalLight);
    sun.shadows = true;
    sun.shadowCascadeCount = 3;

    // Add 8 close point lights with Ultra 2048 max resolution.
    lighting.shadowSettings.localMaxResolution = 2048;
    lighting.shadowSettings.localMaxVramBytes = LOCAL_SHADOW_DEFAULT_VRAM_BUDGET_BYTES;
    const lights: PointLight[] = [];
    for (let i = 0; i < 8; i++) {
      const obj = scene.createObject(true, `Point${i}`);
      obj.localPosition = new Vector3(50 + i * 20, 0, 0);
      const pl = obj.addComponent(PointLight);
      pl.radius = 500;
      pl.shadows = true;
      lights.push(pl);
    }

    const textures = {} as TextureCache;
    const view = {
      position: new Vector3(0, 0, 0),
      rotation: Rotation.identity,
      verticalFov: 60,
      aspect: 16 / 9,
      zNear: 10,
      zFar: 10000,
      viewportWidth: 1920,
      viewportHeight: 1080,
      frame: 1,
      nowSeconds: 0.016,
    };

    lighting.update(scene, view, textures);
    expect(lighting.cascadeCount).toBe(3);
    expect(lighting.cascadeHasCastersMask).toBe(0b111);
    expect(lighting.localShadowVramBytes).toBeLessThanOrEqual(LOCAL_SHADOW_DEFAULT_VRAM_BUDGET_BYTES);
    expect(lighting.localShadowVramBytes).toBeGreaterThan(0);

    const localTextures = createdTextures.filter((t) => t.label === "spot light shadow maps" || t.label === "point light shadow cubes");
    expect(localTextures.length).toBeGreaterThanOrEqual(2);
    for (const tex of localTextures)
      expect(tex.format).toBe(LOCAL_SHADOW_DEPTH_FORMAT);

    // Compute culling dispatches when lights exist.
    lighting.cullClusters(encoder);
    expect(dispatched.length).toBe(1);
    expect(clearedBuffers.length).toBe(0);

    // Empty-cascade bitmask & KeepUnchangedMaps skip-clear.
    lighting.setCascadeHasCastersMask(0b001);
    expect(lighting.cascadeHasCastersMask).toBe(0b001);
    expect(lighting.shouldRenderCascade(0, true)).toBe(true);
    expect(lighting.shouldRenderCascade(1, false)).toBe(true); // first empty frame clears once
    expect(lighting.shouldRenderCascade(1, false)).toBe(false); // second empty frame skips!
    expect(lighting.shouldRenderCascade(1, true)).toBe(true); // regains casters -> renders again

    // Disable all point lights and run LOCAL_SHADOW_SHRINK_FRAMES frames -> VRAM shrinks back down!
    const peakVram = lighting.localShadowVramBytes;
    for (const pl of lights)
      pl.enabled = false;
    for (let f = 2; f <= 2 + LOCAL_SHADOW_SHRINK_FRAMES; f++) {
      view.frame = f;
      view.nowSeconds = f * 0.016;
      lighting.update(scene, view, textures);
    }
    expect(lighting.localShadowVramBytes).toBeLessThan(peakVram);

    // Zero dynamic lights -> clearBuffer fast path!
    lighting.cullClusters(encoder);
    expect(clearedBuffers.length).toBe(1);

    // prevUploadFloatCount shrinks back to the trimmed header size when lights drop back to 0.
    const internal = lighting as unknown as { prevUploadFloatCount: number; uploadFloatCount: number };
    expect(internal.uploadFloatCount).toBe(148);
    expect(internal.prevUploadFloatCount).toBe(148);

    lighting.dispose();
  });

  it("initializes prevUploadFloatCount to 0 and tracks exact active float range as lights appear and disappear", async () => {
    const { lighting } = await createTestLighting();
    const internal = lighting as unknown as { prevUploadFloatCount: number; uploadFloatCount: number };
    expect(internal.prevUploadFloatCount).toBe(0);

    const scene = new Scene();
    const lightObj = scene.createObject(true, "Point");
    lightObj.localPosition = new Vector3(100, 0, 0);
    const pl = lightObj.addComponent(PointLight);
    pl.radius = 400;
    pl.shadows = false;

    const textures = {} as TextureCache;
    const view = {
      position: new Vector3(0, 0, 0),
      rotation: Rotation.identity,
      verticalFov: 60,
      aspect: 16 / 9,
      zNear: 10,
      zFar: 10000,
      viewportWidth: 1920,
      viewportHeight: 1080,
      frame: 1,
      nowSeconds: 0.016,
    };

    lighting.update(scene, view, textures);
    const withLight = internal.uploadFloatCount;
    expect(withLight).toBeGreaterThan(148);
    expect(internal.prevUploadFloatCount).toBe(withLight);

    pl.enabled = false;
    view.frame = 2;
    view.nowSeconds = 0.032;
    lighting.update(scene, view, textures);
    expect(internal.uploadFloatCount).toBe(148);
    expect(internal.prevUploadFloatCount).toBe(148);

    lighting.dispose();
  });
});
