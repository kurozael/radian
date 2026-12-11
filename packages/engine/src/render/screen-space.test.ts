import { describe, expect, it, vi } from "vitest";
import { buildDispatchList, CONTACT_SHADOWS_HALF_RES_THRESHOLD, SSS_MAX_DISPATCHES, SSS_WAVE_SIZE, useHalfResContactShadows, type SssDispatchList } from "./contact-shadow-dispatch.ts";
import { EffectQuality, SSR_REFLECTION_MIPS, ssrDownsampleRatio, ssrLevel, ssrRatio } from "./render-settings.ts";
import {
  DEFAULT_LIGHTING_OVERRIDES,
  LIGHTING_BINDINGS_WGSL,
  LIGHTING_WGSL,
  lightingOverrideKey,
  lightingOverridesForCode,
} from "./shaders/lighting.ts";
import { StandardShader } from "./shaders/standard.ts";
import { screenSpaceAccessorsWgsl } from "./shaders/screen-space.ts";
import { NORMALS_GBUFFER_FORMAT, ScreenSpaceEffects } from "./screen-space.ts";
import { PipelineManifest, PIPELINE_MANIFEST_VERSION, type ManifestStorageLike } from "./pipeline-manifest.ts";
import { POST_HDR_FORMAT, PostGpu } from "./post/gpu.ts";
import { POST_IDLE_RENDERS_BEFORE_RELEASE, PostFrame, RenderStage } from "./post/frame.ts";
import { BloomEffect } from "./post/bloom.ts";
import { renderTonemap } from "./post/tonemapping.ts";
import {
  projectFogVolumeBounds,
  VOLUMETRIC_FOG_FROXELS_X,
  VOLUMETRIC_FOG_FROXELS_Y,
  VOLUMETRIC_FOG_IDLE_FRAMES_BEFORE_RELEASE,
  VolumetricFogRenderer,
} from "./post/volumetric-fog.ts";
import { BLOOM_LAYER_SCALE_SHIFT, BLOOM_LAYER_IDLE_FRAMES } from "./particles/particle-pass.ts";
import { Bloom, VolumetricFogVolume } from "../components/post-processing.ts";
import { GameObject } from "../core/gameobject.ts";
import { Scene } from "../core/scene.ts";
import { Color } from "../math/color.ts";
import { BBox } from "../math/bbox.ts";
import { Rotation } from "../math/rotation.ts";
import { Vector3 } from "../math/vector3.ts";
import { ShaderRegistry } from "./shader-registry.ts";

/**
 * The pixel each thread of each dispatch writes, from `ComputeWavefrontExtents` in `shaders/contact-shadows.ts`
 * (bend_sss_gpu.hlsl): the dispatch list is right when every on-screen pixel gets written.
 */
function writtenPixels(list: SssDispatchList, width: number, height: number): Uint8Array {
  const written = new Uint8Array(width * height);
  const [lx, ly, , lw] = list.lightCoordinate;
  const lightX = Math.floor(lx) + 0.5;
  const lightY = Math.floor(ly) + 0.5;
  const fractionX = lx - lightX;
  const fractionY = ly - lightY;
  const reverse = lw > 0;

  for (let d = 0; d < list.count; d++) {
    const dispatch = list.dispatches[d];
    for (let gz = 0; gz < dispatch.waveCount2; gz++) {
      for (let gy = 0; gy < dispatch.waveCount1; gy++) {
        for (let gx = 0; gx < dispatch.waveCount0; gx++) {
          let x = gy * SSS_WAVE_SIZE + dispatch.waveOffsetX;
          let y = gz * SSS_WAVE_SIZE + dispatch.waveOffsetY;
          const signX = Math.sign(x), signY = Math.sign(y);
          const horizontal = Math.abs(x + signY) < Math.abs(y - signX);
          x += (horizontal ? signY : 0) * gx;
          y += (horizontal ? 0 : -signX) * gx;

          const xMajor = Math.abs(x) > Math.abs(y);
          const major = xMajor ? x : y;
          const start = Math.abs(major);
          const end = Math.abs(major) - SSS_WAVE_SIZE;
          let fraction = xMajor ? fractionX : fractionY;
          fraction = major > 0 ? -fraction : fraction;
          const startX = x + lightX, startY = y + lightY;
          const t = (end + fraction) / (start + fraction);
          const endX = lx + (startX - lx) * t, endY = ly + (startY - ly) * t;

          for (let thread = 0; thread < SSS_WAVE_SIZE; thread++) {
            const step = thread ^ (reverse ? 0 : SSS_WAVE_SIZE - 1);
            const px = Math.floor(startX + (endX - startX) * (step / SSS_WAVE_SIZE));
            const py = Math.floor(startY + (endY - startY) * (step / SSS_WAVE_SIZE));
            if (px >= 0 && py >= 0 && px < width && py < height)
              written[py * width + px] = 1;
          }
        }
      }
    }
  }

  return written;
}

describe("contact shadow dispatch list", () => {
  it("puts the light where the view-projection does, and the side it is on", () => {
    // A light straight ahead of the camera: clip (0, 0, z, w) lands mid screen.
    const ahead = buildDispatchList([0, 0, 0, 1], 640, 360);
    expect(ahead.lightCoordinate[0]).toBeCloseTo(320);
    expect(ahead.lightCoordinate[1]).toBeCloseTo(180);
    expect(ahead.lightCoordinate[3]).toBe(1);

    // Behind the camera the waves march the other way.
    const behind = buildDispatchList([0.2, 0.1, 0, -1], 640, 360);
    expect(behind.lightCoordinate[3]).toBe(-1);
    expect(behind.lightCoordinate[0]).toBeCloseTo((-0.2 * 0.5 + 0.5) * 640);
  });

  it("never needs more than two dispatches per quadrant", () => {
    for (const projection of [[0, 0, 0, 1], [0.9, -0.4, 0, 1], [3, 2, 0, 0.1], [0.3, 0.2, 0, -1], [1, 0, 0, 0]]) {
      const list = buildDispatchList(projection, 1920, 1080);
      expect(list.count).toBeGreaterThan(0);
      expect(list.count).toBeLessThanOrEqual(SSS_MAX_DISPATCHES);
      for (let i = 0; i < list.count; i++) {
        const d = list.dispatches[i];
        expect(d.waveCount0).toBe(SSS_WAVE_SIZE);
        expect(d.waveCount1).toBeGreaterThan(0);
        expect(d.waveCount2).toBeGreaterThan(0);
        expect(Math.abs(d.waveOffsetX % SSS_WAVE_SIZE)).toBe(0);
        expect(Math.abs(d.waveOffsetY % SSS_WAVE_SIZE)).toBe(0);
      }
    }
  });

  it("covers every pixel of the screen but the light's own (no ray), wherever the light is", () => {
    const width = 300, height = 200;
    const lights = [
      [0, 0, 0, 1], // mid screen
      [0.37, -0.21, 0, 1], // on screen, off centre
      [2.5, 0.4, 0, 1], // off the right edge
      [-0.3, 3, 0, 1], // off the bottom edge
      [0.15, 0.05, 0, -1], // behind the camera
      [1, 1, 0, 0], // at infinity (w clamped)
    ];

    for (const light of lights) {
      const list = buildDispatchList(light, width, height);
      const written = writtenPixels(list, width, height);
      const lightPixel = Math.floor(list.lightCoordinate[1]) * width + Math.floor(list.lightCoordinate[0]);
      let missing = 0;
      for (let i = 0; i < written.length; i++)
        missing += written[i] || i === lightPixel ? 0 : 1;
      expect(missing, `light ${light.join(", ")}`).toBe(0);
    }
  });
});

describe("render settings", () => {
  it("maps SSR quality to the engine's downsample ratios", () => {
    expect(ssrDownsampleRatio(EffectQuality.Off)).toBe(0);
    expect(ssrDownsampleRatio(EffectQuality.Low)).toBe(4);
    // SSR has no Medium rung.
    expect(ssrLevel(EffectQuality.Medium)).toBe(EffectQuality.Low);
    expect(ssrDownsampleRatio(EffectQuality.Medium)).toBe(4);
    expect(ssrDownsampleRatio(EffectQuality.High)).toBe(2);
    expect(ssrLevel(7 as EffectQuality)).toBe(EffectQuality.High);
  });

  it("rounds the trace ratio up to a power of two that fits the reflection mips", () => {
    expect(ssrRatio(0)).toBe(0);
    expect(ssrRatio(1)).toBe(1);
    expect(ssrRatio(2)).toBe(2);
    expect(ssrRatio(3)).toBe(4);
    expect(ssrRatio(64)).toBe(1 << (SSR_REFLECTION_MIPS - 1));
  });

  it("uses half-resolution contact shadows at high resolutions and full resolution on small viewports", () => {
    expect(useHalfResContactShadows(300, 200)).toBe(false);
    expect(useHalfResContactShadows(1280, 720)).toBe(false);
    expect(useHalfResContactShadows(CONTACT_SHADOWS_HALF_RES_THRESHOLD, 900)).toBe(true);
    expect(useHalfResContactShadows(1920, 1080)).toBe(true);
    expect(useHalfResContactShadows(2560, 1440)).toBe(true);
  });
});

/** Minimal mock GPUDevice for testing PostGpu, PostFrame, ScreenSpaceEffects, and VolumetricFogRenderer without WebGPU hardware. */
function createMockGpuDevice() {
  const destroyedTextures: Array<{ label?: string; size?: unknown; format?: string; sampleCount?: number }> = [];
  const createdTextures: Array<{ label?: string; size?: unknown; format?: string; sampleCount?: number; destroy: () => void; createView: () => object }> = [];
  const renderPasses: string[] = [];
  const computeDispatches: Array<{ x: number; y: number; z: number }> = [];

  // Ensure GPUBufferUsage / GPUTextureUsage globals exist in Node Vitest.
  const g = globalThis as Record<string, unknown>;
  g.GPUBufferUsage ??= { UNIFORM: 0x40, COPY_DST: 0x08, STORAGE: 0x80, INDIRECT: 0x100, COPY_SRC: 0x04, MAP_READ: 0x01 };
  g.GPUTextureUsage ??= { TEXTURE_BINDING: 0x04, RENDER_ATTACHMENT: 0x10, STORAGE_BINDING: 0x08, COPY_SRC: 0x01, COPY_DST: 0x02 };
  g.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };

  const device = {
    createBuffer: vi.fn((desc: { label?: string; size: number }) => ({
      label: desc.label,
      size: desc.size,
      destroy: vi.fn(),
    })),
    createSampler: vi.fn((desc?: { label?: string }) => ({ label: desc?.label })),
    createShaderModule: vi.fn((desc: { label?: string; code: string }) => ({
      label: desc.label,
      code: desc.code,
      getCompilationInfo: vi.fn(() => Promise.resolve({ messages: [] })),
    })),
    createBindGroupLayout: vi.fn((desc?: { label?: string }) => ({ label: desc?.label })),
    createPipelineLayout: vi.fn((desc?: { label?: string }) => ({ label: desc?.label })),
    createBindGroup: vi.fn((desc: { label?: string; entries: unknown[] }) => ({ label: desc.label, entries: desc.entries })),
    createRenderPipeline: vi.fn((desc: { label?: string }) => ({ label: desc.label, getBindGroupLayout: vi.fn(() => ({})) })),
    createRenderPipelineAsync: vi.fn((desc: { label?: string }) => Promise.resolve({ label: desc.label, getBindGroupLayout: vi.fn(() => ({})) })),
    createComputePipeline: vi.fn((desc: { label?: string }) => ({ label: desc.label, getBindGroupLayout: vi.fn(() => ({})) })),
    createComputePipelineAsync: vi.fn((desc: { label?: string }) => Promise.resolve({ label: desc.label, getBindGroupLayout: vi.fn(() => ({})) })),
    createTexture: vi.fn((desc: { label?: string; size: number[]; format?: string; sampleCount?: number; mipLevelCount?: number }) => {
      const tex = {
        label: desc.label,
        width: desc.size[0] ?? 1,
        height: desc.size[1] ?? 1,
        depthOrArrayLayers: desc.size[2] ?? 1,
        format: desc.format,
        sampleCount: desc.sampleCount ?? 1,
        mipLevelCount: desc.mipLevelCount ?? 1,
        createView: vi.fn(() => ({ label: `${desc.label}-view` })),
        destroy: vi.fn(() => {
          destroyedTextures.push({ label: desc.label, size: desc.size, format: desc.format, sampleCount: desc.sampleCount ?? 1 });
        }),
      };
      createdTextures.push(tex);
      return tex;
    }),
    queue: {
      writeBuffer: vi.fn(),
      writeTexture: vi.fn(),
    },
  } as unknown as GPUDevice;

  const encoder = {
    pushDebugGroup: vi.fn(),
    popDebugGroup: vi.fn(),
    clearBuffer: vi.fn(),
    copyBufferToBuffer: vi.fn(),
    copyTextureToTexture: vi.fn(),
    beginRenderPass: vi.fn((desc: { label?: string }) => {
      renderPasses.push(desc.label ?? "");
      return {
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        draw: vi.fn(),
        end: vi.fn(),
      };
    }),
    beginComputePass: vi.fn(() => ({
      setPipeline: vi.fn(),
      setBindGroup: vi.fn(),
      dispatchWorkgroups: vi.fn((x: number, y = 1, z = 1) => computeDispatches.push({ x, y, z })),
      dispatchWorkgroupsIndirect: vi.fn(),
      end: vi.fn(),
    })),
  } as unknown as GPUCommandEncoder;

  return { device, encoder, createdTextures, destroyedTextures, renderPasses, computeDispatches };
}

describe("WGSL pipeline override specialization & clustered lighting", () => {
  it("declares all 5 specialization overrides, CascadeHasCasters, and Group 2 cluster bindings 12..15", () => {
    expect(LIGHTING_WGSL).toContain("override S_SHADOW_FILTER_QUALITY: u32 = 2u;");
    expect(LIGHTING_WGSL).toContain("override S_ENABLE_LOCAL_SHADOWS: bool = true;");
    expect(LIGHTING_WGSL).toContain("override S_ENABLE_SSR: bool = true;");
    expect(LIGHTING_WGSL).toContain("override S_ENABLE_CONTACT_SHADOWS: bool = true;");
    expect(LIGHTING_WGSL).toContain("override S_ENABLE_VOLUMETRIC_FOG: bool = true;");
    expect(LIGHTING_WGSL).toContain("override S_MODE_DEPTH: bool = false;");
    expect(LIGHTING_WGSL).toContain("fn CascadeHasCasters(cascadeIndex: i32) -> bool");
    expect(LIGHTING_BINDINGS_WGSL).toContain("@group(2) @binding(12) var<storage, read> g_ClusterLights: array<BinnedLight>;");
    expect(LIGHTING_BINDINGS_WGSL).toContain("@group(2) @binding(15) var<uniform> g_ClusterParams: ClusterParams;");
    expect(lightingOverrideKey(DEFAULT_LIGHTING_OVERRIDES)).toBe("q2_ls1_ssr1_cs1_vf1");
  });

  it("filters overrides strictly by static call-graph reachability per entry point", () => {
    const std = ShaderRegistry.register(StandardShader);
    const config = { shadowFilterQuality: 1, enableLocalShadows: false, enableSsr: false, enableContactShadows: true, enableVolumetricFog: false };
    expect(lightingOverridesForCode(std.code, config, "fs")).toEqual({
      S_SHADOW_FILTER_QUALITY: 1,
      S_ENABLE_LOCAL_SHADOWS: 0,
      S_ENABLE_SSR: 0,
      S_ENABLE_CONTACT_SHADOWS: 1,
      S_ENABLE_VOLUMETRIC_FOG: 0,
    });
    expect(lightingOverridesForCode(std.code, config, "fsMrt")).toEqual({
      S_SHADOW_FILTER_QUALITY: 1,
      S_ENABLE_LOCAL_SHADOWS: 0,
      S_ENABLE_SSR: 0,
      S_ENABLE_CONTACT_SHADOWS: 1,
      S_ENABLE_VOLUMETRIC_FOG: 0,
    });

    // Fog-only shader reaches ONLY S_ENABLE_VOLUMETRIC_FOG.
    const fogOnly = ShaderRegistry.register({
      name: "shaders/test_fog_only.shader",
      params: [],
      textures: [],
      attributes: [],
      source: "@fragment fn fs(in: VertexOut) -> @location(0) vec4f { return vec4f(Fog_ApplyVolumetric(vec3f(1.0), in.worldPos, in.position.xy), 1.0); }",
    });
    expect(lightingOverridesForCode(fogOnly.code, config, "fs")).toEqual({ S_ENABLE_VOLUMETRIC_FOG: 0 });

    // Unlit shader reaches NONE of the 5 overrides (returns undefined so WebGPU never rejects unused constants).
    const unlit = ShaderRegistry.register({
      name: "shaders/test_unlit_overrides.shader",
      params: [],
      textures: [],
      attributes: [],
      source: "@fragment fn fs(in: VertexOut) -> @location(0) vec4f { return vec4f(1.0); }",
    });
    expect(lightingOverridesForCode(unlit.code, config, "fs")).toBeUndefined();
  });
});

describe("rgb10a2unorm MRT normals & persistent temporal ScreenSpaceEffects", () => {
  it("uses rgb10a2unorm format, validity checks in accessors, and fsMrt on StandardShader", () => {
    expect(NORMALS_GBUFFER_FORMAT).toBe("rgb10a2unorm");
    expect(StandardShader.source).toContain("@fragment fn fsMrt(in: VertexOut) -> FragMrtOut");
    expect(StandardShader.source).toContain("PackNormalsRoughness(");
    const accessors = screenSpaceAccessorsWgsl({ normals: true, msaaNormals: false });
    expect(accessors).toContain("gbuf.a < 0.5");
    expect(accessors).toContain("view.ssr.w > 0.5");
    expect(accessors).toContain("UnpackOctNormal(");
  });

  it("tracks per-camera normals validity and resets on resize or MSAA change", () => {
    const { device } = createMockGpuDevice();
    const ss = new ScreenSpaceEffects(device);
    const camA = {};
    const camB = {};

    expect(ss.hasValidNormals(camA)).toBe(false);
    const depth = device.createTexture({ size: [640, 360], format: "depth32float", usage: GPUTextureUsage.TEXTURE_BINDING });
    ss.prepare({
      width: 640,
      height: 360,
      depth,
      msaaSamples: 4,
      viewProjection: new Float32Array(16),
      inverseViewProjection: new Float32Array(16),
      position: { x: 0, y: 0, z: 0 },
      zNear: 1,
      historyKey: camA,
      reflectionRatio: 2,
      contactShadows: null,
      temporalNormals: true,
    });
    // Newly allocated normals buffer stays invalid until mainPass attaches/writes it.
    expect(ss.hasValidNormals(camA)).toBe(false);
    expect(ss.hasValidNormals(camB)).toBe(false);

    ss.normalsTarget(640, 360, 4, camA);
    expect(ss.hasValidNormals(camA)).toBe(true);
    expect(ss.hasValidNormals(camB)).toBe(false);

    // Changing MSAA sample count reallocates and resets validity to false so SSR never sees mismatched samples.
    ss.prepare({
      width: 640,
      height: 360,
      depth,
      msaaSamples: 1,
      viewProjection: new Float32Array(16),
      inverseViewProjection: new Float32Array(16),
      position: { x: 0, y: 0, z: 0 },
      zNear: 1,
      historyKey: camA,
      reflectionRatio: 2,
      contactShadows: null,
      temporalNormals: true,
    });
    expect(ss.hasValidNormals(camA)).toBe(false);
    ss.destroy();
  });
});

describe("PostGpu async pipelines, fine-grained invalidation, idle eviction & fused bloom-tonemap", () => {
  it("deduplicates renderPipelineAsync/computePipelineAsync and supports non-blocking tryRenderPipeline", async () => {
    const { device } = createMockGpuDevice();
    const gpu = new PostGpu(device);

    const opts = { code: "wgsl", entry: "main", bindings: ["texture"] as const, format: POST_HDR_FORMAT };
    // Cold non-blocking lookup triggers async compile and returns null.
    expect(gpu.tryRenderPipeline("test-fx", opts)).toBeNull();
    const [a, b] = await Promise.all([gpu.renderPipelineAsync("test-fx", opts), gpu.renderPipelineAsync("test-fx", opts)]);
    expect(a).toBe(b);
    expect(gpu.tryRenderPipeline("test-fx", opts)).toBe(a);
    expect((device.createRenderPipelineAsync as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);

    const cOpts = { code: "wgsl-cs", entry: "cs", bindings: ["storage"] as const };
    const [ca, cb] = await Promise.all([gpu.computePipelineAsync("test-cs", cOpts), gpu.computePipelineAsync("test-cs", cOpts)]);
    expect(ca).toBe(cb);
    expect((device.createComputePipelineAsync as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });

  it("invalidates only bind groups referencing a destroyed/evicted texture and evicts after 12 idle renders", () => {
    const { device, encoder, destroyedTextures } = createMockGpuDevice();
    const gpu = new PostGpu(device);
    const frame = new PostFrame(gpu, null as never);
    const color = device.createTexture({ label: "hdr", size: [320, 180], format: POST_HDR_FORMAT, usage: GPUTextureUsage.TEXTURE_BINDING });
    const dummyInput = {
      scene: new Scene(),
      color,
      depth: null,
      view: {
        position: Vector3.zero,
        rotation: Rotation.identity,
        verticalFov: 60,
        zNear: 1,
        viewProjection: new Float32Array(16),
        inverseViewProjection: new Float32Array(16),
        previousViewProjection: new Float32Array(16),
        cameraDelta: [0, 0, 0] as [number, number, number],
      },
      lighting: { sunDirection: [0, 0, -1] as [number, number, number], sunColor: [1, 1, 1] as [number, number, number], sunFogStrength: 1 },
      time: 0,
      deltaTime: 0.016,
    };

    frame.reset(encoder, dummyInput);
    const texA = frame.texture("tempA", { format: POST_HDR_FORMAT, width: 160, height: 90 });
    const texB = frame.texture("tempB", { format: POST_HDR_FORMAT, width: 160, height: 90 });
    const layout = gpu.layout(["texture", "sampler"], false);
    const bgA = gpu.bindGroup(layout, [frame.view(texA), gpu.bilinearClamp]);
    const bgB = gpu.bindGroup(layout, [frame.view(texB), gpu.bilinearClamp]);
    expect(gpu.cachedBindGroupCount).toBe(2);

    // Resizing tempA destroys only tempA and invalidates only bgA, keeping bgB warm!
    frame.texture("tempA", { format: POST_HDR_FORMAT, width: 320, height: 180 });
    expect(gpu.cachedBindGroupCount).toBe(1);
    expect(gpu.bindGroup(layout, [frame.view(texB), gpu.bilinearClamp])).toBe(bgB);
    expect(gpu.bindGroup(layout, [frame.view(texA), gpu.bilinearClamp])).not.toBe(bgA);

    // Advance 12 idle renders while keeping tempA touched and leaving tempB idle.
    for (let i = 0; i < POST_IDLE_RENDERS_BEFORE_RELEASE; i++) {
      frame.reset(encoder, dummyInput);
      frame.texture("tempA", { format: POST_HDR_FORMAT, width: 320, height: 180 });
      const evicted = frame.evictIdleTextures();
      if (i < POST_IDLE_RENDERS_BEFORE_RELEASE - 1)
        expect(evicted).toBe(0);
      else
        expect(evicted).toBe(1);
    }
    expect(frame.poolSize).toBe(1);
    expect(destroyedTextures.some((t) => t.label === "post tempB")).toBe(true);
    frame.destroy();
  });

  it("fuses bloom mip 0 directly into renderTonemap when no effect sits between Bloom and Tonemapping", () => {
    const { device, encoder, renderPasses } = createMockGpuDevice();
    const gpu = new PostGpu(device);
    const frame = new PostFrame(gpu, null as never);
    const color = device.createTexture({ label: "hdr", size: [320, 180], format: POST_HDR_FORMAT, usage: GPUTextureUsage.TEXTURE_BINDING });
    const swapView = { label: "swapchain" } as unknown as GPUTextureView;

    const scene = new Scene();
    const cam = new GameObject(true, "Cam", scene);
    const bloomComp = cam.addComponent(Bloom);
    bloomComp.strength = 1.2;
    bloomComp.tint = Color.white;

    const bloomEffect = new BloomEffect();
    frame.reset(encoder, {
      scene,
      color,
      depth: null,
      view: {
        position: Vector3.zero,
        rotation: Rotation.identity,
        verticalFov: 60,
        zNear: 1,
        viewProjection: new Float32Array(16),
        inverseViewProjection: new Float32Array(16),
        previousViewProjection: new Float32Array(16),
        cameraDelta: [0, 0, 0],
      },
      lighting: { sunDirection: [0, 0, -1], sunColor: [1, 1, 1], sunFogStrength: 1 },
      time: 0,
      deltaTime: 0.016,
    });
    bloomEffect.build(frame, [{ effect: bloomComp, weight: 1 }]);
    frame.runStage(RenderStage.BeforePostProcess);

    // Bloom did NOT run a separate "bloom composite" pass; it handed mip 0 to frame.fusedBloom.
    expect(renderPasses).not.toContain("bloom composite");
    expect(frame.fusedBloom).not.toBeNull();

    frame.directOutput = swapView;
    frame.directOutputFormat = "bgra8unorm";
    renderTonemap(frame, 1, 0, 1);
    expect(renderPasses).toContain("tonemap+bloom");
    expect(frame.fusedBloom).toBeNull();
    expect(frame.presented).toBe(true);
    expect(BLOOM_LAYER_SCALE_SHIFT).toBe(2);
    expect(BLOOM_LAYER_IDLE_FRAMES).toBe(60);
    frame.destroy();
  });
});

describe("VolumetricFogRenderer bounds culling & 100-frame idle release", () => {
  it("frustum-culls out-of-view fog volumes and computes tight projected XY froxel bounds", () => {
    const out = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    // Camera at origin looking +X, right = -Y, up = +Z, tanX = tanY = 1, drawDist = 4096.
    // 1. Volume behind camera (-500, 0, 0) -> culled.
    expect(projectFogVolumeBounds(-500, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 50, 50, 50, 1, 0, 0, 0, -1, 0, 0, 0, 1, 1, 1, 4096, out)).toBe(false);
    // 2. Volume beyond drawDist (+5000, 0, 0) -> culled.
    expect(projectFogVolumeBounds(5000, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 50, 50, 50, 1, 0, 0, 0, -1, 0, 0, 0, 1, 1, 1, 4096, out)).toBe(false);
    // 3. Volume off to the right frustum outside FOV (+500, -2000, 0) -> culled.
    expect(projectFogVolumeBounds(500, -2000, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 50, 50, 50, 1, 0, 0, 0, -1, 0, 0, 0, 1, 1, 1, 4096, out)).toBe(false);
    // 4. Small centered volume in front (+1000, 0, 0, half 100) -> tight central XY rectangle, much smaller than full grid.
    expect(projectFogVolumeBounds(1000, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 100, 100, 100, 1, 0, 0, 0, -1, 0, 0, 0, 1, 1, 1, 4096, out)).toBe(true);
    expect(out.minX).toBeGreaterThan(80);
    expect(out.maxX).toBeLessThan(160);
    expect(out.minY).toBeGreaterThan(50);
    expect(out.maxY).toBeLessThan(110);
    // 5. Large volume enclosing camera -> full froxel grid.
    expect(projectFogVolumeBounds(0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1000, 1000, 1000, 1, 0, 0, 0, -1, 0, 0, 0, 1, 1, 1, 4096, out)).toBe(true);
    expect(out).toEqual({ minX: 0, minY: 0, maxX: VOLUMETRIC_FOG_FROXELS_X, maxY: VOLUMETRIC_FOG_FROXELS_Y });
  });

  it("releases the 3D fog texture after 100 idle frames and recreates lazily when fog returns", () => {
    const { device, encoder, computeDispatches } = createMockGpuDevice();
    const fog = new VolumetricFogRenderer();
    const scene = new Scene();
    const volGo = new GameObject(true, "Fog", scene);
    volGo.worldPosition = new Vector3(1000, 0, 0);
    const vol = volGo.addComponent(VolumetricFogVolume);
    vol.strength = 0.5;
    vol.bounds = new BBox(new Vector3(-100, -100, -100), new Vector3(100, 100, 100));

    const textures = { get: vi.fn(() => ({ view: {} })) } as never;
    const baseInput = {
      scene,
      position: Vector3.zero,
      rotation: Rotation.identity,
      verticalFov: 90,
      aspect: 1,
      zNear: 1,
      sunDirection: [0, 0, -1] as [number, number, number],
      sunColor: [1, 1, 1] as [number, number, number],
      textures,
    };

    // Frame 1: initializes full grid once so unlit froxels get identity transmittance (0,0,0,1).
    expect(fog.prepare(device, encoder, baseInput)).toBe(true);
    expect(fog.hasVolumeTexture).toBe(true);
    expect(computeDispatches[0]).toEqual({ x: Math.ceil(VOLUMETRIC_FOG_FROXELS_X / 8), y: Math.ceil(VOLUMETRIC_FOG_FROXELS_Y / 8), z: 1 });

    // Frame 2: dispatches ONLY over the tight projected XY froxel rectangle (far fewer workgroups!).
    expect(fog.prepare(device, encoder, baseInput)).toBe(true);
    expect(computeDispatches[1]!.x).toBeLessThan(Math.ceil(VOLUMETRIC_FOG_FROXELS_X / 8));
    expect(computeDispatches[1]!.y).toBeLessThan(Math.ceil(VOLUMETRIC_FOG_FROXELS_Y / 8));

    // Disable volume and run 99 idle frames: texture stays warm.
    vol.strength = 0;
    for (let i = 0; i < VOLUMETRIC_FOG_IDLE_FRAMES_BEFORE_RELEASE - 1; i++)
      expect(fog.prepare(device, encoder, baseInput)).toBe(false);
    expect(fog.hasVolumeTexture).toBe(true);

    // 100th idle frame releases the 19.6 MB 3D texture.
    expect(fog.prepare(device, encoder, baseInput)).toBe(false);
    expect(fog.hasVolumeTexture).toBe(false);
    expect(fog.volumeView).toBeNull();

    // Re-enabling fog lazily re-allocates the 3D texture cleanly.
    vol.strength = 0.5;
    expect(fog.prepare(device, encoder, baseInput)).toBe(true);
    expect(fog.hasVolumeTexture).toBe(true);
    fog.destroy();
  });
});

describe("PipelineManifest", () => {
  function memoryStorage(): ManifestStorageLike & { store: Map<string, string> } {
    const store = new Map<string, string>();
    return {
      store,
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => { store.set(k, v); },
      removeItem: (k) => { store.delete(k); },
    };
  }

  it("deduplicates, bounds size via LRU eviction, persists across reloads, and invalidates on schema change", () => {
    const storage = memoryStorage();
    const manifest = new PipelineManifest({ storage, maxEntries: 3, schemaVersion: "rev1" });

    expect(manifest.record({ shaderName: "shaders/complex.shader", comboMask: 0, msaaSamples: 4, passFamily: "colorMrt", overrideKey: "q2_ls1_ssr1_cs1_vf1" })).toBe(true);
    expect(manifest.record({ shaderName: "shaders/complex.shader", comboMask: 0, msaaSamples: 4, passFamily: "colorMrt", overrideKey: "q2_ls1_ssr1_cs1_vf1" })).toBe(false);
    expect(manifest.record({ shaderName: "shaders/structure.shader", comboMask: 0, msaaSamples: 4, passFamily: "colorMrt", overrideKey: "q2_ls1_ssr1_cs1_vf1" })).toBe(true);
    expect(manifest.record({ shaderName: "shaders/structure.shader", comboMask: 0, msaaSamples: 1, passFamily: "shadow", overrideKey: "" })).toBe(true);
    expect(manifest.record({ shaderName: "shaders/planet.shader", comboMask: 1, msaaSamples: 4, passFamily: "color", overrideKey: "q2_ls1_ssr1_cs1_vf1" })).toBe(true);

    // Bounded to 3 entries: oldest (complex.shader) was evicted.
    expect(manifest.size).toBe(3);
    expect(manifest.has({ shaderName: "shaders/complex.shader", comboMask: 0, msaaSamples: 4, passFamily: "colorMrt", overrideKey: "q2_ls1_ssr1_cs1_vf1" })).toBe(false);
    expect(manifest.entries()[0]!.shaderName).toBe("shaders/planet.shader");
    expect(manifest.entriesFor({ msaaSamples: 4, passFamily: "colorMrt" }).length).toBe(1);

    expect(manifest.flush()).toBe(true);
    expect(manifest.dirty).toBe(false);

    // Reloading with the same schema restores all 3 entries.
    const reloaded = new PipelineManifest({ storage, maxEntries: 3, schemaVersion: "rev1" });
    expect(reloaded.size).toBe(3);
    expect(reloaded.entries()[0]!.shaderName).toBe("shaders/planet.shader");

    // Reloading with a bumped schema invalidates the manifest cleanly.
    const invalidated = new PipelineManifest({ storage, maxEntries: 3, schemaVersion: "rev2" });
    expect(invalidated.size).toBe(0);

    // Corrupt or wrong-version JSON is cleared safely.
    storage.setItem("vast.pipelineManifest.v1", JSON.stringify({ version: PIPELINE_MANIFEST_VERSION + 1, entries: [] }));
    expect(new PipelineManifest({ storage }).size).toBe(0);
    storage.setItem("vast.pipelineManifest.v1", "{not-json");
    expect(new PipelineManifest({ storage }).size).toBe(0);
  });
});
