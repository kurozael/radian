import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkSampledTextureBudget,
  createGpuContext,
  isIntegratedGpu,
  isSoftwareAdapter,
  LIGHTING_SAMPLED_TEXTURES,
  MAX_MATERIAL_SAMPLED_TEXTURES,
  OPTIONAL_PERFORMANCE_FEATURES,
  requestPreferredAdapter,
  REQUIRED_SAMPLED_TEXTURES,
  setCanvasTextureBinding,
  WEBGPU_BASELINE_SAMPLED_TEXTURES,
  type GpuContext,
} from "./gpu.ts";

const originalGpuUsage = (globalThis as { GPUTextureUsage?: typeof GPUTextureUsage }).GPUTextureUsage;
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

afterEach(() => {
  if (originalGpuUsage === undefined)
    delete (globalThis as { GPUTextureUsage?: typeof GPUTextureUsage }).GPUTextureUsage;
  else
    (globalThis as { GPUTextureUsage?: typeof GPUTextureUsage }).GPUTextureUsage = originalGpuUsage;

  if (originalNavigator)
    Object.defineProperty(globalThis, "navigator", originalNavigator);
});

describe("requestPreferredAdapter", () => {
  it("falls back to default and low-power adapters when high-performance returns null", async () => {
    const fakeAdapter = { name: "igpu" } as unknown as GPUAdapter;
    const requestAdapter = vi
      .fn<GPU["requestAdapter"]>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(fakeAdapter);
    const gpu = { requestAdapter } as unknown as GPU;

    const result = await requestPreferredAdapter(gpu);
    expect(result).toBe(fakeAdapter);
    expect(requestAdapter).toHaveBeenNthCalledWith(1, { powerPreference: "high-performance" });
    expect(requestAdapter).toHaveBeenNthCalledWith(2);
    expect(requestAdapter).toHaveBeenNthCalledWith(3, { powerPreference: "low-power" });
  });

  it("stops on the first available adapter without extra calls", async () => {
    const discrete = { name: "dgpu" } as unknown as GPUAdapter;
    const requestAdapter = vi.fn<GPU["requestAdapter"]>().mockResolvedValueOnce(discrete);
    const gpu = { requestAdapter } as unknown as GPU;

    const result = await requestPreferredAdapter(gpu);
    expect(result).toBe(discrete);
    expect(requestAdapter).toHaveBeenCalledTimes(1);
  });

  it("prefers a hardware adapter over a SwiftShader software fallback adapter", async () => {
    const swiftshader = {
      isFallbackAdapter: true,
      info: { vendor: "google", description: "SwiftShader Device (Subzero)" },
    } as unknown as GPUAdapter;
    const radv = {
      isFallbackAdapter: false,
      info: { vendor: "amd", architecture: "rdna-3", description: "AMD Radeon RX 7900 XTX (RADV NAVI31)" },
    } as unknown as GPUAdapter;
    expect(isSoftwareAdapter(swiftshader)).toBe(true);
    expect(isSoftwareAdapter(radv)).toBe(false);

    const requestAdapter = vi
      .fn<GPU["requestAdapter"]>()
      .mockResolvedValueOnce(swiftshader)
      .mockResolvedValueOnce(radv);
    const gpu = { requestAdapter } as unknown as GPU;

    const result = await requestPreferredAdapter(gpu);
    expect(result).toBe(radv);
    expect(requestAdapter).toHaveBeenCalledTimes(2);
  });
});

describe("checkSampledTextureBudget", () => {
  it("reports baseline compliance and sufficiency accurately", () => {
    expect(WEBGPU_BASELINE_SAMPLED_TEXTURES).toBe(16);
    expect(REQUIRED_SAMPLED_TEXTURES).toBe(LIGHTING_SAMPLED_TEXTURES + MAX_MATERIAL_SAMPLED_TEXTURES);

    const baselineOnly = checkSampledTextureBudget(16, 8, 8);
    expect(baselineOnly.required).toBe(16);
    expect(baselineOnly.withinBaseline).toBe(true);
    expect(baselineOnly.sufficient).toBe(true);

    const desktopAdapter = checkSampledTextureBudget(32);
    expect(desktopAdapter.sufficient).toBe(true);
    expect(desktopAdapter.requested).toBe(32);

    const tightAdapter = checkSampledTextureBudget(16, 9, 8);
    expect(tightAdapter.withinBaseline).toBe(false);
    expect(tightAdapter.sufficient).toBe(false);
  });
});

describe("optional WebGPU features and swapchain usage", () => {
  it("requests shader-f16, subgroups, and indirect-first-instance when supported and exposes readonly flags", async () => {
    (globalThis as { GPUTextureUsage?: unknown }).GPUTextureUsage = {
      RENDER_ATTACHMENT: 0x10,
      TEXTURE_BINDING: 0x04,
    };

    const adapterFeatures = new Set<string>(["float32-filterable", "shader-f16", "subgroups"]);
    const deviceFeatures = new Set<string>(["float32-filterable", "shader-f16", "subgroups"]);
    const configure = vi.fn();
    const requestDevice = vi.fn(async (_desc?: GPUDeviceDescriptor) => ({
      features: deviceFeatures,
      addEventListener: vi.fn(),
      lost: new Promise(() => {}),
    }));
    const adapter = {
      features: adapterFeatures,
      limits: { maxSampledTexturesPerShaderStage: 32 },
      requestDevice,
    };
    const gpu = {
      requestAdapter: vi.fn(async () => adapter),
      getPreferredCanvasFormat: () => "bgra8unorm" as GPUTextureFormat,
    };
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { gpu } });

    const canvas = { getContext: vi.fn(() => ({ configure })) } as unknown as HTMLCanvasElement;
    const ctx = await createGpuContext(canvas);

    expect(OPTIONAL_PERFORMANCE_FEATURES).toEqual(["shader-f16", "subgroups", "indirect-first-instance"]);
    expect(requestDevice).toHaveBeenCalledWith(
      expect.objectContaining({
        requiredFeatures: expect.arrayContaining(["shader-f16", "subgroups"]),
      }),
    );
    const requested = requestDevice.mock.calls[0]?.[0]?.requiredFeatures ?? [];
    expect(requested).not.toContain("indirect-first-instance");

    expect(ctx.hasShaderF16).toBe(true);
    expect(ctx.hasSubgroups).toBe(true);
    expect(ctx.hasIndirectFirstInstance).toBe(false);
    expect(ctx.canvasUsage).toBe(GPUTextureUsage.RENDER_ATTACHMENT);
    expect(configure).toHaveBeenCalledTimes(1);
    expect(configure).toHaveBeenLastCalledWith(
      expect.objectContaining({ usage: GPUTextureUsage.RENDER_ATTACHMENT }),
    );

    // Toggling TEXTURE_BINDING reconfigures only when usage changes.
    setCanvasTextureBinding(ctx, false);
    expect(configure).toHaveBeenCalledTimes(1);

    setCanvasTextureBinding(ctx, true);
    expect(ctx.canvasUsage).toBe(GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);
    expect(configure).toHaveBeenCalledTimes(2);
    expect(configure).toHaveBeenLastCalledWith(
      expect.objectContaining({ usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING }),
    );

    setCanvasTextureBinding(ctx, true);
    expect(configure).toHaveBeenCalledTimes(2);

    setCanvasTextureBinding(ctx, false);
    expect(ctx.canvasUsage).toBe(GPUTextureUsage.RENDER_ATTACHMENT);
    expect(configure).toHaveBeenCalledTimes(3);

    // Lost device skips reconfiguration.
    (ctx as GpuContext).lost = true;
    setCanvasTextureBinding(ctx, true);
    expect(configure).toHaveBeenCalledTimes(3);
  });

  it("skips WebGPU subgroups on AMD adapters to avoid D3D12/DXC GPU process crashes", async () => {
    (globalThis as { GPUTextureUsage?: unknown }).GPUTextureUsage = {
      RENDER_ATTACHMENT: 0x10,
      TEXTURE_BINDING: 0x04,
    };

    const adapterFeatures = new Set<string>(["float32-filterable", "shader-f16", "subgroups"]);
    const requestDevice = vi.fn(async (desc?: GPUDeviceDescriptor) => ({
      features: new Set<string>(desc?.requiredFeatures ?? []),
      addEventListener: vi.fn(),
      lost: new Promise(() => {}),
    }));
    const adapter = {
      info: { vendor: "amd", architecture: "rdna-2" },
      features: adapterFeatures,
      limits: { maxSampledTexturesPerShaderStage: 32 },
      requestDevice,
    };
    const gpu = {
      requestAdapter: vi.fn(async () => adapter),
      getPreferredCanvasFormat: () => "bgra8unorm" as GPUTextureFormat,
    };
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { gpu } });

    const canvas = { getContext: vi.fn(() => ({ configure: vi.fn() })) } as unknown as HTMLCanvasElement;
    const ctx = await createGpuContext(canvas);

    const requested = requestDevice.mock.calls[0]?.[0]?.requiredFeatures ?? [];
    expect(requested).toContain("shader-f16");
    expect(requested).not.toContain("subgroups");
    expect(ctx.hasSubgroups).toBe(false);
  });

  it("identifies Intel Gen12LP and integrated-gpu adapters for conservative progressive bake pacing", () => {
    expect(isIntegratedGpu({ info: { vendor: "intel", architecture: "gen-12lp" } } as unknown as GPUAdapter)).toBe(true);
    expect(isIntegratedGpu({ info: { vendor: "amd", type: "integrated-gpu" } } as unknown as GPUAdapter)).toBe(true);
    expect(isIntegratedGpu({ info: { vendor: "nvidia", architecture: "ampere" } } as unknown as GPUAdapter)).toBe(false);
    expect(isIntegratedGpu({ info: { vendor: "amd", architecture: "rdna-2" } } as unknown as GPUAdapter)).toBe(false);
  });
});
