export { detectMobileProfile, defaultAssetWorkerCount, type MobileDeviceProfile, type NavigatorLike } from "./device-profile.ts";
export { Renderer, type RenderView, type RenderStats, type CompositeFrame } from "./renderer.ts";
export {
  createGpuContext,
  WebGPUUnavailableError,
  checkSampledTextureBudget,
  WEBGPU_BASELINE_SAMPLED_TEXTURES,
  LIGHTING_SAMPLED_TEXTURES,
  MAX_MATERIAL_SAMPLED_TEXTURES,
  REQUIRED_SAMPLED_TEXTURES,
  type GpuContext,
} from "./gpu.ts";
export { GpuPassTimer, type PassCensus, type GpuTimingSnapshot } from "./gpu-timing.ts";
export {
  FrameLimiter,
  FrameStats,
  createRenderCensus,
  resetRenderCensus,
  formatRenderReport,
  type FrameStatsWindow,
  type RenderCensus,
  type RenderReportSnapshot,
} from "./frame-stats.ts";
export { Fullscreen } from "./fullscreen.ts";
export {
  desktopBridge,
  type DesktopAuthCallback,
  type DesktopBridge,
  type DesktopDisplayMode,
  type DesktopDistribution,
  type DesktopSteamBridge,
  type DesktopSteamInfo,
  type SteamMicroTxnAuthResponse,
} from "./desktop-bridge.ts";
export { parseGlb, computeNormals, computeTangents, computeBounds, type MeshData, type SubMesh } from "./glb.ts";
export { ProceduralModels, uploadMesh, uploadPackedMesh, loadGpuMesh, generateMeshLods, meshSubmeshForLod, MeshStats, boxMeshData, sphereMeshData, planeMeshData, VERTEX_LAYOUT, type GpuMesh, type GpuMeshLod, type LoadGpuMeshOptions } from "./mesh.ts";
export { packMesh, PACKED_VERTEX_STRIDE, type PackedMesh } from "./codecs/mesh-packing.ts";
export { chooseTranscodeTarget, compressionSupport, textureByteSize, type CompressionSupport, type TranscodeTarget } from "./codecs/texture-formats.ts";
export { TextureCache, type TextureColorSpace, type TextureFallback, type TextureStats } from "./textures.ts";
export { UploadQueue, defaultUploadBudgetConfig, type UploadBudgetConfig, type UploadTask, type UploadDrainResult, type UploadQueueStats } from "./upload-budget.ts";
export { TransientTexturePool, DEFAULT_IDLE_RENDERS_BEFORE_RELEASE, transientFormatBytes, type TransientTextureRole, type TransientTextureDesc, type TransientTextureEntry, type TransientPoolStats } from "./transient-pool.ts";
export { SpatialTree, SpatialIndex, SizeCull, FrustumSpatialQuery, SphereSpatialQuery, AabbSpatialQuery, classifyAabbFrustum, Containment, type SpatialQuery, type SpatialHandle } from "./spatial-tree.ts";
export { DrawBinTable, KeptCache, compareBins, chooseLodLevel, chooseLodByTexels, LOD_LEVEL_HYSTERESIS, type DrawBin, type BinRun, type KeptRecord } from "./draw-bins.ts";
export { TransformBuffer, INSTANCE_BASE_FLOATS, INSTANCE_BASE_BYTES, DEFAULT_REBASE_DISTANCE, DIRTY_SPAN_GAP, type DirtySpan, type TransformBufferStats, type TransformWriter } from "./transform-buffer.ts";
export { PipelineManifest, PIPELINE_MANIFEST_VERSION, type PipelinePassFamily, type PipelineManifestEntry } from "./pipeline-manifest.ts";
export { ShadowCache, SettledCasters, StaticCasterChanges, ShadowReceivers, cullPointLightGroup, cullPointLightCasters, cullByCascadeTexelSize, cullByLocalTexelSize } from "./shadow-cache.ts";
export { LightClusterBinner, CLUSTER_COUNT_X, CLUSTER_COUNT_Y, CLUSTER_COUNT_Z, CLUSTER_COUNT, MAX_CLUSTERED_LIGHTS, MAX_LIGHTS_PER_CLUSTER } from "./light-binner.ts";
export {
  ShaderRegistry,
  STANDARD_VERTEX_WGSL,
  instanceStructWgsl,
  instanceStride,
  type ShaderDefinition,
  type ShaderParam,
  type ShaderTexture,
  type ShaderAttribute,
  type CompiledShaderInfo,
  type ShaderBlendMode,
  type ShaderCombo,
  isTranslucent,
  castsShadows,
  blendStateFor,
  writesDepth,
  wantsDepthPrepass,
  testsPrepassDepth,
} from "./shader-registry.ts";
export { StandardShader } from "./shaders/standard.ts";
export { MATERIAL_COMMON_INPUTS_TEXTURES, MATERIAL_COMMON_INPUTS_PARAMS, MATERIAL_COMMON_INPUTS_WGSL } from "./shaders/material-common-inputs.ts";
export { FRAME_WGSL, COMMON_WGSL, FrameLayout, MAX_POINT_LIGHTS } from "./shaders/common.ts";
export { LIGHTING_WGSL, LIGHTING_BINDINGS_WGSL, LightingLayout, LightType, MAX_DYNAMIC_LIGHTS, MAX_CASCADE_COUNT } from "./shaders/lighting.ts";
export { SceneLighting, type LightingView, type ShadowCascade } from "./lighting.ts";
export { temperatureColor, lightRenderColor } from "./light-packing.ts";
export { defaultShadowSettings, type ShadowSettings } from "./shadows.ts";
export { EffectQuality, defaultRenderSettings, type RenderSettings } from "./render-settings.ts";
export { ScreenSpaceEffects, type ScreenSpaceInput, type ScreenSpaceResult } from "./screen-space.ts";
export { EnvmapFilter, GGXFilterType } from "./envmap.ts";
export { gizmoLines, gizmoModels, LineBuffer } from "./gizmo.ts";
export * from "./post/index.ts";
