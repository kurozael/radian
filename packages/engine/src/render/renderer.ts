import { Log } from "../core/log.ts";
import { ElementSize } from "./element-size.ts";
import { RealTime, Time } from "../core/time.ts";
import type { Scene } from "../core/scene.ts";
import type { GameObject } from "../core/gameobject.ts";
import { Color } from "../math/color.ts";
import { Vector2 } from "../math/vector2.ts";
import { Vector3 } from "../math/vector3.ts";
import { Rotation } from "../math/rotation.ts";
import { Matrix4 } from "../math/matrix4.ts";
import { ResourceLibrary } from "../resources/resource-library.ts";
import { Material, type Model } from "../resources/assets.ts";
import { RenderAttributes } from "../components/render-attributes.ts";
import { CameraComponent, FovAxis, ModelRenderer, RenderType, SkyBox2D } from "../components/rendering.ts";
import { Graphics, sceneCustomObjects, type CustomDraw, type GpuBuffer, type SceneCustomObject, type Vertex } from "../components/scene-custom-object.ts";
import { BBox } from "../math/bbox.ts";
import { createGpuContext, isAmdAdapter, isIntegratedGpu, WebGPUUnavailableError, type GpuContext } from "./gpu.ts";
import { Fullscreen } from "./fullscreen.ts";
import { GpuPassTimer } from "./gpu-timing.ts";
import { createRenderCensus, formatRenderReport, resetRenderCensus, type RenderCensus, type RenderReportSnapshot } from "./frame-stats.ts";
import { loadGpuMesh, meshSubmeshForLod, MeshStats, uploadMesh, VERTEX_LAYOUT, VERTEX_STRIDE, type GpuMesh, type ModelRenderData } from "./mesh.ts";
import { TextureCache, type TextureUsageToken } from "./textures.ts";
import { AssetWorkers } from "./codecs/asset-workers.ts";
import { UploadQueue } from "./upload-budget.ts";
import { TransientTexturePool } from "./transient-pool.ts";
import { AabbSpatialQuery, FrustumSpatialQuery, SizeCull, SpatialIndex, type SpatialHandle } from "./spatial-tree.ts";
import { chooseLodByTexels, chooseLodLevel, DrawBinTable, type BinRun, type DrawBin, type KeptRecord } from "./draw-bins.ts";
import { TransformBuffer, INSTANCE_BASE_FLOATS } from "./transform-buffer.ts";
import { PipelineManifest, type PipelinePassFamily } from "./pipeline-manifest.ts";
import { PipelineCompiles } from "./pipeline-cache.ts";
import { blendStateFor, castsShadows, isTranslucent, needsSceneColor, ShaderRegistry, testsPrepassDepth, wantsDepthPrepass, writesDepth, type CompiledShaderInfo, type ShaderDefinition } from "./shader-registry.ts";
import { materialParamsFloats, materialStateKey, materialValueToNumbers, packMaterialParams, resolveMaterialTexturePath } from "./material-values.ts";
import { StandardShader } from "./shaders/standard.ts";
import { FRAME_WGSL, FrameLayout } from "./shaders/common.ts";
import { DEPTH_RESOLVE_WGSL } from "./shaders/depth-resolve.ts";
import {
  DEFAULT_LIGHTING_OVERRIDES,
  LIGHTING_BINDINGS_WGSL,
  LIGHTING_OVERRIDE_NAMES,
  lightingOverrideKey,
  lightingOverridesForCode,
  reachableOverridesForEntry,
  type LightingOverrideConfig,
} from "./shaders/lighting.ts";
import { LOCAL_SHADOW_DEPTH_FORMAT, SceneLighting, type LightingView } from "./lighting.ts";
import {
  cullByCascadeTexelSize,
  cullByLocalTexelSize,
  cullPointLightGroup,
  DEFAULT_MIN_SHADOW_CASTER_TEXELS,
} from "./shadow-cache.ts";
import { compareDraws } from "./draw-order.ts";
import { GRID_WGSL, LINES_WGSL, pickWgsl, SKY_EQUIRECT_WGSL } from "./shaders/passes.ts";
import { Gizmo, gizmoLines, gizmoModels, type GizmoModel, type LineBuffer } from "./gizmo.ts";
import { PostProcessPipeline, type PostProcessInput } from "./post/post-pipeline.ts";
import type { FogViewInput } from "./post/volumetric-fog.ts";
import { ParticlePass } from "./particles/particle-pass.ts";
import { SkyShaderPass } from "./sky-shader-pass.ts";
import { BakeSliceDispatcher } from "./bake-slice.ts";
import { OutputAlphaPass } from "./output-alpha.ts";
import { NORMALS_GBUFFER_FORMAT, ScreenSpaceEffects, type ScreenSpaceInput } from "./screen-space.ts";
import { defaultRenderSettings, ssrDownsampleRatio, ssrRatio, type RenderSettings } from "./render-settings.ts";
import type { ReflectionHistory } from "./ssr.ts";
import { sphereInPlanes } from "./local-shadows.ts";
import { RenderTagFilter } from "./render-tags.ts";

ShaderRegistry.register(StandardShader);

const HDR_FORMAT: GPUTextureFormat = "rgba16float";
const DEPTH_FORMAT: GPUTextureFormat = "depth32float";
const LINE_STRIDE = 28;
/** Fixed slots in the dynamic-offset Group 0 frame uniform arena. */
const FRAME_SLOT_MAIN = 0;
const FRAME_SLOT_PREPASS = 1;
const FRAME_SLOT_TRANSLUCENT = 2;
const FRAME_SLOT_CASCADES = 3;
const FRAME_SLOT_LOCAL_SHADOWS = 7;
/**
 * Maximum GPU frames allowed in flight per renderer before interactive loops skip submitting more work. Set to 3
 * (matching DXGI triple-buffered flip-model) so Dawn's 2-4 ms `onSubmittedWorkDone()` IPC floor does not skip healthy
 * frames while still providing backpressure when the GPU is genuinely backed up.
 */
const MAX_FRAMES_IN_FLIGHT = 3;

/** Idle-age thresholds and soft VRAM/entry caps for baked mesh cubemaps. */
const MESH_BAKE_IDLE_FRAMES = 180;
const MESH_BAKE_IDLE_MS = 30_000;
const MESH_BAKE_INFLIGHT_GUARD_FRAMES = 3;
const MESH_BAKE_MAX_BYTES = 350 * 1024 * 1024;
const MESH_BAKE_MAX_ENTRIES = 12;
/** Global symbol hook letting isomorphic game code (e.g. `Planet.onDestroy`) release baked cubemaps without importing client renderer. */
const RELEASE_MATERIAL_BAKE_KEY = Symbol.for("vast.renderer.releaseMaterialBake");

/** Estimated GPU byte footprint of a mipmapped cubemap bake (`rgba16float` + optional `rgba8unorm`). */
function meshBakeByteSize(size: number, targets: 1 | 2): number {
  const bytesPerTexel = targets === 2 ? 12 : 8;
  return Math.ceil(size * size * 6 * bytesPerTexel * (4 / 3));
}

/** Position-only vertex buffer layout for vertex-only depth prepass and shadow passes (`vsDepth`). */
const VERTEX_LAYOUT_POSITION_ONLY: GPUVertexBufferLayout = {
  arrayStride: VERTEX_STRIDE,
  attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
};

/** Built-in equirectangular sky with inline volumetric fog lookup (eliminates separate 1x->4x MSAA fog composite). */
const SKY_FOGGED_WGSL = /* wgsl */ `
${FRAME_WGSL}
struct ScreenOut { @builtin(position) position: vec4f, @location(0) uv: vec2f, @location(1) ndc: vec2f };

@vertex fn vsFullscreen(@builtin(vertex_index) i: u32) -> ScreenOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var out: ScreenOut;
  out.ndc = p * 2.0 - 1.0;
  // Depth 0 is infinitely far away with reverse-Z.
  out.position = vec4f(out.ndc, 0.0, 1.0);
  out.uv = vec2f(p.x, 1.0 - p.y);
  return out;
}

@group(0) @binding(0) var<uniform> frame: Frame;
@group(1) @binding(0) var skySampler: sampler;
@group(1) @binding(1) var skyTexture: texture_2d<f32>;
${LIGHTING_BINDINGS_WGSL}
${SKY_EQUIRECT_WGSL}

@fragment fn fs(in: ScreenOut) -> @location(0) vec4f {
  let world = frame.invViewProj * vec4f(in.ndc, 1.0, 1.0);
  let dir = normalize(world.xyz / world.w);
  let uv = skyEquirectUv(dir);
  var color = textureSampleLevel(skyTexture, skySampler, uv, 0.0).rgb * frame.skyTint.rgb;
  if (lighting.VolumetricFog.w > 0.5) {
    let fog = textureSampleLevel(g_tVolumetricFog, g_sTrilinearClamp, vec3f(in.position.xy * frame.viewport.zw, 1.0), 0.0);
    color = color * fog.a + fog.rgb;
  }
  return vec4f(color, 1.0);
}
`;

/** Bilinear mip downsample pass used once per baked mesh cubemap face/mip. */
const MESH_BAKE_MIP_WGSL = /* wgsl */ `
struct MipOut { @builtin(position) position: vec4f, @location(0) uv: vec2f };

@vertex fn vs(@builtin(vertex_index) i: u32) -> MipOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var out: MipOut;
  out.position = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(p.x, 1.0 - p.y);
  return out;
}

@group(0) @binding(0) var mipSrc: texture_2d<f32>;
@group(0) @binding(1) var mipSampler: sampler;

@fragment fn fs(in: MipOut) -> @location(0) vec4f {
  return textureSampleLevel(mipSrc, mipSampler, in.uv, 0.0);
}
`;
/** Default background colour for explicit {@link RenderView}s without one. */
const DEFAULT_VIEW_BG = new Color(0.06, 0.07, 0.09, 1);

/** Convert a horizontal or vertical field of view in degrees to vertical degrees for `aspect`. */
function toVerticalFov(fov: number, axis: FovAxis, aspect: number): number {
  return axis === FovAxis.Vertical ? fov : (2 * Math.atan(Math.tan((fov * Math.PI) / 360) / aspect) * 180) / Math.PI;
}

/** WGSL `override` specialization state derived from active graphics settings and scene features. */
interface PipelineOverrideState extends LightingOverrideConfig {
  key: string;
}

/** Static reachability of WGSL `override` constants for a compiled shader (WebGPU rejects unused constants). */
interface ReachableOverrides {
  colorHasLightingOverrides: boolean;
  mrtHasLightingOverrides: boolean;
  modeDepth: boolean;
  fsDepthUsesModeDepth: boolean;
}

/** Determine which WGSL `override` constants are statically reached by `info`'s fragment entry points. */
function computeReachableOverrides(info: CompiledShaderInfo): ReachableOverrides {
  const code = info.code;
  const colorReachable = reachableOverridesForEntry(code, "fs", LIGHTING_OVERRIDE_NAMES);
  const hasMrt = Boolean(info.definition.mrtFragment) || /\bfn\s+fsMrt\b/.test(code);
  const mrtReachable = hasMrt ? reachableOverridesForEntry(code, "fsMrt", LIGHTING_OVERRIDE_NAMES) : colorReachable;
  const modeDepthReachable = reachableOverridesForEntry(code, "fs", ["S_MODE_DEPTH"]);
  const fsDepthReachable = info.definition.depthFragment
    ? reachableOverridesForEntry(code, "fsDepth", ["S_MODE_DEPTH"])
    : null;

  return {
    colorHasLightingOverrides: colorReachable.size > 0,
    mrtHasLightingOverrides: mrtReachable.size > 0,
    modeDepth: modeDepthReachable.has("S_MODE_DEPTH"),
    fsDepthUsesModeDepth: fsDepthReachable ? fsDepthReachable.has("S_MODE_DEPTH") : false,
  };
}

/** Extract the base shader name and combo bitmask from a compiled shader info for {@link PipelineManifest}. */
function manifestShaderIdentity(info: CompiledShaderInfo): { shaderName: string; comboMask: number } {
  const fullName = info.definition.name;
  const hashIdx = fullName.indexOf("#");
  if (hashIdx < 0)
    return { shaderName: fullName, comboMask: 0 };

  const shaderName = fullName.slice(0, hashIdx);
  const enabledNames = new Set(fullName.slice(hashIdx + 1).split("+"));
  const combos = info.definition.combos ?? [];
  let comboMask = 0;
  for (let i = 0; i < combos.length; i++) {
    const constName = combos[i].feature.replace(/^F_/, "S_").replace(/[^A-Za-z0-9_]/g, "_");
    if (enabledNames.has(constName))
      comboMask |= 1 << i;
  }
  return { shaderName, comboMask };
}

/** Convert a persisted `comboMask` back into `Material.params` for {@link ShaderRegistry.resolve}. */
function paramsFromComboMask(shaderName: string, comboMask: number): Material["params"] | undefined {
  if (comboMask === 0 || !ShaderRegistry.has(shaderName))
    return undefined;
  const base = ShaderRegistry.resolve(shaderName);
  const combos = base.definition.combos;
  if (!combos || combos.length === 0)
    return undefined;
  const params: Material["params"] = {};
  for (let i = 0; i < combos.length; i++) {
    if ((comboMask & (1 << i)) !== 0)
      params[combos[i].feature] = 1;
  }
  return params;
}

/** An explicit viewpoint that is not a CameraComponent - the editor's scene camera, thumbnails. */
export interface RenderView {
  position: Vector3;
  rotation: Rotation;
  /** Degrees, measured along {@link fovAxis} (horizontal by default, like the engine). */
  fieldOfView?: number;
  fovAxis?: FovAxis;
  zNear?: number;
  /** Far plane distance (the projection is infinite; particle lighting slices up to it). Defaults to 100000. */
  zFar?: number;
  backgroundColor?: Color;
  /** Apply the post process components on this object and its children (e.g. the scene's main camera). */
  postProcessFrom?: GameObject | null;
  /** Draw the infinite anti-aliased editor ground grid on Z = 0, depth-tested against the scene. */
  grid?: boolean;
}

/**
 * A finished frame, handed to {@link Renderer.compositeListeners} while its command encoder is still open, for
 * overlays drawn from the final image and depth (the UI's world panel occlusion). Valid only during the call.
 */
export interface CompositeFrame {
  /** The scene the frame drew. */
  readonly scene: Scene;
  /** The device. */
  readonly device: GPUDevice;
  /** The frame's open command encoder. */
  readonly encoder: GPUCommandEncoder;
  /** The canvas texture holding the final image. */
  readonly output: GPUTexture;
  /** The canvas format. */
  readonly format: GPUTextureFormat;
  /** Resolved scene depth (reverse-Z: 0 is far), the size of the output. */
  readonly depth: GPUTextureView;
  /** Output width in pixels. */
  readonly width: number;
  /** Output height in pixels. */
  readonly height: number;
  /** Camera-relative view-projection the frame was drawn with (column-major). */
  readonly viewProjection: Float32Array;
  /** The camera position the view-projection is relative to. */
  readonly cameraPosition: Vector3;
}

/** Per-frame counters for debug overlays. */
export interface RenderStats extends RenderCensus {
  /** Draw calls issued (main, prepass, shadow and particle passes). */
  drawCalls: number;
  /** Instances drawn in the main pass. */
  instances: number;
  /** Renderers culled from the main pass by the view frustum. */
  culled: number;
  /** Triangles drawn in the main pass. */
  triangles: number;
  /** CPU ms spent in {@link Renderer.render}. */
  frameMs: number;
  /**
   * GPU ms of every timed pass, summed, from the latest frame read back (a few frames old). Zero unless
   * {@link Renderer.gpuTiming} is enabled and the device supports timestamp queries.
   */
  gpuMs: number;
  /** GPU ms per render or compute pass label of the latest frame read back (see {@link Renderer.gpuTiming}). */
  gpuPasses: Record<string, number>;
}

/** Pass-family enum for lazy pipeline compilation and prewarming. */
export type PassFamily = "color" | "colorMrt" | "shadow" | "localShadow" | "depthOnlyPrepass" | "prepass";

interface ShaderPipelines {
  /** Monotonic id used to sort opaque draws by pipeline before material/mesh/submesh. */
  id: number;
  info: CompiledShaderInfo;
  materialLayout: GPUBindGroupLayout;
  module: GPUShaderModule;
  litLayout: GPUPipelineLayout;
  depthLayout: GPUPipelineLayout;
  /** Sample count this pipeline bundle was created for. */
  sampleCount: number;
  /** Effective override key of the currently ready/pending color pipelines. */
  overrideKey: string;
  /** Effective override key currently compiling in the background, if any. */
  pendingOverrideKey: string | null;
  /** Static reachability of WGSL pipeline override constants. */
  reachable: ReachableOverrides;
  /** Forward HDR colour pipeline (1 colour target), null while initial async compile is in flight. */
  color: GPURenderPipeline | null;
  colorPending: boolean;
  /** Override key for which `color` already failed validation, preventing per-frame retry loops. */
  colorFailedKey: string | null;
  /** Forward HDR + `rgb10a2unorm` normals MRT pipeline (2 colour targets), compiled lazily on first SSR opaque pass. */
  colorMrt: GPURenderPipeline | null;
  colorMrtPending: boolean;
  /** Override key for which `colorMrt` already failed validation, preventing per-frame retry loops. */
  colorMrtFailedKey: string | null;
  /** Directional shadow pipeline (`depth32float`), compiled lazily on first directional shadow caster. */
  shadow: GPURenderPipeline | null;
  shadowPending: boolean;
  /** Local shadow pipeline (`depth16unorm`), compiled lazily on first local shadow caster. */
  localShadow: GPURenderPipeline | null;
  localShadowPending: boolean;
  /** Depth-normals prepass fallback pipeline, compiled lazily only when needed. */
  prepass: GPURenderPipeline | null;
  prepassPending: boolean;
  /** Depth-only prepass pipeline (no color attachment), compiled lazily on first depth prepass. */
  depthOnlyPrepass: GPURenderPipeline | null;
  depthOnlyPrepassPending: boolean;
  /** Drawn in the translucent pass, back to front. */
  translucent: boolean;
  /** Samples the captured HDR scene colour (`SceneColor_Sample`) in a dedicated refraction pass. */
  needsSceneColor: boolean;
  /** Tie-break order for co-located translucent draws (higher draws later). */
  translucentOrder: number;
  /** Whether the shader is eligible to cast shadows. */
  castsShadows: boolean;
  /** Whether the shader participates in the opaque depth prepass. */
  wantsPrepass: boolean;
  /** Whether the shader can run in a depth-only prepass (no colour attachment). */
  supportsDepthOnlyPrepass: boolean;
  /** Whether the shader exports `@fragment fn fsMrt` writing `@location(1)` normals. */
  supportsMrt: boolean;
  /** Whether its MRT colour pipeline tests the prepass depth without writing it ({@link testsPrepassDepth}). */
  mrtTestsPrepassDepth: boolean;
  /** Whether the shader's colour pipeline writes depth ({@link writesDepth}). */
  writesDepth: boolean;
  /** Optional compute pipeline for `meshBakeSource` cubemap baking. */
  bakePipeline: GPUComputePipeline | null;
  /** Group 0 bind group layout for {@link bakePipeline}. */
  bakeLayout: GPUBindGroupLayout | null;
}

/** Per-material one-shot baked cubemap state for `meshBakeSource` shaders (e.g. procedural planets/clouds). */
interface MeshBakeEntry {
  material: Material;
  pipelines: ShaderPipelines;
  paramsBuffer: GPUBuffer;
  size: number;
  mips: number;
  targets: 1 | 2;
  cube0: GPUTexture;
  cube0View: GPUTextureView;
  cube0LayerView: GPUTextureView;
  cube0FaceViews: GPUTextureView[][];
  cube1: GPUTexture | null;
  cube1View: GPUTextureView | null;
  cube1LayerView: GPUTextureView | null;
  cube1FaceViews: GPUTextureView[][] | null;
  bakeGroup: GPUBindGroup;
  bakedVersion: number;
  bakedInfo: CompiledShaderInfo | null;
  /** Material version currently being baked in-flight so repeated draws never reset `bakeSliceIndex` to 0. */
  targetMaterialVersion: number;
  dirty: boolean;
  queued: boolean;
  destroyed: boolean;
  /** Next progressive slice index for this cubemap bake (`>= bakeTotalSlices` when ready for mips). */
  bakeSliceIndex: number;
  /** Total number of `(face, band)` slices for {@link size}. */
  bakeTotalSlices: number;
  readonly byteSize: number;
  lastUsedFrame: number;
  lastUsedAt: number;
}

/** Per-submesh cached classification entry stored on `SpatialRecord.kept`. */
interface KeptSubmesh {
  submeshIndex: number;
  material: Material;
  materialData: MaterialRenderData;
  pipelines: ShaderPipelines;
  bin: DrawBin;
  materialVersion: number;
  hasTriggers: boolean;
  /** Cached trigger-attribute evaluation keyed by `(attrs.version, material.version)` to skip per-frame Map.get lookups. */
  triggerAttrVersion: number;
  triggerMatVersion: number;
  /** True while a triggered combo pipeline is still compiling async and temporarily falling back to `pipelines`. */
  triggerPending: boolean;
  resolvedPipelines: ShaderPipelines;
  resolvedBin: DrawBin;
}

interface MaterialRenderData {
  id: number;
  pipelines: ShaderPipelines;
  /** {@link ShaderRegistry.version} and the renderer's pipeline version the pipelines were resolved at. */
  registryVersion: number;
  pipelineVersion: number;
  bindGroup: GPUBindGroup;
  paramsBuffer: GPUBuffer;
  materialVersion: number;
  /** Bumped on numeric parameter uniform updates without rebuilding the bind group. */
  paramVersion: number;
  /** Bumped only when render state, shader pipeline, or bound texture views change. */
  stateVersion: number;
  /** Cached shader+texture state key to detect param-only updates. */
  stateKey: string;
  /** Last bound texture views for fine-grained bind-group reuse checks. */
  textureViews: GPUTextureView[];
  /** LRU usage handles for every texture bound by this material, refreshed once per frame on draw. */
  textureTokens: (TextureUsageToken | null)[];
  textureVersion: number;
  /** {@link TextureCache.invalidationVersion} when {@link bindGroup} was built (detects eviction/hot-reload). */
  invalidationVersion: number;
  /** Last renderer frame number that refreshed {@link textureTokens}. */
  lastTouchedFrame: number;
  /** Active baked mesh cubemap state when `meshBakeSource` is enabled on this material, or null. */
  meshBakeEntry: MeshBakeEntry | null;
  complete: boolean;
}

interface DrawItem {
  pipelines: ShaderPipelines;
  pipelineId: number;
  material: MaterialRenderData;
  materialResource: Material;
  mesh: GpuMesh;
  submesh: number;
  /** Selected mesh LOD level (0 = full detail). */
  lod: number;
  /** Persistent draw bin for O(N + B log B) counting-sort grouping. */
  bin: DrawBin | null;
  /** Slot index into `TransformBuffer` (`instances[slot]`), referenced by 4-byte `instanceIds`. */
  transformSlot: number;
  /**
   * The instance as the shaders read it (`Instance`, the pipeline's instanceStride): model matrix, tint, pick id and
   * selection, then the custom attribute slots. Built when dirty and written into {@link TransformBuffer}.
   */
  instance: Float32Array;
  /** {@link instance} as u32, for the pick id. */
  instanceU32: Uint32Array;
  /** What the custom attribute slots were resolved from, so unchanged objects skip resolving them again. */
  slotsFrom: { attributes: RenderAttributes | null; version: number; material: Material | null; materialVersion: number; info: CompiledShaderInfo | null };
  pickId: number;
  selected: number;
  attributes: RenderAttributes;
  sortKey: number;
  /** In the camera frustum and not shadows-only: drawn in the main pass. */
  visible: boolean;
  /** Renders into shadow maps. */
  caster: boolean;
  /** Drawn in the translucent pass. */
  translucent: boolean;
  /** Tie-break order for co-located translucent draws (higher draws later). */
  translucentOrder: number;
  /** Camera distance to the bounds center, for back-to-front sorting. */
  distance: number;
  /** Camera-relative bounding sphere, for shadow caster culling. */
  cx: number;
  cy: number;
  cz: number;
  radius: number;
}

/**
 * The materials a ModelRenderer's submeshes resolve to (override, model material, the model's fallback), kept while
 * the mesh, model version, override and material group stay the same, so the per-frame draw collection does not look
 * them up again for every submesh.
 */
interface ResolvedMaterials {
  /** The GPU mesh the materials were resolved for. */
  mesh: GpuMesh;
  /** The model it came from. */
  model: Model;
  /** {@link Model.version} at the time. */
  modelVersion: number;
  /** The renderer's material override at the time. */
  override: Material | null;
  /** The renderer's material group at the time. */
  group: string | null;
  /** Per submesh, its material (null for the default material). */
  materials: Array<Material | null>;
}

interface Batch {
  pipelines: ShaderPipelines;
  material: MaterialRenderData;
  mesh: GpuMesh;
  submesh: number;
  lod: number;
  firstInstance: number;
  count: number;
  /** The frame the depth prepass last drew this batch in (see {@link ShaderPipelines.mrtTestsPrepassDepth}). */
  prepassFrame: number;
}

/** Per-renderer tracking record in a scene's {@link SpatialIndex} and {@link TransformBuffer}. */
interface SpatialRecord {
  id: number;
  handle: SpatialHandle;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  /** Cached world center & radius in world space (for shadow/LOD queries without re-multiplying). */
  wx: number;
  wy: number;
  wz: number;
  radius: number;
  /** Cached transform components to detect movement cleanly without allocations. */
  px: number;
  py: number;
  pz: number;
  rx: number;
  ry: number;
  rz: number;
  rw: number;
  sx: number;
  sy: number;
  sz: number;
  /** Cached tint, selection, pick and mesh id for kept-slot invalidation. */
  tintR: number;
  tintG: number;
  tintB: number;
  tintA: number;
  selected: number;
  pickId: number;
  meshId: number;
  /** Monotonic version bumped whenever transform, tint, selection or pick changes. */
  transformVersion: number;
  /** Last LOD level chosen for 0.75 hysteresis continuity. */
  keptLod: number;
  /** Reusable per-submesh owner keys for `TransformBuffer.keptSlotFor` when customSlots > 0. */
  submeshSlotKeys: object[];
  /** Cached anchor-relative 4x4 model matrix, updated only on movement or sector anchor rebase. */
  modelMat: Float32Array;
  matAnchorX: number;
  matAnchorY: number;
  matAnchorZ: number;
  /** Direct pointer to the cached {@link KeptRecord} to avoid WeakMap lookups per object. */
  kept: KeptRecord<KeptSubmesh> | null;
  /** {@link Renderer.materialInvalidationVersion} when {@link kept} was built. */
  keptMaterialInvVersion: number;
  seenFrame: number;
  visibleFrame: number;
  /** Last frame this record was emitted as an off-frustum shadow caster (dedupes overlapping cascade/light queries). */
  shadowFrame: number;
  stillFrames: number;
  isStatic: boolean;
}

/** Per-scene static/dynamic SAH AABB spatial tree and lookup tables. */
interface SceneSpatialState {
  index: SpatialIndex;
  items: Array<ModelRenderer | null>;
  recordsById: Array<SpatialRecord | null>;
  freeIds: number[];
  records: Map<ModelRenderer, SpatialRecord>;
  queryResults: number[];
}

interface ResolvedView {
  position: Vector3;
  rotation: Rotation;
  verticalFov: number;
  zNear: number;
  /** Far plane distance; the projection is infinite, but the particle lighting froxels are sliced up to it. */
  zFar: number;
  background: Color;
  postObject: GameObject | null;
  /**
   * What the view's per-camera history (auto exposure, screen-space history) is kept on: the camera's GameObject
   * whether or not it post processes this frame, like the engine's per-SceneCamera tonemap system; null for the default.
   */
  historyObject: object | null;
  /**
   * A camera with EnablePostProcessing off: engine leaves its `AutoExposure` as its Tonemapping effect last set it and
   * keeps measuring, so exposure has settled on what the camera renders by the time post processing comes back.
   */
  postProcessingOff: boolean;
  /**
   * Whether the view post processes at all (its own effects and the scene's volumes). False for a camera with
   * EnablePostProcessing off, or whose post process stack is not built yet (see `CameraComponent.hasPostProcessStack`).
   */
  postProcess: boolean;
  /** The camera's render tag filter, or null when everything renders (see {@link RenderTagFilter}). */
  tags: RenderTagFilter | null;
  /** Draw the infinite anti-aliased editor ground grid on Z = 0. */
  grid: boolean;
  /** This frame's camera-relative frustum planes once the frame uniforms are written (the particle pass culls lines). */
  frustum?: Float64Array | null;
}

/**
 * Per-size render targets. Contract with post processing: after the main pass `hdr` holds the resolved,
 * single-sample HDR scene colour (rgba16float, TEXTURE_BINDING) and `depth` the resolved single-sample scene depth
 * (depth32float, reverse-Z: 1 at the near plane, 0 at infinity, TEXTURE_BINDING | RENDER_ATTACHMENT), whatever the
 * MSAA level. The multisampled targets the main pass draws into live in `Renderer.msaaTargets`.
 */
interface Targets {
  width: number;
  height: number;
  hdr: GPUTexture;
  hdrView: GPUTextureView;
  depth: GPUTexture;
  depthView: GPUTextureView;
  /** Lazily allocated HDR scene-colour copy for screen-space refraction (`needsSceneColor: true`). */
  refractionColor: GPUTexture | null;
  refractionColorView: GPUTextureView | null;
}

function srgbToLinear(v: number): number {
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/** Per material: the instance-attribute values it supplies (or the shader default), valid for one material version. */
const materialAttributeCache = new WeakMap<Material, { version: number; values: Map<string, readonly number[]> }>();

/**
 * The value an instance attribute takes when its object does not set it: the material's parameter, else the
 * shader's default. Resolved once per material version rather than parsed again for every drawn instance.
 */
function materialAttributeFallback(material: Material, name: string, fallback: number | readonly number[]): readonly number[] {
  let entry = materialAttributeCache.get(material);
  if (!entry || entry.version !== material.version) {
    entry = { version: material.version, values: new Map() };
    materialAttributeCache.set(material, entry);
  }

  let values = entry.values.get(name);
  if (!values) {
    values = materialValueToNumbers(material.params[name]) ?? (typeof fallback === "number" ? [fallback] : fallback);
    entry.values.set(name, values);
  }

  return values;
}

/**
 * The WebGPU forward renderer. Draws a Scene's ModelRenderers (instanced, frustum culled, camera
 * relative), its SkyBox2D, lights and the Gizmo line buffers, then bloom + tonemapping to the canvas.
 *
 * ```ts
 * const renderer = await Renderer.create(canvas);
 * renderer.render(scene);            // from the scene's main CameraComponent
 * renderer.render(scene, editorView); // from an explicit RenderView
 * const go = await renderer.pick(x, y);
 * ```
 */
export class Renderer {
  /** Objects drawn with an orange bounds outline (editor selection). */
  readonly selection = new Set<GameObject>();

  /** Draw oriented bounds around {@link selection}. */
  showSelectionBounds = true;

  /** Color used for selection outlines. */
  selectionColor = new Color(1, 0.6, 0.1, 1);

  /**
   * Flat ambient used only when a scene has no AmbientLight, no sun sky color and no sky envmap (an empty editor
   * scene); engine would render those black. Linear.
   */
  get defaultAmbient(): Color {
    const a = this.lighting.fallbackAmbient;
    return new Color(a.r, a.g, a.b, 1);
  }

  set defaultAmbient(value: Color) {
    this.lighting.fallbackAmbient = { r: value.r, g: value.g, b: value.b };
  }

  /** The view's lights, shadow maps and environment map (the engine's lighting, see `shaders/lighting.ts`). */
  readonly lighting: SceneLighting;

  /** Backing sample count for {@link msaaSamples}. */
  private _msaaSamples: number;
  /** Target MSAA sample count requested by {@link setMsaaSamples}, swapped in once async pipelines finish. */
  private targetMsaaSamples: 1 | 4;
  /** Sample count of an in-flight async MSAA transition, or null when no transition is pending. */
  private pendingMsaaSamples: 1 | 4 | null = null;
  /** Generation counter cancelling stale async MSAA transitions when toggled rapidly. */
  private msaaTransitionGen = 0;

  /** Main pass MSAA sample count: the engine's High and Ultra presets use 4x MSAA and no post AA. */
  get msaaSamples(): number {
    return this._msaaSamples;
  }

  /**
   * Switch the main pass MSAA sample count live (1 = off, 4 = 4x MSAA). Keeps rendering with the old MSAA pipelines
   * until the new sample-count batch finishes async compilation, then swaps atomically with zero main-thread stall.
   */
  setMsaaSamples(samples: 1 | 4): void {
    const clamped: 1 | 4 = samples === 4 ? 4 : 1;
    this.targetMsaaSamples = clamped;
    if (clamped === this._msaaSamples) {
      this.msaaTransitionGen++;
      this.pendingMsaaSamples = null;
      return;
    }
    if (clamped === this.pendingMsaaSamples)
      return;

    this.pendingMsaaSamples = clamped;
    const gen = ++this.msaaTransitionGen;
    const overrideState = this.currentOverrideState;
    const entries = [...this.shaderPipelines.entries()];
    const nextPipelines = new Map<string, ShaderPipelines>();
    const tasks: Array<Promise<unknown>> = [];

    for (const [name, oldEntry] of entries) {
      const nextEntry = this.createPipelineEntry(oldEntry.info, clamped, overrideState, false);
      nextPipelines.set(name, nextEntry);
      tasks.push(this.compileColorFamily(nextEntry, false));
      if (oldEntry.colorMrt || oldEntry.colorMrtPending)
        tasks.push(this.compileColorFamily(nextEntry, true));
      if (oldEntry.depthOnlyPrepass || oldEntry.depthOnlyPrepassPending)
        tasks.push(this.compileDepthOnlyPrepass(nextEntry));
      if (oldEntry.prepass || oldEntry.prepassPending)
        tasks.push(this.compilePrepass(nextEntry));
      // Shadow pipelines are single-sample and independent of main MSAA sampleCount: reuse them directly!
      nextEntry.shadow = oldEntry.shadow;
      nextEntry.shadowPending = oldEntry.shadowPending;
      nextEntry.localShadow = oldEntry.localShadow;
      nextEntry.localShadowPending = oldEntry.localShadowPending;
    }

    const skyTask = this.createSkyPipelineAsync(clamped);
    tasks.push(skyTask);

    void Promise.all(tasks).then(async () => {
      if (gen !== this.msaaTransitionGen || this.gpu.lost)
        return;

      const newSky = await skyTask;
      if (gen !== this.msaaTransitionGen || this.gpu.lost)
        return;

      this._msaaSamples = clamped;
      if (this.msaaTargets) {
        this.msaaTargets.colorTexture.destroy();
        this.msaaTargets.depth.destroy();
        this.msaaTargets = null;
      }

      // Merge any new shaders that registered during the async transition.
      for (const [name, currentEntry] of this.shaderPipelines) {
        if (!nextPipelines.has(name)) {
          const fresh = this.createPipelineEntry(currentEntry.info, clamped, this.currentOverrideState, true);
          fresh.shadow = currentEntry.shadow;
          fresh.localShadow = currentEntry.localShadow;
          nextPipelines.set(name, fresh);
        }
      }

      this.shaderPipelines.clear();
      for (const [name, entry] of nextPipelines)
        this.shaderPipelines.set(name, entry);

      this.sky = newSky;
      this.skyShaders.setSampleCount(clamped);
      this.screenSpace.invalidateNormals();
      this.pipelineVersion++;
    }).catch((error) => {
      Log.error(`Async MSAA transition to ${clamped}x failed: ${error instanceof Error ? error.message : error}`);
    }).finally(() => {
      if (gen === this.msaaTransitionGen)
        this.pendingMsaaSamples = null;
    });
  }

  /** Cap on the device pixel ratio used for the backbuffer. */
  maxPixelRatio = 2;

  /** Internal 3D render resolution scale multiplier (0.5 to 1.5; 1 = native). */
  private _renderScale = 1;

  /** Internal 3D render resolution scale multiplier (0.5 to 1.5; 1 = native). */
  get renderScale(): number {
    return this._renderScale;
  }

  set renderScale(value: number) {
    const clamped = Math.min(1.5, Math.max(0.5, Number.isFinite(value) ? value : 1));
    if (Math.abs(clamped - this._renderScale) < 1e-4)
      return;

    this._renderScale = clamped;
    this.lastResizeAt = -Infinity;
  }

  /** Debug per-pass GPU timing: set `gpuTiming.enabled` and read {@link RenderStats.gpuPasses} a few frames later. */
  readonly gpuTiming: GpuPassTimer;

  readonly stats: RenderStats;

  readonly textures: TextureCache;

  /** Graphics settings (engine `RenderSettings`): screen-space reflection and AO quality, contact shadows. */
  readonly settings: RenderSettings = defaultRenderSettings();

  /** Frame-budgeted GPU asset upload queue drained once per frame at the top of {@link render}. */
  readonly uploadQueue: UploadQueue;

  /** Pooled transient scratch textures (`pick`, `pickDepth`, `fogScratch`) with idle-frame eviction. */
  readonly transientPool: TransientTexturePool;

  /** Persistent `localStorage`-backed pipeline prewarm manifest. */
  readonly pipelineManifest = new PipelineManifest();

  /** The screen-space passes between the depth prepass and the opaque pass: depth chain, contact shadows and SSR. */
  readonly screenSpace: ScreenSpaceEffects;

  private readonly device: GPUDevice;
  /** Monotonic rendered frame counter for cache lifetimes, LRU stamps and sweeps. */
  private frameNumber = 0;
  /** Dynamic-offset group 0 layout for mesh, sky, grid, lines and pick passes (binding 0 dynamic uniform, 1 instances, 2 instanceIds). */
  private readonly frameLayout: GPUBindGroupLayout;
  /** Non-dynamic group 0 layout for ParticlePass, bound to the translucent slice of the frame uniform arena. */
  private readonly particleFrameLayout: GPUBindGroupLayout;
  /** Aligned byte stride of each slot in {@link frameArenaBuffer} (multiple of `minUniformBufferOffsetAlignment`, 512B). */
  private readonly frameSlotStride: number;
  /** Float stride of each slot in {@link frameArenaData}. */
  private readonly frameSlotFloats: number;
  /** Number of frame uniform slots currently allocated in {@link frameArenaBuffer}. */
  private frameArenaCapacity = 16;
  /** Consolidated CPU staging array for all frame uniform slots (main, prepass, translucent, cascades, local shadows). */
  private frameArenaData: Float32Array;
  /** Consolidated dynamic-offset GPU uniform buffer for all frame views. */
  private frameArenaBuffer: GPUBuffer;
  /** Main view frame uniform subarray (slot 0 of {@link frameArenaData}). */
  private frameData: Float32Array;
  /** Cached view over {@link frameData}'s view-projection matrix to avoid per-frame subarray allocations. */
  private viewProjSub: Float32Array;
  /** Cached view over {@link frameData}'s inverse view-projection matrix to avoid per-frame subarray allocations. */
  private invViewProjSub: Float32Array;
  /** Reusable 1-element dynamic offset buffer for zero-allocation `pass.setBindGroup(0, ..., offset, 0, 1)`. */
  private readonly dynamicOffset = new Uint32Array(1);
  /** Sector-anchor persistent transform storage + `u32` `InstanceIds` indirection ring. */
  private readonly transformBuffer = new TransformBuffer({ initialKeptEntries: 512, initialInstanceIds: 4096 });
  /** Sector-anchor mirror of {@link transformBuffer}'s anchor for `Matrix4.fromTRSOffset` (updated only on rebase). */
  private anchorVec = new Vector3(0, 0, 0);
  /** Persistent draw bin table for O(N + B log B) counting-sort scatter grouping. */
  private readonly drawBins = new DrawBinTable();
  /** Reused `BinRun` output array for {@link drawBins}. */
  private readonly binRuns: BinRun[] = [];
  /** Bound item->bin lookup for `drawBins.groupByBin` without per-frame closure allocations. */
  private readonly getItemBin = (index: number) => this.drawItems[index].bin!;
  /** Per-scene static/dynamic SAH AABB spatial trees. */
  private readonly spatialCaches = new WeakMap<Scene, SceneSpatialState>();
  /** Reusable frustum spatial query object for {@link SpatialIndex.queryClassified}. */
  private readonly scratchFrustumQuery = new FrustumSpatialQuery(new Float64Array(20), 5);
  /** Reusable world-space AABB query for shadow cascade & local light caster collection. */
  private readonly scratchBoxQuery = new AabbSpatialQuery(0, 0, 0, 0, 0, 0);
  /** Highest frame-arena slot dirtied this frame (-1 when none), flushed in a single writeBuffer before submit. */
  private maxDirtyFrameSlot = -1;
  /** Shared Group 1 material bind group layouts keyed by `${textureCount}:${meshBakeTargets}`. */
  private readonly materialLayouts = new Map<string, GPUBindGroupLayout>();
  /** Active one-shot baked mesh cubemaps by material, evicted after 180 idle frames. */
  private readonly meshBakes = new Map<Material, MeshBakeEntry>();
  /** Dirty mesh bakes queued during {@link collectDraws} to execute before the main pass. */
  private readonly pendingMeshBakes: MeshBakeEntry[] = [];
  /** 1x1x6 black fallback cubemap view bound when `BakeEnabled <= 0.5` on a `meshBakeSource` shader. */
  private fallbackCubeTexture: GPUTexture | null = null;
  private fallbackCubeView: GPUTextureView | null = null;
  /** Lazily created bilinear mip-generation pipelines for baked mesh cubemaps. */
  private mipBlitLayout: GPUBindGroupLayout | null = null;
  private mipBlitPipelineF16: GPURenderPipeline | null = null;
  private mipBlitPipelineU8: GPURenderPipeline | null = null;
  /** Number of existing `spatial.records` seen during the current frame's `syncModelRenderer` scan. */
  private collectSeenExisting = 0;
  /** Reusable scratch fields and bound writers for zero-closure `TransformBuffer.keptSlotFor` updates. */
  private slotRec: SpatialRecord | null = null;
  private slotPickId = 0;
  private slotItem: DrawItem | null = null;
  private slotInfo: CompiledShaderInfo | null = null;
  private slotStrideFloats = INSTANCE_BASE_FLOATS;
  private readonly writeBaseInstance = (dst: Float32Array, dstU32: Uint32Array, off: number): void => {
    const rec = this.slotRec!;
    const m = rec.modelMat;
    dst[off] = m[0]; dst[off + 1] = m[1]; dst[off + 2] = m[2]; dst[off + 3] = m[3];
    dst[off + 4] = m[4]; dst[off + 5] = m[5]; dst[off + 6] = m[6]; dst[off + 7] = m[7];
    dst[off + 8] = m[8]; dst[off + 9] = m[9]; dst[off + 10] = m[10]; dst[off + 11] = m[11];
    dst[off + 12] = m[12]; dst[off + 13] = m[13]; dst[off + 14] = m[14]; dst[off + 15] = m[15];
    dst[off + 16] = rec.tintR;
    dst[off + 17] = rec.tintG;
    dst[off + 18] = rec.tintB;
    dst[off + 19] = rec.tintA;
    dstU32[off + 20] = this.slotPickId;
    dst[off + 21] = rec.selected;
    dst[off + 22] = 0;
    dst[off + 23] = 0;
  };
  private readonly writeCustomInstance = (dst: Float32Array, dstU32: Uint32Array, off: number): void => {
    const rec = this.slotRec!;
    const inst = this.itemInstance(this.slotItem!, this.slotInfo!);
    const m = rec.modelMat;
    dst[off] = m[0]; dst[off + 1] = m[1]; dst[off + 2] = m[2]; dst[off + 3] = m[3];
    dst[off + 4] = m[4]; dst[off + 5] = m[5]; dst[off + 6] = m[6]; dst[off + 7] = m[7];
    dst[off + 8] = m[8]; dst[off + 9] = m[9]; dst[off + 10] = m[10]; dst[off + 11] = m[11];
    dst[off + 12] = m[12]; dst[off + 13] = m[13]; dst[off + 14] = m[14]; dst[off + 15] = m[15];
    dst[off + 16] = rec.tintR;
    dst[off + 17] = rec.tintG;
    dst[off + 18] = rec.tintB;
    dst[off + 19] = rec.tintA;
    dstU32[off + 20] = this.slotPickId;
    dst[off + 21] = rec.selected;
    dst[off + 22] = 0;
    dst[off + 23] = 0;
    const stride = this.slotStrideFloats;
    for (let i = 24; i < stride; i++)
      dst[off + i] = inst[i];
  };
  /** Active screen-size culler for the main perspective view. */
  private mainSizeCull = SizeCull.disabled();
  /** Cached main view `tan(fov/2)` and viewport width for LOD selection. */
  private mainTanHalfFov = 0.57735;
  private mainScreenWidth = 1920;
  /** Reusable per-face caster index buckets for 6-face point light group culling. */
  private readonly pointFaceOrders: number[][] = [[], [], [], [], [], []];
  /** Reusable 6-face plane references for {@link cullPointLightGroup}. */
  private readonly pointFacePlanes: Float64Array[] = new Array(6);
  /** Single dynamic-offset group 0 bind group shared across main, prepass, translucent, cascades, local shadows and pick. */
  private frameBindGroup: GPUBindGroup;
  /** Non-dynamic group 0 bind group fixed to slot {@link FRAME_SLOT_TRANSLUCENT} for {@link ParticlePass}. */
  private particleFrameBindGroup: GPUBindGroup;
  private readonly materialSampler: GPUSampler;
  private readonly linearClampSampler: GPUSampler;
  /** Equirectangular sky sampler: wraps horizontally across the azimuth meridian and clamps at the poles. */
  private readonly equirectSkySampler: GPUSampler;
  private readonly shaderPipelines = new Map<string, ShaderPipelines>();
  /** Hotloaded shaders whose pipelines are still validating (or failed to): drawn with the previous pipelines. */
  private readonly pendingShaders = new WeakSet<CompiledShaderInfo>();
  private readonly pickPipelines = new Map<number, GPURenderPipeline>();
  private readonly defaultMaterial = Material.create("default", "shaders/complex.shader");
  /** Monotonic id generator for {@link ShaderPipelines.id}. */
  private nextPipelineId = 1;
  /** Active WGSL pipeline override specialization state for the current frame. */
  private currentOverrideState: PipelineOverrideState = {
    ...DEFAULT_LIGHTING_OVERRIDES,
    key: lightingOverrideKey(DEFAULT_LIGHTING_OVERRIDES),
  };
  /** Reusable staging buffer for packing material uniform params without per-update allocations. */
  private materialParamScratch = new Float32Array(128);
  /** Count of async pipeline compiles currently in flight (for diagnostics). */
  private pipelinesPending = 0;

  private sky: { pipeline: GPURenderPipeline; layout: GPUBindGroupLayout; bindGroup: GPUBindGroup | null; view: GPUTextureView | null };
  /** Skies whose material uses a sky shader (procedural skies such as the engine's `atmosphere_sky.shader`). */
  private readonly bakeSlices: BakeSliceDispatcher;
  private readonly integratedGpu: boolean;
  private readonly bakeSlicesPerFrame: number;
  private readonly skyShaders: SkyShaderPass;
  /** Post processing after the main pass: fog, bloom, exposure, tonemapping and the engine post effects (see `post/`). */
  readonly post: PostProcessPipeline;
  /** Particle sprites, SpriteRenderers and LineRenderers, drawn after the main pass (see `particles/`). */
  readonly particles: ParticlePass;
  private readonly lines: { depthTested: GPURenderPipeline; overlay: GPURenderPipeline; buffer: GPUBuffer; capacity: number };
  /** Infinite procedural ground grid pipeline for editor viewports, created lazily on first use. */
  private gridPipeline: GPURenderPipeline | null = null;
  /** HDR/MSAA variant of the editor grid pipeline, drawn before refraction snapshots so the grid bends through refractive meshes. */
  private gridHdrPipeline: { pipeline: GPURenderPipeline; sampleCount: number } | null = null;
  private targets: Targets | null = null;

  private readonly drawItems: DrawItem[] = [];
  private drawCount = 0;
  /** Reused main-pass batch array populated by {@link buildBatches}. */
  private readonly mainBatches: Batch[] = [];
  private lastBatches: Batch[] = [];
  /** Pooled {@link Batch} objects reused across main and shadow passes each frame. */
  private readonly batchPool: Batch[] = [];
  /** Number of {@link batchPool} entries handed out this frame. */
  private batchPoolCount = 0;
  private readonly shadowBatches: Batch[][] = [];
  /** Each local shadow view's caster batches. */
  private readonly localShadowBatches: Batch[][] = [];
  private readonly drawOrder: number[] = [];
  private readonly translucentOrder: number[] = [];
  /** This frame's shadow casters (draw item indices), grouped by bin. */
  private readonly casterOrder: number[] = [];
  /** Bound draw-order comparator so translucent sorting allocates no closure per frame. */
  private readonly compareDrawIndex = (a: number, b: number) => compareDraws(this.drawItems[a], this.drawItems[b]);
  /** Reusable CPU staging buffer for gizmo line vertices (7 floats per vertex). */
  private lineScratch = new Float32Array(256 * 7);
  /** Reusable input object for {@link ScreenSpaceEffects}. */
  private readonly scratchScreenSpaceInput: ScreenSpaceInput = {
    width: 0,
    height: 0,
    depth: null as unknown as GPUTexture,
    msaaSamples: 1,
    viewProjection: null as unknown as Float32Array,
    inverseViewProjection: null as unknown as Float32Array,
    position: Vector3.zero,
    zNear: 1,
    historyKey: null as unknown as object,
    reflectionRatio: 0,
    contactShadows: null,
  };
  /** Reusable sun direction tuple for post-processing input. */
  private readonly scratchPostSunDir: [number, number, number] = [0, 0, 0];
  /** Reusable sun colour tuple for post-processing input. */
  private readonly scratchPostSunColor: [number, number, number] = [0, 0, 0];
  /** Reusable input object for {@link PostProcessPipeline.render}. */
  private readonly scratchPostInput: PostProcessInput = {
    scene: null as unknown as Scene,
    effectsFrom: null,
    volumes: true,
    historyKey: null as unknown as object,
    keepExposure: false,
    color: null as unknown as GPUTexture,
    depth: null,
    bloomLayer: null,
    output: null as unknown as GPUTextureView,
    position: Vector3.zero,
    rotation: Rotation.identity,
    verticalFov: 60,
    zNear: 1,
    viewProjection: null as unknown as Float32Array,
    inverseViewProjection: null as unknown as Float32Array,
    lighting: {
      sunDirection: [0, 0, 0],
      sunColor: [0, 0, 0],
      sunFogStrength: 1,
    },
    time: 0,
    deltaTime: 0,
  };
  /** Reusable resolved view struct to avoid per-frame allocations in {@link resolveView}. */
  private readonly scratchView: ResolvedView = {
    position: Vector3.zero,
    rotation: Rotation.identity,
    verticalFov: 60,
    zNear: 1,
    zFar: 100000,
    background: DEFAULT_VIEW_BG,
    postObject: null,
    historyObject: null,
    postProcessingOff: false,
    postProcess: true,
    tags: null,
    grid: false,
  };
  /** Reusable lighting view input for {@link SceneLighting.update}. */
  private readonly scratchLightingView: LightingView = {
    position: Vector3.zero,
    rotation: Rotation.identity,
    verticalFov: 60,
    aspect: 1,
    zNear: 1,
    viewportWidth: 1,
    viewportHeight: 1,
    tags: null,
  };
  /** Reusable sun direction tuple for {@link scratchFogInput}. */
  private readonly scratchFogSunDir: [number, number, number] = [0, 0, 0];
  /** Reusable sun colour tuple for {@link scratchFogInput}. */
  private readonly scratchFogSunColor: [number, number, number] = [0, 0, 0];
  /** Reusable volumetric fog view input to avoid per-frame allocations in {@link prepareFog}. */
  private readonly scratchFogInput: FogViewInput = {
    scene: null as unknown as Scene,
    position: Vector3.zero,
    rotation: Rotation.identity,
    verticalFov: 60,
    aspect: 1,
    zNear: 1,
    sunDirection: [0, 0, 0],
    sunColor: [0, 0, 0],
    textures: null as unknown as TextureCache,
    sky: undefined,
    sunFogStrength: undefined,
  };
  /** Reusable screen-space pass summary object. */
  private readonly scratchScreenResult: { prepassed: boolean; history: ReflectionHistory | null; writeNormalsMrt: boolean; historyKey: object | null } = {
    prepassed: false,
    history: null,
    writeNormalsMrt: false,
    historyKey: null,
  };
  /** Reusable clear colour descriptors for {@link mainPass}. */
  private readonly scratchClearColor = { r: 0, g: 0, b: 0, a: 0 };
  private readonly scratchHistoryClearColor = { r: 0, g: 0, b: 0, a: 1 };
  /** Whether the current frame's main batches contain any opaque, non-refractive translucent, or refractive draws. */
  private hasOpaque = false;
  private hasTranslucent = false;
  private hasRefraction = false;
  /** True when any translucent batch this frame has `depthWrite: true` (disables `depthReadOnly` on Sky+Translucent). */
  private hasTranslucentDepthWrite = false;
  /** Whether {@link modeFrames}[1] (translucent/particle frame uniform) has been uploaded for the current frame. */
  private modeFrame1Uploaded = false;
  /** Active camera found during {@link resolveView}'s zero-allocation scan. */
  private foundCamera: CameraComponent | null = null;
  /** Bound main-camera visitor to avoid per-frame array/closure allocations. */
  private readonly visitMainCamera = (c: CameraComponent) => {
    if (!c.isMainCamera)
      return;
    if (!this.foundCamera || c.priority > this.foundCamera.priority)
      this.foundCamera = c;
  };
  /** Active tag filter and result for {@link visibleSky}'s zero-allocation scan. */
  private skySearchTags: RenderTagFilter | null = null;
  private foundSky: SkyBox2D | undefined = undefined;
  /** Bound skybox visitor to avoid per-frame array/closure allocations. */
  private readonly visitVisibleSky = (sky: SkyBox2D) => {
    if (this.foundSky !== undefined)
      return;
    if (!this.skySearchTags || this.skySearchTags.passes(sky.gameObject))
      this.foundSky = sky;
  };
  /** Context fields for {@link visitModelRenderer} during {@link collectDraws}. */
  private collectTags: RenderTagFilter | null = null;
  private collectCam: Vector3 = Vector3.zero;
  private collectShadows = false;
  /** The draws a SceneCustomObject issued while it rendered, reused. */
  private readonly customDraws: CustomDraw[] = [];
  /** Each custom object GpuBuffer's GPU copy and the CPU staging it is packed in. */
  private readonly customBuffers = new WeakMap<GpuBuffer<unknown>, { buffer: GPUBuffer; staging: ArrayBuffer; version: number }>();
  /** The mesh wrapping each custom vertex and index buffer pair; its submeshes are this frame's draw ranges. */
  private readonly customMeshes = new WeakMap<GpuBuffer<Vertex>, Map<GpuBuffer<number>, { mesh: GpuMesh; frame: number }>>();
  /** Counts frames, so custom meshes clear last frame's draw ranges. */
  private customFrame = 0;
  /** Ids of custom meshes, apart from uploaded models' (draw batching keys on the mesh). */
  private nextCustomMeshId = 1 << 30;
  private msaaTargets: { width: number; height: number; colorTexture: GPUTexture; color: GPUTextureView; depth: GPUTexture; depthView: GPUTextureView; resolveBindGroup: GPUBindGroup } | null = null;
  /** Timestamp (ms) of the last live canvas resize reallocation, to debounce rapid window drag resizing. */
  private lastResizeAt = -Infinity;
  /** Last observed {@link Fullscreen.changeCount}, used to bypass resize debouncing on fullscreen transitions. */
  private lastFullscreenChange = -1;
  /** The canvas's CSS size, read again only after a resize (reading it forces a style and layout pass). */
  private readonly canvasSize = new ElementSize();
  private readonly depthResolve: { pipeline: GPURenderPipeline; layout: GPUBindGroupLayout };
  private readonly pickObjects = new Map<number, GameObject>();
  /** Each ModelRenderer's resolved submesh materials (see {@link ResolvedMaterials}). */
  private readonly resolvedMaterials = new WeakMap<ModelRenderer, ResolvedMaterials>();
  /** Submesh materials of renderers with slot overrides, which are resolved every frame. */
  private readonly materialScratch: Array<Material | null> = [];
  /** Bumped whenever a shader's pipelines are replaced (a hotload validated), so cached materials re-resolve. */
  private pipelineVersion = 0;
  /** Bumped whenever {@link invalidate}, {@link releaseMeshBake}, or {@link releaseTransientCaches} drops material state. */
  private materialInvalidationVersion = 0;
  /** Set by {@link resolveTriggerPipelines} when falling back to base pipelines while a trigger variant compiles async. */
  private lastTriggerPending = false;
  private readonly pickIds = new WeakMap<GameObject, number>();
  private nextPickId = 1;
  private nextMaterialId = 1;

  private readonly viewMatrix = new Matrix4();
  private readonly projectionMatrix = new Matrix4();
  private readonly viewProjection = new Matrix4();
  private readonly inverseViewProjection = new Matrix4();
  private readonly frustum = new Float64Array(20);
  private readonly scratchModel = new Matrix4();
  /** Render attributes of {@link Gizmo.draw} models, which have none of their own. */
  private readonly gizmoAttributes = new RenderAttributes();

  private constructor(
    readonly gpu: GpuContext,
    lighting: SceneLighting,
    msaaSamples: number,
    sharedTextures: TextureCache | null = null,
    sharedUploadQueue: UploadQueue | null = null,
  ) {
    const device = gpu.device;
    this.device = device;
    this.uploadQueue = sharedUploadQueue ?? new UploadQueue();
    this.transientPool = new TransientTexturePool(device);
    this.textures = sharedTextures ?? new TextureCache(device, { uploadQueue: this.uploadQueue, settings: this.settings });
    if (!sharedTextures) {
      this.textures.setUploadQueue(this.uploadQueue);
      this.textures.setSettings(this.settings);
      AssetWorkers.shared?.setBackpressureGate(() => this.uploadQueue.waitForReadAheadRoom());
    }
    this.materialData = sharedTextures ? new WeakMap() : null;
    this.lighting = lighting;
    this._msaaSamples = msaaSamples;
    this.targetMsaaSamples = msaaSamples === 4 ? 4 : 1;
    this.gpuTiming = new GpuPassTimer(device);
    this.stats = {
      drawCalls: 0,
      instances: 0,
      culled: 0,
      triangles: 0,
      frameMs: 0,
      gpuMs: 0,
      gpuPasses: this.gpuTiming.passes,
      ...createRenderCensus(),
    };

    const minAlign = Math.max(256, device.limits?.minUniformBufferOffsetAlignment || 256);
    const frameBytes = FrameLayout.size * 4;
    this.frameSlotStride = Math.ceil(frameBytes / minAlign) * minAlign;
    this.frameSlotFloats = this.frameSlotStride / 4;
    this.frameArenaData = new Float32Array(this.frameArenaCapacity * this.frameSlotFloats);
    this.frameData = this.frameArenaData.subarray(0, FrameLayout.size);
    this.viewProjSub = this.frameData.subarray(FrameLayout.viewProj, FrameLayout.viewProj + 16);
    this.invViewProjSub = this.frameData.subarray(FrameLayout.invViewProj, FrameLayout.invViewProj + 16);
    this.scratchScreenSpaceInput.viewProjection = this.viewProjSub;
    this.scratchScreenSpaceInput.inverseViewProjection = this.invViewProjSub;
    this.scratchPostInput.viewProjection = this.viewProjSub;
    this.scratchPostInput.inverseViewProjection = this.invViewProjSub;

    this.frameLayout = device.createBindGroupLayout({
      label: "frame",
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: frameBytes } },
        { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
      ],
    });
    this.particleFrameLayout = device.createBindGroupLayout({
      label: "particle frame",
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
      ],
    });

    this.frameArenaBuffer = this.createFrameArenaBuffer(this.frameArenaData.byteLength);
    // Ensure TransformBuffer's GPU storage buffers exist with non-zero size before creating group 0 bind groups.
    this.transformBuffer.upload(device);
    this.frameBindGroup = this.createFrameBindGroup();
    this.particleFrameBindGroup = this.createParticleFrameBindGroup();
    for (let i = 0; i < 4; i++)
      this.shadowBatches.push([]);

    this.screenSpace = new ScreenSpaceEffects(device);

    this.depthResolve = this.createDepthResolvePipeline();

    this.materialSampler = device.createSampler({ label: "material", addressModeU: "repeat", addressModeV: "repeat", magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", maxAnisotropy: 8 });
    this.linearClampSampler = device.createSampler({ label: "linear clamp", magFilter: "linear", minFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
    this.equirectSkySampler = device.createSampler({ label: "sky equirect", magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "repeat", addressModeV: "clamp-to-edge" });

    this.sky = this.createSkyPipeline();
    this.bakeSlices = new BakeSliceDispatcher(device);
    this.integratedGpu = isIntegratedGpu(gpu.adapter);
    // Integrated GPUs (e.g. Intel Gen12LP) pace 2 slices/frame with strict 1-frame GPU fence backpressure to avoid
    // Windows' 2s TDR timeout; discrete GPUs finish cubemaps in 2-3 frames at full pipelined frame rate.
    this.bakeSlicesPerFrame = this.integratedGpu ? 2 : 24;
    this.skyShaders = new SkyShaderPass(
      device,
      this.textures,
      {
        frameLayout: this.frameLayout,
        lightingLayout: this.lighting.layout,
        colorFormat: HDR_FORMAT,
        depthFormat: DEPTH_FORMAT,
        sampleCount: msaaSamples,
        materialSampler: this.materialSampler,
        maxBakeSize: this.integratedGpu ? 1024 : 0,
        slicesPerFrame: this.bakeSlicesPerFrame,
      },
      this.bakeSlices,
    );
    this.post = new PostProcessPipeline(device, gpu.canvasFormat, this.textures);
    this.particles = new ParticlePass(device, this.particleFrameLayout, lighting.layout, this.textures, HDR_FORMAT, DEPTH_FORMAT);
    this.lines = this.createLinePipelines();
    Renderer.liveRenderers.add(new WeakRef(this));
  }

  /** Live renderer instances tracked weakly so resource teardown (e.g. `Planet.onDestroy`) frees cubemap bakes immediately. */
  private static readonly liveRenderers = new Set<WeakRef<Renderer>>();

  static {
    (globalThis as Record<symbol, unknown>)[RELEASE_MATERIAL_BAKE_KEY] = (material: Material): void => {
      Renderer.releaseMaterialBake(material);
    };
  }

  /** Release any baked mesh cubemaps cached for `material` across all live renderers. */
  static releaseMaterialBake(material: Material): void {
    for (const ref of Renderer.liveRenderers) {
      const renderer = ref.deref();
      if (!renderer) {
        Renderer.liveRenderers.delete(ref);
        continue;
      }
      renderer.releaseMeshBake(material);
    }
  }

  /**
   * Create a renderer for `canvas`. Throws {@link WebGPUUnavailableError} without WebGPU. `msaaSamples` is 4 (the engine's
   * High preset) or 1.
   */
  static async create(canvas: HTMLCanvasElement, options: { msaaSamples?: 1 | 4 } = {}): Promise<Renderer> {
    const gpu = await createGpuContext(canvas);
    gpu.stage = "init:lighting";
    const lighting = await SceneLighting.create(gpu.device);
    gpu.stage = "init:renderer";
    const renderer = new Renderer(gpu, lighting, options.msaaSamples ?? 4);
    gpu.stage = "init:prewarm-core";
    await renderer.prewarmCorePipelines();
    void renderer.prewarmFromManifest();
    Renderer.main ??= renderer;
    // Something draws now, so gizmo calls are kept (they are dropped on the dedicated server).
    Gizmo.enabled = true;
    return renderer;
  }

  /** The first renderer created: the game view. Secondary renderers (UI ScenePanels) share its GPU device. */
  static main: Renderer | null = null;

  /**
   * A renderer drawing into another canvas on `primary`'s GPU device, sharing its texture cache and GPU meshes but
   * with its own lighting, render targets and post-processing history (UI ScenePanels, previews). Its targets follow
   * {@link targetSize} when set, else the canvas size.
   */
  static async createSecondary(primary: Renderer, canvas: HTMLCanvasElement, options: { msaaSamples?: 1 | 4 } = {}): Promise<Renderer> {
    const context = canvas.getContext("webgpu");
    if (!context)
      throw new WebGPUUnavailableError("Could not create a WebGPU canvas context.");

    const base = primary.gpu;
    const alphaMode: GPUCanvasAlphaMode = "premultiplied";
    const canvasUsage = GPUTextureUsage.RENDER_ATTACHMENT;
    context.configure({ device: base.device, format: base.canvasFormat, alphaMode, usage: canvasUsage });
    const gpu: GpuContext = {
      adapter: base.adapter,
      device: base.device,
      canvas,
      context,
      canvasFormat: base.canvasFormat,
      alphaMode,
      canvasUsage,
      hasShaderF16: base.hasShaderF16,
      hasSubgroups: base.hasSubgroups,
      hasIndirectFirstInstance: base.hasIndirectFirstInstance,
      get lost() {
        return base.lost;
      },
      set lost(value: boolean) {
        base.lost = value;
      },
    };
    const lighting = await SceneLighting.create(base.device);
    const renderer = new Renderer(gpu, lighting, options.msaaSamples ?? primary.msaaSamples as 1 | 4, primary.textures, primary.uploadQueue);
    Object.assign(renderer.settings, primary.settings);
    Object.assign(renderer.lighting.shadowSettings, primary.lighting.shadowSettings);
    renderer.maxPixelRatio = primary.maxPixelRatio;
    renderer.renderScale = primary.renderScale;
    renderer.transparentOutput = true;
    await renderer.prewarmCorePipelines();
    return renderer;
  }

  /**
   * Render target size in device pixels, overriding the canvas size (a ScenePanel renders at its on-screen size, which
   * a scaled UI makes differ from the canvas's CSS size). Null follows the canvas.
   */
  targetSize: { width: number; height: number } | null = null;

  /** Per-renderer material GPU state for secondary renderers, so they do not rebuild the primary's every frame. */
  private materialData: WeakMap<Material, MaterialRenderData> | null;

  /** Called after every frame's final image is written, with the encoder still open (see {@link CompositeFrame}). */
  readonly compositeListeners = new Set<(frame: CompositeFrame) => void>();

  /** Whether the canvas is premultiplied and a transparent camera background shows the page through. */
  private transparentOutput = false;

  /** Writes coverage alpha for transparent backgrounds, created on first use. */
  private outputAlpha: OutputAlphaPass | null = null;

  /** The frame handed to composite listeners, refilled every frame. */
  private compositeFrame: { -readonly [K in keyof CompositeFrame]: CompositeFrame[K] } | null = null;

  /** The canvas size in device pixels as of the last frame. */
  get size(): Vector2 {
    return new Vector2(this.targets?.width ?? 0, this.targets?.height ?? 0);
  }

  /** Maximum 2D texture dimension supported by this GPU device. */
  get maxTextureDimension(): number {
    return this.device.limits.maxTextureDimension2D || 8192;
  }

  /** Submitted GPU frames not yet acknowledged by `device.queue.onSubmittedWorkDone()`. */
  private inFlightFrames = 0;
  /** Wall-clock timestamp (ms) of the current frame, for time-based GPU cache eviction. */
  private frameTimeMs = 0;

  /**
   * True when the GPU queue already has {@link MAX_FRAMES_IN_FLIGHT} frames pending completion, 2 frames while cold
   * async pipeline compilation is active, or 1 frame on integrated GPUs while a progressive cubemap bake is active
   * (so slow laptop iGPUs wait for each bake slice to finish and never hit Windows' 2-second TDR timeout).
   */
  get isGpuBusy(): boolean {
    if (this.integratedGpu && this.pendingBakes > 0 && this.inFlightFrames >= 1)
      return true;
    return this.inFlightFrames >= MAX_FRAMES_IN_FLIGHT || (this.pipelinesPending > 0 && this.inFlightFrames >= 2);
  }

  /** Number of procedural cubemap bakes (sky + planet/cloud meshes) still progressively finishing across frames. */
  get pendingBakes(): number {
    return (this.skyShaders.hasPendingBake ? 1 : 0) + this.pendingMeshBakes.length;
  }

  /** Render one frame of `scene` from its main camera, or from `view` when given. */
  render(scene: Scene, view?: CameraComponent | RenderView): void {
    if (this.gpu.lost)
      return;

    const started = performance.now();
    const targets = this.ensureTargets();
    if (!targets)
      return;

    const output = this.currentSwapchainTexture();
    if (!output)
      return;

    scene.preRender();

    this.frameNumber++;
    this.frameTimeMs = started;
    this.textures.beginFrame(this.frameNumber);
    this.lighting.settledCasters.tick(Time.now);

    const resolved = this.resolveView(scene, view, targets);
    this.stats.drawCalls = 0;
    this.stats.instances = 0;
    this.stats.culled = 0;
    this.stats.triangles = 0;
    resetRenderCensus(this.stats);

    const encoder = this.device.createCommandEncoder({ label: "frame" });
    this.gpuTiming.instrument(encoder);

    const uploadResult = this.uploadQueue.drain(this.device, encoder);
    this.stats.uploadBudgetDeferred = uploadResult.remainingTasks;

    if (resolved) {
      this.modeFrame1Uploaded = false;
      this.maxDirtyFrameSlot = -1;
      const sky = this.visibleSky(scene, resolved);
      this.gpu.stage = `frame:${this.frameNumber}:sky-bake`;
      const bakedSky = this.skyShaders.prepare(sky);
      this.writeFrameUniforms(scene, resolved, targets, bakedSky, sky);
      this.collectDraws(scene, resolved, targets);
      this.lastBatches = this.buildBatches();
      this.uploadInstances();
      if (this.pendingMeshBakes.length > 0 && !this.skyShaders.hasPendingBake) {
        this.gpu.stage = `frame:${this.frameNumber}:mesh-bake`;
        this.runPendingMeshBakes();
      }
      if (this.drawCount > 0) {
        this.gpu.stage = `frame:${this.frameNumber}:shadows`;
        this.shadowPass(encoder);
      }
      this.gpu.stage = `frame:${this.frameNumber}:fog`;
      this.prepareFog(encoder, scene, resolved, targets, sky);
      // Run clustered light compute culling before screen-space and main passes so lighting.bindGroup is up-to-date.
      this.lighting.cullClusters(encoder);
      this.gpu.stage = `frame:${this.frameNumber}:screen-space`;
      const screen = this.screenSpacePass(encoder, resolved, targets);
      this.gpu.stage = `frame:${this.frameNumber}:main`;
      this.mainPass(encoder, scene, resolved, targets, screen, sky);
      // The translucent frame (renderMode.y), so sprites fog themselves at their own depth like translucent meshes.
      if (this.particles.hasSceneObjects(scene))
        this.ensureModeFrame1();
      resolved.frustum = this.frustum;
      this.stats.drawCalls += this.particles.render(encoder, scene, resolved, this.particleFrameBindGroup, this.lighting.bindGroup, targets);
      this.compositePass(encoder, scene, targets, resolved, output);
      this.gpu.stage = `frame:${this.frameNumber}:post`;
      this.finishOutput(encoder, scene, targets, resolved, output, sky);
      this.lighting.flushUniform();
      this.flushFrameArena();
    } else {
      this.mainBatches.length = 0;
      this.lastBatches = this.mainBatches;
      this.hasOpaque = false;
      this.hasTranslucent = false;
      this.hasRefraction = false;
      this.hasTranslucentDepthWrite = false;
      this.clearCanvas(encoder, output);
    }

    this.gpuTiming.resolve(encoder);
    this.gpu.stage = `frame:${this.frameNumber}:submit`;
    this.device.queue.submit([encoder.finish()]);
    this.uploadQueue.notifySubmitted();
    this.transientPool.endRender();
    if (this.meshBakes.size > 0 && (this.frameNumber % 60 === 0 || this.meshBakes.size > MESH_BAKE_MAX_ENTRIES))
      this.evictIdleMeshBakes();
    if (this.frameNumber % 120 === 0 && this.pipelineManifest.dirty)
      this.pipelineManifest.flush();
    if (typeof this.device.queue.onSubmittedWorkDone === "function") {
      this.inFlightFrames++;
      this.device.queue.onSubmittedWorkDone().then(
        () => {
          this.inFlightFrames = Math.max(0, this.inFlightFrames - 1);
        },
        () => {
          this.inFlightFrames = Math.max(0, this.inFlightFrames - 1);
        },
      );
    }
    this.gpuTiming.submitted();
    this.stats.gpuMs = this.gpuTiming.totalMs;
    Gizmo.clear();
    this.stats.frameMs = performance.now() - started;
  }

  /**
   * Acquire the current swap-chain texture, recovering cleanly if the browser rejects a call transiently mid-resize
   * (e.g. Firefox WebGPU swap-chain reconfiguration) instead of aborting the render loop.
   */
  private currentSwapchainTexture(): GPUTexture | null {
    try {
      const texture = this.gpu.context.getCurrentTexture();
      if (texture.width <= 0 || texture.height <= 0)
        return null;
      return texture;
    } catch {
      try {
        this.gpu.context.configure({
          device: this.device,
          format: this.gpu.canvasFormat,
          alphaMode: this.gpu.alphaMode,
          usage: this.gpu.canvasUsage,
        });
        const texture = this.gpu.context.getCurrentTexture();
        return texture.width > 0 && texture.height > 0 ? texture : null;
      } catch {
        return null;
      }
    }
  }

  /** The GameObject whose ModelRenderer covers canvas pixel (x, y) in CSS pixels, or null. */
  async pick(x: number, y: number): Promise<GameObject | null> {
    const targets = this.targets;
    if (!targets || this.lastBatches.length === 0)
      return null;

    const ratio = targets.width / Math.max(1, this.canvasSize.read(this.gpu.canvas).width);
    const px = Math.floor(x * ratio);
    const py = Math.floor(y * ratio);
    if (px < 0 || py < 0 || px >= targets.width || py >= targets.height)
      return null;

    const pickEntry = this.transientPool.acquire("pick", {
      width: targets.width,
      height: targets.height,
      format: "r32uint",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      label: "pick",
    });
    const pickDepthEntry = this.transientPool.acquire("pickDepth", {
      width: targets.width,
      height: targets.height,
      format: DEPTH_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
      label: "pick depth",
    });

    const encoder = this.device.createCommandEncoder({ label: "pick" });
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: pickEntry.view, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: "clear", storeOp: "store" }],
      depthStencilAttachment: { view: pickDepthEntry.view, depthClearValue: 0, depthLoadOp: "clear", depthStoreOp: "discard" },
    });

    pass.setScissorRect(px, py, 1, 1);
    this.setFrameBindGroup(pass, FRAME_SLOT_MAIN);
    for (const batch of this.lastBatches) {
      if (batch.pipelines.translucent)
        continue;

      const sub = meshSubmeshForLod(batch.mesh, batch.submesh, batch.lod);
      pass.setPipeline(this.pickPipeline(batch.pipelines.info.customSlots));
      pass.setVertexBuffer(0, batch.mesh.vertexBuffer);
      pass.setIndexBuffer(batch.mesh.indexBuffer, batch.mesh.indexFormat);
      pass.drawIndexed(sub.indexCount, batch.count, sub.firstIndex, 0, batch.firstInstance);
    }

    pass.end();

    const readback = this.device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    encoder.copyTextureToBuffer({ texture: pickEntry.texture, origin: [px, py] }, { buffer: readback, bytesPerRow: 256 }, [1, 1]);
    this.device.queue.submit([encoder.finish()]);

    const objects = new Map(this.pickObjects);
    await readback.mapAsync(GPUMapMode.READ);
    const id = new Uint32Array(readback.getMappedRange())[0];
    readback.unmap();
    readback.destroy();

    const go = objects.get(id) ?? null;
    return go?.isValid ? go : null;
  }

  /** Capture a structured diagnostic snapshot of frame stats, census counters, GPU pass timings and VRAM budgets. */
  dumpRenderReport(): RenderReportSnapshot {
    const texStats = this.textures.stats;
    return {
      drawCalls: this.stats.drawCalls,
      instances: this.stats.instances,
      culled: this.stats.culled,
      triangles: this.stats.triangles,
      frameMs: this.stats.frameMs,
      gpuMs: this.gpuTiming.totalMs,
      gpuSpanMs: this.gpuTiming.spanMs,
      gpuGapMs: this.gpuTiming.gapMs,
      gpuPasses: { ...this.gpuTiming.passes },
      census: {
        pipelineBinds: this.stats.pipelineBinds,
        bindGroupBinds: this.stats.bindGroupBinds,
        vbBinds: this.stats.vbBinds,
        culledBySize: this.stats.culledBySize,
        cachedShadowFaces: this.stats.cachedShadowFaces,
        emptyCascadesSkipped: this.stats.emptyCascadesSkipped,
        uploadBudgetDeferred: this.stats.uploadBudgetDeferred,
        lodSwitches: this.stats.lodSwitches,
        pipelineMisses: this.stats.pipelineMisses,
      },
      textures: { count: texStats.textures, bytes: texStats.bytes, pending: texStats.pending, evicted: texStats.evicted },
      meshes: { count: MeshStats.meshes, bytes: MeshStats.vertexBytes + MeshStats.indexBytes },
      transientBytes: this.transientPool.stats.estimatedBytes,
      msaaSamples: this._msaaSamples,
      pipelinesCached: this.shaderPipelines.size,
      pipelinesPending: this.pendingPipelines,
    };
  }

  /** Format {@link dumpRenderReport} into a human-readable multi-line diagnostic report. */
  formatRenderReport(): string {
    return formatRenderReport(this.dumpRenderReport());
  }

  /**
   * After the final image: coverage alpha for a transparent camera background (secondary renderers, when the scene
   * has no sky), then the composite listeners.
   */
  private finishOutput(encoder: GPUCommandEncoder, scene: Scene, targets: Targets, view: ResolvedView, output: GPUTexture, sky: SkyBox2D | undefined): void {
    const transparent = this.transparentOutput && view.background.a < 1 && !sky;
    if (!transparent && this.compositeListeners.size === 0)
      return;

    if (transparent)
      (this.outputAlpha ??= new OutputAlphaPass(this.device, this.gpu.canvasFormat)).record(encoder, output.createView(), targets.depthView, view.background.a);

    if (this.compositeListeners.size === 0)
      return;

    const frame = this.compositeFrame ??= {
      scene,
      device: this.device,
      encoder,
      output,
      format: this.gpu.canvasFormat,
      depth: targets.depthView,
      width: targets.width,
      height: targets.height,
      viewProjection: this.frameData.subarray(FrameLayout.viewProj, FrameLayout.viewProj + 16),
      cameraPosition: view.position,
    };
    frame.scene = scene;
    frame.encoder = encoder;
    frame.output = output;
    frame.depth = targets.depthView;
    frame.width = targets.width;
    frame.height = targets.height;
    frame.cameraPosition = view.position;

    for (const listener of this.compositeListeners) {
      try {
        listener(frame);
      } catch (error) {
        Log.error("Composite listener failed", error);
      }
    }
  }

  /** Drop GPU state for a resource so it is rebuilt (editor hot reload). */
  invalidate(resource: Model | Material): void {
    resource.renderData = null;
    if (resource instanceof Material) {
      this.materialData?.delete(resource);
      const bake = this.meshBakes.get(resource);
      if (bake) {
        this.destroyMeshBake(bake);
        this.meshBakes.delete(resource);
      }
      this.materialInvalidationVersion++;
    }
  }

  /** Immediately destroy any baked mesh cubemap owned by this renderer for `material` and drop its cached material data. */
  releaseMeshBake(material: Material): boolean {
    const bake = this.meshBakes.get(material);
    if (!bake)
      return false;
    this.destroyMeshBake(bake);
    this.meshBakes.delete(material);
    if (this.materialData)
      this.materialData.delete(material);
    else if ((material.renderData as MaterialRenderData | null)?.meshBakeEntry === bake)
      material.renderData = null;
    this.materialInvalidationVersion++;
    return true;
  }

  /**
   * Destroy transient GPU caches and full-screen render targets (HDR, depth, MSAA, shadow maps, screen-space, post
   * pool, baked mesh cubemaps, and swapchain backbuffers) when a pooled secondary renderer goes idle. Every released
   * target recreates lazily on the next `render()` call so the renderer stays safely reusable.
   */
  releaseTransientCaches(): void {
    let released = false;
    if (this.targets) {
      this.targets.hdr.destroy();
      this.targets.depth.destroy();
      this.targets.refractionColor?.destroy();
      this.targets = null;
      released = true;
    }
    if (this.msaaTargets) {
      this.msaaTargets.colorTexture.destroy();
      this.msaaTargets.depth.destroy();
      this.msaaTargets = null;
      released = true;
    }
    this.transientPool.dispose();
    this.post.destroy();
    this.screenSpace.releaseTargets();
    this.lighting.releaseShadowTargets();
    if (this.materialData && this.gpu.canvas) {
      // Shrink detached secondary canvas swapchain to 1x1 so WebGPU releases full-screen backbuffers on mobile/iOS.
      this.gpu.canvas.width = 1;
      this.gpu.canvas.height = 1;
    }
    for (const [material, entry] of this.meshBakes) {
      this.destroyMeshBake(entry);
      if (!this.materialData && (material.renderData as MaterialRenderData | null)?.meshBakeEntry === entry)
        material.renderData = null;
      released = true;
    }
    this.meshBakes.clear();
    this.pendingMeshBakes.length = 0;
    if (this.materialData) {
      this.materialData = new WeakMap();
      released = true;
    }
    if (released)
      this.materialInvalidationVersion++;
  }

  private ensureTargets(): Targets | null {
    const canvas = this.gpu.canvas;
    const size = this.targetSize;
    const css = size ? null : this.canvasSize.read(canvas);
    if (css && canvas.isConnected && (css.width <= 0 || css.height <= 0))
      return null;

    const fsCount = Fullscreen.changeCount;
    if (fsCount !== this.lastFullscreenChange) {
      this.lastFullscreenChange = fsCount;
      this.lastResizeAt = -Infinity;
    }

    const limit = this.maxTextureDimension;
    let width: number;
    let height: number;
    if (size) {
      width = Math.min(limit, Math.max(1, Math.round(size.width)));
      height = Math.min(limit, Math.max(1, Math.round(size.height)));
    } else {
      const phys = this.canvasSize.physicalSize(canvas, this.maxPixelRatio, this._renderScale);
      width = Math.min(limit, Math.max(1, phys.width));
      height = Math.min(limit, Math.max(1, phys.height));
    }

    if (this.targets && this.targets.width === width && this.targets.height === height)
      return this.targets;

    // Rapid window dragging changes dimensions every frame: reuse the existing targets briefly so CSS stretches the
    // canvas smoothly without reallocating full-screen GPU targets or thrashing the swap chain every pixel.
    const now = performance.now();
    if (this.targets && !size && now - this.lastResizeAt < 120)
      return this.targets;
    this.lastResizeAt = now;

    if (this.targets) {
      this.targets.hdr.destroy();
      this.targets.depth.destroy();
      this.targets.refractionColor?.destroy();
    }

    canvas.width = width;
    canvas.height = height;

    const device = this.device;
    // COPY_SRC lets tools read back scene radiance (lighting comparisons against engine references) and feeds refraction copies.
    const hdr = device.createTexture({ label: "hdr", size: [width, height], format: HDR_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC });
    const depth = device.createTexture({ label: "depth", size: [width, height], format: DEPTH_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const hdrView = hdr.createView();

    this.targets = {
      width,
      height,
      hdr,
      hdrView,
      depth,
      depthView: depth.createView(),
      refractionColor: null,
      refractionColorView: null,
    };
    this.resolvedDepthClear = false;

    return this.targets;
  }

  private resolveView(scene: Scene, view: CameraComponent | RenderView | undefined, targets: Targets): ResolvedView | null {
    const aspect = targets.width / targets.height;

    let camera: CameraComponent | null = null;
    if (view instanceof CameraComponent) {
      camera = view;
    } else if (!view) {
      this.foundCamera = null;
      scene.forEachComponent(CameraComponent, this.visitMainCamera, false);
      camera = this.foundCamera;
      this.foundCamera = null;
    }

    if (camera) {
      // Screen pixels are CSS pixels, like Mouse.position and Screen.size, so a camera's PointToScreenPixels and
      // ScreenPixelToRay agree with the UI and the cursor at any device pixel ratio. A canvas with no layout (or an
      // explicit target size) uses the render size.
      const canvas = this.gpu.canvas;
      const css = this.targetSize ? null : this.canvasSize.read(canvas);
      const cssWidth = css ? css.width : 0;
      const cssHeight = css ? css.height : 0;
      const sw = cssWidth > 0 && cssHeight > 0 ? cssWidth : targets.width;
      const sh = cssWidth > 0 && cssHeight > 0 ? cssHeight : targets.height;
      if (camera.screenSize.x !== sw || camera.screenSize.y !== sh)
        camera.screenSize = new Vector2(sw, sh);

      const out = this.scratchView;
      const zNear = Math.max(0.01, camera.zNear);
      const postProcess = camera.enablePostProcessing && camera.hasPostProcessStack;
      out.position = camera.worldPosition;
      out.rotation = camera.worldRotation;
      out.verticalFov = toVerticalFov(camera.fieldOfView, camera.fovAxis, aspect);
      out.zNear = zNear;
      out.zFar = Math.max(camera.zFar, zNear + 1);
      out.background = camera.backgroundColor;
      out.postObject = postProcess ? camera.gameObject : null;
      out.historyObject = camera.gameObject;
      out.postProcessingOff = !camera.enablePostProcessing;
      out.postProcess = postProcess;
      out.tags = RenderTagFilter.forCamera(camera);
      out.grid = false;
      return out;
    }

    if (view && !(view instanceof CameraComponent)) {
      const out = this.scratchView;
      const zNear = Math.max(0.01, view.zNear ?? 4);
      out.position = view.position;
      out.rotation = view.rotation;
      out.verticalFov = toVerticalFov(view.fieldOfView ?? 60, view.fovAxis ?? FovAxis.Horizontal, aspect);
      out.zNear = zNear;
      out.zFar = Math.max(view.zFar ?? 100000, zNear + 1);
      out.background = view.backgroundColor ?? DEFAULT_VIEW_BG;
      out.postObject = view.postProcessFrom ?? null;
      out.historyObject = view.postProcessFrom ?? null;
      out.postProcessingOff = false;
      out.postProcess = true;
      out.tags = null;
      out.grid = view.grid ?? false;
      return out;
    }

    return null;
  }

  private writeFrameUniforms(scene: Scene, view: ResolvedView, targets: Targets, bakedSky: import("./sky-shader-pass.ts").BakedSkyCube | null, sky: SkyBox2D | undefined): void {
    const f = this.frameData;
    f.fill(0);

    // Update sector anchor (rebases only when camera moves >4 km from anchor) and reset per-frame transform tail.
    this.transformBuffer.updateAnchor(view.position.x, view.position.y, view.position.z);
    this.transformBuffer.beginFrame();
    const anchor = this.transformBuffer.anchor;
    if (anchor.x !== this.anchorVec.x || anchor.y !== this.anchorVec.y || anchor.z !== this.anchorVec.z)
      this.anchorVec = new Vector3(anchor.x, anchor.y, anchor.z);

    this.viewMatrix.viewFromRotation(view.rotation);
    this.projectionMatrix.perspectiveReverseZ(view.verticalFov, targets.width / targets.height, view.zNear);
    this.viewProjection.multiply(this.projectionMatrix, this.viewMatrix);
    this.inverseViewProjection.invert(this.viewProjection);
    this.viewProjection.writeTo(f, FrameLayout.viewProj);
    this.inverseViewProjection.writeTo(f, FrameLayout.invViewProj);
    this.extractFrustum();

    const aspect = targets.width / targets.height;
    const screenSpaceOptions = this.lighting.screenSpaceOptions;
    screenSpaceOptions.reflections = ssrRatio(ssrDownsampleRatio(this.settings.screenSpaceReflectionQuality)) > 0;
    screenSpaceOptions.contactShadows = this.settings.contactShadows;
    screenSpaceOptions.msaaSamples = this.msaaSamples;

    const lv = this.scratchLightingView;
    lv.position = view.position;
    lv.rotation = view.rotation;
    lv.verticalFov = view.verticalFov;
    lv.aspect = aspect;
    lv.zNear = view.zNear;
    lv.zFar = view.zFar;
    lv.viewportWidth = targets.width;
    lv.viewportHeight = targets.height;
    lv.tags = view.tags;
    lv.frame = this.frameNumber;
    lv.nowSeconds = Time.now;
    this.lighting.update(scene, lv, this.textures, bakedSky, true);
    const lightCount = this.lighting.writeFrameFields(f, FrameLayout.sunDirection, FrameLayout.sunColor, FrameLayout.ambientColor);

    const skyTint = sky?.tint ?? Color.white;
    f[FrameLayout.skyTint] = skyTint.r;
    f[FrameLayout.skyTint + 1] = skyTint.g;
    f[FrameLayout.skyTint + 2] = skyTint.b;
    f[FrameLayout.skyTint + 3] = sky ? 1 : 0;
    f[FrameLayout.viewport] = targets.width;
    f[FrameLayout.viewport + 1] = targets.height;
    f[FrameLayout.viewport + 2] = 1 / targets.width;
    f[FrameLayout.viewport + 3] = 1 / targets.height;
    f[FrameLayout.timeParams] = Time.now;
    f[FrameLayout.timeParams + 1] = RealTime.delta;
    f[FrameLayout.timeParams + 2] = lightCount;
    f[FrameLayout.timeParams + 3] = 1;
    f[FrameLayout.cameraWorld] = view.position.x;
    f[FrameLayout.cameraWorld + 1] = view.position.y;
    f[FrameLayout.cameraWorld + 2] = view.position.z;
    f[FrameLayout.cameraWorld + 3] = 0;
    this.transformBuffer.cameraOffset(view.position.x, view.position.y, view.position.z, f, FrameLayout.anchorOffset);
    f[FrameLayout.anchorOffset + 3] = 0;

    // Ensure dynamic frame uniform arena holds main, prepass, translucent, 4 cascades and all local shadow views.
    this.ensureFrameArenaCapacity(FRAME_SLOT_LOCAL_SHADOWS + this.lighting.localShadowViewCount);
    for (let i = this.localShadowBatches.length; i < this.lighting.localShadowViewCount; i++)
      this.localShadowBatches.push([]);

    this.refreshOverrideState();
    if (this.warmMaterials && this.warmIsStale())
      void this.warmPipelines(this.warmMaterials);

    // Stage slot 0 in CPU memory; all frame slots flush in one coalesced queue.writeBuffer before queue.submit.
    if (this.maxDirtyFrameSlot < 0)
      this.maxDirtyFrameSlot = 0;
  }

  /** Bind Group 0 (`frameBindGroup`) at dynamic uniform `slot` of the frame uniform arena. */
  private setFrameBindGroup(pass: GPURenderPassEncoder, slot: number): void {
    this.dynamicOffset[0] = slot * this.frameSlotStride;
    pass.setBindGroup(0, this.frameBindGroup, this.dynamicOffset, 0, 1);
    this.stats.bindGroupBinds++;
  }

  /** Grow the dynamic-offset frame uniform arena to hold at least `slots` entries. */
  private ensureFrameArenaCapacity(slots: number): void {
    if (slots <= this.frameArenaCapacity)
      return;

    let next = this.frameArenaCapacity;
    while (next < slots)
      next *= 2;

    const prev = this.frameArenaData;
    const data = new Float32Array(next * this.frameSlotFloats);
    data.set(prev.subarray(0, FrameLayout.size), 0);
    this.frameArenaCapacity = next;
    this.frameArenaData = data;
    this.frameData = data.subarray(0, FrameLayout.size);
    this.viewProjSub = this.frameData.subarray(FrameLayout.viewProj, FrameLayout.viewProj + 16);
    this.invViewProjSub = this.frameData.subarray(FrameLayout.invViewProj, FrameLayout.invViewProj + 16);
    this.scratchScreenSpaceInput.viewProjection = this.viewProjSub;
    this.scratchScreenSpaceInput.inverseViewProjection = this.invViewProjSub;
    this.scratchPostInput.viewProjection = this.viewProjSub;
    this.scratchPostInput.inverseViewProjection = this.invViewProjSub;

    this.frameArenaBuffer.destroy();
    this.frameArenaBuffer = this.createFrameArenaBuffer(data.byteLength);
    this.frameBindGroup = this.createFrameBindGroup();
    this.particleFrameBindGroup = this.createParticleFrameBindGroup();
  }

  /** Stage a copy of slot 0 into `slot` of the frame uniform arena, optionally overriding viewProj or renderMode. */
  private uploadFrameSlot(slot: number, viewProj?: Float32Array, renderModeIndex?: 0 | 1): void {
    const floatOffset = slot * this.frameSlotFloats;
    const dst = this.frameArenaData;
    dst.set(this.frameData, floatOffset);
    if (viewProj)
      dst.set(viewProj, floatOffset + FrameLayout.viewProj);
    if (renderModeIndex !== undefined)
      dst[floatOffset + FrameLayout.renderMode + renderModeIndex] = 1;
    if (slot > this.maxDirtyFrameSlot)
      this.maxDirtyFrameSlot = slot;
  }

  /** Flush every frame uniform slot staged this frame in a single `queue.writeBuffer` call before `queue.submit`. */
  private flushFrameArena(): void {
    if (this.maxDirtyFrameSlot < 0)
      return;
    const bytes = this.maxDirtyFrameSlot * this.frameSlotStride + FrameLayout.size * 4;
    this.maxDirtyFrameSlot = -1;
    this.device.queue.writeBuffer(this.frameArenaBuffer, 0, this.frameArenaData.buffer, 0, bytes);
  }

  /** Upload a mode-specific copy of {@link frameData} (0 = depth prepass, 1 = translucent / particles) on demand. */
  private uploadModeFrame(index: 0 | 1): void {
    this.uploadFrameSlot(index === 0 ? FRAME_SLOT_PREPASS : FRAME_SLOT_TRANSLUCENT, undefined, index);
  }

  /** Upload {@link FRAME_SLOT_TRANSLUCENT} once per frame if translucent geometry or particles will sample it. */
  private ensureModeFrame1(): void {
    if (this.modeFrame1Uploaded)
      return;
    this.modeFrame1Uploaded = true;
    this.uploadModeFrame(1);
  }

  /** Write one normalized frustum plane into {@link frustum} at `offset`. */
  private writeFrustumPlane(offset: number, x: number, y: number, z: number, w: number): void {
    const f = this.frustum;
    const invLen = 1 / (Math.hypot(x, y, z) || 1);
    f[offset] = x * invLen;
    f[offset + 1] = y * invLen;
    f[offset + 2] = z * invLen;
    f[offset + 3] = w * invLen;
  }

  /** Left, right, bottom, top and near planes (xyz normal, w distance) from the camera-relative view-projection. */
  private extractFrustum(): void {
    const m = this.viewProjection.m;
    const r00 = m[0], r01 = m[4], r02 = m[8], r03 = m[12];
    const r10 = m[1], r11 = m[5], r12 = m[9], r13 = m[13];
    const r20 = m[2], r21 = m[6], r22 = m[10], r23 = m[14];
    const r30 = m[3], r31 = m[7], r32 = m[11], r33 = m[15];

    this.writeFrustumPlane(0, r30 + r00, r31 + r01, r32 + r02, r33 + r03);
    this.writeFrustumPlane(4, r30 - r00, r31 - r01, r32 - r02, r33 - r03);
    this.writeFrustumPlane(8, r30 + r10, r31 + r11, r32 + r12, r33 + r13);
    this.writeFrustumPlane(12, r30 - r10, r31 - r11, r32 - r12, r33 - r13);
    this.writeFrustumPlane(16, r30 - r20, r31 - r21, r32 - r22, r33 - r23);
  }

  private sphereVisible(x: number, y: number, z: number, radius: number): boolean {
    const f = this.frustum;
    for (let i = 0; i < 20; i += 4)
      if (f[i] * x + f[i + 1] * y + f[i + 2] * z + f[i + 3] < -radius)
        return false;

    return true;
  }

  private pickIdFor(go: GameObject): number {
    let id = this.pickIds.get(go);
    if (!id) {
      id = this.nextPickId++;
      this.pickIds.set(go, id);
    }

    return id;
  }

  /** The scene's first SkyBox2D the view's render tags let through (engine draws the sky as a tagged scene object). */
  private visibleSky(scene: Scene, view: ResolvedView): SkyBox2D | undefined {
    this.skySearchTags = view.tags;
    this.foundSky = undefined;
    scene.forEachComponent(SkyBox2D, this.visitVisibleSky, false);
    const sky = this.foundSky;
    this.foundSky = undefined;
    this.skySearchTags = null;
    return sky;
  }

  /** Active spatial state being synced during {@link collectDraws}. */
  private collectSpatial: SceneSpatialState | null = null;
  /** Number of active ModelRenderers synced into {@link collectSpatial} this frame. */
  private collectTotalRenderers = 0;

  /** Retrieve or create the per-scene static/dynamic SAH AABB spatial tree state. */
  private spatialStateFor(scene: Scene): SceneSpatialState {
    let state = this.spatialCaches.get(scene);
    if (!state) {
      state = { index: new SpatialIndex(128, 128), items: [], recordsById: [], freeIds: [], records: new Map(), queryResults: [] };
      this.spatialCaches.set(scene, state);
    }
    return state;
  }

  /** Bound visitor syncing each active ModelRenderer into the scene's static/dynamic {@link SpatialIndex}. */
  private readonly syncModelRenderer = (renderer: ModelRenderer) => {
    if (renderer.renderType === RenderType.Off || !renderer.sceneObject.renderingEnabled)
      return;

    const tags = this.collectTags;
    if (tags && !tags.passes(renderer.gameObject, renderer.sceneObject.tags))
      return;

    const shadowsOnly = renderer.renderType === RenderType.ShadowsOnly;
    const caster = this.collectShadows && renderer.sceneObject.castShadows;
    if (shadowsOnly && !caster)
      return;

    const model = renderer.model;
    if (!model)
      return;

    const mesh = this.ensureMesh(model);
    if (!mesh)
      return;

    const state = this.collectSpatial!;
    const frame = this.frameNumber;
    const go = renderer.gameObject;
    let rec = state.records.get(renderer);
    const pickId = rec ? rec.pickId : this.pickIdFor(go);
    const selected = this.selection.size > 0 && this.selection.has(go) ? 1 : 0;
    const transform = renderer.worldTransform;
    const p = transform.position;
    const r = transform.rotation;
    const s = transform.scale;
    const tint = renderer.tint;
    const objectTint = renderer.sceneObject.colorTint;
    const tintR = tint.r * objectTint.r;
    const tintG = tint.g * objectTint.g;
    const tintB = tint.b * objectTint.b;
    const tintA = tint.a * objectTint.a;

    const anchorX = this.anchorVec.x;
    const anchorY = this.anchorVec.y;
    const anchorZ = this.anchorVec.z;
    const moved =
      rec !== undefined && (
        rec.meshId !== mesh.id ||
        rec.px !== p.x || rec.py !== p.y || rec.pz !== p.z ||
        rec.rx !== r.x || rec.ry !== r.y || rec.rz !== r.z || rec.rw !== r.w ||
        rec.sx !== s.x || rec.sy !== s.y || rec.sz !== s.z
      );
    const anchorChanged = rec !== undefined && (rec.matAnchorX !== anchorX || rec.matAnchorY !== anchorY || rec.matAnchorZ !== anchorZ);

    if (rec)
      this.collectSeenExisting++;

    if (!rec || moved || anchorChanged) {
      const m = this.scratchModel.fromTRSOffset(p, this.anchorVec, r, s).m;
      const c = mesh.bounds.center;
      const wx = m[0] * c.x + m[4] * c.y + m[8] * c.z + m[12] + anchorX;
      const wy = m[1] * c.x + m[5] * c.y + m[9] * c.z + m[13] + anchorY;
      const wz = m[2] * c.x + m[6] * c.y + m[10] * c.z + m[14] + anchorZ;
      const radius = mesh.radius * Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z));
      const minX = wx - radius, minY = wy - radius, minZ = wz - radius;
      const maxX = wx + radius, maxY = wy + radius, maxZ = wz + radius;

      if (!rec) {
        const id = state.freeIds.length > 0 ? state.freeIds.pop()! : state.items.length;
        state.items[id] = renderer;
        const handle = state.index.add(id, minX, minY, minZ, maxX, maxY, maxZ, false);
        const modelMat = new Float32Array(16);
        modelMat.set(m);
        rec = {
          id,
          handle,
          minX, minY, minZ, maxX, maxY, maxZ,
          wx, wy, wz, radius,
          px: p.x, py: p.y, pz: p.z,
          rx: r.x, ry: r.y, rz: r.z, rw: r.w,
          sx: s.x, sy: s.y, sz: s.z,
          tintR, tintG, tintB, tintA,
          selected,
          pickId,
          meshId: mesh.id,
          transformVersion: 1,
          keptLod: 0,
          submeshSlotKeys: [],
          modelMat,
          matAnchorX: anchorX,
          matAnchorY: anchorY,
          matAnchorZ: anchorZ,
          kept: null,
          keptMaterialInvVersion: -1,
          seenFrame: frame,
          visibleFrame: 0,
          shadowFrame: 0,
          stillFrames: 0,
          isStatic: false,
        };
        state.recordsById[id] = rec;
        state.records.set(renderer, rec);
      } else {
        rec.modelMat.set(m);
        rec.matAnchorX = anchorX;
        rec.matAnchorY = anchorY;
        rec.matAnchorZ = anchorZ;
        if (moved) {
          // Notify StaticCasterChanges if a previously settled shadow caster moved.
          if (renderer.sceneObject.castShadows && this.lighting.settledCasters.isSettled(renderer)) {
            this.lighting.staticCasterChanges.addBounds(rec.minX, rec.minY, rec.minZ, rec.maxX, rec.maxY, rec.maxZ);
            this.lighting.staticCasterChanges.addBounds(minX, minY, minZ, maxX, maxY, maxZ);
          }
          if (renderer.sceneObject.castShadows)
            this.lighting.settledCasters.recordMove(renderer);

          rec.minX = minX; rec.minY = minY; rec.minZ = minZ;
          rec.maxX = maxX; rec.maxY = maxY; rec.maxZ = maxZ;
          rec.wx = wx; rec.wy = wy; rec.wz = wz; rec.radius = radius;
          rec.px = p.x; rec.py = p.y; rec.pz = p.z;
          rec.rx = r.x; rec.ry = r.y; rec.rz = r.z; rec.rw = r.w;
          rec.sx = s.x; rec.sy = s.y; rec.sz = s.z;
          rec.meshId = mesh.id;
          rec.stillFrames = 0;
          rec.transformVersion++;
          if (rec.isStatic) {
            rec.handle = state.index.setStatic(rec.handle, false, minX, minY, minZ, maxX, maxY, maxZ);
            rec.isStatic = false;
          } else {
            state.index.move(rec.handle, minX, minY, minZ, maxX, maxY, maxZ);
          }
        } else {
          rec.transformVersion++;
        }
      }
    } else if (!rec.isStatic && ++rec.stillFrames >= 60) {
      rec.handle = state.index.setStatic(rec.handle, true, rec.minX, rec.minY, rec.minZ, rec.maxX, rec.maxY, rec.maxZ);
      rec.isStatic = true;
    }

    if (
      rec.tintR !== tintR || rec.tintG !== tintG || rec.tintB !== tintB || rec.tintA !== tintA ||
      rec.selected !== selected || rec.pickId !== pickId
    ) {
      rec.tintR = tintR; rec.tintG = tintG; rec.tintB = tintB; rec.tintA = tintA;
      rec.selected = selected;
      rec.pickId = pickId;
      rec.transformVersion++;
    }

    rec.seenFrame = frame;
    if (!shadowsOnly)
      this.collectTotalRenderers++;
  };

  /** Emit DrawItems and persistent TransformBuffer slots for one ModelRenderer that survived culling or casts shadows. */
  private emitModelRenderer(renderer: ModelRenderer, rec: SpatialRecord, visible: boolean, caster: boolean): void {
    const model = renderer.model;
    if (!model)
      return;
    const mesh = this.ensureMesh(model);
    if (!mesh)
      return;

    const cam = this.collectCam;
    const cx = rec.wx - cam.x;
    const cy = rec.wy - cam.y;
    const cz = rec.wz - cam.z;
    const radius = rec.radius;
    const go = renderer.gameObject;
    const pickId = rec.pickId;
    if (visible)
      this.pickObjects.set(pickId, go);

    const distance = Math.sqrt(cx * cx + cy * cy + cz * cz);
    const lod = visible && mesh.lodErrors && mesh.lodErrors.length > 1
      ? chooseLodLevel(
          mesh.lodErrors,
          rec.keptLod,
          cx, cy, cz,
          radius, radius, radius,
          0, 0, 0,
          this.mainTanHalfFov,
          this.mainScreenWidth,
          this.settings.meshLodBias,
        )
      : 0;
    if (visible) {
      rec.keptLod = lod;
      if (lod > 0)
        this.stats.lodSwitches++;
    }

    let baseSlot = -1;
    const attrs = renderer.sceneObject.attributes;
    const attrsVer = attrs.version;
    const submeshCount = mesh.submeshes.length;
    const overrideRef = renderer.materialOverride ?? renderer.sceneObject.materialOverride;
    const hasSlotOverrides = renderer.materials !== null;
    const matGroup = renderer.materialGroup;
    const frame = this.frameNumber;
    const texInvVer = this.textures.invalidationVersion;
    const texVer = this.textures.version;
    const regVer = ShaderRegistry.version;
    const pipeVer = this.pipelineVersion;
    const matInvVer = this.materialInvalidationVersion;

    // Fast path via direct rec.kept pointer: reuse resolved submesh materials, pipelines, trigger evaluations, and DrawBins.
    let kept = hasSlotOverrides ? null : rec.kept;
    if (kept !== null) {
      if (
        kept.meshId !== mesh.id ||
        kept.modelVersion !== model.version ||
        kept.registryVersion !== regVer ||
        kept.pipelineVersion !== pipeVer ||
        rec.keptMaterialInvVersion !== matInvVer ||
        kept.lod !== lod ||
        kept.overrideRef !== overrideRef ||
        kept.materialGroup !== matGroup ||
        kept.submeshes.length !== submeshCount
      ) {
        kept = null;
      } else {
        const subs = kept.submeshes;
        for (let sub = 0; sub < submeshCount; sub++) {
          const entry = subs[sub];
          const md = entry.materialData;
          if (
            entry.bin.dropped ||
            entry.materialVersion !== entry.material.version ||
            md.invalidationVersion !== texInvVer ||
            md.meshBakeEntry?.destroyed === true ||
            (!md.complete && md.textureVersion !== texVer)
          ) {
            kept = null;
            break;
          }
        }
      }
    }

    let keptSubmeshes: KeptSubmesh[];
    let keptCount: number;
    if (kept) {
      keptSubmeshes = kept.submeshes;
      keptCount = submeshCount;
    } else {
      const materials = this.submeshMaterials(renderer, model, mesh);
      const existing = hasSlotOverrides ? null : rec.kept;
      const bins: DrawBin[] = existing ? existing.bins : [];
      const subs: KeptSubmesh[] = existing ? existing.submeshes : [];
      bins.length = 0;
      let written = 0;
      let anyTranslucent = false;
      let anyCaster = false;
      let allLoaded = true;
      for (let sub = 0; sub < submeshCount; sub++) {
        let material = materials[sub] ?? this.defaultMaterial;
        if (material.state === "error")
          material = this.defaultMaterial;
        else if (!material.isLoaded) {
          allLoaded = false;
          continue;
        }
        const materialData = this.ensureMaterial(material);
        const basePipes = materialData.pipelines;
        const bin = this.drawBins.binFor(basePipes.id, materialData.id, mesh.id, sub, lod);
        bins.push(bin);
        const hasTriggers = basePipes.info.triggerCombos !== null;
        let entry = subs[written];
        if (!entry) {
          entry = {
            submeshIndex: sub,
            material,
            materialData,
            pipelines: basePipes,
            bin,
            materialVersion: material.version,
            hasTriggers,
            triggerAttrVersion: -1,
            triggerMatVersion: -1,
            triggerPending: false,
            resolvedPipelines: basePipes,
            resolvedBin: bin,
          };
          subs[written] = entry;
        } else {
          entry.submeshIndex = sub;
          entry.material = material;
          entry.materialData = materialData;
          entry.pipelines = basePipes;
          entry.bin = bin;
          entry.materialVersion = material.version;
          entry.hasTriggers = hasTriggers;
          entry.triggerAttrVersion = -1;
          entry.triggerMatVersion = -1;
          entry.triggerPending = false;
          entry.resolvedPipelines = basePipes;
          entry.resolvedBin = bin;
        }
        written++;
        if (basePipes.translucent)
          anyTranslucent = true;
        if (basePipes.castsShadows)
          anyCaster = true;
      }
      subs.length = written;

      if (!hasSlotOverrides && allLoaded && written === submeshCount) {
        const record: KeptRecord<KeptSubmesh> = existing ?? {
          meshId: mesh.id,
          modelVersion: model.version,
          registryVersion: regVer,
          pipelineVersion: pipeVer,
          lod,
          overrideRef,
          materialGroup: matGroup,
          bins,
          submeshes: subs,
          hasTranslucent: anyTranslucent,
          hasCaster: anyCaster,
          keptLod: lod,
        };
        record.meshId = mesh.id;
        record.modelVersion = model.version;
        record.registryVersion = regVer;
        record.pipelineVersion = pipeVer;
        record.lod = lod;
        record.overrideRef = overrideRef;
        record.materialGroup = matGroup;
        record.hasTranslucent = anyTranslucent;
        record.hasCaster = anyCaster;
        record.keptLod = lod;
        rec.kept = record;
        rec.keptMaterialInvVersion = matInvVer;
      } else {
        rec.kept = null;
        rec.keptMaterialInvVersion = -1;
      }
      keptSubmeshes = subs;
      keptCount = written;
    }

    this.slotRec = rec;
    this.slotPickId = pickId;

    for (let i = 0; i < keptCount; i++) {
      const entry = keptSubmeshes[i];
      const meshSub = entry.submeshIndex;
      const material = entry.material;
      const materialData = entry.materialData;
      if (materialData.lastTouchedFrame !== frame) {
        materialData.lastTouchedFrame = frame;
        this.textures.touch(materialData.textureTokens);
      }
      if (materialData.meshBakeEntry) {
        materialData.meshBakeEntry.lastUsedFrame = frame;
        materialData.meshBakeEntry.lastUsedAt = this.frameTimeMs;
      }

      let pipelines: ShaderPipelines;
      let bin: DrawBin;
      if (entry.hasTriggers) {
        if (entry.triggerPending || entry.triggerAttrVersion !== attrsVer || entry.triggerMatVersion !== entry.materialVersion || entry.resolvedBin.dropped) {
          const resolved = this.resolveTriggerPipelines(entry.pipelines, attrs, material);
          entry.resolvedPipelines = resolved;
          entry.resolvedBin = resolved === entry.pipelines ? entry.bin : this.drawBins.binFor(resolved.id, materialData.id, mesh.id, meshSub, lod);
          entry.triggerAttrVersion = attrsVer;
          entry.triggerMatVersion = entry.materialVersion;
          entry.triggerPending = this.lastTriggerPending;
        }
        pipelines = entry.resolvedPipelines;
        bin = entry.resolvedBin;
      } else {
        pipelines = entry.pipelines;
        bin = entry.bin;
      }
      const info = pipelines.info;
      const item = this.nextDrawItem();
      item.pipelines = pipelines;
      item.pipelineId = pipelines.id;
      item.material = materialData;
      item.materialResource = material;
      item.mesh = mesh;
      item.submesh = meshSub;
      item.lod = lod;
      item.bin = bin;
      item.pickId = pickId;
      item.selected = rec.selected;
      item.attributes = attrs;

      let slot: number;
      if (info.customSlots === 0) {
        if (baseSlot < 0)
          baseSlot = this.transformBuffer.keptSlotFor(renderer, rec.transformVersion, this.writeBaseInstance, INSTANCE_BASE_FLOATS);
        slot = baseSlot;
      } else {
        let subKey = rec.submeshSlotKeys[meshSub] as { tVer: number; aVer: number; mVer: number; info: CompiledShaderInfo | null; ver: number } | undefined;
        if (!subKey) {
          subKey = { tVer: -1, aVer: -1, mVer: -1, info: null, ver: 0 };
          rec.submeshSlotKeys[meshSub] = subKey;
        }
        const mVer = entry.materialVersion;
        if (subKey.tVer !== rec.transformVersion || subKey.aVer !== attrsVer || subKey.mVer !== mVer || subKey.info !== info) {
          subKey.tVer = rec.transformVersion;
          subKey.aVer = attrsVer;
          subKey.mVer = mVer;
          subKey.info = info;
          subKey.ver++;
        }
        const strideFloats = info.instanceStride / 4;
        this.slotItem = item;
        this.slotInfo = info;
        this.slotStrideFloats = strideFloats;
        slot = this.transformBuffer.keptSlotFor(subKey, subKey.ver, this.writeCustomInstance, strideFloats);
      }

      item.transformSlot = slot;
      item.sortKey = materialData.id * 65536 + (mesh.id % 4096) * 16 + meshSub;
      item.visible = visible;
      item.translucent = pipelines.translucent;
      item.translucentOrder = pipelines.translucentOrder;
      item.caster = caster && pipelines.castsShadows;
      item.distance = distance;
      item.cx = cx;
      item.cy = cy;
      item.cz = cz;
      item.radius = radius;
    }

    if (visible && rec.selected && this.showSelectionBounds) {
      Gizmo.scope(renderer.worldTransform, () => {
        Gizmo.draw.color = this.selectionColor;
        Gizmo.draw.ignoreDepth = true;
        Gizmo.draw.lineBBox(mesh.bounds);
      });
    }
  }

  private collectDraws(scene: Scene, view: ResolvedView, targets: Targets): void {
    this.drawCount = 0;
    this.pickObjects.clear();
    const tags = view.tags;
    const cam = view.position;
    const shadows = this.lighting.cascadeCount > 0 || this.lighting.localShadowViewCount > 0;

    this.mainSizeCull = SizeCull.perspective(cam.x, cam.y, cam.z, view.verticalFov, this.settings.sizeCullThreshold);
    this.mainTanHalfFov = Math.tan((view.verticalFov * Math.PI) / 360);
    this.mainScreenWidth = targets.width;

    const spatial = this.spatialStateFor(scene);
    const prevRecordCount = spatial.records.size;
    this.collectTags = tags;
    this.collectCam = cam;
    this.collectShadows = shadows;
    this.collectSpatial = spatial;
    this.collectTotalRenderers = 0;
    this.collectSeenExisting = 0;
    scene.forEachComponent(ModelRenderer, this.syncModelRenderer, false);
    this.collectTags = null;
    this.collectSpatial = null;

    // Sweep removed/disabled renderers only when fewer existing records were visited than tracked (skips O(N) Map scan on steady frames).
    const frame = this.frameNumber;
    if (this.collectSeenExisting < prevRecordCount) {
      for (const [renderer, rec] of spatial.records) {
        if (rec.seenFrame === frame)
          continue;
        spatial.index.remove(rec.handle);
        spatial.items[rec.id] = null;
        spatial.recordsById[rec.id] = null;
        spatial.freeIds.push(rec.id);
        spatial.records.delete(renderer);
        rec.kept = null;
        rec.keptMaterialInvVersion = -1;
        this.transformBuffer.releaseOwner(renderer);
        for (let i = 0; i < rec.submeshSlotKeys.length; i++)
          this.transformBuffer.releaseOwner(rec.submeshSlotKeys[i]);
        this.lighting.settledCasters.remove(renderer);
      }
    }

    // Query static + dynamic SAH AABB trees with camera-relative frustum planes and SizeCull subtree rejection.
    const fq = this.scratchFrustumQuery;
    fq.planes = this.frustum;
    fq.planeCount = 5;
    fq.size = this.mainSizeCull;
    fq.originX = cam.x;
    fq.originY = cam.y;
    fq.originZ = cam.z;
    const results = spatial.queryResults;
    const itemsById = spatial.items;
    const recordsById = spatial.recordsById;
    results.length = 0;
    spatial.index.queryClassified(fq, results);

    let visibleRenderers = 0;
    for (let i = 0; i < results.length; i++) {
      const entry = results[i];
      const id = entry >>> 1;
      const fullyInside = (entry & 1) !== 0;
      const renderer = itemsById[id];
      const rec = recordsById[id];
      if (!renderer || !rec)
        continue;

      const shadowsOnly = renderer.renderType === RenderType.ShadowsOnly;
      const caster = shadows && renderer.sceneObject.castShadows;
      if (shadowsOnly)
        continue;

      const cx = rec.wx - cam.x;
      const cy = rec.wy - cam.y;
      const cz = rec.wz - cam.z;
      let visible = fullyInside || this.sphereVisible(cx, cy, cz, rec.radius);
      if (visible && this.mainSizeCull.enabled && this.mainSizeCull.cullsSphere(rec.wx, rec.wy, rec.wz, rec.radius)) {
        visible = false;
        this.stats.culledBySize++;
      }

      if (!visible)
        continue;

      rec.visibleFrame = frame;
      visibleRenderers++;
      this.emitModelRenderer(renderer, rec, true, caster);
    }

    this.stats.culled += Math.max(0, this.collectTotalRenderers - visibleRenderers);

    // Collect off-frustum and ShadowsOnly casters via a single union-AABB SAH query across all directional shadow
    // cascades (instead of 3-4 redundant tree traversals), plus per-light queries for uncached local shadow lights.
    if (shadows) {
      const bq = this.scratchBoxQuery;
      const cascades = this.lighting.cascadeCount;
      if (cascades > 0) {
        let uMinX = Infinity, uMinY = Infinity, uMinZ = Infinity;
        let uMaxX = -Infinity, uMaxY = -Infinity, uMaxZ = -Infinity;
        for (let c = 0; c < cascades; c++) {
          const cascade = this.lighting.cascades[c];
          const axes = cascade.axes;
          const offset = cascade.offset;
          const hw = cascade.halfWidth;
          const halfFar = cascade.far * 0.5;
          const ox = -offset[0];
          const oy = -offset[1];
          const oz = halfFar - offset[2];
          const ccx = cam.x + axes[0] * ox + axes[3] * oy + axes[6] * oz;
          const ccy = cam.y + axes[1] * ox + axes[4] * oy + axes[7] * oz;
          const ccz = cam.z + axes[2] * ox + axes[5] * oy + axes[8] * oz;
          const ex = Math.abs(axes[0]) * hw + Math.abs(axes[3]) * hw + Math.abs(axes[6]) * halfFar;
          const ey = Math.abs(axes[1]) * hw + Math.abs(axes[4]) * hw + Math.abs(axes[7]) * halfFar;
          const ez = Math.abs(axes[2]) * hw + Math.abs(axes[5]) * hw + Math.abs(axes[8]) * halfFar;
          if (ccx - ex < uMinX) uMinX = ccx - ex;
          if (ccy - ey < uMinY) uMinY = ccy - ey;
          if (ccz - ez < uMinZ) uMinZ = ccz - ez;
          if (ccx + ex > uMaxX) uMaxX = ccx + ex;
          if (ccy + ey > uMaxY) uMaxY = ccy + ey;
          if (ccz + ez > uMaxZ) uMaxZ = ccz + ez;
        }
        bq.minX = uMinX; bq.minY = uMinY; bq.minZ = uMinZ;
        bq.maxX = uMaxX; bq.maxY = uMaxY; bq.maxZ = uMaxZ;
        results.length = 0;
        spatial.index.query(bq, results);
        for (let i = 0; i < results.length; i++) {
          const id = results[i];
          const renderer = itemsById[id];
          const rec = recordsById[id];
          if (!renderer || !rec || rec.visibleFrame === frame || !renderer.sceneObject.castShadows)
            continue;
          rec.shadowFrame = frame;
          this.emitModelRenderer(renderer, rec, false, true);
        }
      }

      const localCount = this.lighting.localShadowViewCount;
      const localViews = this.lighting.localShadowViews;
      let v = 0;
      while (v < localCount) {
        const lv = localViews[v];
        const isSix = lv.cube && lv.face === 0 && v + 5 < localCount && localViews[v + 5].cube && localViews[v + 5].face === 5 && localViews[v + 5].cacheKey === lv.cacheKey;
        let anyUncached = !lv.cached;
        if (isSix && !anyUncached) {
          for (let f = 1; f < 6; f++) {
            if (!localViews[v + f].cached) {
              anyUncached = true;
              break;
            }
          }
        }
        if (anyUncached) {
          const r = lv.radius;
          const lx = cam.x + lv.lightX;
          const ly = cam.y + lv.lightY;
          const lz = cam.z + lv.lightZ;
          bq.minX = lx - r; bq.minY = ly - r; bq.minZ = lz - r;
          bq.maxX = lx + r; bq.maxY = ly + r; bq.maxZ = lz + r;
          results.length = 0;
          spatial.index.query(bq, results);
          for (let i = 0; i < results.length; i++) {
            const id = results[i];
            const renderer = itemsById[id];
            const rec = recordsById[id];
            if (!renderer || !rec || rec.visibleFrame === frame || rec.shadowFrame === frame || !renderer.sceneObject.castShadows)
              continue;
            rec.shadowFrame = frame;
            this.emitModelRenderer(renderer, rec, false, true);
          }
        }
        v += isSix ? 6 : 1;
      }
    }

    const customObjects = sceneCustomObjects.get(scene);
    if (customObjects) {
      this.customFrame++;
      for (const object of customObjects)
        if (!tags || tags.passes(null, object.tags))
          this.collectCustomObject(object, cam, shadows);
    }

    for (let i = 0; i < gizmoModels.count; i++)
      this.collectGizmoModel(gizmoModels.items[i], cam, shadows);
  }

  /**
   * Draw items for a {@link Gizmo.draw} model: drawn like a ModelRenderer with the model's own materials, tinted,
   * frustum culled and depth tested with the scene, never picked or outlined. engine draws these in the gizmo scene
   * world over the editor view.
   */
  private collectGizmoModel(gizmo: GizmoModel, cam: Vector3, shadows: boolean): void {
    const model = gizmo.model;
    if (!model)
      return;

    const mesh = this.ensureMesh(model);
    if (!mesh)
      return;

    const transform = gizmo.transform;
    const m = this.scratchModel.fromTRSOffset(transform.position, this.anchorVec, transform.rotation, transform.scale).m;
    const c = mesh.bounds.center;
    const ax = m[0] * c.x + m[4] * c.y + m[8] * c.z + m[12];
    const ay = m[1] * c.x + m[5] * c.y + m[9] * c.z + m[13];
    const az = m[2] * c.x + m[6] * c.y + m[10] * c.z + m[14];
    const cx = ax + this.anchorVec.x - cam.x;
    const cy = ay + this.anchorVec.y - cam.y;
    const cz = az + this.anchorVec.z - cam.z;
    const s = transform.scale;
    const radius = mesh.radius * Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z));
    const visible = this.sphereVisible(cx, cy, cz, radius);
    const caster = shadows && gizmo.castShadows;
    if (!visible && !caster)
      return;

    const tint = gizmo.colorTint;
    const distance = Math.sqrt(cx * cx + cy * cy + cz * cz);
    for (let sub = 0; sub < mesh.submeshes.length; sub++) {
      let material = this.modelMaterial(model, mesh.submeshes[sub].material, null) ?? this.defaultMaterial;
      if (material.state === "error")
        material = this.defaultMaterial;
      else if (!material.isLoaded)
        continue;

      const materialData = this.ensureMaterial(material);
      const item = this.nextDrawItem();
      item.pipelines = materialData.pipelines;
      item.pipelineId = materialData.pipelines.id;
      item.material = materialData;
      item.materialResource = material;
      item.mesh = mesh;
      item.submesh = sub;
      item.lod = 0;
      item.bin = this.drawBins.binFor(item.pipelineId, materialData.id, mesh.id, sub, 0);
      item.pickId = 0;
      item.selected = 0;
      item.attributes = this.gizmoAttributes;

      const instance = this.itemInstance(item, materialData.pipelines.info);
      for (let i = 0; i < 16; i++)
        instance[i] = m[i];

      instance[16] = tint.r;
      instance[17] = tint.g;
      instance[18] = tint.b;
      instance[19] = tint.a;
      item.instanceU32[20] = 0;
      instance[21] = 0;
      item.transformSlot = this.transformBuffer.writeVariableFrameEntry(instance, materialData.pipelines.info.instanceStride);
      item.sortKey = materialData.id * 65536 + (mesh.id % 4096) * 16 + sub;
      item.visible = visible;
      item.translucent = materialData.pipelines.translucent;
      item.translucentOrder = materialData.pipelines.translucentOrder;
      item.caster = caster && materialData.pipelines.castsShadows;
      item.distance = distance;
      item.cx = cx;
      item.cy = cy;
      item.cz = cz;
      item.radius = radius;
    }
  }

  /**
   * Draw items for the {@link Graphics.draw} calls a SceneCustomObject makes when it renders (engine renders it with
   * its view's other objects): each draws like a model submesh placed by the object's transform.
   */
  private collectCustomObject(object: SceneCustomObject, cam: Vector3, shadows: boolean): void {
    if (!object.renderingEnabled || !object.isValid)
      return;

    // World-space bounds; infinite ones (none set) always draw and sort by the object's position.
    const transform = object.transform;
    const bounds = object.bounds;
    const finite = Number.isFinite(bounds.mins.x + bounds.mins.y + bounds.mins.z + bounds.maxs.x + bounds.maxs.y + bounds.maxs.z);
    const center = finite ? bounds.center : transform.position;
    const cx = center.x - cam.x, cy = center.y - cam.y, cz = center.z - cam.z;
    const radius = finite ? bounds.size.length / 2 : Infinity;
    const visible = this.sphereVisible(cx, cy, cz, radius);
    const caster = shadows && object.castShadows;
    if (!visible && !caster)
      return;

    const draws = this.customDraws;
    draws.length = 0;
    Graphics._begin(draws);
    try {
      object._renderInternal();
    } finally {
      Graphics._end();
    }

    const m = this.scratchModel.fromTRSOffset(transform.position, this.anchorVec, transform.rotation, transform.scale).m;
    const tint = object.colorTint;
    const distance = Math.sqrt(cx * cx + cy * cy + cz * cz);
    for (const draw of draws) {
      let material = draw.material;
      if (material.state === "error")
        material = this.defaultMaterial;
      else if (!material.isLoaded)
        continue;

      const mesh = this.customMesh(draw);
      const materialData = this.ensureMaterial(material);
      const item = this.nextDrawItem();
      item.pipelines = materialData.pipelines;
      item.pipelineId = materialData.pipelines.id;
      item.material = materialData;
      item.materialResource = material;
      item.mesh = mesh;
      item.submesh = mesh.submeshes.length - 1;
      item.lod = 0;
      item.bin = this.drawBins.binFor(item.pipelineId, materialData.id, mesh.id, item.submesh, 0);
      item.pickId = 0;
      item.selected = 0;
      item.attributes = draw.attributes ?? object.attributes;

      const instance = this.itemInstance(item, materialData.pipelines.info);
      for (let i = 0; i < 16; i++)
        instance[i] = m[i];

      instance[16] = tint.r;
      instance[17] = tint.g;
      instance[18] = tint.b;
      instance[19] = tint.a;
      item.instanceU32[20] = 0;
      instance[21] = 0;
      item.transformSlot = this.transformBuffer.writeVariableFrameEntry(instance, materialData.pipelines.info.instanceStride);
      item.sortKey = materialData.id * 65536 + (mesh.id % 4096) * 16 + Math.min(item.submesh, 15);
      item.visible = visible;
      item.translucent = materialData.pipelines.translucent;
      item.translucentOrder = materialData.pipelines.translucentOrder;
      item.caster = caster && materialData.pipelines.castsShadows;
      item.distance = distance;
      item.cx = cx;
      item.cy = cy;
      item.cz = cz;
      item.radius = radius;
    }
  }

  /** The GPU mesh for a custom draw's buffers, uploaded when they changed, with the draw's index range appended. */
  private customMesh(draw: CustomDraw): GpuMesh {
    let byIndex = this.customMeshes.get(draw.vertexBuffer);
    if (!byIndex) {
      byIndex = new Map();
      this.customMeshes.set(draw.vertexBuffer, byIndex);
    }

    const vertexBuffer = this.customVertexBuffer(draw.vertexBuffer);
    const indexBuffer = this.customIndexBuffer(draw.indexBuffer);
    let entry = byIndex.get(draw.indexBuffer);
    if (!entry) {
      const mesh: GpuMesh = { id: this.nextCustomMeshId++, vertexBuffer, indexBuffer, indexFormat: draw.indexBuffer.elementSize === 2 ? "uint16" : "uint32", submeshes: [], bounds: BBox.zero, radius: 0 };
      entry = { mesh, frame: 0 };
      byIndex.set(draw.indexBuffer, entry);
    }

    if (entry.frame !== this.customFrame) {
      entry.frame = this.customFrame;
      entry.mesh.submeshes.length = 0;
    }

    entry.mesh.submeshes.push({ firstIndex: draw.startIndex, indexCount: draw.indexCount, material: "" });
    return entry.mesh;
  }

  /** A custom vertex GpuBuffer on the GPU in the mesh layout ({@link VERTEX_LAYOUT}), repacked when it changed. */
  private customVertexBuffer(source: GpuBuffer<Vertex>): GPUBuffer {
    let entry = this.customBuffers.get(source);
    if (!entry) {
      const size = source.elementCount * VERTEX_STRIDE;
      entry = { buffer: this.device.createBuffer({ label: source.debugName, size: Math.max(16, size), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }), staging: new ArrayBuffer(size), version: -1 };
      this.customBuffers.set(source, entry);
    }

    if (entry.version !== source.version) {
      entry.version = source.version;
      packCustomVertices(source.data, entry.staging);
      this.device.queue.writeBuffer(entry.buffer, 0, entry.staging);
    }

    return entry.buffer;
  }

  /** A custom index GpuBuffer on the GPU, 16 or 32 bits per index by its element size, rewritten when it changed. */
  private customIndexBuffer(source: GpuBuffer<number>): GPUBuffer {
    let entry = this.customBuffers.get(source);
    if (!entry) {
      // writeBuffer copies whole four-byte words, so a 16-bit buffer with an odd count gets one pad index.
      const size = Math.ceil((source.elementCount * (source.elementSize === 2 ? 2 : 4)) / 4) * 4;
      entry = { buffer: this.device.createBuffer({ label: source.debugName, size: Math.max(16, size), usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST }), staging: new ArrayBuffer(size), version: -1 };
      this.customBuffers.set(source, entry);
    }

    if (entry.version !== source.version) {
      entry.version = source.version;
      const indices = source.elementSize === 2 ? new Uint16Array(entry.staging) : new Uint32Array(entry.staging);
      const data = source.data;
      for (let i = 0; i < data.length; i++)
        indices[i] = data[i] ?? 0;

      this.device.queue.writeBuffer(entry.buffer, 0, entry.staging);
    }

    return entry.buffer;
  }

  /**
   * The material each submesh of `mesh` draws with for `renderer` (null for the default material): its override,
   * its slot overrides, then the model's material. Cached per renderer while its inputs stay the same; renderers with
   * slot overrides (an editable JSON object) resolve every frame.
   */
  private submeshMaterials(renderer: ModelRenderer, model: Model, mesh: GpuMesh): Array<Material | null> {
    const submeshes = mesh.submeshes;
    const override = renderer.materialOverride ?? renderer.sceneObject.materialOverride;
    if (renderer.materials) {
      const out = this.materialScratch;
      out.length = submeshes.length;
      for (let sub = 0; sub < submeshes.length; sub++) {
        const name = submeshes[sub].material;
        out[sub] = override ?? renderer.slotMaterialOverride(name) ?? this.modelMaterial(model, name, renderer.materialGroup);
      }

      return out;
    }

    let entry = this.resolvedMaterials.get(renderer);
    if (entry && entry.mesh === mesh && entry.model === model && entry.modelVersion === model.version && entry.override === override && entry.group === renderer.materialGroup)
      return entry.materials;

    const materials = submeshes.map((s) => override ?? this.modelMaterial(model, s.material, renderer.materialGroup));
    entry = { mesh, model, modelVersion: model.version, override, group: renderer.materialGroup, materials };
    this.resolvedMaterials.set(renderer, entry);
    return materials;
  }

  /**
   * The material for a glTF material name. Unmapped names fall back to the model's `"*"` entry (the
   * importer's stand-in for an engine vmdl `global_default_material`), then to its only material.
   */
  private modelMaterial(model: Model, gltfName: string, group: string | null): Material | null {
    const direct = model.materialFor(gltfName, group);
    if (direct)
      return direct;

    const map = model.json?.materials;
    if (!map)
      return null;

    const values = Object.values(map);
    const fallback = map["*"] ?? map[""] ?? (values.length === 1 ? values[0] : undefined);
    return fallback ? Material.load(fallback) : null;
  }

  private nextDrawItem(): DrawItem {
    let item = this.drawItems[this.drawCount];
    if (!item) {
      const instance = new Float32Array(24);
      item = { instance, instanceU32: new Uint32Array(instance.buffer), slotsFrom: { attributes: null, version: -1, material: null, materialVersion: -1, info: null } } as DrawItem;
      this.drawItems.push(item);
    }

    this.drawCount++;
    return item;
  }

  /**
   * Batch the main pass (opaque grouped in O(N + B log B) by pipeline/material/mesh/submesh/lod via `DrawBinTable`,
   * translucent back-to-front) and each shadow cascade / uncached local shadow view, writing 4-byte `instanceIds`
   * into `TransformBuffer` instead of duplicating full `Instance` structs per view.
   */
  private buildBatches(): Batch[] {
    const items = this.drawItems;
    const count = this.drawCount;
    const cascades = this.lighting.cascadeCount;
    const localCount = this.lighting.localShadowViewCount;

    this.drawBins.sweepUnused(this.frameNumber);
    this.batchPoolCount = 0;

    const opaqueOrder = this.drawOrder;
    const translucentOrder = this.translucentOrder;
    opaqueOrder.length = 0;
    translucentOrder.length = 0;
    for (let i = 0; i < count; i++) {
      const item = items[i];
      if (!item.visible)
        continue;
      if (item.translucent)
        translucentOrder.push(i);
      else
        opaqueOrder.push(i);
    }
    this.hasOpaque = opaqueOrder.length > 0;
    let hasNonRefractiveTranslucent = false;
    let hasRefraction = false;
    let translucentDepthWrite = false;
    for (let i = 0; i < translucentOrder.length; i++) {
      const p = items[translucentOrder[i]].pipelines;
      if (p.needsSceneColor)
        hasRefraction = true;
      else
        hasNonRefractiveTranslucent = true;
      if (p.writesDepth)
        translucentDepthWrite = true;
    }
    this.hasTranslucent = hasNonRefractiveTranslucent;
    this.hasRefraction = hasRefraction;
    this.hasTranslucentDepthWrite = translucentDepthWrite;

    if (opaqueOrder.length > 1)
      this.drawBins.groupByBin(opaqueOrder, opaqueOrder.length, this.getItemBin, this.binRuns);
    if (translucentOrder.length > 1)
      translucentOrder.sort(this.compareDrawIndex);

    const batches = this.mainBatches;
    batches.length = 0;
    this.appendBatches(opaqueOrder, batches, 0);
    if (translucentOrder.length > 0)
      this.appendBatches(translucentOrder, batches, 0);

    for (const list of this.shadowBatches)
      list.length = 0;

    // Group every shadow caster once via O(N + B log B) DrawBinTable; each shadow view filters in that order.
    const casters = this.casterOrder;
    casters.length = 0;
    if (cascades > 0 || localCount > 0) {
      for (let i = 0; i < count; i++)
        if (items[i].caster)
          casters.push(i);

      if (casters.length > 1)
        this.drawBins.groupByBin(casters, casters.length, this.getItemBin, this.binRuns);
    }

    const minTexels = this.lighting.shadowSettings.minCasterTexels ?? DEFAULT_MIN_SHADOW_CASTER_TEXELS;
    let cascadeMask = 0;
    for (let c = 0; c < cascades; c++) {
      const cascade = this.lighting.cascades[c];
      const axes = cascade.axes;
      const offset = cascade.offset;
      const texelSize = cascade.texelSize;
      const receivers = cascade.receivers;
      const order = opaqueOrder;
      order.length = 0;
      for (let k = 0; k < casters.length; k++) {
        const i = casters[k];
        const item = items[i];
        const r = item.radius;
        if (texelSize > 0 && cullByCascadeTexelSize(r, texelSize, minTexels))
          continue;
        if (receivers && !receivers.mayShadowSphere(item.cx, item.cy, item.cz, r))
          continue;

        // Bounding sphere against the cascade's light-space box.
        const lx = item.cx * axes[0] + item.cy * axes[1] + item.cz * axes[2] + offset[0];
        const ly = item.cx * axes[3] + item.cy * axes[4] + item.cz * axes[5] + offset[1];
        const lz = item.cx * axes[6] + item.cy * axes[7] + item.cz * axes[8] + offset[2];
        if (Math.abs(lx) > cascade.halfWidth + r || Math.abs(ly) > cascade.halfWidth + r || lz < -r || lz > cascade.far + r)
          continue;

        order.push(i);
      }

      if (order.length > 0) {
        cascadeMask |= 1 << c;
        const texelsPerUnit = texelSize > 0 ? 1 / texelSize : 0;
        this.appendBatches(order, this.shadowBatches[c], texelsPerUnit);
      }
    }
    this.lighting.setCascadeHasCastersMask(cascadeMask, true);

    for (const list of this.localShadowBatches)
      list.length = 0;

    // Local shadow views: skip cached faces, group 6-face point light cubes via 6-bit face mask, and cull by texel size.
    const views = this.lighting.localShadowViews;
    let v = 0;
    while (v < localCount) {
      const view = views[v];
      // Detect a full 6-face point light cube group (faces 0..5 for the same light) to share one light-sphere query.
      const isSixFaceGroup =
        view.cube &&
        view.face === 0 &&
        v + 5 < localCount &&
        views[v + 5].cube &&
        views[v + 5].face === 5 &&
        views[v + 5].cacheKey === view.cacheKey;

      if (isSixFaceGroup) {
        let activeFaceMask = 0;
        for (let f = 0; f < 6; f++) {
          const fv = views[v + f];
          this.pointFacePlanes[f] = fv.planes;
          this.pointFaceOrders[f].length = 0;
          if (fv.cached)
            this.stats.cachedShadowFaces++;
          else
            activeFaceMask |= 1 << f;
        }

        if (activeFaceMask !== 0 && casters.length > 0) {
          const lx = view.lightX;
          const ly = view.lightY;
          const lz = view.lightZ;
          const lRadius = view.radius;
          const tanHalfFov = view.tanHalfFov;
          const resolution = view.resolution;
          for (let k = 0; k < casters.length; k++) {
            const idx = casters[k];
            const item = items[idx];
            const dx = item.cx - lx;
            const dy = item.cy - ly;
            const dz = item.cz - lz;
            const distSq = dx * dx + dy * dy + dz * dz;
            if (resolution > 0 && cullByLocalTexelSize(distSq, item.radius, tanHalfFov, resolution, minTexels))
              continue;

            const mask = cullPointLightGroup(lx, ly, lz, lRadius, this.pointFacePlanes, item.cx, item.cy, item.cz, item.radius) & activeFaceMask;
            if (mask === 0)
              continue;
            for (let f = 0; f < 6; f++) {
              if ((mask & (1 << f)) !== 0)
                this.pointFaceOrders[f].push(idx);
            }
          }

          for (let f = 0; f < 6; f++) {
            if ((activeFaceMask & (1 << f)) !== 0 && this.pointFaceOrders[f].length > 0)
              this.appendBatches(this.pointFaceOrders[f], this.localShadowBatches[v + f], 0);
          }
        }
        v += 6;
        continue;
      }

      if (view.cached) {
        this.stats.cachedShadowFaces++;
        v++;
        continue;
      }

      const planes = view.planes;
      const lx = view.lightX;
      const ly = view.lightY;
      const lz = view.lightZ;
      const tanHalfFov = view.tanHalfFov;
      const resolution = view.resolution;
      const order = opaqueOrder;
      order.length = 0;
      for (let k = 0; k < casters.length; k++) {
        const idx = casters[k];
        const item = items[idx];
        const dx = item.cx - lx;
        const dy = item.cy - ly;
        const dz = item.cz - lz;
        if (resolution > 0 && cullByLocalTexelSize(dx * dx + dy * dy + dz * dz, item.radius, tanHalfFov, resolution, minTexels))
          continue;
        if (sphereInPlanes(planes, item.cx, item.cy, item.cz, item.radius))
          order.push(idx);
      }

      this.appendBatches(order, this.localShadowBatches[v], 0);
      v++;
    }

    return batches;
  }

  /** Allocate or reuse a pooled {@link Batch} object for this frame. */
  private nextBatch(pipelines: ShaderPipelines, material: MaterialRenderData, mesh: GpuMesh, submesh: number, lod: number, firstInstance: number): Batch {
    const idx = this.batchPoolCount++;
    let batch = this.batchPool[idx];
    if (!batch) {
      batch = { pipelines, material, mesh, submesh, lod, firstInstance, count: 0, prepassFrame: 0 };
      this.batchPool.push(batch);
    } else {
      batch.pipelines = pipelines;
      batch.material = material;
      batch.mesh = mesh;
      batch.submesh = submesh;
      batch.lod = lod;
      batch.firstInstance = firstInstance;
      batch.count = 0;
      batch.prepassFrame = 0;
    }

    return batch;
  }

  /** Append 4-byte `instanceIds` for `order` (already grouped/sorted), merging contiguous identical runs into batches. */
  private appendBatches(order: number[], batches: Batch[], shadowTexelsPerUnit: number): void {
    const items = this.drawItems;
    const tb = this.transformBuffer;
    let previous: DrawItem | null = null;
    let batch: Batch | null = null;

    for (let k = 0; k < order.length; k++) {
      const item = items[order[k]];
      const lod =
        shadowTexelsPerUnit > 0 && item.mesh.lodErrors && item.mesh.lodErrors.length > 1
          ? chooseLodByTexels(item.mesh.lodErrors, item.radius, shadowTexelsPerUnit, this.settings.meshLodBias)
          : item.lod;
      const same =
        previous !== null &&
        batch !== null &&
        previous.pipelines === item.pipelines &&
        previous.material === item.material &&
        previous.mesh === item.mesh &&
        previous.submesh === item.submesh &&
        batch.lod === lod;

      if (!same) {
        batch = this.nextBatch(item.pipelines, item.material, item.mesh, item.submesh, lod, tb.instanceIdCount);
        batches.push(batch);
      }

      tb.appendInstanceId(item.transformSlot);
      batch!.count++;
      previous = item;
    }
  }

  /**
   * The item's instance block sized for `info`'s stride, with its custom attribute slots resolved: the object's
   * attribute, else the material's parameter, else the shader default. The slots are only resolved again when the
   * object's attributes, the material or the shader changed since the item's last frame.
   */
  private itemInstance(item: DrawItem, info: CompiledShaderInfo): Float32Array {
    const floats = info.instanceStride / 4;
    if (item.instance.length !== floats) {
      item.instance = new Float32Array(floats);
      item.instanceU32 = new Uint32Array(item.instance.buffer);
      item.slotsFrom.info = null;
    }

    const data = item.instance;
    const from = item.slotsFrom;
    const attributes = item.attributes;
    const material = item.materialResource;
    if (from.info === info && from.attributes === attributes && from.version === attributes.version && from.material === material && from.materialVersion === material.version)
      return data;

    from.info = info;
    from.attributes = attributes;
    from.version = attributes.version;
    from.material = material;
    from.materialVersion = material.version;
    data[22] = 0;
    data[23] = 0;
    if (info.customSlots === 0)
      return data;

    const base = 24;
    data.fill(0, base, base + info.customSlots * 4);
    const slots = info.attributeSlots;
    for (let s = 0; s < slots.length; s++) {
      const { attribute, slot, offset: component } = slots[s];
      const own = attributes.get(attribute.name);
      const values = (own === undefined ? null : RenderAttributes.toNumbers(own)) ?? materialAttributeFallback(material, attribute.name, attribute.default);
      for (let i = 0; i < attribute.size; i++)
        data[base + slot * 4 + component + i] = values[i] ?? 0;
    }

    return data;
  }

  private uploadInstances(): void {
    const resized = this.transformBuffer.upload(this.device);
    if (resized) {
      this.frameBindGroup = this.createFrameBindGroup();
      this.particleFrameBindGroup = this.createParticleFrameBindGroup();
    }
  }

  /**
   * Render every non-empty directional shadow cascade (skipping already-clear empty cascades via `shouldRenderCascade`),
   * then each uncached point and spot light shadow view into its `depth16unorm` local shadow layer (refunding empty
   * face debt to `ShadowCache`).
   */
  private shadowPass(encoder: GPUCommandEncoder): void {
    for (let c = 0; c < this.lighting.cascadeCount; c++) {
      const batches = this.shadowBatches[c];
      const hasCasters = batches.length > 0;
      if (!this.lighting.shouldRenderCascade(c, hasCasters)) {
        this.stats.emptyCascadesSkipped++;
        continue;
      }
      const slot = FRAME_SLOT_CASCADES + c;
      if (hasCasters)
        this.uploadFrameSlot(slot, this.lighting.cascades[c].clip);
      this.shadowView(encoder, `shadow cascade ${c}`, this.lighting.shadowLayerView(c), slot, batches, false);
    }

    for (let v = 0; v < this.lighting.localShadowViewCount; v++) {
      const view = this.lighting.localShadowViews[v];
      if (view.cached)
        continue;
      const batches = this.localShadowBatches[v];
      const slot = FRAME_SLOT_LOCAL_SHADOWS + v;
      if (batches.length > 0)
        this.uploadFrameSlot(slot, view.clip);
      else if (view.cacheKey !== null)
        this.lighting.shadowCache.refund(view.cacheKey, 1);
      this.shadowView(encoder, view.cube ? `point shadow ${view.layer}` : `spot shadow ${view.layer}`, this.lighting.localShadowLayerView(view), slot, batches, true);
    }
  }

  /** One shadow view: clear `target` to the far plane and draw `batches` with their shadow pipelines. */
  private shadowView(encoder: GPUCommandEncoder, label: string, target: GPUTextureView, frameSlot: number, batches: Batch[], local: boolean): void {
    const pass = encoder.beginRenderPass({
      label,
      colorAttachments: [],
      depthStencilAttachment: { view: target, depthClearValue: 0, depthLoadOp: "clear", depthStoreOp: "store" },
    });

    if (batches.length === 0) {
      pass.end();
      return;
    }

    this.setFrameBindGroup(pass, frameSlot);
    let currentPipeline: GPURenderPipeline | null = null;
    let currentMaterial: MaterialRenderData | null = null;
    let currentMesh: GpuMesh | null = null;
    let passDraws = 0;
    let passInstances = 0;
    let passPipeBinds = 0;
    let passBgBinds = 1;
    let passVbBinds = 0;

    for (const batch of batches) {
      const pipeline = this.ensureShadowPipeline(batch.pipelines, local);
      if (!pipeline) {
        this.stats.pipelineMisses++;
        continue;
      }

      if (pipeline !== currentPipeline) {
        currentPipeline = pipeline;
        pass.setPipeline(pipeline);
        this.stats.pipelineBinds++;
        passPipeBinds++;
      }

      if (batch.material !== currentMaterial) {
        currentMaterial = batch.material;
        pass.setBindGroup(1, currentMaterial.bindGroup);
        this.stats.bindGroupBinds++;
        passBgBinds++;
      }

      if (batch.mesh !== currentMesh) {
        currentMesh = batch.mesh;
        pass.setVertexBuffer(0, currentMesh.vertexBuffer);
        pass.setIndexBuffer(currentMesh.indexBuffer, currentMesh.indexFormat);
        this.stats.vbBinds++;
        passVbBinds++;
      }

      const sub = meshSubmeshForLod(batch.mesh, batch.submesh, batch.lod);
      pass.drawIndexed(sub.indexCount, batch.count, sub.firstIndex, 0, batch.firstInstance);
      this.stats.drawCalls++;
      passDraws++;
      passInstances += batch.count;
    }

    pass.end();
    this.gpuTiming.recordPass(label, passDraws, passInstances, passPipeBinds, passBgBinds, passVbBinds);
  }

  /** The multisampled colour and depth the main pass draws into, sized like `targets`. */
  private ensureMsaaTargets(targets: Targets): NonNullable<Renderer["msaaTargets"]> {
    const current = this.msaaTargets;
    if (current && current.width === targets.width && current.height === targets.height)
      return current;

    current?.colorTexture.destroy();
    current?.depth.destroy();
    const size = [targets.width, targets.height];
    const samples = this.msaaSamples;
    const colorTexture = this.device.createTexture({ label: "hdr msaa", size, format: HDR_FORMAT, sampleCount: samples, usage: GPUTextureUsage.RENDER_ATTACHMENT });
    const depth = this.device.createTexture({ label: "depth msaa", size, format: DEPTH_FORMAT, sampleCount: samples, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const depthView = depth.createView();
    const resolveBindGroup = this.device.createBindGroup({ label: "depth resolve", layout: this.depthResolve.layout, entries: [{ binding: 0, resource: depthView }] });
    this.msaaTargets = { width: targets.width, height: targets.height, colorTexture, color: colorTexture.createView(), depth, depthView, resolveBindGroup };
    return this.msaaTargets;
  }

  /** True when every opaque prepass batch supports depth-only prepass (no color attachment needed). */
  private canUseDepthOnlyPrepass(): boolean {
    for (let i = 0; i < this.lastBatches.length; i++) {
      const p = this.lastBatches[i].pipelines;
      if (!p.translucent && p.wantsPrepass && !p.supportsDepthOnlyPrepass)
        return false;
    }
    return true;
  }

  /**
   * The depth-only prepass and the screen-space passes after it (`DepthPrepassLayer`, `DepthChainLayer`,
   * `ContactShadowLayer` and `ScreenSpaceReflectionsLayer`), when reflections or contact shadows need them.
   * With SSR active, uses temporal previous-frame `rgb10a2unorm` MRT normals (written during opaque `mainPass`)
   * so the prepass runs strictly depth-only without duplicating fragment shading.
   */
  private screenSpacePass(
    encoder: GPUCommandEncoder,
    view: ResolvedView,
    targets: Targets,
  ): { prepassed: boolean; history: ReflectionHistory | null; writeNormalsMrt: boolean; historyKey: object | null } {
    const out = this.scratchScreenResult;
    const ratio = ssrRatio(ssrDownsampleRatio(this.settings.screenSpaceReflectionQuality));
    const contactShadows = this.lighting.contactShadowLight;
    if ((ratio === 0 && !contactShadows) || !this.hasOpaque) {
      this.lighting.setScreenSpace(null);
      out.prepassed = false;
      out.history = null;
      out.writeNormalsMrt = false;
      out.historyKey = null;
      return out;
    }

    const msaa = this.msaaSamples > 1 ? this.ensureMsaaTargets(targets) : null;
    const historyKey = view.historyObject ?? this.postHistoryKey;
    const input = this.scratchScreenSpaceInput;
    input.width = targets.width;
    input.height = targets.height;
    input.depth = msaa ? msaa.depth : targets.depth;
    input.msaaSamples = this.msaaSamples;
    input.position = view.position;
    input.zNear = view.zNear;
    input.historyKey = historyKey;
    input.reflectionRatio = ratio;
    input.contactShadows = contactShadows;
    input.temporalNormals = ratio > 0;

    // Size everything first: the prepass binds the lighting group, which must not hold destroyed textures.
    const result = this.screenSpace.prepare(input);
    this.lighting.setScreenSpace(result);
    const depthOnly = this.canUseDepthOnlyPrepass();
    this.depthPrepass(encoder, targets, depthOnly, historyKey);
    this.screenSpace.run(encoder, input);
    out.prepassed = true;
    out.history = ratio > 0 ? this.screenSpace.history(historyKey) : null;
    out.writeNormalsMrt = ratio > 0;
    out.historyKey = historyKey;
    return out;
  }

  /**
   * Opaque draws that write depth into the main pass's depth buffer. Runs depth-only (`depthOnlyPrepass`) whenever
   * all opaque prepass batches support depth-only (the default with MRT normals in `mainPass`), avoiding duplicate
   * fragment/normal-map shading on High/Ultra presets.
   */
  private depthPrepass(encoder: GPUCommandEncoder, targets: Targets, depthOnly: boolean, historyKey: object): void {
    this.uploadModeFrame(0);
    const msaa = this.msaaSamples > 1 ? this.ensureMsaaTargets(targets) : null;
    const depthView = msaa ? msaa.depthView : targets.depthView;
    if (depthOnly) {
      const pass = encoder.beginRenderPass({
        label: "Depth Prepass",
        colorAttachments: [],
        depthStencilAttachment: { view: depthView, depthClearValue: 0, depthLoadOp: "clear", depthStoreOp: "store" },
      });
      this.setFrameBindGroup(pass, FRAME_SLOT_PREPASS);
      this.drawBatches(pass, false, "depthOnlyPrepass", false, "Depth Prepass");
      pass.end();
      return;
    }

    const normals = this.screenSpace.normalsTarget(targets.width, targets.height, this.msaaSamples, historyKey);
    const pass = encoder.beginRenderPass({
      label: "Depth Prepass",
      // Nothing drawn reads as no normal (rebuilt from depth) and fully rough.
      colorAttachments: [{ view: normals, clearValue: { r: 0, g: 0, b: 1, a: 0 }, loadOp: "clear", storeOp: "store" }],
      depthStencilAttachment: { view: depthView, depthClearValue: 0, depthLoadOp: "clear", depthStoreOp: "store" },
    });

    this.setFrameBindGroup(pass, FRAME_SLOT_PREPASS);
    pass.setBindGroup(2, this.lighting.bindGroup);
    this.stats.bindGroupBinds++;
    this.drawBatches(pass, false, "prepass", false, "Depth Prepass");
    pass.end();
    this.screenSpace.markNormalsWritten(historyKey);
  }

  /**
   * Draw this frame's main pass batches with the pipeline family `family` (skipping batches still compiling or not
   * participating in that pass). Only `countGeometry` passes add to instance and triangle stats.
   */
  private drawBatches(
    pass: GPURenderPassEncoder,
    translucent: boolean,
    family: "color" | "colorMrt" | "prepass" | "depthOnlyPrepass",
    countGeometry = true,
    passLabel = translucent ? "Translucent" : "Opaque",
    refractionFilter?: boolean,
  ): void {
    let currentPipeline: GPURenderPipeline | null = null;
    let currentMaterial: MaterialRenderData | null = null;
    let currentMesh: GpuMesh | null = null;
    let passDraws = 0;
    let passInstances = 0;
    let passPipeBinds = 0;
    let passBgBinds = 0;
    let passVbBinds = 0;

    const prepass = family === "prepass" || family === "depthOnlyPrepass";
    for (const batch of this.lastBatches) {
      if (batch.pipelines.translucent !== translucent)
        continue;
      if (refractionFilter !== undefined && batch.pipelines.needsSceneColor !== refractionFilter)
        continue;

      const pipeline =
        family === "color"
          ? this.ensureColorPipeline(batch.pipelines, false)
          : family === "colorMrt"
            ? this.ensureColorPipeline(batch.pipelines, true)
            : family === "depthOnlyPrepass"
              ? this.ensureDepthOnlyPrepassPipeline(batch.pipelines)
              : this.ensurePrepassPipeline(batch.pipelines);
      if (!pipeline) {
        if (!prepass || batch.pipelines.wantsPrepass)
          this.stats.pipelineMisses++;
        continue;
      }

      // An MRT draw that leaves depth to the prepass waits for the frame its prepass pipeline is ready in.
      if (prepass) {
        batch.prepassFrame = this.frameNumber;
      } else if (family === "colorMrt" && batch.pipelines.mrtTestsPrepassDepth && batch.prepassFrame !== this.frameNumber) {
        this.stats.pipelineMisses++;
        continue;
      }

      if (pipeline !== currentPipeline) {
        currentPipeline = pipeline;
        pass.setPipeline(currentPipeline);
        this.stats.pipelineBinds++;
        passPipeBinds++;
      }

      if (batch.material !== currentMaterial) {
        currentMaterial = batch.material;
        pass.setBindGroup(1, currentMaterial.bindGroup);
        this.stats.bindGroupBinds++;
        passBgBinds++;
      }

      if (batch.mesh !== currentMesh) {
        currentMesh = batch.mesh;
        pass.setVertexBuffer(0, currentMesh.vertexBuffer);
        pass.setIndexBuffer(currentMesh.indexBuffer, currentMesh.indexFormat);
        this.stats.vbBinds++;
        passVbBinds++;
      }

      const sub = meshSubmeshForLod(batch.mesh, batch.submesh, batch.lod);
      pass.drawIndexed(sub.indexCount, batch.count, sub.firstIndex, 0, batch.firstInstance);
      this.stats.drawCalls++;
      passDraws++;
      passInstances += batch.count;
      if (countGeometry) {
        this.stats.instances += batch.count;
        this.stats.triangles += (sub.indexCount / 3) * batch.count;
      }
    }

    if (passDraws > 0)
      this.gpuTiming.recordPass(passLabel, passDraws, passInstances, passPipeBinds, passBgBinds, passVbBinds);
  }

  /**
   * Opaque geometry (with optional `@location(1)` `rgb10a2unorm` MRT normals when SSR is active), the sky, then
   * translucent geometry into the HDR target, in the engine's layer order. Volumetric fog is applied inline inside
   * opaque, sky, and translucent shaders (no intermediate 1x->4x MSAA fog round-trip), and read-only depth attachments
   * avoid 4x MSAA depth32float stores on Sky+Translucent (and on prepassed MRT Opaque passes).
   */
  private mainPass(
    encoder: GPUCommandEncoder,
    _scene: Scene,
    view: ResolvedView,
    targets: Targets,
    screen: { prepassed: boolean; history: ReflectionHistory | null; writeNormalsMrt: boolean; historyKey: object | null },
    sky: SkyBox2D | undefined,
  ): void {
    const bg = view.background;
    const msaa = this.msaaSamples > 1 ? this.ensureMsaaTargets(targets) : null;
    const hasTranslucent = this.hasTranslucent;
    const hasRefraction = this.hasRefraction;
    const colorView = msaa ? msaa.color : targets.hdrView;
    const depthView = msaa ? msaa.depthView : targets.depthView;
    const reflections = this.screenSpace.reflections;
    // Alpha carries the fog/coverage weight (1 fogged, 0 cleared empty pixels).
    const clearValue = this.scratchClearColor;
    clearValue.r = srgbToLinear(bg.r);
    clearValue.g = srgbToLinear(bg.g);
    clearValue.b = srgbToLinear(bg.b);
    clearValue.a = 0;
    let history = screen.history;
    if (history && this.settings.screenSpaceReflectionHistory === "clear") {
      const hClear = this.scratchHistoryClearColor;
      hClear.r = clearValue.r;
      hClear.g = clearValue.g;
      hClear.b = clearValue.b;
      reflections.clearHistory(encoder, history, hClear);
      history = null;
    }

    const writeMrt = screen.writeNormalsMrt && this.hasOpaque && screen.historyKey !== null;
    const splitAfterOpaque = Boolean(history) || writeMrt;
    const historyMip0 = history ? reflections.historyMip0(history, targets.width, targets.height) : null;

    const opaqueAttachments: GPURenderPassColorAttachment[] = [{
      view: colorView,
      resolveTarget: msaa ? (historyMip0 ?? (splitAfterOpaque ? undefined : targets.hdrView)) : undefined,
      clearValue,
      loadOp: "clear",
      storeOp: msaa && !splitAfterOpaque && !hasRefraction ? "discard" : "store",
    }];
    if (writeMrt) {
      const normalsView = this.screenSpace.normalsTarget(targets.width, targets.height, this.msaaSamples, screen.historyKey!);
      opaqueAttachments.push({
        view: normalsView,
        clearValue: { r: 0, g: 0, b: 1, a: 0 },
        loadOp: "clear",
        storeOp: "store",
      });
    }

    // When the depth prepass already wrote depth and every opaque MRT batch tests depth without writing it,
    // bind depth as read-only to eliminate a full 4x MSAA depth32float store (~59 MB/frame at 2K).
    let opaqueDepthReadOnly = false;
    if (screen.prepassed && writeMrt && splitAfterOpaque) {
      opaqueDepthReadOnly = true;
      for (let i = 0; i < this.lastBatches.length; i++) {
        const p = this.lastBatches[i].pipelines;
        if (!p.translucent && p.writesDepth && !p.mrtTestsPrepassDepth) {
          opaqueDepthReadOnly = false;
          break;
        }
      }
    }

    let pass = encoder.beginRenderPass({
      label: "Opaque",
      colorAttachments: opaqueAttachments,
      depthStencilAttachment: opaqueDepthReadOnly
        ? { view: depthView, depthReadOnly: true }
        : { view: depthView, depthClearValue: 0, depthLoadOp: screen.prepassed ? "load" : "clear", depthStoreOp: "store" },
    });

    if (this.hasOpaque) {
      this.setFrameBindGroup(pass, FRAME_SLOT_MAIN);
      pass.setBindGroup(2, this.lighting.bindGroup);
      this.stats.bindGroupBinds++;
      this.drawBatches(pass, false, writeMrt ? "colorMrt" : "color", true, "Opaque");
      if (writeMrt)
        this.screenSpace.markNormalsWritten(screen.historyKey!);
    }

    if (splitAfterOpaque) {
      pass.end();
      // Copy single-sample opaque output before the sky overwrites it; GGX mip generation is deferred past mainPass.
      if (history && !msaa)
        reflections.captureHistory(encoder, history, targets.hdr, false);
      pass = encoder.beginRenderPass({
        label: "Sky and translucent",
        colorAttachments: [{ view: colorView, resolveTarget: msaa ? targets.hdrView : undefined, loadOp: "load", storeOp: msaa && !hasRefraction ? "discard" : "store" }],
        depthStencilAttachment: this.hasTranslucentDepthWrite
          ? { view: depthView, depthLoadOp: "load", depthStoreOp: "store" }
          : { view: depthView, depthReadOnly: true },
      });
      this.setFrameBindGroup(pass, FRAME_SLOT_MAIN);
    } else if (!this.hasOpaque && (sky?.skyMaterial || hasTranslucent || (hasRefraction && view.grid))) {
      this.setFrameBindGroup(pass, FRAME_SLOT_MAIN);
    }

    // The sky fills only what nothing drew: it sits at the far plane, depth tested against it.
    // A sky material with a sky shader draws itself; a plain textured one uses the built-in equirect sky.
    if (sky?.skyMaterial && !this.skyShaders.draw(pass, sky, this.lighting.bindGroup)) {
      const material = sky.skyMaterial;
      const path = material.textures.SkyTexture ?? material.textures.TextureColor ?? (typeof material.params.SkyTexture === "string" ? material.params.SkyTexture : null);
      const { view: texView } = this.textures.get(path, "srgb", "black");
      if (texView !== this.sky.view || !this.sky.bindGroup) {
        this.sky.view = texView;
        this.sky.bindGroup = this.device.createBindGroup({
          layout: this.sky.layout,
          entries: [
            { binding: 0, resource: this.equirectSkySampler },
            { binding: 1, resource: texView },
          ],
        });
      }

      pass.setPipeline(this.sky.pipeline);
      pass.setBindGroup(1, this.sky.bindGroup);
      pass.setBindGroup(2, this.lighting.bindGroup);
      this.stats.pipelineBinds++;
      this.stats.bindGroupBinds += 2;
      pass.draw(3);
    }

    if (hasTranslucent) {
      this.ensureModeFrame1();
      this.setFrameBindGroup(pass, FRAME_SLOT_TRANSLUCENT);
      pass.setBindGroup(2, this.lighting.bindGroup);
      this.stats.bindGroupBinds++;
      this.drawBatches(pass, true, "color", true, "Translucent", false);
    }

    if (hasRefraction) {
      // In editor viewports with the ground grid enabled, draw the grid into HDR before snapshotting so
      // grid lines visibly refract through translucent/refractive surfaces.
      if (view.grid)
        this.drawHdrGrid(pass);
      pass.end();

      const refractionView = this.ensureRefractionTarget(targets);
      encoder.copyTextureToTexture(
        { texture: targets.hdr },
        { texture: targets.refractionColor! },
        [targets.width, targets.height],
      );

      pass = encoder.beginRenderPass({
        label: "Refraction",
        colorAttachments: [{ view: colorView, resolveTarget: msaa ? targets.hdrView : undefined, loadOp: "load", storeOp: msaa ? "discard" : "store" }],
        depthStencilAttachment: { view: depthView, depthLoadOp: "load", depthStoreOp: "store" },
      });
      this.ensureModeFrame1();
      this.setFrameBindGroup(pass, FRAME_SLOT_TRANSLUCENT);
      pass.setBindGroup(2, this.lighting.getRefractionBindGroup(refractionView));
      this.stats.bindGroupBinds++;
      this.drawBatches(pass, true, "color", true, "Refraction", true);
    }

    pass.end();
    this.resolveDepth(encoder, targets, msaa);

    if (history)
      reflections.generateHistoryMips(encoder, history);
  }

  /** Lazily allocate the single-sample HDR scene-colour copy used by screen-space refraction passes. */
  private ensureRefractionTarget(targets: Targets): GPUTextureView {
    if (!targets.refractionColor || !targets.refractionColorView) {
      targets.refractionColor = this.device.createTexture({
        label: "refraction color",
        size: [targets.width, targets.height],
        format: HDR_FORMAT,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      targets.refractionColorView = targets.refractionColor.createView();
    }
    return targets.refractionColorView;
  }

  /** True when `targets.depth` currently holds all-zero far depth (so empty views skip MSAA depth resolve). */
  private resolvedDepthClear = false;

  /** Resolve the multisampled depth into `targets.depth` (sample 0, engine `depthresolve.shader`); no-op without MSAA. */
  private resolveDepth(encoder: GPUCommandEncoder, targets: Targets, msaa: Renderer["msaaTargets"]): void {
    if (!msaa)
      return;

    // When no opaque or depth-writing translucent geometry wrote depth this frame, clear targets.depth directly (once)
    // instead of running a full-screen 4x MSAA depth resolve shader.
    if (!this.hasOpaque && !this.hasTranslucentDepthWrite) {
      if (this.resolvedDepthClear)
        return;

      encoder.beginRenderPass({
        label: "depth clear",
        colorAttachments: [],
        depthStencilAttachment: { view: targets.depthView, depthClearValue: 0, depthLoadOp: "clear", depthStoreOp: "store" },
      }).end();
      this.resolvedDepthClear = true;
      return;
    }

    this.resolvedDepthClear = false;
    const resolve = encoder.beginRenderPass({
      label: "depth resolve",
      colorAttachments: [],
      depthStencilAttachment: { view: targets.depthView, depthClearValue: 0, depthLoadOp: "clear", depthStoreOp: "store" },
    });
    resolve.setPipeline(this.depthResolve.pipeline);
    resolve.setBindGroup(0, msaa.resolveBindGroup);
    resolve.draw(3);
    resolve.end();
  }

  /**
   * Build this view's volumetric fog volume (see `post/volumetric-fog.ts`) before the main pass and hand it to the lit
   * and sky shaders, which fog surfaces inline at their own depth. Returns whether the view has volumetric fog.
   */
  private prepareFog(encoder: GPUCommandEncoder, scene: Scene, view: ResolvedView, targets: Targets, sky: SkyBox2D | undefined): boolean {
    if (this.drawCount === 0 && !sky) {
      this.post.fog.active = false;
      this.lighting.setVolumetricFog(null, this.post.fog.sliceParams, true);
      return false;
    }

    const f = this.frameData;
    const sun = FrameLayout.sunDirection;
    const sunColor = FrameLayout.sunColor;
    const hasSun = f[sun + 3] > 0;
    const sunDir = this.scratchFogSunDir;
    const sunCol = this.scratchFogSunColor;
    if (hasSun) {
      sunDir[0] = f[sun]; sunDir[1] = f[sun + 1]; sunDir[2] = f[sun + 2];
      sunCol[0] = f[sunColor]; sunCol[1] = f[sunColor + 1]; sunCol[2] = f[sunColor + 2];
    } else {
      sunDir[0] = 0; sunDir[1] = 0; sunDir[2] = 0;
      sunCol[0] = 0; sunCol[1] = 0; sunCol[2] = 0;
    }

    const fog = this.post.fog;
    const fogInput = this.scratchFogInput;
    fogInput.scene = scene;
    fogInput.position = view.position;
    fogInput.rotation = view.rotation;
    fogInput.verticalFov = view.verticalFov;
    fogInput.aspect = targets.width / targets.height;
    fogInput.zNear = view.zNear;
    fogInput.sunDirection = sunDir;
    fogInput.sunColor = sunCol;
    fogInput.textures = this.textures;
    fogInput.sky = sky;
    fogInput.sunFogStrength = hasSun ? f[sunColor + 3] : 1;
    const active = fog.prepare(this.device, encoder, fogInput);

    this.lighting.setVolumetricFog(active ? fog.volumeView : null, fog.sliceParams, true);
    return active;
  }

  /** Default key for post history (auto exposure) when the view has no post process object. */
  private readonly postHistoryKey = {};

  /**
   * Post processing into the swap chain (see `post/post-pipeline.ts`), then the Gizmo lines over it, depth tested
   * against the resolved scene depth. Hook for the main pass: the pipeline reads `targets.hdr` / `targets.depth`
   * and the sun from the frame uniform as {@link writeFrameUniforms} left it.
   */
  private compositePass(encoder: GPUCommandEncoder, scene: Scene, targets: Targets, view: ResolvedView, swapchain: GPUTexture): void {
    const output = swapchain.createView();
    const f = this.frameData;
    const sun = FrameLayout.sunDirection;
    const sunColor = FrameLayout.sunColor;
    const hasSun = f[sun + 3] > 0;

    const sunDir = this.scratchPostSunDir;
    const sunCol = this.scratchPostSunColor;
    if (hasSun) {
      sunDir[0] = f[sun]; sunDir[1] = f[sun + 1]; sunDir[2] = f[sun + 2];
      sunCol[0] = f[sunColor]; sunCol[1] = f[sunColor + 1]; sunCol[2] = f[sunColor + 2];
    } else {
      sunDir[0] = 0; sunDir[1] = 0; sunDir[2] = 0;
      sunCol[0] = 0; sunCol[1] = 0; sunCol[2] = 0;
    }

    const postInput = this.scratchPostInput;
    postInput.scene = scene;
    postInput.effectsFrom = view.postObject;
    postInput.volumes = view.postProcess;
    postInput.historyKey = view.historyObject ?? this.postHistoryKey;
    postInput.keepExposure = view.postProcessingOff;
    postInput.color = targets.hdr;
    postInput.depth = targets.depth;
    this.post.bloomEnabled = this.settings.bloom;
    this.post.sharpenEnabled = this.settings.sharpen;
    postInput.bloomLayer = this.settings.bloom ? this.particles.bloomLayerView : null;
    postInput.output = output;
    postInput.position = view.position;
    postInput.rotation = view.rotation;
    postInput.verticalFov = view.verticalFov;
    postInput.zNear = view.zNear;
    postInput.lighting.sunDirection = sunDir;
    postInput.lighting.sunColor = sunCol;
    postInput.lighting.sunFogStrength = 1;
    postInput.time = Time.now;
    postInput.deltaTime = RealTime.delta;
    this.post.render(encoder, postInput);

    const hasGrid = view.grid && !this.hasRefraction;
    const hasLines = gizmoLines.depthTested.count + gizmoLines.overlay.count > 0;
    if (!hasGrid && !hasLines)
      return;

    // Depth attachment must match the swap chain size; skip overlays on a transient mismatched frame.
    if (swapchain.width !== targets.width || swapchain.height !== targets.height)
      return;

    const pass = encoder.beginRenderPass({
      label: hasGrid ? "editor overlays" : "gizmo lines",
      colorAttachments: [{ view: output, loadOp: "load", storeOp: "store" }],
      depthStencilAttachment: { view: targets.depthView, depthReadOnly: true },
    });

    if (hasGrid)
      this.drawGrid(pass);
    if (hasLines)
      this.drawLines(pass, view);
    pass.end();
  }

  /** Draw the infinite procedural ground grid (Z = 0) depth-tested against the scene. */
  private drawGrid(pass: GPURenderPassEncoder): void {
    const pipeline = (this.gridPipeline ??= this.createGridPipeline());
    pass.setPipeline(pipeline);
    this.setFrameBindGroup(pass, FRAME_SLOT_MAIN);
    pass.draw(3);
    this.stats.drawCalls++;
  }

  /** Draw the editor ground grid into the HDR/MSAA target before snapshotting for refraction. */
  private drawHdrGrid(pass: GPURenderPassEncoder): void {
    if (!this.gridHdrPipeline || this.gridHdrPipeline.sampleCount !== this.msaaSamples) {
      this.gridHdrPipeline = {
        pipeline: this.createGridPipeline(HDR_FORMAT, this.msaaSamples),
        sampleCount: this.msaaSamples,
      };
    }
    pass.setPipeline(this.gridHdrPipeline.pipeline);
    this.setFrameBindGroup(pass, FRAME_SLOT_MAIN);
    pass.draw(3);
    this.stats.drawCalls++;
  }

  /** Create the lazy infinite ground grid pipeline used by editor viewports. */
  private createGridPipeline(format: GPUTextureFormat = this.gpu.canvasFormat, sampleCount = 1): GPURenderPipeline {
    const module = this.device.createShaderModule({ label: "editor grid", code: GRID_WGSL });
    this.reportCompilation(module, "editor grid");
    return this.device.createRenderPipeline({
      label: sampleCount > 1 ? `editor grid (HDR ${sampleCount}x)` : format === HDR_FORMAT ? "editor grid (HDR)" : "editor grid",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.frameLayout] }),
      vertex: { module, entryPoint: "vsFullscreen" },
      fragment: {
        module,
        entryPoint: "fs",
        targets: [{
          format,
          blend: {
            color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
            alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
          },
        }],
      },
      primitive: { topology: "triangle-list" },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: "greater-equal" },
      multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
    });
  }

  private drawLines(pass: GPURenderPassEncoder, view: ResolvedView): void {
    const depth = gizmoLines.depthTested;
    const overlay = gizmoLines.overlay;
    const total = depth.count + overlay.count;
    if (total === 0)
      return;

    if (total * LINE_STRIDE > this.lines.capacity) {
      this.lines.buffer.destroy();
      this.lines.capacity = Math.max(total * LINE_STRIDE, this.lines.capacity * 2);
      this.lines.buffer = this.device.createBuffer({ label: "gizmo lines", size: this.lines.capacity, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    }

    const neededFloats = total * 7;
    if (neededFloats > this.lineScratch.length)
      this.lineScratch = new Float32Array(Math.max(neededFloats, this.lineScratch.length * 2));

    const data = this.lineScratch;
    const vx = view.position.x, vy = view.position.y, vz = view.position.z;
    const write = (buffer: LineBuffer, start: number) => {
      const pos = buffer.positions;
      const col = buffer.colors;
      for (let i = 0; i < buffer.count; i++) {
        const o = (start + i) * 7;
        const p3 = i * 3;
        const c4 = i * 4;
        data[o] = pos[p3] - vx;
        data[o + 1] = pos[p3 + 1] - vy;
        data[o + 2] = pos[p3 + 2] - vz;
        data[o + 3] = col[c4];
        data[o + 4] = col[c4 + 1];
        data[o + 5] = col[c4 + 2];
        data[o + 6] = col[c4 + 3];
      }
    };

    write(depth, 0);
    write(overlay, depth.count);
    this.device.queue.writeBuffer(this.lines.buffer, 0, data, 0, neededFloats);

    this.setFrameBindGroup(pass, FRAME_SLOT_MAIN);
    pass.setVertexBuffer(0, this.lines.buffer);
    if (depth.count > 0) {
      pass.setPipeline(this.lines.depthTested);
      pass.draw(depth.count, 1, 0, 0);
    }

    if (overlay.count > 0) {
      pass.setPipeline(this.lines.overlay);
      pass.draw(overlay.count, 1, depth.count, 0);
    }
  }

  private clearCanvas(encoder: GPUCommandEncoder, output: GPUTexture): void {
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: output.createView(), clearValue: { r: 0.02, g: 0.02, b: 0.03, a: 1 }, loadOp: "clear", storeOp: "store" }],
    });
    pass.end();
  }

  private ensureMesh(model: Model): GpuMesh | null {
    let data = model.renderData as ModelRenderData | null;

    if (data?.pending) {
      data.mesh = uploadMesh(this.device, data.pending, model.path);
      data.pending = undefined;
      data.status = "ready";
    }

    if (data && data.version === model.version)
      return data.status === "ready" ? data.mesh : null;

    if (!model.isLoaded || model.isProcedural)
      return data?.mesh ?? null;

    const meshPath = model.meshPath;
    const provider = ResourceLibrary.provider;
    if (!meshPath || !provider) {
      model.renderData = { status: "error", mesh: null, version: model.version } satisfies ModelRenderData;
      return null;
    }

    const previous = data?.mesh ?? null;
    data = { status: "loading", mesh: previous, version: model.version };
    model.renderData = data;
    const pending = data;

    // A reload (hot reload) reads the source: the compiled mesh listed at startup predates the change.
    loadGpuMesh(this.device, meshPath, model.path, { compiled: !previous, uploadQueue: this.uploadQueue, generateLods: true })
      .then((mesh) => {
        pending.mesh = mesh;
        pending.status = "ready";
      })
      .catch((error) => {
        pending.status = "error";
        Log.warning(`Mesh ${meshPath} for ${model.path} failed: ${error instanceof Error ? error.message : error}`);
      });

    return previous;
  }

  private ensureMaterial(material: Material): MaterialRenderData {
    let data = (this.materialData ? this.materialData.get(material) ?? null : material.renderData) as MaterialRenderData | null;

    // Nothing the pipelines or bound textures depend on changed: refresh LRU usage once per frame and skip resolution.
    const texturesValid = data !== null && data.invalidationVersion === this.textures.invalidationVersion && data.meshBakeEntry?.destroyed !== true;
    const fresh = data && data.materialVersion === material.version && data.registryVersion === ShaderRegistry.version && data.pipelineVersion === this.pipelineVersion;
    if (fresh && texturesValid && (data!.complete || data!.textureVersion === this.textures.version)) {
      if (data!.lastTouchedFrame !== this.frameNumber) {
        data!.lastTouchedFrame = this.frameNumber;
        this.textures.touch(data!.textureTokens);
      }
      if (data!.meshBakeEntry) {
        data!.meshBakeEntry.lastUsedFrame = this.frameNumber;
        data!.meshBakeEntry.lastUsedAt = this.frameTimeMs;
      }
      return data!;
    }

    const pipelines = this.pipelinesFor(material.shader, material.params);
    if (data && data.pipelines === pipelines && data.materialVersion === material.version && texturesValid && (data.complete || data.textureVersion === this.textures.version)) {
      data.registryVersion = ShaderRegistry.version;
      data.pipelineVersion = this.pipelineVersion;
      if (data.lastTouchedFrame !== this.frameNumber) {
        data.lastTouchedFrame = this.frameNumber;
        this.textures.touch(data.textureTokens);
      }
      if (data.meshBakeEntry) {
        data.meshBakeEntry.lastUsedFrame = this.frameNumber;
        data.meshBakeEntry.lastUsedAt = this.frameTimeMs;
      }
      return data;
    }

    const info = pipelines.info;
    const def = info.definition;
    const floats = materialParamsFloats(def);
    if (floats > this.materialParamScratch.length)
      this.materialParamScratch = new Float32Array(Math.max(floats, this.materialParamScratch.length * 2));
    const params = this.materialParamScratch.subarray(0, floats);
    packMaterialParams(def, material, params);

    const meshBakeTargets = info.meshBakeTargets;
    const bakeEnabled = meshBakeTargets > 0 && (typeof material.params.BakeEnabled === "number" ? material.params.BakeEnabled > 0.5 : Boolean(material.params.BakeEnabled));
    const bakeSize = bakeEnabled ? this.resolvedMeshBakeSize(def, material) : 0;
    const baseStateKey = materialStateKey(def, material);
    const stateKey = meshBakeTargets > 0 ? `${baseStateKey}|bake:${bakeSize}` : baseStateKey;
    const paramOnly =
      data !== null &&
      texturesValid &&
      data.pipelines === pipelines &&
      data.stateKey === stateKey &&
      data.complete &&
      data.paramsBuffer.size === params.byteLength &&
      (!bakeEnabled || (data.meshBakeEntry !== null && data.meshBakeEntry.size === bakeSize));

    if (paramOnly) {
      this.device.queue.writeBuffer(data!.paramsBuffer, 0, params.buffer, params.byteOffset, params.byteLength);
      data!.materialVersion = material.version;
      data!.registryVersion = ShaderRegistry.version;
      data!.pipelineVersion = this.pipelineVersion;
      data!.paramVersion++;
      if (data!.lastTouchedFrame !== this.frameNumber) {
        data!.lastTouchedFrame = this.frameNumber;
        this.textures.touch(data!.textureTokens);
      }
      if (data!.meshBakeEntry) {
        data!.meshBakeEntry.lastUsedFrame = this.frameNumber;
        data!.meshBakeEntry.lastUsedAt = this.frameTimeMs;
        if (data!.meshBakeEntry.bakedVersion !== material.version || data!.meshBakeEntry.bakedInfo !== info)
          this.queueMeshBake(data!.meshBakeEntry);
      }
      return data!;
    }

    const reuseParamsBuffer = data !== null && data.paramsBuffer.size === params.byteLength;
    const paramsBuffer = reuseParamsBuffer
      ? data!.paramsBuffer
      : this.device.createBuffer({ label: `${material.path} params`, size: params.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.device.queue.writeBuffer(paramsBuffer, 0, params.buffer, params.byteOffset, params.byteLength);

    let meshBakeEntry: MeshBakeEntry | null = null;
    if (meshBakeTargets > 0) {
      if (bakeEnabled && pipelines.bakePipeline && pipelines.bakeLayout) {
        meshBakeEntry = this.ensureMeshBake(material, pipelines, paramsBuffer, bakeSize, meshBakeTargets as 1 | 2);
      } else {
        const existingBake = this.meshBakes.get(material);
        if (existingBake) {
          this.destroyMeshBake(existingBake);
          this.meshBakes.delete(material);
        }
      }
    }

    let complete = true;
    const textureViews: GPUTextureView[] = new Array(def.textures.length);
    const textureTokens: (TextureUsageToken | null)[] = new Array(def.textures.length);
    let viewsUnchanged =
      data !== null &&
      data.pipelines === pipelines &&
      reuseParamsBuffer &&
      data.textureViews.length === def.textures.length &&
      data.meshBakeEntry === meshBakeEntry &&
      (meshBakeTargets === 0 || data.stateKey === stateKey);
    for (let i = 0; i < def.textures.length; i++) {
      const slot = def.textures[i];
      const path = resolveMaterialTexturePath(slot, material);
      const { view, ready, token } = this.textures.get(path, slot.colorSpace, slot.fallback);
      complete &&= ready;
      textureViews[i] = view;
      textureTokens[i] = token;
      if (viewsUnchanged && data!.textureViews[i] !== view)
        viewsUnchanged = false;
    }

    if (viewsUnchanged && data) {
      data.materialVersion = material.version;
      data.registryVersion = ShaderRegistry.version;
      data.pipelineVersion = this.pipelineVersion;
      data.textureTokens = textureTokens;
      data.textureVersion = this.textures.version;
      data.invalidationVersion = this.textures.invalidationVersion;
      data.lastTouchedFrame = this.frameNumber;
      data.stateKey = stateKey;
      data.complete = complete;
      data.paramVersion++;
      return data;
    }

    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: paramsBuffer } },
      { binding: 1, resource: this.materialSampler },
    ];
    for (let i = 0; i < textureViews.length; i++)
      entries.push({ binding: i + 2, resource: textureViews[i] });
    if (meshBakeTargets > 0) {
      const fallback = this.getFallbackCubeView();
      entries.push({ binding: textureViews.length + 2, resource: meshBakeEntry ? meshBakeEntry.cube0View : fallback });
      if (meshBakeTargets === 2)
        entries.push({ binding: textureViews.length + 3, resource: meshBakeEntry?.cube1View ?? fallback });
    }

    const bindGroup = this.device.createBindGroup({
      label: material.path,
      layout: pipelines.materialLayout,
      entries,
    });

    data = {
      id: data?.id ?? this.nextMaterialId++,
      pipelines,
      registryVersion: ShaderRegistry.version,
      pipelineVersion: this.pipelineVersion,
      bindGroup,
      paramsBuffer,
      materialVersion: material.version,
      paramVersion: (data?.paramVersion ?? 0) + 1,
      stateVersion: (data?.stateVersion ?? 0) + 1,
      stateKey,
      textureViews,
      textureTokens,
      textureVersion: this.textures.version,
      invalidationVersion: this.textures.invalidationVersion,
      lastTouchedFrame: this.frameNumber,
      meshBakeEntry,
      complete,
    };

    if (this.materialData)
      this.materialData.set(material, data);
    else
      material.renderData = data;
    return data;
  }

  /** Resolve power-of-2 cubemap face size for a `meshBakeSource` material (capped at 512 on integrated GPUs). */
  private resolvedMeshBakeSize(def: ShaderDefinition, material: Material): number {
    const raw = typeof material.params.BakeSize === "number" && material.params.BakeSize >= 64
      ? material.params.BakeSize
      : (def.meshBakeSize ?? 1024);
    const pow2 = 1 << Math.round(Math.log2(Math.max(64, raw)));
    const cap = this.integratedGpu ? Math.min(this.maxTextureDimension, 512) : this.maxTextureDimension;
    return Math.min(cap, Math.max(64, pow2));
  }

  /** Lazily create the 1x1x6 black fallback cubemap view bound when `BakeEnabled <= 0.5`. */
  private getFallbackCubeView(): GPUTextureView {
    if (!this.fallbackCubeView) {
      this.fallbackCubeTexture = this.device.createTexture({
        label: "mesh bake fallback cube",
        size: [1, 1, 6],
        format: HDR_FORMAT,
        usage: GPUTextureUsage.TEXTURE_BINDING,
      });
      this.fallbackCubeView = this.fallbackCubeTexture.createView({ dimension: "cube" });
    }
    return this.fallbackCubeView;
  }

  /** Allocate or reuse the baked cubemap textures and compute bind group for `material`. */
  private ensureMeshBake(material: Material, pipelines: ShaderPipelines, paramsBuffer: GPUBuffer, size: number, targets: 1 | 2): MeshBakeEntry {
    const existing = this.meshBakes.get(material);
    if (existing && !existing.destroyed && existing.size === size && existing.targets === targets && existing.pipelines === pipelines && existing.paramsBuffer === paramsBuffer) {
      existing.lastUsedFrame = this.frameNumber;
      existing.lastUsedAt = this.frameTimeMs;
      if (existing.bakedVersion !== material.version || existing.bakedInfo !== pipelines.info)
        this.queueMeshBake(existing);
      return existing;
    }

    if (existing)
      this.destroyMeshBake(existing);

    const mips = Math.floor(Math.log2(size)) + 1;
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT;
    const cube0 = this.device.createTexture({
      label: `${material.path} mesh bake 0`,
      size: [size, size, 6],
      format: "rgba16float",
      mipLevelCount: mips,
      usage,
    });
    const cube0View = cube0.createView({ dimension: "cube" });
    const cube0LayerView = cube0.createView({ dimension: "2d-array", baseMipLevel: 0, mipLevelCount: 1, baseArrayLayer: 0, arrayLayerCount: 6 });
    const cube0FaceViews: GPUTextureView[][] = [];
    for (let f = 0; f < 6; f++) {
      const faceMips: GPUTextureView[] = [];
      for (let m = 0; m < mips; m++)
        faceMips.push(cube0.createView({ dimension: "2d", baseArrayLayer: f, arrayLayerCount: 1, baseMipLevel: m, mipLevelCount: 1 }));
      cube0FaceViews.push(faceMips);
    }

    let cube1: GPUTexture | null = null;
    let cube1View: GPUTextureView | null = null;
    let cube1LayerView: GPUTextureView | null = null;
    let cube1FaceViews: GPUTextureView[][] | null = null;
    if (targets === 2) {
      cube1 = this.device.createTexture({
        label: `${material.path} mesh bake 1`,
        size: [size, size, 6],
        format: "rgba8unorm",
        mipLevelCount: mips,
        usage,
      });
      cube1View = cube1.createView({ dimension: "cube" });
      cube1LayerView = cube1.createView({ dimension: "2d-array", baseMipLevel: 0, mipLevelCount: 1, baseArrayLayer: 0, arrayLayerCount: 6 });
      cube1FaceViews = [];
      for (let f = 0; f < 6; f++) {
        const faceMips: GPUTextureView[] = [];
        for (let m = 0; m < mips; m++)
          faceMips.push(cube1.createView({ dimension: "2d", baseArrayLayer: f, arrayLayerCount: 1, baseMipLevel: m, mipLevelCount: 1 }));
        cube1FaceViews.push(faceMips);
      }
    }

    const bakeEntries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: paramsBuffer } },
      { binding: 1, resource: cube0LayerView },
    ];
    if (targets === 2 && cube1LayerView)
      bakeEntries.push({ binding: 2, resource: cube1LayerView });

    const bakeGroup = this.device.createBindGroup({
      label: `${material.path} mesh bake`,
      layout: pipelines.bakeLayout!,
      entries: bakeEntries,
    });

    const entry: MeshBakeEntry = {
      material,
      pipelines,
      paramsBuffer,
      size,
      mips,
      targets,
      cube0,
      cube0View,
      cube0LayerView,
      cube0FaceViews,
      cube1,
      cube1View,
      cube1LayerView,
      cube1FaceViews,
      bakeGroup,
      bakedVersion: -1,
      bakedInfo: null,
      targetMaterialVersion: -1,
      dirty: true,
      queued: false,
      destroyed: false,
      bakeSliceIndex: 0,
      bakeTotalSlices: this.bakeSlices.totalSlices(size),
      byteSize: meshBakeByteSize(size, targets),
      lastUsedFrame: this.frameNumber,
      lastUsedAt: this.frameTimeMs,
    };
    this.meshBakes.set(material, entry);
    this.queueMeshBake(entry);
    return entry;
  }

  private queueMeshBake(entry: MeshBakeEntry): void {
    // Already mid-bake for this exact material version & shader info: keep progressive slice progress intact.
    if (entry.queued && entry.targetMaterialVersion === entry.material.version && entry.bakedInfo === entry.pipelines.info)
      return;
    entry.dirty = true;
    entry.targetMaterialVersion = entry.material.version;
    entry.bakedInfo = entry.pipelines.info;
    entry.bakeSliceIndex = 0;
    entry.bakeTotalSlices = this.bakeSlices.totalSlices(entry.size);
    if (!entry.queued) {
      entry.queued = true;
      this.pendingMeshBakes.push(entry);
    }
  }

  /** Lazily build bilinear mip-generation pipelines for baked cubemap targets (`rgba16float` and `rgba8unorm`). */
  private getMipBlitPipeline(format: "rgba16float" | "rgba8unorm"): { layout: GPUBindGroupLayout; pipeline: GPURenderPipeline } {
    if (!this.mipBlitLayout) {
      this.mipBlitLayout = this.device.createBindGroupLayout({
        label: "mesh bake mip",
        entries: [
          { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
        ],
      });
    }
    let pipeline = format === "rgba16float" ? this.mipBlitPipelineF16 : this.mipBlitPipelineU8;
    if (!pipeline) {
      const module = this.device.createShaderModule({ label: "mesh bake mip", code: MESH_BAKE_MIP_WGSL });
      this.reportCompilation(module, "mesh bake mip");
      pipeline = this.device.createRenderPipeline({
        label: `mesh bake mip ${format}`,
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.mipBlitLayout] }),
        vertex: { module, entryPoint: "vs" },
        fragment: { module, entryPoint: "fs", targets: [{ format }] },
        primitive: { topology: "triangle-list" },
      });
      if (format === "rgba16float")
        this.mipBlitPipelineF16 = pipeline;
      else
        this.mipBlitPipelineU8 = pipeline;
    }
    return { layout: this.mipBlitLayout, pipeline };
  }

  /**
   * Execute progressive cubemap compute bake slices (bounded by {@link bakeSlicesPerFrame} so Windows WDDM never
   * hits its 2-second TDR timeout on integrated GPUs) + mip chains once each cubemap's final slice completes.
   */
  private runPendingMeshBakes(): void {
    const list = this.pendingMeshBakes;
    let remainingBudget = this.bakeSlicesPerFrame;
    while (list.length > 0 && remainingBudget > 0) {
      const entry = list[0];
      if (entry.destroyed || !entry.dirty || !entry.pipelines.bakePipeline) {
        entry.queued = false;
        list.shift();
        continue;
      }

      const { nextSlice, submits } = this.bakeSlices.dispatchSlices(
        entry.pipelines.bakePipeline,
        entry.bakeGroup,
        entry.size,
        "mesh cubemap bake",
        entry.bakeSliceIndex,
        remainingBudget,
      );
      entry.bakeSliceIndex = nextSlice;
      remainingBudget -= Math.max(1, submits);

      if (entry.bakeSliceIndex >= entry.bakeTotalSlices) {
        const mipEncoder = this.device.createCommandEncoder({ label: "mesh bake mips" });
        this.generateCubeMips(mipEncoder, entry.cube0FaceViews, entry.mips, "rgba16float");
        if (entry.cube1FaceViews)
          this.generateCubeMips(mipEncoder, entry.cube1FaceViews, entry.mips, "rgba8unorm");
        this.device.queue.submit([mipEncoder.finish()]);

        entry.dirty = false;
        entry.queued = false;
        entry.bakedVersion = entry.material.version;
        entry.bakedInfo = entry.pipelines.info;
        list.shift();
      }
    }
  }

  private generateCubeMips(encoder: GPUCommandEncoder, faceViews: GPUTextureView[][], mips: number, format: "rgba16float" | "rgba8unorm"): void {
    if (mips <= 1)
      return;
    const { layout, pipeline } = this.getMipBlitPipeline(format);
    for (let m = 1; m < mips; m++) {
      for (let f = 0; f < 6; f++) {
        const bg = this.device.createBindGroup({
          layout,
          entries: [
            { binding: 0, resource: faceViews[f][m - 1] },
            { binding: 1, resource: this.linearClampSampler },
          ],
        });
        const rpass = encoder.beginRenderPass({
          label: "mesh bake mip",
          colorAttachments: [{ view: faceViews[f][m], loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: "store" }],
        });
        rpass.setPipeline(pipeline);
        rpass.setBindGroup(0, bg);
        rpass.draw(3);
        rpass.end();
      }
    }
  }

  private destroyMeshBake(entry: MeshBakeEntry): void {
    entry.destroyed = true;
    entry.dirty = false;
    entry.cube0.destroy();
    entry.cube1?.destroy();
  }

  /**
   * Destroy baked mesh cubemaps idle for >30s (and >180 frames), and enforce an LRU VRAM/entry cap on entries
   * unused for more than 3 frames so rapid planet browsing or system transitions never spike VRAM while protecting
   * any cubemap referenced by in-flight GPU frames.
   */
  private evictIdleMeshBakes(): void {
    const frame = this.frameNumber;
    const now = this.frameTimeMs;
    let evictedAny = false;
    let totalBytes = 0;

    for (const [material, entry] of this.meshBakes) {
      if (frame - entry.lastUsedFrame > MESH_BAKE_IDLE_FRAMES && now - entry.lastUsedAt > MESH_BAKE_IDLE_MS) {
        this.destroyMeshBake(entry);
        this.meshBakes.delete(material);
        if (this.materialData)
          this.materialData.delete(material);
        else if ((material.renderData as MaterialRenderData | null)?.meshBakeEntry === entry)
          material.renderData = null;
        evictedAny = true;
        continue;
      }
      totalBytes += entry.byteSize;
    }

    if (totalBytes > MESH_BAKE_MAX_BYTES || this.meshBakes.size > MESH_BAKE_MAX_ENTRIES) {
      const candidates: Array<[Material, MeshBakeEntry]> = [];
      for (const pair of this.meshBakes) {
        // Never destroy a cubemap used within the last 3 frames (in-flight GPU guard).
        if (frame - pair[1].lastUsedFrame > MESH_BAKE_INFLIGHT_GUARD_FRAMES)
          candidates.push(pair);
      }
      candidates.sort((a, b) => (a[1].lastUsedFrame - b[1].lastUsedFrame) || (a[1].lastUsedAt - b[1].lastUsedAt));
      for (let i = 0; i < candidates.length && (totalBytes > MESH_BAKE_MAX_BYTES || this.meshBakes.size > MESH_BAKE_MAX_ENTRIES); i++) {
        const [material, entry] = candidates[i];
        this.destroyMeshBake(entry);
        this.meshBakes.delete(material);
        if (this.materialData)
          this.materialData.delete(material);
        else if ((material.renderData as MaterialRenderData | null)?.meshBakeEntry === entry)
          material.renderData = null;
        totalBytes -= entry.byteSize;
        evictedAny = true;
      }
    }

    if (evictedAny)
      this.materialInvalidationVersion++;
  }

  /** Prewarm `StandardShader` asynchronously during boot so frame 1 never stalls or skips standard meshes. */
  async prewarmCorePipelines(): Promise<void> {
    const info = ShaderRegistry.resolve(StandardShader.name);
    let entry = this.shaderPipelines.get(info.definition.name);
    if (!entry || entry.info !== info) {
      entry = this.createPipelineEntry(info, this._msaaSamples, this.currentOverrideState, false);
      this.shaderPipelines.set(info.definition.name, entry);
    }
    await this.compileColorFamily(entry, false);
  }

  /** Replay previously-seen pipeline tuples from {@link pipelineManifest} asynchronously during boot/loading. */
  async prewarmFromManifest(): Promise<void> {
    const entries = this.pipelineManifest.entriesFor({ msaaSamples: this._msaaSamples });
    if (entries.length === 0)
      return;

    const reqs: Array<{ shaderName: string; params?: Material["params"]; passFamily?: PassFamily }> = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!ShaderRegistry.has(e.shaderName))
        continue;
      reqs.push({
        shaderName: e.shaderName,
        params: paramsFromComboMask(e.shaderName, e.comboMask),
        passFamily: e.passFamily,
      });
    }
    if (reqs.length > 0) {
      const run = () => this.prewarmShaders(reqs);
      this.warming = this.warming.then(run, run);
      await this.warming;
    }
  }

  /** Record a compiled pass family in {@link pipelineManifest} for faster next-session prewarming. */
  private recordManifestEntry(entry: ShaderPipelines, passFamily: PipelinePassFamily, overrideKey: string): void {
    const { shaderName, comboMask } = manifestShaderIdentity(entry.info);
    this.pipelineManifest.record({
      shaderName,
      comboMask,
      msaaSamples: entry.sampleCount,
      passFamily,
      overrideKey,
    });
  }

  /** Update the WGSL override specialization the colour pipelines compile with from the graphics settings. */
  private refreshOverrideState(): void {
    const cfg: LightingOverrideConfig = {
      shadowFilterQuality: Math.max(0, Math.min(3, Math.trunc(this.lighting.shadowSettings.filterQuality ?? 2))),
      enableLocalShadows: this.lighting.shadowSettings.localEnabled !== false,
      enableSsr: ssrRatio(ssrDownsampleRatio(this.settings.screenSpaceReflectionQuality)) > 0,
      enableContactShadows: this.settings.contactShadows,
      enableVolumetricFog: true,
    };
    const key = lightingOverrideKey(cfg);
    if (this.currentOverrideState.key !== key)
      this.currentOverrideState = { ...cfg, key };
  }

  /**
   * Pipelines compiling ahead of use: material pipelines plus the engine's own ({@link PipelineCompiles}). Loading
   * screens hold until it is zero, so nothing compiles (or pops in) once the view is shown.
   */
  get pendingPipelines(): number {
    return this.pipelinesPending + PipelineCompiles.pending;
  }

  /** The materials of the last {@link warmPipelines}, warmed again when the settings it depended on change. */
  private warmMaterials: Material[] | null = null;

  /** The settings the last {@link warmPipelines} chose pipelines for (see {@link warmIsStale}). */
  private readonly warmedFor = { msaa: 0, overrides: "", reflections: -1, contactShadows: false, shadows: false, localShadows: false };

  /** Record the settings that decide which pipelines a draw needs: MSAA, lighting overrides, reflections, shadows. */
  private recordWarmSettings(): void {
    const w = this.warmedFor;
    w.msaa = this._msaaSamples;
    w.overrides = this.currentOverrideState.key;
    w.reflections = this.settings.screenSpaceReflectionQuality;
    w.contactShadows = this.settings.contactShadows;
    w.shadows = this.lighting.shadowSettings.enabled !== false;
    w.localShadows = this.lighting.shadowSettings.localEnabled !== false;
  }

  /** Whether those settings changed since the last {@link warmPipelines}, so other pipelines may be drawn with now. */
  private warmIsStale(): boolean {
    const w = this.warmedFor;
    return w.msaa !== this._msaaSamples || w.overrides !== this.currentOverrideState.key || w.reflections !== this.settings.screenSpaceReflectionQuality || w.contactShadows !== this.settings.contactShadows || w.shadows !== (this.lighting.shadowSettings.enabled !== false) || w.localShadows !== (this.lighting.shadowSettings.localEnabled !== false);
  }

  /**
   * Compile, ahead of play, every pipeline the content can draw with under the current graphics settings, so no
   * shader compiles (stalling a frame, or leaving an object undrawn for a few) the first time something comes into
   * view. Covers every registered shader (each mesh shader in the pass families it is drawn in: colour or colour with
   * MRT normals, the shadow maps, the depth prepass; each sky shader), the static-combo variants `materials` select,
   * and the engine's own pipelines that are otherwise made on first use (depth chain, reflections, fog, the
   * particles' bloom depth, light culling, mip generation). Remembers `materials` and warms again in the background
   * when MSAA, reflections, contact shadows or shadows change. Resolves when every compile has finished; failures are
   * logged, not thrown. Calls run one after another, so a later one recompiles what an earlier one compiled for
   * settings that have since changed.
   */
  warmPipelines(materials: Iterable<Material> = []): Promise<void> {
    this.refreshOverrideState();
    const list = [...materials];
    this.warmMaterials = list;
    this.recordWarmSettings();
    const run = () => this.runWarm(list);
    this.warming = this.warming.then(run, run);
    return this.warming;
  }

  /** The last {@link warmPipelines} run, which the next one waits for. */
  private warming: Promise<void> = Promise.resolve();

  /** One {@link warmPipelines} run, for the settings current when it starts. */
  private async runWarm(materials: readonly Material[]): Promise<void> {
    if (this.gpu.lost)
      return;

    this.refreshOverrideState();
    const infos = new Set<CompiledShaderInfo>();
    for (const info of ShaderRegistry.all())
      infos.add(info);
    for (const material of materials)
      infos.add(ShaderRegistry.resolve(material.shader, material.params));

    // Also prewarm per-object triggerAttributes combo variants (e.g. F_DYNAMIC_CLIP) so first-frame dynamic material state changes never pop out.
    for (const info of [...infos]) {
      const triggers = info.triggerCombos;
      if (!triggers || triggers.length === 0)
        continue;
      let combinedMask = 0;
      for (let i = 0; i < triggers.length; i++) {
        const bit = triggers[i].bit;
        combinedMask |= bit;
        if ((info.comboMask & bit) === 0)
          infos.add(ShaderRegistry.resolveWithExtraMask(info, bit));
      }
      if (triggers.length > 1 && (info.comboMask & combinedMask) !== combinedMask)
        infos.add(ShaderRegistry.resolveWithExtraMask(info, combinedMask));
    }

    const reflections = ssrRatio(ssrDownsampleRatio(this.settings.screenSpaceReflectionQuality)) > 0;
    const prepass = reflections || this.settings.contactShadows;
    const shadowSettings = this.lighting.shadowSettings;
    const taskFns: Array<{ label: string; run: () => Promise<unknown> }> = [];
    const entries: ShaderPipelines[] = [];
    for (const info of infos) {
      const kind = info.definition.kind ?? "mesh";
      if (kind === "sky") {
        taskFns.push({ label: `warm:sky:${info.definition.name}`, run: () => this.skyShaders.warm(info) });
        continue;
      }

      if (kind !== "mesh")
        continue;

      let entry = this.shaderPipelines.get(info.definition.name);
      if (!entry) {
        entry = this.createPipelineEntry(info, this._msaaSamples, this.currentOverrideState, false);
        this.shaderPipelines.set(info.definition.name, entry);
      } else if (entry.info !== info) {
        // A hotloaded replacement compiling under the old one: it warms itself.
        continue;
      }

      entries.push(entry);
    }

    // One opaque shader without a depth-only prepass puts every opaque draw of the frame on the depth-normals one.
    const anyFullPrepass = entries.some((entry) => entry.wantsPrepass && !entry.supportsDepthOnlyPrepass);
    for (const entry of entries) {
      const shaderName = entry.info.definition.name;
      taskFns.push({ label: `warm:color:${shaderName}`, run: () => this.warmColorFamily(entry, !entry.translucent && reflections) ?? Promise.resolve() });

      if (entry.castsShadows && shadowSettings.enabled !== false) {
        if (!entry.shadow && !entry.shadowPending)
          taskFns.push({ label: `warm:shadow:${shaderName}`, run: () => this.compileShadowFamily(entry, false) });
        if (shadowSettings.localEnabled !== false && !entry.localShadow && !entry.localShadowPending)
          taskFns.push({ label: `warm:localShadow:${shaderName}`, run: () => this.compileShadowFamily(entry, true) });
      }

      if (prepass && entry.wantsPrepass) {
        if (entry.supportsDepthOnlyPrepass && !entry.depthOnlyPrepass && !entry.depthOnlyPrepassPending)
          taskFns.push({ label: `warm:depthPrepass:${shaderName}`, run: () => this.compileDepthOnlyPrepass(entry) });
        if ((anyFullPrepass || !entry.supportsDepthOnlyPrepass) && !entry.prepass && !entry.prepassPending)
          taskFns.push({ label: `warm:prepass:${shaderName}`, run: () => this.compilePrepass(entry) });
      }
    }

    if (prepass)
      taskFns.push({ label: "warm:screen-space", run: () => this.screenSpace.warmPipelines(this._msaaSamples) });
    taskFns.push({ label: "warm:fog", run: () => this.post.fog.warmPipelines(this.device, this._msaaSamples > 1 ? [1, this._msaaSamples] : [1]) });
    taskFns.push({ label: "warm:particles", run: () => this.particles.warmPipelines() });
    taskFns.push({ label: "warm:cluster-binner", run: () => this.lighting.clusterBinner.warmPipeline() });
    taskFns.push({ label: "warm:textures", run: () => this.textures.warmPipelines() });

    await this.runWarmBatches(taskFns);
  }

  /** Run async pipeline compilation tasks with bounded concurrency (tighter on AMD D3D12 compilers). */
  private async runWarmBatches(taskFns: ReadonlyArray<{ label: string; run: () => Promise<unknown> }>): Promise<void> {
    if (taskFns.length === 0)
      return;
    const maxConcurrent = isAmdAdapter(this.gpu.adapter) ? 2 : 6;
    let nextTask = 0;
    const worker = async (): Promise<void> => {
      while (nextTask < taskFns.length && !this.gpu.lost) {
        const task = taskFns[nextTask++];
        this.gpu.stage = task.label;
        try {
          await task.run();
        } catch {
          // Individual compile failures are logged by each helper.
        }
      }
    };
    const workers = Array.from({ length: Math.min(maxConcurrent, taskFns.length) }, () => worker());
    await Promise.all(workers);
  }

  /**
   * Start compiling `entry`'s colour (or MRT colour) pipeline unless it is compiled or compiling for the current
   * lighting overrides, as {@link ensureColorPipeline} would on first draw; null when there is nothing to do.
   */
  private warmColorFamily(entry: ShaderPipelines, useMrt: boolean): Promise<boolean> | null {
    const usesOverrides = useMrt ? entry.reachable.mrtHasLightingOverrides : entry.reachable.colorHasLightingOverrides;
    const desiredKey = usesOverrides ? this.currentOverrideState.key : "";
    const compiled = useMrt ? entry.colorMrt : entry.color;
    const pending = useMrt ? entry.colorMrtPending : entry.colorPending;
    if (pending || (compiled && entry.overrideKey === desiredKey))
      return null;

    if (compiled)
      entry.pendingOverrideKey = desiredKey;
    return this.compileColorFamily(entry, useMrt, this.currentOverrideState);
  }

  /**
   * Asynchronously prewarm a list of `(shaderName, params, passFamily)` entries (used by boot/loading-screen
   * `PipelineManifest` replay) so Dawn warms its on-disk pipeline cache before gameplay starts.
   */
  async prewarmShaders(entries: ReadonlyArray<{ shaderName: string; params?: Material["params"]; passFamily?: PassFamily }>): Promise<void> {
    const tasks: Array<{ label: string; run: () => Promise<unknown> }> = [];
    for (const req of entries) {
      if (!ShaderRegistry.has(req.shaderName))
        continue;
      const info = ShaderRegistry.resolve(req.shaderName, req.params);
      if ((info.definition.kind ?? "mesh") !== "mesh")
        continue;
      let entry = this.shaderPipelines.get(info.definition.name);
      if (!entry || entry.info !== info) {
        entry = this.createPipelineEntry(info, this._msaaSamples, this.currentOverrideState, false);
        this.shaderPipelines.set(info.definition.name, entry);
      }
      const family = req.passFamily ?? "color";
      const label = `prewarm:${family}:${info.definition.name}`;
      if (family === "color")
        tasks.push({ label, run: () => this.compileColorFamily(entry, false) });
      else if (family === "colorMrt")
        tasks.push({ label, run: () => this.compileColorFamily(entry, true) });
      else if (family === "shadow")
        tasks.push({ label, run: () => this.compileShadowFamily(entry, false) });
      else if (family === "localShadow")
        tasks.push({ label, run: () => this.compileShadowFamily(entry, true) });
      else if (family === "depthOnlyPrepass")
        tasks.push({ label, run: () => this.compileDepthOnlyPrepass(entry) });
      else if (family === "prepass")
        tasks.push({ label, run: () => this.compilePrepass(entry) });
    }
    await this.runWarmBatches(tasks);
  }

  /** Return true when `triggered`'s required color and prepass pipelines are compiled and ready to draw without popping out. */
  private isTriggerPipelineReady(triggered: ShaderPipelines): boolean {
    const reflections = !triggered.translucent && ssrRatio(ssrDownsampleRatio(this.settings.screenSpaceReflectionQuality)) > 0;
    const colorReady = reflections
      ? this.ensureColorPipeline(triggered, true) !== null
      : this.ensureColorPipeline(triggered, false) !== null;
    if (!colorReady)
      return false;
    if (!triggered.translucent && triggered.wantsPrepass && (reflections || this.lighting.contactShadowLight !== null)) {
      const prepassReady = triggered.supportsDepthOnlyPrepass
        ? this.ensureDepthOnlyPrepassPipeline(triggered) !== null
        : this.ensurePrepassPipeline(triggered) !== null;
      if (!prepassReady)
        return false;
    }
    return true;
  }

  /** Evaluate per-object `triggerAttributes` combos, returning the variant's pipelines while sharing Group 1 bindGroup. */
  private resolveTriggerPipelines(basePipelines: ShaderPipelines, attributes: RenderAttributes, material: Material): ShaderPipelines {
    this.lastTriggerPending = false;
    const info = basePipelines.info;
    const triggers = info.triggerCombos;
    if (!triggers)
      return basePipelines;

    let extraMask = 0;
    for (let i = 0; i < triggers.length; i++) {
      const tc = triggers[i];
      if ((info.comboMask & tc.bit) !== 0)
        continue;
      const list = tc.triggers;
      for (let j = 0; j < list.length; j++) {
        const t = list[j];
        const raw = attributes.get(t.name);
        // Match WGSL AttrOrSlider: runtime attribute wins only when > 0; otherwise fall back to material slider.
        const val = typeof raw === "number" && raw > 0
          ? raw
          : (typeof material.params[t.name] === "number" ? (material.params[t.name] as number) : (typeof raw === "number" ? raw : 0));
        if (val > t.gt) {
          extraMask |= tc.bit;
          break;
        }
      }
    }
    if (extraMask === 0)
      return basePipelines;
    const triggered = this.pipelinesForInfo(ShaderRegistry.resolveWithExtraMask(info, extraMask));
    if (!this.isTriggerPipelineReady(triggered)) {
      this.lastTriggerPending = true;
      return basePipelines;
    }
    return triggered;
  }

  /** Retrieve or lazily create {@link ShaderPipelines} for an already-resolved {@link CompiledShaderInfo}. */
  private pipelinesForInfo(info: CompiledShaderInfo): ShaderPipelines {
    const cached = this.shaderPipelines.get(info.definition.name);
    if (cached && cached.info === info)
      return cached;

    if (!cached) {
      const pipelines = this.createPipelineEntry(info, this._msaaSamples, this.currentOverrideState, true);
      this.shaderPipelines.set(info.definition.name, pipelines);
      return pipelines;
    }

    if (!this.pendingShaders.has(info)) {
      this.pendingShaders.add(info);
      const next = this.createPipelineEntry(info, this._msaaSamples, this.currentOverrideState, false);
      void this.compileColorFamily(next, false).then((ok) => {
        if (!ok)
          Log.error(`Shader ${info.definition.name} failed to hotload.`);
        else if (ShaderRegistry.resolveWithExtraMask(ShaderRegistry.resolve(info.base.definition.name), info.comboMask) === info && !this.gpu.lost) {
          this.shaderPipelines.set(info.definition.name, next);
          this.pipelineVersion++;
          Log.info(`Hotload: shader ${info.definition.name}`);
        }
      });
    }

    return cached;
  }

  private pipelinesFor(shaderName: string, params?: Material["params"]): ShaderPipelines {
    const info = ShaderRegistry.resolve(shaderName, params);
    const cached = this.shaderPipelines.get(info.definition.name);
    if (cached && cached.info === info)
      return cached;

    if (!cached) {
      const pipelines = this.createPipelineEntry(info, this._msaaSamples, this.currentOverrideState, true);
      this.shaderPipelines.set(info.definition.name, pipelines);
      return pipelines;
    }

    // A hotloaded replacement: keep drawing with the old pipelines until the new colour pipeline finishes async
    // compilation and validates, so saving a shader with an error logs it instead of breaking the frame.
    if (!this.pendingShaders.has(info)) {
      this.pendingShaders.add(info);
      const next = this.createPipelineEntry(info, this._msaaSamples, this.currentOverrideState, false);
      void this.compileColorFamily(next, false).then((ok) => {
        if (!ok)
          Log.error(`Shader ${info.definition.name} failed to hotload.`);
        else if (ShaderRegistry.resolve(shaderName, params) === info && !this.gpu.lost) {
          this.shaderPipelines.set(info.definition.name, next);
          this.pipelineVersion++;
          Log.info(`Hotload: shader ${info.definition.name}`);
        }
      });
    }

    return cached;
  }

  /** Shared Group 1 material bind group layout keyed by `(textureCount, meshBakeTargets)` so combo variants share layouts. */
  private getMaterialLayout(textureCount: number, meshBakeTargets: number): GPUBindGroupLayout {
    const key = `${textureCount}:${meshBakeTargets}`;
    let layout = this.materialLayouts.get(key);
    if (!layout) {
      const entries: GPUBindGroupLayoutEntry[] = [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      ];
      for (let i = 0; i < textureCount; i++)
        entries.push({ binding: i + 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } });
      for (let b = 0; b < meshBakeTargets; b++)
        entries.push({ binding: textureCount + 2 + b, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float", viewDimension: "cube" } });
      layout = this.device.createBindGroupLayout({ label: `material ${key}`, entries });
      this.materialLayouts.set(key, layout);
    }
    return layout;
  }

  /** Create a {@link ShaderPipelines} shell (shader module + layouts); pass families compile lazily via async WebGPU APIs. */
  private createPipelineEntry(info: CompiledShaderInfo, sampleCount: number, overrideState: PipelineOverrideState, startColor: boolean): ShaderPipelines {
    const def = info.definition;
    const materialLayout = this.getMaterialLayout(def.textures.length, info.meshBakeTargets);

    const module = this.device.createShaderModule({ label: def.name, code: info.code });
    this.reportCompilation(module, def.name);

    let bakePipeline: GPUComputePipeline | null = null;
    let bakeLayout: GPUBindGroupLayout | null = null;
    if (info.meshBakeTargets > 0 && info.bakeCode) {
      const bakeEntries: GPUBindGroupLayoutEntry[] = [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "2d-array" } },
      ];
      if (info.meshBakeTargets === 2)
        bakeEntries.push({ binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rgba8unorm", viewDimension: "2d-array" } });
      bakeLayout = this.device.createBindGroupLayout({ label: `${def.name} mesh bake`, entries: bakeEntries });
      const bakeModule = this.device.createShaderModule({ label: `${def.name} mesh bake`, code: info.bakeCode });
      this.reportCompilation(bakeModule, `${def.name} mesh bake`);
      bakePipeline = this.device.createComputePipeline({
        label: `${def.name} mesh bake`,
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [bakeLayout, this.bakeSlices.layout] }),
        compute: { module: bakeModule, entryPoint: "bake" },
      });
    }

    const litLayout = this.device.createPipelineLayout({ bindGroupLayouts: [this.frameLayout, materialLayout, this.lighting.layout] });
    const depthLayout = this.device.createPipelineLayout({ bindGroupLayouts: [this.frameLayout, materialLayout] });
    const reachable = computeReachableOverrides(info);
    const translucent = isTranslucent(def);
    const wantsPrepass = wantsDepthPrepass(def);
    const supportsDepthOnlyPrepass = wantsPrepass && (def.blend !== "alphatest" || Boolean(def.depthFragment));
    const supportsMrt = !translucent && (Boolean(def.mrtFragment) || /\bfn\s+fsMrt\b/.test(info.code));
    const mrtTestsPrepassDepth = testsPrepassDepth(def);

    const entry: ShaderPipelines = {
      id: this.nextPipelineId++,
      info,
      materialLayout,
      module,
      litLayout,
      depthLayout,
      sampleCount,
      overrideKey: reachable.colorHasLightingOverrides || reachable.mrtHasLightingOverrides ? overrideState.key : "",
      pendingOverrideKey: null,
      reachable,
      color: null,
      colorPending: false,
      colorFailedKey: null,
      colorMrt: null,
      colorMrtPending: false,
      colorMrtFailedKey: null,
      shadow: null,
      shadowPending: false,
      localShadow: null,
      localShadowPending: false,
      prepass: null,
      prepassPending: false,
      depthOnlyPrepass: null,
      depthOnlyPrepassPending: false,
      translucent,
      needsSceneColor: needsSceneColor(def),
      translucentOrder: def.translucentOrder ?? 0,
      castsShadows: castsShadows(def),
      wantsPrepass,
      supportsDepthOnlyPrepass,
      supportsMrt,
      mrtTestsPrepassDepth,
      writesDepth: writesDepth(def),
      bakePipeline,
      bakeLayout,
    };

    if (startColor)
      void this.compileColorFamily(entry, false);
    return entry;
  }

  /** Run `device.createRenderPipelineAsync` when available, falling back to sync `createRenderPipeline` in mock environments. */
  private createRenderPipelineAsync(descriptor: GPURenderPipelineDescriptor): Promise<GPURenderPipeline> {
    if (typeof this.device.createRenderPipelineAsync === "function")
      return this.device.createRenderPipelineAsync(descriptor);
    return Promise.resolve(this.device.createRenderPipeline(descriptor));
  }

  /** Build the colour (`useMrt = false`) or opaque MRT (`useMrt = true`) pipeline descriptor for `entry`. */
  private colorPipelineDescriptor(entry: ShaderPipelines, useMrt: boolean, overrideState: PipelineOverrideState): GPURenderPipelineDescriptor {
    const def = entry.info.definition;
    const cullMode = def.cullMode ?? "back";
    const entryPoint = useMrt && entry.supportsMrt ? "fsMrt" : "fs";
    const constants = lightingOverridesForCode(entry.info.code, overrideState, entryPoint);
    const targets: GPUColorTargetState[] = useMrt
      ? [
          { format: HDR_FORMAT, blend: blendStateFor(def) },
          entry.supportsMrt ? { format: NORMALS_GBUFFER_FORMAT } : { format: NORMALS_GBUFFER_FORMAT, writeMask: 0 },
        ]
      : [{ format: HDR_FORMAT, blend: blendStateFor(def) }];

    return {
      label: useMrt ? `${def.name} mrt` : def.name,
      layout: entry.litLayout,
      vertex: { module: entry.module, entryPoint: "vs", buffers: [VERTEX_LAYOUT] },
      fragment: {
        module: entry.module,
        entryPoint,
        constants,
        targets,
      },
      primitive: { topology: "triangle-list", cullMode, frontFace: "ccw" },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: writesDepth(def) && !(useMrt && entry.mrtTestsPrepassDepth), depthCompare: def.depthTest === false ? "always" : "greater-equal" },
      multisample: { count: entry.sampleCount, alphaToCoverageEnabled: entry.sampleCount > 1 && def.blend === "alphatest" },
    };
  }

  /** Asynchronously compile `color` or `colorMrt` for `entry` under `overrideState`. */
  private compileColorFamily(entry: ShaderPipelines, useMrt: boolean, overrideState: PipelineOverrideState = this.currentOverrideState): Promise<boolean> {
    if (useMrt) {
      if (entry.colorMrtPending)
        return Promise.resolve(entry.colorMrt !== null);
      entry.colorMrtPending = true;
    } else {
      if (entry.colorPending)
        return Promise.resolve(entry.color !== null);
      entry.colorPending = true;
    }

    const usesOverrides = useMrt ? entry.reachable.mrtHasLightingOverrides : entry.reachable.colorHasLightingOverrides;
    const key = usesOverrides ? overrideState.key : "";
    this.pipelinesPending++;
    return this.createRenderPipelineAsync(this.colorPipelineDescriptor(entry, useMrt, overrideState))
      .then((pipeline) => {
        if (useMrt) {
          entry.colorMrt = pipeline;
          entry.colorMrtPending = false;
          entry.colorMrtFailedKey = null;
        } else {
          entry.color = pipeline;
          entry.colorPending = false;
          entry.colorFailedKey = null;
        }
        entry.overrideKey = key;
        if (entry.pendingOverrideKey === key)
          entry.pendingOverrideKey = null;
        this.recordManifestEntry(entry, useMrt ? "colorMrt" : "color", key);
        return true;
      })
      .catch((error) => {
        if (useMrt) {
          entry.colorMrtPending = false;
          entry.colorMrtFailedKey = key;
        } else {
          entry.colorPending = false;
          entry.colorFailedKey = key;
        }
        if (entry.pendingOverrideKey === key)
          entry.pendingOverrideKey = null;
        Log.error(`Pipeline ${entry.info.definition.name}${useMrt ? " mrt" : ""} failed: ${error instanceof Error ? error.message : error}`);
        return false;
      })
      .finally(() => {
        this.pipelinesPending = Math.max(0, this.pipelinesPending - 1);
      });
  }

  /** Return `entry`'s ready `color` or `colorMrt` pipeline, triggering lazy async compile / override specialization when needed. */
  private ensureColorPipeline(entry: ShaderPipelines, useMrt: boolean): GPURenderPipeline | null {
    const usesOverrides = useMrt ? entry.reachable.mrtHasLightingOverrides : entry.reachable.colorHasLightingOverrides;
    const desiredKey = usesOverrides ? this.currentOverrideState.key : "";
    const failedForDesired = useMrt ? entry.colorMrtFailedKey === desiredKey : entry.colorFailedKey === desiredKey;
    if (!failedForDesired && entry.overrideKey !== desiredKey && entry.pendingOverrideKey !== desiredKey) {
      entry.pendingOverrideKey = desiredKey;
      void this.compileColorFamily(entry, useMrt, this.currentOverrideState);
      if (useMrt && entry.color)
        void this.compileColorFamily(entry, false, this.currentOverrideState);
      else if (!useMrt && entry.colorMrt)
        void this.compileColorFamily(entry, true, this.currentOverrideState);
    }

    if (useMrt) {
      if (!entry.colorMrt && !entry.colorMrtPending && entry.colorMrtFailedKey !== desiredKey)
        void this.compileColorFamily(entry, true, this.currentOverrideState);
      return entry.colorMrt;
    }

    if (!entry.color && !entry.colorPending && entry.colorFailedKey !== desiredKey)
      void this.compileColorFamily(entry, false, this.currentOverrideState);
    return entry.color;
  }

  /** Asynchronously compile directional (`depth32float`) or local (`depth16unorm`) shadow pipeline for `entry`. */
  private compileShadowFamily(entry: ShaderPipelines, local: boolean): Promise<boolean> {
    if (!entry.castsShadows)
      return Promise.resolve(false);
    if (local ? entry.localShadowPending : entry.shadowPending)
      return Promise.resolve((local ? entry.localShadow : entry.shadow) !== null);

    if (local)
      entry.localShadowPending = true;
    else
      entry.shadowPending = true;

    const def = entry.info.definition;
    const settings = this.lighting.shadowSettings;
    const fsDepthConstants = entry.reachable.fsDepthUsesModeDepth ? { S_MODE_DEPTH: 1 } : undefined;
    const depthFormat: GPUTextureFormat = local ? LOCAL_SHADOW_DEPTH_FORMAT : DEPTH_FORMAT;
    const positionOnly = !def.depthFragment && !def.customVertex;
    const descriptor: GPURenderPipelineDescriptor = {
      label: `${def.name} ${local ? "local shadow" : "shadow"}`,
      layout: entry.depthLayout,
      vertex: { module: entry.module, entryPoint: positionOnly ? "vsDepth" : "vs", buffers: [positionOnly ? VERTEX_LAYOUT_POSITION_ONLY : VERTEX_LAYOUT] },
      fragment: def.depthFragment ? { module: entry.module, entryPoint: "fsDepth", constants: fsDepthConstants, targets: [] } : undefined,
      primitive: {
        topology: "triangle-list",
        cullMode: def.cullMode ?? "back",
        frontFace: "ccw",
        ...(!local && this.device.features.has("depth-clip-control") ? { unclippedDepth: true } : {}),
      },
      depthStencil: { format: depthFormat, depthWriteEnabled: true, depthCompare: "greater-equal", depthBias: settings.depthBias, depthBiasSlopeScale: settings.slopeScale },
    };

    this.pipelinesPending++;
    return this.createRenderPipelineAsync(descriptor)
      .then((pipeline) => {
        if (local) {
          entry.localShadow = pipeline;
          entry.localShadowPending = false;
        } else {
          entry.shadow = pipeline;
          entry.shadowPending = false;
        }
        this.recordManifestEntry(entry, local ? "localShadow" : "shadow", "");
        return true;
      })
      .catch((error) => {
        if (local)
          entry.localShadowPending = false;
        else
          entry.shadowPending = false;
        Log.error(`Shadow pipeline ${def.name} failed: ${error instanceof Error ? error.message : error}`);
        return false;
      })
      .finally(() => {
        this.pipelinesPending = Math.max(0, this.pipelinesPending - 1);
      });
  }

  /** Return `entry`'s ready directional or local shadow pipeline, triggering lazy async compile on first demand. */
  private ensureShadowPipeline(entry: ShaderPipelines, local: boolean): GPURenderPipeline | null {
    if (!entry.castsShadows)
      return null;
    if (local) {
      if (!entry.localShadow && !entry.localShadowPending)
        void this.compileShadowFamily(entry, true);
      return entry.localShadow;
    }
    if (!entry.shadow && !entry.shadowPending)
      void this.compileShadowFamily(entry, false);
    return entry.shadow;
  }

  /** Asynchronously compile depth-only prepass pipeline for `entry`. */
  private compileDepthOnlyPrepass(entry: ShaderPipelines): Promise<boolean> {
    if (!entry.supportsDepthOnlyPrepass)
      return Promise.resolve(false);
    if (entry.depthOnlyPrepassPending)
      return Promise.resolve(entry.depthOnlyPrepass !== null);

    entry.depthOnlyPrepassPending = true;
    const def = entry.info.definition;
    const fsDepthConstants = entry.reachable.fsDepthUsesModeDepth ? { S_MODE_DEPTH: 1 } : undefined;
    const positionOnly = !def.depthFragment && !def.customVertex;
    const descriptor: GPURenderPipelineDescriptor = {
      label: `${def.name} depth prepass`,
      layout: entry.depthLayout,
      vertex: { module: entry.module, entryPoint: positionOnly ? "vsDepth" : "vs", buffers: [positionOnly ? VERTEX_LAYOUT_POSITION_ONLY : VERTEX_LAYOUT] },
      fragment: def.depthFragment ? { module: entry.module, entryPoint: "fsDepth", constants: fsDepthConstants, targets: [] } : undefined,
      primitive: { topology: "triangle-list", cullMode: def.cullMode ?? "back", frontFace: "ccw" },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: "greater-equal" },
      multisample: { count: entry.sampleCount },
    };

    this.pipelinesPending++;
    return this.createRenderPipelineAsync(descriptor)
      .then((pipeline) => {
        entry.depthOnlyPrepass = pipeline;
        entry.depthOnlyPrepassPending = false;
        this.recordManifestEntry(entry, "depthOnlyPrepass", "");
        return true;
      })
      .catch((error) => {
        entry.depthOnlyPrepassPending = false;
        Log.error(`Depth prepass pipeline ${def.name} failed: ${error instanceof Error ? error.message : error}`);
        return false;
      })
      .finally(() => {
        this.pipelinesPending = Math.max(0, this.pipelinesPending - 1);
      });
  }

  /** Return `entry`'s ready depth-only prepass pipeline, triggering lazy async compile on first demand. */
  private ensureDepthOnlyPrepassPipeline(entry: ShaderPipelines): GPURenderPipeline | null {
    if (!entry.supportsDepthOnlyPrepass)
      return null;
    if (!entry.depthOnlyPrepass && !entry.depthOnlyPrepassPending)
      void this.compileDepthOnlyPrepass(entry);
    return entry.depthOnlyPrepass;
  }

  /** Asynchronously compile depth-normals prepass fallback pipeline for `entry`. */
  private compilePrepass(entry: ShaderPipelines): Promise<boolean> {
    if (!entry.wantsPrepass)
      return Promise.resolve(false);
    if (entry.prepassPending)
      return Promise.resolve(entry.prepass !== null);

    entry.prepassPending = true;
    const def = entry.info.definition;
    const alphaTest = def.blend === "alphatest";
    const constants = entry.reachable.modeDepth ? { S_MODE_DEPTH: 1 } : undefined;
    const descriptor: GPURenderPipelineDescriptor = {
      label: `${def.name} prepass`,
      layout: entry.litLayout,
      vertex: { module: entry.module, entryPoint: "vs", buffers: [VERTEX_LAYOUT] },
      fragment: {
        module: entry.module,
        entryPoint: "fs",
        constants,
        targets: [{ format: NORMALS_GBUFFER_FORMAT, writeMask: alphaTest ? GPUColorWrite.RED | GPUColorWrite.GREEN : GPUColorWrite.ALL }],
      },
      primitive: { topology: "triangle-list", cullMode: def.cullMode ?? "back", frontFace: "ccw" },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: "greater-equal" },
      multisample: { count: entry.sampleCount },
    };

    this.pipelinesPending++;
    return this.createRenderPipelineAsync(descriptor)
      .then((pipeline) => {
        entry.prepass = pipeline;
        entry.prepassPending = false;
        return true;
      })
      .catch((error) => {
        entry.prepassPending = false;
        Log.error(`Prepass pipeline ${def.name} failed: ${error instanceof Error ? error.message : error}`);
        return false;
      })
      .finally(() => {
        this.pipelinesPending = Math.max(0, this.pipelinesPending - 1);
      });
  }

  /** Return `entry`'s ready legacy depth-normals prepass pipeline, triggering lazy async compile on first demand. */
  private ensurePrepassPipeline(entry: ShaderPipelines): GPURenderPipeline | null {
    if (!entry.wantsPrepass)
      return null;
    if (!entry.prepass && !entry.prepassPending)
      void this.compilePrepass(entry);
    return entry.prepass;
  }

  private pickPipeline(customSlots: number): GPURenderPipeline {
    let pipeline = this.pickPipelines.get(customSlots);
    if (pipeline)
      return pipeline;

    const module = this.device.createShaderModule({ label: `pick ${customSlots}`, code: pickWgsl(customSlots) });
    pipeline = this.device.createRenderPipeline({
      label: `pick ${customSlots}`,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.frameLayout] }),
      vertex: { module, entryPoint: "vs", buffers: [VERTEX_LAYOUT] },
      fragment: { module, entryPoint: "fs", targets: [{ format: "r32uint" }] },
      primitive: { topology: "triangle-list", cullMode: "back", frontFace: "ccw" },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: "greater-equal" },
    });

    this.pickPipelines.set(customSlots, pipeline);
    return pipeline;
  }

  private createFrameArenaBuffer(size: number): GPUBuffer {
    return this.device.createBuffer({ label: "frame arena", size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }

  private createFrameBindGroup(): GPUBindGroup {
    return this.device.createBindGroup({
      label: "frame",
      layout: this.frameLayout,
      entries: [
        { binding: 0, resource: { buffer: this.frameArenaBuffer, offset: 0, size: FrameLayout.size * 4 } },
        { binding: 1, resource: { buffer: this.transformBuffer.buffer! } },
        { binding: 2, resource: { buffer: this.transformBuffer.instanceIdsBuffer! } },
      ],
    });
  }

  private createParticleFrameBindGroup(): GPUBindGroup {
    return this.device.createBindGroup({
      label: "particle frame",
      layout: this.particleFrameLayout,
      entries: [
        { binding: 0, resource: { buffer: this.frameArenaBuffer, offset: FRAME_SLOT_TRANSLUCENT * this.frameSlotStride, size: FrameLayout.size * 4 } },
        { binding: 1, resource: { buffer: this.transformBuffer.buffer! } },
      ],
    });
  }

  private createDepthResolvePipeline(): Renderer["depthResolve"] {
    const layout = this.device.createBindGroupLayout({
      label: "depth resolve",
      entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth", multisampled: true } }],
    });

    const module = this.device.createShaderModule({ label: "depth resolve", code: DEPTH_RESOLVE_WGSL });
    this.reportCompilation(module, "depth resolve");
    const pipeline = this.device.createRenderPipeline({
      label: "depth resolve",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module, entryPoint: "vs" },
      fragment: { module, entryPoint: "fs", targets: [] },
      primitive: { topology: "triangle-list" },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: "always" },
    });

    return { pipeline, layout };
  }

  private createSkyPipeline(sampleCount = this._msaaSamples): Renderer["sky"] {
    const layout = this.device.createBindGroupLayout({
      label: "sky",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      ],
    });

    const module = this.device.createShaderModule({ label: "sky", code: SKY_FOGGED_WGSL });
    this.reportCompilation(module, "sky");
    const pipeline = this.device.createRenderPipeline({
      label: "sky",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.frameLayout, layout, this.lighting.layout] }),
      vertex: { module, entryPoint: "vsFullscreen" },
      fragment: { module, entryPoint: "fs", targets: [{ format: HDR_FORMAT }] },
      primitive: { topology: "triangle-list" },
      // At the far plane (reverse-Z 0): drawn after opaque, it only fills what nothing covered.
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: "greater-equal" },
      multisample: { count: sampleCount },
    });

    return { pipeline, layout, bindGroup: null, view: null };
  }

  private async createSkyPipelineAsync(sampleCount: number): Promise<Renderer["sky"]> {
    const layout = this.device.createBindGroupLayout({
      label: "sky",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      ],
    });

    const module = this.device.createShaderModule({ label: "sky", code: SKY_FOGGED_WGSL });
    this.reportCompilation(module, "sky");
    const pipeline = await this.createRenderPipelineAsync({
      label: "sky",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.frameLayout, layout, this.lighting.layout] }),
      vertex: { module, entryPoint: "vsFullscreen" },
      fragment: { module, entryPoint: "fs", targets: [{ format: HDR_FORMAT }] },
      primitive: { topology: "triangle-list" },
      depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: "greater-equal" },
      multisample: { count: sampleCount },
    });

    return { pipeline, layout, bindGroup: null, view: null };
  }

  private createLinePipelines(): Renderer["lines"] {
    const module = this.device.createShaderModule({ label: "lines", code: LINES_WGSL });
    this.reportCompilation(module, "lines");
    const layout = this.device.createPipelineLayout({ bindGroupLayouts: [this.frameLayout] });
    const make = (depthTest: boolean) =>
      this.device.createRenderPipeline({
        label: depthTest ? "lines" : "lines overlay",
        layout,
        vertex: {
          module,
          entryPoint: "vs",
          buffers: [{
            arrayStride: LINE_STRIDE,
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x3" },
              { shaderLocation: 1, offset: 12, format: "float32x4" },
            ],
          }],
        },
        fragment: {
          module,
          entryPoint: "fs",
          targets: [{ format: this.gpu.canvasFormat, blend: { color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" }, alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" } } }],
        },
        primitive: { topology: "line-list" },
        depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: false, depthCompare: depthTest ? "greater-equal" : "always" },
      });

    const capacity = 64 * 1024;
    return {
      depthTested: make(true),
      overlay: make(false),
      buffer: this.device.createBuffer({ label: "gizmo lines", size: capacity, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }),
      capacity,
    };
  }

  private reportCompilation(module: GPUShaderModule, name: string): void {
    void module.getCompilationInfo().then((info) => {
      for (const message of info.messages) {
        if (message.type === "error")
          Log.error(`WGSL ${name}:${message.lineNum}:${message.linePos} ${message.message}`);
      }
    });
  }
}

/** Pack engine {@link Vertex}es into the mesh layout: position, snorm16 normal and tangent (w the sign), `texCoord0.xy`. */
function packCustomVertices(vertices: ReadonlyArray<Vertex | undefined>, out: ArrayBuffer): void {
  const f32 = new Float32Array(out);
  const i16 = new Int16Array(out);
  const snorm16 = (value: number) => Math.round(Math.max(-1, Math.min(1, value)) * 32767);
  for (let v = 0; v < vertices.length; v++) {
    const vertex = vertices[v];
    if (!vertex)
      continue;

    const f = v * 9;
    const h = v * 18;
    f32[f] = vertex.position.x;
    f32[f + 1] = vertex.position.y;
    f32[f + 2] = vertex.position.z;
    i16[h + 6] = snorm16(vertex.normal.x);
    i16[h + 7] = snorm16(vertex.normal.y);
    i16[h + 8] = snorm16(vertex.normal.z);
    i16[h + 9] = 0;
    i16[h + 10] = snorm16(vertex.tangent.x);
    i16[h + 11] = snorm16(vertex.tangent.y);
    i16[h + 12] = snorm16(vertex.tangent.z);
    i16[h + 13] = vertex.tangent.w < 0 ? -32767 : 32767;
    f32[f + 7] = vertex.texCoord0.x;
    f32[f + 8] = vertex.texCoord0.y;
  }
}
