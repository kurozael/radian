import { Log } from "../core/log.ts";

/** Core WebGPU guaranteed minimum sampled textures per shader stage. */
export const WEBGPU_BASELINE_SAMPLED_TEXTURES = 16;

/** Sampled textures the lighting group (group 2, `SceneLighting`) gives every lit shader. */
export const LIGHTING_SAMPLED_TEXTURES = 9;

/** Maximum material textures a lit shader binds (`complex.shader` binds 8). */
export const MAX_MATERIAL_SAMPLED_TEXTURES = 8;

/** Sampled textures a lit pipeline needs per stage: the lighting group plus complex.shader's 8 material textures. */
export const REQUIRED_SAMPLED_TEXTURES = LIGHTING_SAMPLED_TEXTURES + MAX_MATERIAL_SAMPLED_TEXTURES;

/** Check whether `adapterLimit` satisfies the renderer's sampled-texture requirement per fragment stage. */
export function checkSampledTextureBudget(adapterLimit: number, lightingTextures = LIGHTING_SAMPLED_TEXTURES, materialTextures = MAX_MATERIAL_SAMPLED_TEXTURES): {
  required: number;
  requested: number;
  withinBaseline: boolean;
  sufficient: boolean;
} {
  const required = lightingTextures + materialTextures;
  const withinBaseline = required <= WEBGPU_BASELINE_SAMPLED_TEXTURES;
  const sufficient = adapterLimit >= required;
  const requested = Math.max(WEBGPU_BASELINE_SAMPLED_TEXTURES, Math.min(adapterLimit, Math.max(adapterLimit, required)));
  return { required, requested, withinBaseline, sufficient };
}

/** Thrown when the browser cannot provide a WebGPU device. Carries a player-facing explanation. */
export class WebGPUUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebGPUUnavailableError";
  }
}

/** Optional performance-oriented WebGPU device features requested whenever the adapter exposes them. */
export const OPTIONAL_PERFORMANCE_FEATURES: readonly GPUFeatureName[] = [
  "shader-f16",
  "subgroups",
  "indirect-first-instance",
];

/**
 * Whether `adapter` is an AMD GPU (`adapter.info.vendor === "amd"`). Used to avoid known AMD D3D12/DXC driver
 * crashes with WebGPU `subgroups` (SM 6.6 wave intrinsics in `amdxc64.dll`) and limit concurrent PSO compilation.
 */
export function isAmdAdapter(adapter: GPUAdapter): boolean {
  const vendor = (adapter as GPUAdapter & { info?: GPUAdapterInfo }).info?.vendor ?? "";
  return vendor.toLowerCase() === "amd";
}

/**
 * Whether `adapter` is an integrated / low-power GPU (e.g. Intel Iris Xe `gen-12lp`, UHD, laptop APUs).
 * Used to pace heavy procedural cubemap bakes across frames with smaller slice budgets so Windows' 2-second WDDM
 * TDR timeout (`DXGI_ERROR_DEVICE_HUNG`) is never tripped.
 */
export function isIntegratedGpu(adapter: GPUAdapter): boolean {
  const info = (adapter as GPUAdapter & { info?: GPUAdapterInfo & { type?: string } }).info;
  if (!info)
    return false;
  const vendor = (info.vendor ?? "").toLowerCase();
  if (vendor === "intel")
    return true;
  if (info.type === "integrated-gpu")
    return true;
  const details = `${info.architecture ?? ""} ${info.description ?? ""}`;
  return /gen-\d+lp|uhd|iris|hd graphics|radeon\(tm\) graphics/i.test(details);
}

/** Whether an optional performance feature should be requested on `adapter`. */
export function shouldRequestOptionalFeature(adapter: GPUAdapter, feature: GPUFeatureName): boolean {
  if (!adapter.features.has(feature))
    return false;
  // AMD RDNA2/Windows D3D12 drivers (`amdxc64.dll`) can crash Chromium's GPU process ("A valid external Instance
  // reference no longer exists.") when compiling or executing SM 6.6 `enable subgroups;` compute pipelines.
  if (feature === "subgroups" && isAmdAdapter(adapter))
    return false;
  return true;
}

/** The device, queue and canvas configuration shared by every render subsystem. */
export interface GpuContext {
  readonly adapter: GPUAdapter;
  readonly device: GPUDevice;
  readonly canvas: HTMLCanvasElement;
  readonly context: GPUCanvasContext;
  /** The swap-chain format (usually bgra8unorm). Output is written as gamma-encoded sRGB. */
  readonly canvasFormat: GPUTextureFormat;
  /** Alpha mode used when configuring {@link context}, reused if the swap chain needs reconfiguring after a resize. */
  readonly alphaMode: GPUCanvasAlphaMode;
  /** Texture usage flags used when configuring {@link context}; updated via {@link setCanvasTextureBinding}. */
  canvasUsage: GPUTextureUsageFlags;
  /** True when the device enabled the optional `shader-f16` feature. */
  readonly hasShaderF16: boolean;
  /** True when the device enabled the optional `subgroups` feature. */
  readonly hasSubgroups: boolean;
  /** True when the device enabled the optional `indirect-first-instance` feature. */
  readonly hasIndirectFirstInstance: boolean;
  /** True once {@link device} has been lost, so renderers stop submitting to it. */
  lost: boolean;
  /** Most recent uncaptured WebGPU error message observed on {@link device}, if any (for device-lost diagnostics). */
  lastError?: string | null;
  /** Last renderer lifecycle stage or shader compile started on this device (for GPU-process-crash diagnostics). */
  stage?: string;
}

/**
 * Enable or disable `GPUTextureUsage.TEXTURE_BINDING` on `gpu`'s swap chain, reconfiguring only when the usage flags
 * change. Keeping `TEXTURE_BINDING` off by default lets Chromium/DXGI promote the swap chain to direct scanout /
 * hardware overlays; callers that sample `frame.output` (such as `WorldOcclusion`) enable it only while active and
 * must invoke this outside an active render encoder (before `getCurrentTexture()`).
 */
export function setCanvasTextureBinding(gpu: GpuContext, enabled: boolean): void {
  const next = enabled
    ? (gpu.canvasUsage | GPUTextureUsage.TEXTURE_BINDING)
    : (gpu.canvasUsage & ~GPUTextureUsage.TEXTURE_BINDING);
  if (next === gpu.canvasUsage || gpu.lost)
    return;

  gpu.canvasUsage = next;
  gpu.context.configure({
    device: gpu.device,
    format: gpu.canvasFormat,
    alphaMode: gpu.alphaMode,
    usage: next,
  });
}

/**
 * Whether `adapter` is a CPU/software fallback WebGPU adapter (e.g. SwiftShader, llvmpipe, WARP) rather than a
 * hardware GPU. Used to prefer any hardware adapter over software fallback and to emit clear diagnostics.
 */
export function isSoftwareAdapter(adapter: GPUAdapter): boolean {
  const ext = adapter as GPUAdapter & { isFallbackAdapter?: boolean; info?: GPUAdapterInfo & { isFallbackAdapter?: boolean } };
  if (ext.isFallbackAdapter === true || ext.info?.isFallbackAdapter === true)
    return true;
  const details = `${ext.info?.vendor ?? ""} ${ext.info?.architecture ?? ""} ${ext.info?.device ?? ""} ${ext.info?.description ?? ""}`;
  return /swiftshader|llvmpipe|softpipe|basic render|software|warp/i.test(details);
}

/**
 * Request the best available hardware WebGPU adapter. Tries `high-performance` first (preferring a discrete GPU on
 * hybrid laptops and desktops), then falls back to the browser's default adapter and `low-power` so iGPU-only systems
 * (such as desktop APUs or integrated Radeon/Intel graphics) are never rejected when `high-performance` returns null.
 * If an earlier request only returns a software fallback adapter (e.g. SwiftShader), continues checking for a hardware
 * adapter before accepting software rendering.
 */
export async function requestPreferredAdapter(gpu: GPU): Promise<GPUAdapter | null> {
  const candidates: Array<() => Promise<GPUAdapter | null>> = [
    () => gpu.requestAdapter({ powerPreference: "high-performance" }),
    () => gpu.requestAdapter(),
    () => gpu.requestAdapter({ powerPreference: "low-power" }),
  ];
  let softwareFallback: GPUAdapter | null = null;
  for (const request of candidates) {
    const adapter = await request();
    if (!adapter)
      continue;
    if (!isSoftwareAdapter(adapter))
      return adapter;
    softwareFallback ??= adapter;
  }
  return softwareFallback;
}

/** Request an adapter and device and configure `canvas` for presentation. */
export async function createGpuContext(canvas: HTMLCanvasElement): Promise<GpuContext> {
  const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
  if (!gpu)
    throw new WebGPUUnavailableError("This browser does not support WebGPU. Use a recent Chrome, Edge or Firefox with WebGPU enabled.");

  const adapter = await requestPreferredAdapter(gpu);
  if (!adapter)
    throw new WebGPUUnavailableError("WebGPU is available but no compatible GPU adapter was found.");

  const info = (adapter as GPUAdapter & { info?: GPUAdapterInfo & { type?: string } }).info;
  const software = isSoftwareAdapter(adapter);
  const adapterLabel = [info?.vendor, info?.architecture, info?.device, info?.description].filter(Boolean).join(" / ") || "unknown";
  const sampledTextures = adapter.limits.maxSampledTexturesPerShaderStage;
  const adapterSummary = `[WebGPU] adapter: ${adapterLabel} (type=${info?.type ?? "unknown"}, fallback=${software}, maxSampledTexturesPerShaderStage=${sampledTextures})`;
  if (software)
    Log.warning(`${adapterSummary} - software rendering active; check Vulkan/GPU drivers and flags.`);
  else
    Log.info(adapterSummary);

  const requiredFeatures: GPUFeatureName[] = [];
  // timestamp-query is optional: it lets profiling tools (the client benchmark) time GPU work; nothing depends on it.
  // depth-clip-control lets directional shadow cascades clamp sunward casters past the near plane instead of clipping holes.
  for (const feature of ["float32-filterable", "rg11b10ufloat-renderable", "timestamp-query", "depth-clip-control"] as GPUFeatureName[])
    if (adapter.features.has(feature))
      requiredFeatures.push(feature);

  // Block compression families compiled textures can transcode to (render/codecs/texture-formats.ts).
  for (const feature of ["texture-compression-bc", "texture-compression-etc2", "texture-compression-astc"] as GPUFeatureName[])
    if (adapter.features.has(feature))
      requiredFeatures.push(feature);

  // Optional shader/compute performance features (FP16 ALU, subgroup ops, indirect firstInstance).
  for (const feature of OPTIONAL_PERFORMANCE_FEATURES)
    if (shouldRequestOptionalFeature(adapter, feature))
      requiredFeatures.push(feature);

  // Lit shaders see their material's textures plus the view's lighting group (shadow maps, envmap, BRDF lookup, SSR,
  // contact shadows, depth chain, local shadows, volumetric fog). Request what the adapter supports so adapters above
  // WebGPU's 16-texture baseline can bind full 8-texture materials alongside lighting.
  const budget = checkSampledTextureBudget(sampledTextures);
  if (!budget.sufficient)
    Log.error(`This GPU allows ${sampledTextures} sampled textures per shader stage; lit materials with more than ${sampledTextures - LIGHTING_SAMPLED_TEXTURES} textures need ${budget.required} and will fail to build.`);

  const requiredLimits: Record<string, number> = {};
  if (sampledTextures > WEBGPU_BASELINE_SAMPLED_TEXTURES)
    requiredLimits.maxSampledTexturesPerShaderStage = sampledTextures;
  const device = await adapter.requestDevice({ requiredFeatures, requiredLimits });

  const context = canvas.getContext("webgpu");
  if (!context)
    throw new WebGPUUnavailableError("Could not create a WebGPU canvas context.");

  const canvasFormat = gpu.getPreferredCanvasFormat();
  const alphaMode: GPUCanvasAlphaMode = "opaque";
  // Start with RENDER_ATTACHMENT only so Chromium/DXGI can promote the swap chain to direct scanout / MPO overlays;
  // WorldOcclusion enables TEXTURE_BINDING on demand via setCanvasTextureBinding() when non-overlay panels are active.
  const canvasUsage = GPUTextureUsage.RENDER_ATTACHMENT;
  context.configure({ device, format: canvasFormat, alphaMode, usage: canvasUsage });

  const hasShaderF16 = device.features.has("shader-f16");
  const hasSubgroups = device.features.has("subgroups");
  const hasIndirectFirstInstance = device.features.has("indirect-first-instance");

  const gpuContext: GpuContext = {
    adapter,
    device,
    canvas,
    context,
    canvasFormat,
    alphaMode,
    canvasUsage,
    hasShaderF16,
    hasSubgroups,
    hasIndirectFirstInstance,
    lost: false,
    lastError: null,
    stage: "init:device",
  };
  device.addEventListener("uncapturederror", (event) => {
    const message = (event as GPUUncapturedErrorEvent).error.message;
    gpuContext.lastError = message;
    Log.error(`WebGPU error: ${message}`);
  });
  device.lost.then((info) => {
    gpuContext.lost = true;
    Log.error(`WebGPU device lost: ${info.reason} ${info.message}`);
  });

  return gpuContext;
}
