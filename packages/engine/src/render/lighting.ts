import type { Scene } from "../core/scene.ts";
import type { Material } from "../resources/assets.ts";
import { Rotation } from "../math/rotation.ts";
import type { Vector3 } from "../math/vector3.ts";
import { AmbientLight, DirectionalLight, PointLight, SkyBox2D, SpotLight } from "../components/rendering.ts";
import { BRDF_LUT_PNG_BASE64 } from "./brdf-lut.ts";
import type { RenderTagFilter } from "./render-tags.ts";
import { EnvmapFilter, ENVMAP_MIP_COUNT, GGXFilterType } from "./envmap.ts";
import type { BakedSkyCube } from "./sky-shader-pass.ts";
import { BINNED_LIGHT_FLOATS, LightingLayout, MAX_CASCADE_COUNT, MAX_DYNAMIC_LIGHTS, PROJECTED_SHADOW_CUBE_FLOATS, PROJECTED_SHADOW_FLOATS } from "./shaders/lighting.ts";
import {
  capLocalShadowResolution,
  clipPlanes,
  cubeShadowClip,
  getDesiredResolution,
  isLocalShadowOversized,
  LOCAL_SHADOW_DEFAULT_VRAM_BUDGET_BYTES,
  LOCAL_SHADOW_DEPTH_FORMAT,
  LOCAL_SHADOW_SHRINK_FRAMES,
  localShadowVramBytes,
  MAX_CUBE_SHADOWS,
  MAX_SPOT_SHADOWS,
  nextPow2Clamped,
  SHADOW_SIZE_CULL_THRESHOLD,
  shadowTextureMatrix,
  spotShadowClip,
} from "./local-shadows.ts";
import { lightRenderColor, packBinnedLight } from "./light-packing.ts";
import {
  computeLightScreenSize,
  LightClusterBinner,
  MAX_CLUSTERED_LIGHTS,
  sortLightsByImportance,
  type ClusterCullView,
} from "./light-binner.ts";
import {
  RECEIVER_MARGIN_TEXELS,
  SettledCasters,
  SHADOW_CACHE_DEFAULT_MAX_UPDATES,
  ShadowCache,
  ShadowReceivers,
  StaticCasterChanges,
} from "./shadow-cache.ts";
import {
  CASCADE_CASTER_EXTENSION,
  calculateCascadeHardness,
  cascadeBiasScale,
  cascadeSelectionRadius,
  cascadeTexelSize,
  computeCascades,
  defaultShadowSettings,
  type Cascade,
  type CascadeLight,
  type CascadeView,
  type ShadowSettings,
} from "./shadows.ts";
import type { TextureCache } from "./textures.ts";
import type { ContactShadowLight, ScreenSpaceResult } from "./screen-space.ts";

export { LOCAL_SHADOW_DEPTH_FORMAT } from "./local-shadows.ts";

/** Face size of the sky's environment cube (7 mips: 512 down to 8). */
const SKY_ENVMAP_SIZE = 512;

/** Half the box engine gives the sky's envmap probe (`BBox.FromPositionAndSize( 0, int.MaxValue )`). */
const SKY_ENVMAP_EXTENT = 2147483647 / 2;

/** One dynamic light entry scored for importance sorting. */
interface LightOrderEntry {
  /** Estimated screen-space size factor (0..1). */
  size: number;
  /** Camera distance in world units. */
  distance: number;
  /** The light component. */
  light: PointLight | SpotLight;
}

/** Per-light transform tracking state for movement invalidation in {@link ShadowCache}. */
interface TrackedLightTransform {
  px: number;
  py: number;
  pz: number;
  rx: number;
  ry: number;
  rz: number;
  rw: number;
  version: number;
}

/** The camera lighting is evaluated for, in world space. */
export interface LightingView {
  /** Camera world position; lights, shadows and envmaps are uploaded relative to it. */
  position: Vector3;
  /** Camera world rotation. */
  rotation: Rotation;
  /** Vertical field of view in degrees. */
  verticalFov: number;
  /** Width over height. */
  aspect: number;
  /** Near plane distance. */
  zNear: number;
  /** Far plane distance for clustered light log-Z slicing (defaults to 100000). */
  zFar?: number;
  /** Viewport size in pixels, for shadow map resolutions. */
  viewportWidth?: number;
  viewportHeight?: number;
  /** Optional engine frame counter for Borealis ShadowCache time-slicing. */
  frame?: number;
  /** Optional engine time in seconds for ShadowCache eviction and SettledCasters. */
  nowSeconds?: number;
  /** The camera's render tag filter: lights it rejects do not light the view (engine filters light scene objects too). */
  tags?: RenderTagFilter | null;
}

/** One rendered shadow cascade: where it is and how to rasterize into it, camera relative. */
export interface ShadowCascade {
  /** Column-major clip matrix for camera-relative positions (reverse-Z orthographic). */
  readonly clip: Float32Array;
  /** Light right, up and forward (travel) axes, for culling casters in light space. */
  readonly axes: Float64Array;
  /** Camera-relative offsets added to dot(position, axis): x right, y up, z forward. */
  readonly offset: Float64Array;
  /** Half the ortho width. */
  halfWidth: number;
  /** Ortho depth range. */
  far: number;
  /** World units per shadow-map texel (`width / cascadeResolution`), for texel-size caster culling. */
  texelSize: number;
  /** Swept light-space receiver volume in camera-relative coordinates (12-texel margin). */
  readonly receivers: ShadowReceivers;
}

/** One point or spot light shadow view to render this frame, camera relative. */
export interface LocalShadowView {
  /** Column-major clip matrix for camera-relative positions (reverse-Z, near 1, far at the light radius). */
  readonly clip: Float32Array;
  /** Its six planes, for culling casters (see `clipPlanes`). */
  readonly planes: Float64Array;
  /** Spot map layer, or cube index * 6 + face. */
  layer: number;
  /** Whether {@link layer} is a face of the point light cube array. */
  cube: boolean;
  /** Cube face index (0..5) when {@link cube} is true, else 0. */
  face: number;
  /** Camera-relative light position, for point-light group & texel culling. */
  lightX: number;
  lightY: number;
  lightZ: number;
  /** Light influence radius in world units. */
  radius: number;
  /** Tangent of half FOV (1 for cube faces, `tan(coneOuter)` for spot lights). */
  tanHalfFov: number;
  /** Active texels per side of the local shadow map. */
  resolution: number;
  /** True when the layer already holds a valid cached shadow map and does not need re-rendering. */
  cached: boolean;
  /** Owning light component, for {@link ShadowCache} refund and state queries. */
  cacheKey: PointLight | SpotLight | null;
}

/** The texture a sky material shows, by the names our sky shader port accepts. */
export function skyTexturePath(material: Material): string | null {
  const param = material.params.SkyTexture;
  return material.textures.SkyTexture ?? material.textures.TextureColor ?? (typeof param === "string" ? param : null);
}

/**
 * Per-view lighting state for the forward renderer: the sun and its cascaded shadow maps, dynamic point/spot
 * lights, the ambient term and the sky's GGX-filtered environment cube. Mesh pipelines bind {@link bindGroup} at
 * group 2 (see `LIGHTING_BINDINGS_WGSL`).
 */
export class SceneLighting {
  /**
   * Shadow quality (engine `r.shadows.*`). Changes take effect next frame, except the rasterizer depth bias, which
   * is baked into shadow pipelines when a shader is first used.
   */
  readonly shadowSettings: ShadowSettings = defaultShadowSettings();

  /** Group 2 layout every lit mesh pipeline includes. */
  readonly layout: GPUBindGroupLayout;

  /** Cascades to render this frame, valid after {@link update}. */
  readonly cascades: ShadowCascade[] = [];

  /** Number of entries of {@link cascades} in use this frame. */
  cascadeCount = 0;

  /** Flat ambient used only when a scene has no AmbientLight, sun sky color or sky envmap (empty editor scenes). */
  fallbackAmbient = { r: 0.05, g: 0.05, b: 0.06 };

  /**
   * The screen-space passes the renderer runs this frame, set before {@link update}: whether reflections are traced,
   * whether contact shadows are allowed (`r.shadows.contact.enabled`) and the main pass's MSAA sample count.
   */
  readonly screenSpaceOptions = { reflections: false, contactShadows: false, msaaSamples: 1 };

  /** Point and spot light shadow views to render this frame, valid after {@link update}. */
  readonly localShadowViews: LocalShadowView[] = [];

  /** Number of entries of {@link localShadowViews} in use this frame. */
  localShadowViewCount = 0;

  /** The sun's contact shadows to draw this frame (it has ContactShadows on and they are allowed), after {@link update}. */
  contactShadowLight: ContactShadowLight | null = null;

  /** Clustered compute light binner (Group 2 bindings 12..15, up to {@link MAX_CLUSTERED_LIGHTS} dynamic lights). */
  readonly clusterBinner: LightClusterBinner;

  /** Borealis debt-based local shadow budgeter and time-slicing cache. */
  readonly shadowCache = new ShadowCache<PointLight | SpotLight>();

  /** Tracks stationary dynamic casters that have settled (2s window, 30s restless window). */
  readonly settledCasters = new SettledCasters<unknown>();

  /** 256-AABB ring buffer of static caster edits for spatial local shadow invalidation. */
  readonly staticCasterChanges = new StaticCasterChanges();

  /** Enable Borealis ShadowCache time-slicing for unchanged local shadow maps. */
  shadowCachingEnabled = true;

  /** The `ViewLighting` uniform. */
  private readonly uniform: GPUBuffer;
  /** CPU copy of {@link uniform}. */
  private readonly data = new Float32Array(LightingLayout.size);
  /** True when {@link data} has staged changes awaiting {@link flushUniform}. */
  private uniformDirty = false;
  /** Active float count to upload in {@link flushUniform} (trimmed to header + active shadows/lights). */
  private uploadFloatCount: number = LightingLayout.spotShadows;
  /** Highest float count previously written into {@link data}, so per-frame zeroing only clears written range. */
  private prevUploadFloatCount = 0;
  /** Scratch packed dynamic lights uploaded to {@link clusterBinner}. */
  private readonly clusterLightData = new Float32Array(MAX_CLUSTERED_LIGHTS * BINNED_LIGHT_FLOATS);
  /** PCF comparison sampler for every shadow map. */
  private readonly comparisonSampler: GPUSampler;
  /** g_sTrilinearClamp. */
  private readonly trilinearSampler: GPUSampler;
  /** Black envmap until the sky arrives. */
  private readonly fallbackCube: GPUTexture;
  /** Filters the sky into the envmap cube. */
  private readonly envmapFilter: EnvmapFilter;
  /** The directional light's cascade array. */
  private shadowMap: GPUTexture | null = null;
  /** One depth attachment view per cascade. */
  private shadowLayerViews: GPUTextureView[] = [];
  /** 4-bit mask of cascades that currently contain casters (`DirectionalLightCB.Params.w`). */
  private _cascadeHasCastersMask = 0;
  /** 4-bit mask of cascades whose depth layer is already cleared to 0 with no casters (`KeepUnchangedMaps`). */
  private cascadeEmptyCleared = 0;
  /** The sky's filtered envmap cube. */
  private envmap: GPUTexture | null = null;
  /** The static equirectangular sky texture {@link envmap} was built from, or null when baked from a sky shader. */
  private envmapSource: GPUTextureView | null = null;
  /** The procedural baked sky cubemap view {@link envmap} was built from, or null. */
  private envmapCubeView: GPUTextureView | null = null;
  /** Generation counter of {@link envmapCubeView} when {@link envmap} was last filtered. */
  private envmapCubeVersion = -1;
  /** The group 2 bind group, rebuilt when a bound texture or cluster buffer changes. */
  private group: GPUBindGroup | null = null;
  /** Monotonic version bumped whenever {@link group} is rebuilt, used to keep {@link refractionGroup} in sync. */
  private groupVersion = 0;
  /** Cached group 2 bind group variant with binding 6 swapped to the live HDR refraction scene-color copy. */
  private refractionGroup: { group: GPUBindGroup; view: GPUTextureView; version: number } | null = null;
  /** {@link LightClusterBinner.bufferVersion} captured in {@link group}. */
  private boundClusterVersion = -1;
  /** Transparent stand-in while no reflections are traced. */
  private readonly fallbackReflections: GPUTexture;
  /** Fully lit stand-in while no contact shadow mask is drawn. */
  private readonly fallbackMask: GPUTexture;
  /** Far-depth stand-in for the depth chain. */
  private readonly fallbackDepthChain: GPUTexture;
  /** Clear stand-in for the volumetric fog volume. */
  private readonly fallbackFog: GPUTexture;
  /** This frame's volumetric fog volume, or null. */
  private volumetricFogView: GPUTextureView | null = null;
  /** Point and spot light shadow map arrays (`depth16unorm`). */
  private localShadows: { resolution: number; spots: number; cubes: number; spot: GPUTexture; cube: GPUTexture; spotLayers: GPUTextureView[]; cubeLayers: GPUTextureView[] } | null = null;
  /** Consecutive frames local shadow allocations have been strictly oversized (shrink hysteresis). */
  private localShadowOversizedFrames = 0;
  /** Component currently owning each spot shadow array layer, so reordered lights never reuse stale layers. */
  private readonly spotLayerOwners: Array<SpotLight | null> = new Array(MAX_SPOT_SHADOWS).fill(null);
  /** Component currently owning each point shadow cube layer, so reordered lights never reuse stale layers. */
  private readonly cubeLayerOwners: Array<PointLight | null> = new Array(MAX_CUBE_SHADOWS).fill(null);
  /** Weak per-light transform tracking for movement invalidation in {@link shadowCache}. */
  private readonly trackedLightTransforms = new WeakMap<PointLight | SpotLight, TrackedLightTransform>();
  /** Monotonic fallback frame counter when callers omit `view.frame`. */
  private internalFrame = 0;
  /** Active frame number and timestamp during {@link update}. */
  private currentFrame = 0;
  private currentTimeSeconds = 0;
  /** Reusable cluster cull view populated during {@link update} for {@link cullClusters}. */
  private readonly scratchClusterView: ClusterCullView = {
    right: { x: 0, y: -1, z: 0 },
    up: { x: 0, y: 0, z: 1 },
    forward: { x: 1, y: 0, z: 0 },
    tanHalfX: 1,
    tanHalfY: 1,
    zNear: 1,
    zFar: 100000,
    viewportWidth: 1,
    viewportHeight: 1,
  };
  /** Reusable camera-relative view descriptor for {@link ShadowReceivers.fromCamera}. */
  private readonly scratchRelCascadeView: CascadeView = {
    position: { x: 0, y: 0, z: 0 },
    forward: { x: 1, y: 0, z: 0 },
    left: { x: 0, y: 1, z: 0 },
    up: { x: 0, y: 0, z: 1 },
    tanHalfX: 1,
    tanHalfY: 1,
    zNear: 1,
  };
  /** Scratch camera-relative cascade spheres for {@link ShadowReceivers.fromCamera}. */
  private readonly scratchSphere0 = { x: 0, y: 0, z: 0 };
  private readonly scratchSphere1 = { x: 0, y: 0, z: 0 };
  /** Scratch for a spot shadow's texture matrix. */
  private readonly shadowMatrix = new Float32Array(16);
  /** This frame's screen-space results, as bound. */
  private screenSpaceViews: { reflections: GPUTextureView | null; contactShadows: GPUTextureView | null; depthChain: GPUTextureView | null } = { reflections: null, contactShadows: null, depthChain: null };
  /** Cascades fitted this frame. */
  private readonly fitted: Cascade[] = [];
  /** Pooled light-order entries retained across frames even when active light count drops. */
  private readonly lightOrderPool: LightOrderEntry[] = [];
  /** Active point and spot lights for the current frame, referencing pooled entries from {@link lightOrderPool}. */
  private readonly lightOrder: LightOrderEntry[] = [];
  /** Live entries in {@link lightOrder} for the current frame. */
  private lightOrderCount = 0;
  /** Reusable directional-light list populated each frame without allocating. */
  private readonly scratchSuns: DirectionalLight[] = [];
  /** Reusable camera-relative light position scratch to avoid per-light allocations. */
  private readonly scratchRel = { x: 0, y: 0, z: 0 };
  /** Reusable contact-shadow descriptor populated when contact shadows are active. */
  private readonly scratchContactLight: ContactShadowLight = { direction: { x: 0, y: 0, z: 0 }, hardness: 0 };
  /** Reusable cascade view descriptor passed to {@link computeCascades}. */
  private readonly scratchCascadeView: CascadeView = {
    position: { x: 0, y: 0, z: 0 },
    forward: { x: 1, y: 0, z: 0 },
    left: { x: 0, y: 1, z: 0 },
    up: { x: 0, y: 0, z: 1 },
    tanHalfX: 1,
    tanHalfY: 1,
    zNear: 1,
  };
  /** Reusable cascade light basis passed to {@link computeCascades}. */
  private readonly scratchCascadeLight: CascadeLight = {
    forward: { x: 1, y: 0, z: 0 },
    right: { x: 0, y: -1, z: 0 },
    up: { x: 0, y: 0, z: 1 },
  };
  /** Active tag filter during per-frame scene light gathering. */
  private gatherTags: RenderTagFilter | null = null;
  /** Camera position during per-frame scene light gathering. */
  private gatherCam: Vector3 | null = null;
  /** Tangent of half vertical FOV during per-frame dynamic light gathering. */
  private gatherTanHalfFov = 1;
  /** Accumulated ambient RGBA and count during per-frame gathering. */
  private gatherAr = 0;
  private gatherAg = 0;
  private gatherAb = 0;
  private gatherAa = 0;
  private gatherAmbientCount = 0;
  /** First matching envmap sky found during per-frame gathering. */
  private gatherEnvmapSky: SkyBox2D | null = null;
  /** Bound directional-light visitor to avoid per-frame closures. */
  private readonly visitSunLight = (light: DirectionalLight) => {
    this.scratchSuns.push(light);
  };
  /** Bound ambient-light visitor to avoid per-frame closures. */
  private readonly visitAmbientLight = (light: AmbientLight) => {
    if (this.gatherTags?.excludes(light.gameObject))
      return;
    this.gatherAmbientCount++;
    const c = light.color;
    this.gatherAr += c.r;
    this.gatherAg += c.g;
    this.gatherAb += c.b;
    this.gatherAa += c.a;
  };
  /** Bound envmap-sky visitor to avoid per-frame array and closure allocations. */
  private readonly visitEnvmapSky = (sky: SkyBox2D) => {
    if (!this.gatherEnvmapSky && sky.skyIndirectLighting && sky.skyMaterial?.isLoaded)
      this.gatherEnvmapSky = sky;
  };
  /** Bound dynamic-light visitor to avoid per-frame closures. */
  private readonly visitDynamicLight = (light: PointLight | SpotLight) => {
    const tags = this.gatherTags;
    if (tags && !tags.passes(light.gameObject))
      return;

    const cam = this.gatherCam!;
    const p = light.worldPosition;
    const dx = p.x - cam.x, dy = p.y - cam.y, dz = p.z - cam.z;
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const size = computeLightScreenSize(distance, light.radius, this.gatherTanHalfFov);
    const idx = this.lightOrderCount++;
    let entry = this.lightOrderPool[idx];
    if (!entry) {
      entry = { size, distance, light };
      this.lightOrderPool.push(entry);
    } else {
      entry.size = size;
      entry.distance = distance;
      entry.light = light;
    }
    this.lightOrder[idx] = entry;
  };

  /** Create the layout, uniform, samplers, clustered binner and stand-in textures. */
  private constructor(private readonly device: GPUDevice, private readonly brdfLut: GPUTexture) {
    this.layout = device.createBindGroupLayout({
      label: "lighting",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.VERTEX, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth", viewDimension: "2d-array" } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "comparison" } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float", viewDimension: "cube" } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
        { binding: 8, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
        { binding: 9, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth", viewDimension: "2d-array" } },
        { binding: 10, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "depth", viewDimension: "cube-array" } },
        { binding: 11, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float", viewDimension: "3d" } },
        { binding: 12, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
        { binding: 13, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
        { binding: 14, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
        { binding: 15, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
      ],
    });

    this.uniform = device.createBuffer({ label: "lighting", size: LightingLayout.size * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.clusterBinner = new LightClusterBinner(device, { maxLights: MAX_CLUSTERED_LIGHTS });
    // ShadowFiltering.hlsl's ShadowDepthPCFSampler: linear compare, clamp, GREATER_EQUAL (reverse-Z: lit when the
    // receiver is at or in front of the stored depth).
    this.comparisonSampler = device.createSampler({ label: "shadow pcf", magFilter: "linear", minFilter: "linear", compare: "greater-equal", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
    this.trilinearSampler = device.createSampler({ label: "trilinear clamp", magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", addressModeW: "clamp-to-edge" });

    this.fallbackCube = device.createTexture({ label: "black cube", size: [1, 1, 6], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: this.fallbackCube }, new Uint8Array(24), { bytesPerRow: 4, rowsPerImage: 1 }, [1, 1, 6]);
    this.envmapFilter = new EnvmapFilter(device);

    // Stand-ins while no screen-space pass ran: no reflection, fully lit, far depth.
    this.fallbackReflections = device.createTexture({ label: "no reflections", size: [1, 1], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING });
    this.fallbackMask = device.createTexture({ label: "no contact shadows", size: [1, 1], format: "r32float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: this.fallbackMask }, new Float32Array([1]), { bytesPerRow: 4 }, [1, 1]);
    this.fallbackDepthChain = device.createTexture({ label: "no depth chain", size: [1, 1], format: "rg32float", usage: GPUTextureUsage.TEXTURE_BINDING });
    // No in-scatter, full transmittance (half floats 0, 0, 0, 1).
    this.fallbackFog = device.createTexture({ label: "no volumetric fog", size: [1, 1, 1], dimension: "3d", format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: this.fallbackFog }, new Uint16Array([0, 0, 0, 0x3c00]), { bytesPerRow: 8, rowsPerImage: 1 }, [1, 1, 1]);

    for (let i = 0; i < MAX_CASCADE_COUNT; i++)
      this.cascades.push({ clip: new Float32Array(16), axes: new Float64Array(9), offset: new Float64Array(3), halfWidth: 0, far: 0, texelSize: 1, receivers: new ShadowReceivers() });
  }

  /** Create the lighting state, decoding the BRDF lookup texture. */
  static async create(device: GPUDevice): Promise<SceneLighting> {
    const bytes = Uint8Array.from(atob(BRDF_LUT_PNG_BASE64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
    const lut = device.createTexture({ label: "brdf lookup", size: [bitmap.width, bitmap.height], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
    device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: lut }, [bitmap.width, bitmap.height]);
    bitmap.close();
    return new SceneLighting(device, lut);
  }

  /** The group 2 bind group for this frame (rebuilt when a shadow map, envmap, or cluster buffer changes). */
  get bindGroup(): GPUBindGroup {
    if (!this.group || this.boundClusterVersion !== this.clusterBinner.bufferVersion) {
      this.ensureShadowMap();
      const local = this.ensureLocalShadowMaps(0, 0, 128);
      this.boundClusterVersion = this.clusterBinner.bufferVersion;
      this.group = this.device.createBindGroup({
        label: "lighting",
        layout: this.layout,
        entries: [
          { binding: 0, resource: { buffer: this.uniform } },
          { binding: 1, resource: this.shadowMap!.createView({ dimension: "2d-array" }) },
          { binding: 2, resource: this.comparisonSampler },
          { binding: 3, resource: (this.envmap ?? this.fallbackCube).createView({ dimension: "cube" }) },
          { binding: 4, resource: this.trilinearSampler },
          { binding: 5, resource: this.brdfLut.createView() },
          { binding: 6, resource: this.screenSpaceViews.reflections ?? this.fallbackReflections.createView() },
          { binding: 7, resource: this.screenSpaceViews.contactShadows ?? this.fallbackMask.createView() },
          { binding: 8, resource: this.screenSpaceViews.depthChain ?? this.fallbackDepthChain.createView() },
          { binding: 9, resource: local.spot.createView({ dimension: "2d-array" }) },
          { binding: 10, resource: local.cube.createView({ dimension: "cube-array" }) },
          { binding: 11, resource: this.volumetricFogView ?? this.fallbackFog.createView() },
          { binding: 12, resource: { buffer: this.clusterBinner.lightsBuffer } },
          { binding: 13, resource: { buffer: this.clusterBinner.clusterCountsBuffer } },
          { binding: 14, resource: { buffer: this.clusterBinner.clusterIndicesBuffer } },
          { binding: 15, resource: { buffer: this.clusterBinner.paramsBuffer } },
        ],
      });
      this.groupVersion++;
      this.refractionGroup = null;
    }

    return this.group;
  }

  /**
   * Group 2 bind group for refractive draws (`needsSceneColor: true`), swapping binding 6 (`g_tDynamicReflections`)
   * to `sceneColorView` so refractive shaders sample the live resolved HDR scene without consuming an extra texture slot.
   */
  getRefractionBindGroup(sceneColorView: GPUTextureView): GPUBindGroup {
    // Ensure main bindGroup & backing shadow/cluster resources are created and current first.
    void this.bindGroup;
    if (this.refractionGroup && this.refractionGroup.view === sceneColorView && this.refractionGroup.version === this.groupVersion)
      return this.refractionGroup.group;

    const local = this.ensureLocalShadowMaps(0, 0, 128);
    const group = this.device.createBindGroup({
      label: "lighting (refraction)",
      layout: this.layout,
      entries: [
        { binding: 0, resource: { buffer: this.uniform } },
        { binding: 1, resource: this.shadowMap!.createView({ dimension: "2d-array" }) },
        { binding: 2, resource: this.comparisonSampler },
        { binding: 3, resource: (this.envmap ?? this.fallbackCube).createView({ dimension: "cube" }) },
        { binding: 4, resource: this.trilinearSampler },
        { binding: 5, resource: this.brdfLut.createView() },
        { binding: 6, resource: sceneColorView },
        { binding: 7, resource: this.screenSpaceViews.contactShadows ?? this.fallbackMask.createView() },
        { binding: 8, resource: this.screenSpaceViews.depthChain ?? this.fallbackDepthChain.createView() },
        { binding: 9, resource: local.spot.createView({ dimension: "2d-array" }) },
        { binding: 10, resource: local.cube.createView({ dimension: "cube-array" }) },
        { binding: 11, resource: this.volumetricFogView ?? this.fallbackFog.createView() },
        { binding: 12, resource: { buffer: this.clusterBinner.lightsBuffer } },
        { binding: 13, resource: { buffer: this.clusterBinner.clusterCountsBuffer } },
        { binding: 14, resource: { buffer: this.clusterBinner.clusterIndicesBuffer } },
        { binding: 15, resource: { buffer: this.clusterBinner.paramsBuffer } },
      ],
    });
    this.refractionGroup = { group, view: sceneColorView, version: this.groupVersion };
    return group;
  }

  /** Current allocated VRAM in bytes for local spot + cube shadow maps (`depth16unorm`). */
  get localShadowVramBytes(): number {
    const local = this.localShadows;
    return local ? localShadowVramBytes(local.resolution, local.spots, local.cubes) : 0;
  }

  /** Current 4-bit mask of directional cascades containing shadow casters (`DirectionalLightCB.Params.w`). */
  get cascadeHasCastersMask(): number {
    return this._cascadeHasCastersMask;
  }

  /**
   * Publish which directional cascades contain casters this frame (bit `c` = 1 when cascade `c` has casters)
   * into `DirectionalLightCB.Params.w` so lit shaders early-out PCF taps on empty cascades.
   * When `deferUpload` is true, stages into CPU memory for the single coalesced {@link flushUniform} upload.
   */
  setCascadeHasCastersMask(mask: number, deferUpload = false): void {
    const clamped = mask & 0xf;
    if (clamped === this._cascadeHasCastersMask)
      return;
    this._cascadeHasCastersMask = clamped;
    const offset = LightingLayout.shadowParams + 3;
    this.data[offset] = clamped;
    this.uniformDirty = true;
    if (!deferUpload)
      this.device.queue.writeBuffer(this.uniform, offset * 4, this.data, offset, 1);
  }

  /**
   * Borealis `KeepUnchangedMaps` for directional cascades: returns `false` when cascade `cascadeIndex`
   * has zero casters AND its depth layer is already cleared to 0 from an earlier empty frame, allowing
   * the renderer to skip opening a redundant clear render pass.
   */
  shouldRenderCascade(cascadeIndex: number, hasCasters: boolean): boolean {
    const bit = 1 << cascadeIndex;
    if (hasCasters) {
      this.cascadeEmptyCleared &= ~bit;
      return true;
    }
    if ((this.cascadeEmptyCleared & bit) !== 0)
      return false;
    this.cascadeEmptyCleared |= bit;
    return true;
  }

  /**
   * Run clustered compute light culling into the Group 2 cluster buffers (or `encoder.clearBuffer()`
   * fast path when zero dynamic lights are active). Call after {@link update} and before the main pass.
   */
  cullClusters(encoder: GPUCommandEncoder, view?: ClusterCullView): void {
    this.clusterBinner.cull(encoder, view ?? this.scratchClusterView);
    if (this.boundClusterVersion !== this.clusterBinner.bufferVersion)
      this.group = null;
  }

  /**
   * The volumetric fog volume surfaces sample (`Fog_CalculateVolumetric` / `Fog_ApplySkyVolumetric`) and its slice
   * layout (near slice depth, slice range, dither scale), or null when the view has no volumetric fog.
   * When `deferUpload` is true, stages into CPU memory for the single coalesced {@link flushUniform} upload.
   */
  setVolumetricFog(view: GPUTextureView | null, slices: readonly [number, number, number], deferUpload = false): void {
    if (view !== this.volumetricFogView) {
      this.volumetricFogView = view;
      this.group = null;
    }

    const o = LightingLayout.volumetricFog;
    const d = this.data;
    const s0 = slices[0];
    const s1 = Math.max(slices[1], 1e-3);
    const s2 = slices[2];
    const active = view ? 1 : 0;
    if (d[o] === s0 && d[o + 1] === s1 && d[o + 2] === s2 && d[o + 3] === active)
      return;
    d[o] = s0;
    d[o + 1] = s1;
    d[o + 2] = s2;
    d[o + 3] = active;
    this.uniformDirty = true;
    if (!deferUpload)
      this.device.queue.writeBuffer(this.uniform, o * 4, d, o, 4);
  }

  /** Flush staged `ViewLighting` changes to the GPU in a single trimmed `queue.writeBuffer` call. */
  flushUniform(): void {
    if (!this.uniformDirty)
      return;
    this.uniformDirty = false;
    this.device.queue.writeBuffer(this.uniform, 0, this.data, 0, this.uploadFloatCount);
  }

  /** Bind this frame's screen-space results (or none) for the lit passes; the bind group is rebuilt when they change. */
  setScreenSpace(result: ScreenSpaceResult | null): void {
    const views = this.screenSpaceViews;
    const reflections = result?.reflections ?? null;
    const contactShadows = result?.contactShadows ?? null;
    const depthChain = result?.depthChain ?? null;
    if (views.reflections === reflections && views.contactShadows === contactShadows && views.depthChain === depthChain)
      return;

    views.reflections = reflections;
    views.contactShadows = contactShadows;
    views.depthChain = depthChain;
    this.group = null;
  }

  /**
   * Copy this frame's sun direction, sun color and ambient (as uploaded by {@link update}) into the frame uniform
   * for unlit effect shaders and post processing. Returns the dynamic light count.
   */
  writeFrameFields(frame: Float32Array, sunDirection: number, sunColor: number, ambientColor: number): number {
    const d = this.data;
    const sd = LightingLayout.sunDirection;
    const sc = LightingLayout.sunColor;
    const ac = LightingLayout.ambientLightColor;
    frame[sunDirection] = d[sd]; frame[sunDirection + 1] = d[sd + 1]; frame[sunDirection + 2] = d[sd + 2]; frame[sunDirection + 3] = d[sd + 3];
    frame[sunColor] = d[sc]; frame[sunColor + 1] = d[sc + 1]; frame[sunColor + 2] = d[sc + 2]; frame[sunColor + 3] = d[sc + 3];
    frame[ambientColor] = d[ac]; frame[ambientColor + 1] = d[ac + 1]; frame[ambientColor + 2] = d[ac + 2]; frame[ambientColor + 3] = d[ac + 3];
    return d[LightingLayout.counts];
  }

  /** Depth attachment view for a {@link LocalShadowView}'s layer. */
  localShadowLayerView(view: LocalShadowView): GPUTextureView {
    const local = this.localShadows!;
    return view.cube ? local.cubeLayers[view.layer] : local.spotLayers[view.layer];
  }

  /** Depth attachment view for cascade `index`. */
  shadowLayerView(index: number): GPUTextureView {
    this.ensureShadowMap();
    return this.shadowLayerViews[index];
  }

  /**
   * Gather the scene's lights for `view`, fit the sun's cascades, (re)build the sky envmap when its texture
   * or baked procedural sky cubemap arrives, and upload the lighting uniform (or stage when `deferUpload` is true so
   * cascade caster mask + volumetric fog coalesce into one {@link flushUniform} upload).
   */
  update(scene: Scene, view: LightingView, textures: TextureCache, bakedSky?: BakedSkyCube | null, deferUpload = false): void {
    const d = this.data;
    d.fill(0, 0, this.prevUploadFloatCount);
    const cam = view.position;

    // One sun per view, as in the engine: the scene picks one DirectionalLight, and it lights this view only if the view's
    // render tags let it through (another light does not take over).
    const tags = view.tags ?? null;
    this.gatherTags = tags;
    const suns = this.scratchSuns;
    suns.length = 0;
    scene.forEachComponent(DirectionalLight, this.visitSunLight, false);
    const picked = DirectionalLight.sceneSun(scene, suns);
    const sun = picked && (!tags || tags.passes(picked.gameObject)) ? picked : null;

    // Ambient: engine sums every AmbientLight and the suns' legacy SkyColor, skipping those carrying one of the camera's
    // exclude tags (Scene.PreCameraRender); alpha lerps envmap diffuse to flat.
    let ar = 0, ag = 0, ab = 0, aa = 0;
    for (let i = 0; i < suns.length; i++) {
      const light = suns[i];
      if (tags?.excludes(light.gameObject))
        continue;
      const sc = light.skyColor;
      ar += sc.r; ag += sc.g; ab += sc.b; aa += sc.a;
    }

    this.gatherAr = ar;
    this.gatherAg = ag;
    this.gatherAb = ab;
    this.gatherAa = aa;
    this.gatherAmbientCount = 0;
    scene.forEachComponent(AmbientLight, this.visitAmbientLight, false);
    ar = this.gatherAr;
    ag = this.gatherAg;
    ab = this.gatherAb;
    aa = this.gatherAa;

    const hasEnvmap = this.updateSkyEnvmap(scene, view, textures, bakedSky ?? null);
    if (this.gatherAmbientCount === 0 && aa <= 0 && !hasEnvmap) {
      ar = this.fallbackAmbient.r; ag = this.fallbackAmbient.g; ab = this.fallbackAmbient.b; aa = 1;
    }

    const ac = LightingLayout.ambientLightColor;
    d[ac] = ar;
    d[ac + 1] = ag;
    d[ac + 2] = ab;
    d[ac + 3] = Math.min(Math.max(aa, 0), 1);

    this.cascadeCount = 0;
    let sunForward: Vector3 | null = null;
    if (sun) {
      sunForward = sun.worldRotation.forward;
      lightRenderColor(d, LightingLayout.sunColor, sun.lightColor, sun.intensity, sun.temperature);
      d[LightingLayout.sunColor + 3] = sun.fogStrength;
      const sd = LightingLayout.sunDirection;
      d[sd] = sunForward.x;
      d[sd + 1] = sunForward.y;
      d[sd + 2] = sunForward.z;
      d[sd + 3] = 1;

      if (sun.shadows && this.shadowSettings.enabled)
        this.fitCascades(sun, sunForward, view);
    }

    // Contact shadows march toward the light: the engine's light.WorldDirection is the reverse of its forward.
    const options = this.screenSpaceOptions;
    this.contactShadowLight = null;
    if (sun && sunForward && sun.contactShadows && options.contactShadows) {
      const cs = this.scratchContactLight;
      cs.direction.x = -sunForward.x;
      cs.direction.y = -sunForward.y;
      cs.direction.z = -sunForward.z;
      cs.hardness = sun.shadowHardness;
      this.contactShadowLight = cs;
    }

    d[LightingLayout.screenSpace] = options.reflections ? 1 : 0;
    d[LightingLayout.screenSpace + 1] = this.contactShadowLight ? 1 : 0;
    d[LightingLayout.screenSpace + 2] = options.msaaSamples;

    const settings = this.shadowSettings;
    const defaultCascadeMask = this.cascadeCount > 0 ? (1 << this.cascadeCount) - 1 : 0;
    this._cascadeHasCastersMask = defaultCascadeMask;
    d[LightingLayout.shadowParams] = this.cascadeCount;
    d[LightingLayout.shadowParams + 1] = 1 / settings.cascadeResolution;
    d[LightingLayout.shadowParams + 2] = settings.filterQuality;
    d[LightingLayout.shadowParams + 3] = defaultCascadeMask;

    // Advance Borealis ShadowCache and SettledCasters once per frame.
    const frame = view.frame ?? ++this.internalFrame;
    const nowSeconds = view.nowSeconds ?? frame / 60;
    this.currentFrame = frame;
    this.currentTimeSeconds = nowSeconds;
    const maxVramBytes = settings.localMaxVramBytes ?? LOCAL_SHADOW_DEFAULT_VRAM_BUDGET_BYTES;
    if (this.shadowCachingEnabled) {
      this.settledCasters.tick(nowSeconds);
      this.shadowCache.beginFrame(
        frame,
        nowSeconds,
        settings.localMaxUpdatesPerFrame ?? SHADOW_CACHE_DEFAULT_MAX_UPDATES,
        settings.localMaxResolution,
        maxVramBytes,
      );
    }

    // Dynamic lights: point/spot lights by screen size and distance (Borealis SortByImportance).
    const order = this.lightOrder;
    this.lightOrderCount = 0;
    this.gatherCam = cam;
    const tanHalfY = Math.tan((view.verticalFov * Math.PI) / 360);
    this.gatherTanHalfFov = tanHalfY;

    // Populate reusable cluster culling view so cullClusters(encoder) needs no extra allocations.
    const rot = view.rotation;
    const cv = this.scratchClusterView;
    const rt = rot.right;
    const up = rot.up;
    const fwd = rot.forward;
    cv.right.x = rt.x; cv.right.y = rt.y; cv.right.z = rt.z;
    cv.up.x = up.x; cv.up.y = up.y; cv.up.z = up.z;
    cv.forward.x = fwd.x; cv.forward.y = fwd.y; cv.forward.z = fwd.z;
    cv.tanHalfX = tanHalfY * view.aspect;
    cv.tanHalfY = tanHalfY;
    cv.zNear = view.zNear;
    cv.zFar = view.zFar ?? 100000;
    cv.viewportWidth = Math.max(view.viewportWidth ?? 1, 1);
    cv.viewportHeight = Math.max(view.viewportHeight ?? 1, 1);

    scene.forEachComponent(PointLight, this.visitDynamicLight, false);
    scene.forEachComponent(SpotLight, this.visitDynamicLight, false);
    this.gatherCam = null;
    this.gatherTags = null;

    const orderCount = this.lightOrderCount;
    order.length = orderCount;
    sortLightsByImportance(order, orderCount);

    // Shadow maps for the most important lights that want them, capped under localMaxVramBytes.
    let spots = 0, cubes = 0, resolution = 0;
    this.localShadowViewCount = 0;
    const viewportSize = Math.max(view.viewportWidth ?? 0, view.viewportHeight ?? 0, 1);
    const maxClusterLights = this.clusterBinner.maxLights;
    for (let i = 0; i < orderCount && i < maxClusterLights; i++) {
      const { light, size } = order[i];
      const area = size * size;
      if (!light.shadows || !settings.localEnabled || light.radius <= 0 || area < SHADOW_SIZE_CULL_THRESHOLD / 100)
        continue;

      if (light instanceof SpotLight ? spots >= MAX_SPOT_SHADOWS : cubes >= MAX_CUBE_SHADOWS)
        continue;

      resolution = Math.max(resolution, getDesiredResolution(area, viewportSize, settings.localMaxResolution));
      if (light instanceof SpotLight)
        spots++;
      else
        cubes++;
    }

    const local = this.ensureLocalShadowMaps(spots, cubes, resolution);
    spots = 0;
    cubes = 0;
    const rel = this.scratchRel;
    const clusterLights = this.clusterLightData;
    let totalCount = 0;
    let uniformCount = 0;

    for (let i = 0; i < orderCount; i++) {
      const { light, size } = order[i];
      if (totalCount >= maxClusterLights || light.radius <= 0)
        break;

      const co = totalCount * BINNED_LIGHT_FLOATS;
      const p = light.worldPosition;
      rel.x = p.x - cam.x;
      rel.y = p.y - cam.y;
      rel.z = p.z - cam.z;
      if (light instanceof SpotLight)
        packBinnedLight(clusterLights, co, rel, light.worldRotation.forward, light.radius, light.attenuation, light.coneInner, light.coneOuter);
      else
        packBinnedLight(clusterLights, co, rel, null, light.radius, light.attenuation, 0, 0, light.linearAttenuation);

      lightRenderColor(clusterLights, co + 8, light.lightColor, light.intensity, light.temperature);
      const shadowIdx = this.addLocalShadow(light, rel, size, local.resolution, spots, cubes);
      clusterLights[co + 20] = shadowIdx;
      if (shadowIdx >= 0) {
        if (light instanceof SpotLight)
          spots++;
        else
          cubes++;
      }

      // Mirror the top MAX_DYNAMIC_LIGHTS (64) into ViewLighting.Lights for particle shaders and flat fallback.
      if (uniformCount < MAX_DYNAMIC_LIGHTS) {
        const uo = LightingLayout.lights + uniformCount * BINNED_LIGHT_FLOATS;
        for (let k = 0; k < BINNED_LIGHT_FLOATS; k++)
          d[uo + k] = clusterLights[co + k];
        uniformCount++;
      }

      totalCount++;
    }

    // Clear unused layer owners so a light that leaves the active set cannot later match a stale slot.
    for (let s = spots; s < MAX_SPOT_SHADOWS; s++)
      this.spotLayerOwners[s] = null;
    for (let c = cubes; c < MAX_CUBE_SHADOWS; c++)
      this.cubeLayerOwners[c] = null;

    if (this.clusterBinner.uploadLights(clusterLights, totalCount))
      this.group = null;

    d[LightingLayout.counts] = uniformCount;
    d[LightingLayout.counts + 1] = hasEnvmap ? 1 : 0;
    d[LightingLayout.counts + 2] = totalCount;
    d[LightingLayout.counts + 3] = this.clusterBinner.lightCapacity;

    // Trim ViewLighting uniform upload to the active header + populated shadow/light tail (592 B when 0 dynamic lights).
    const activeFloats = uniformCount > 0
      ? LightingLayout.lights + uniformCount * BINNED_LIGHT_FLOATS
      : cubes > 0
        ? LightingLayout.cubeShadows + cubes * PROJECTED_SHADOW_CUBE_FLOATS
        : spots > 0
          ? LightingLayout.spotShadows + spots * PROJECTED_SHADOW_FLOATS
          : LightingLayout.spotShadows;
    this.uploadFloatCount = activeFloats;
    this.prevUploadFloatCount = activeFloats;
    this.uniformDirty = true;
    if (!deferUpload)
      this.flushUniform();
  }

  /** Track per-light transform changes so moved lights automatically invalidate their cached shadow map. */
  private lightTransformVersion(light: PointLight | SpotLight): number {
    const p = light.worldPosition;
    const r = light.worldRotation;
    let tracked = this.trackedLightTransforms.get(light);
    if (!tracked) {
      tracked = { px: p.x, py: p.y, pz: p.z, rx: r.x, ry: r.y, rz: r.z, rw: r.w, version: 1 };
      this.trackedLightTransforms.set(light, tracked);
      return 1;
    }

    const eps = 1e-4;
    if (
      Math.abs(p.x - tracked.px) > eps
      || Math.abs(p.y - tracked.py) > eps
      || Math.abs(p.z - tracked.pz) > eps
      || Math.abs(r.x - tracked.rx) > eps
      || Math.abs(r.y - tracked.ry) > eps
      || Math.abs(r.z - tracked.rz) > eps
      || Math.abs(r.w - tracked.rw) > eps
    ) {
      tracked.px = p.x; tracked.py = p.y; tracked.pz = p.z;
      tracked.rx = r.x; tracked.ry = r.y; tracked.rz = r.z; tracked.rw = r.w;
      tracked.version++;
    }
    return tracked.version;
  }

  /**
   * Queue the shadow views of `light` and write its shadow constants (engine `FindOrCreateProjectedShadowMap` /
   * `FindOrCreateProjectedCubeShadowMap`), returning its index into SpotShadows or CubeShadows, or -1 for none.
   */
  private addLocalShadow(light: PointLight | SpotLight, rel: { x: number; y: number; z: number }, screenSize: number, resolution: number, spots: number, cubes: number): number {
    const settings = this.shadowSettings;
    const area = screenSize * screenSize;
    if (!light.shadows || !settings.localEnabled || light.radius <= 0 || area < SHADOW_SIZE_CULL_THRESHOLD / 100)
      return -1;

    const isSpot = light instanceof SpotLight;
    if (isSpot ? spots >= MAX_SPOT_SHADOWS : cubes >= MAX_CUBE_SHADOWS)
      return -1;

    // Consult Borealis ShadowCache for time-slicing & unchanged-map reuse.
    let cached = false;
    if (this.shadowCachingEnabled) {
      const p = light.worldPosition;
      const entry = this.shadowCache.registerOrTouch(light, {
        isCube: !isSpot,
        resolution,
        screenSize,
        transformVersion: this.lightTransformVersion(light),
        radius: light.radius,
        coneOuter: isSpot ? light.coneOuter : 0,
        frame: this.currentFrame,
        nowSeconds: this.currentTimeSeconds,
        lightX: p.x,
        lightY: p.y,
        lightZ: p.z,
        staticChanges: this.staticCasterChanges,
        settledCasters: this.settledCasters,
      });

      const sameLayerOwner = isSpot ? this.spotLayerOwners[spots] === light : this.cubeLayerOwners[cubes] === light;
      if (!sameLayerOwner)
        entry.renderedFrame = 0;

      const decision = this.shadowCache.shouldDrawLight(entry, this.currentFrame);
      if (!decision.draw) {
        if (decision.reason === "waiting")
          return -1;
        cached = sameLayerOwner && entry.everDrawn;
      }

      if (!cached)
        this.shadowCache.markDrawn(entry, isSpot ? 1 : 6, this.currentFrame);
    }

    const d = this.data;
    const hardness = 1 + Math.min(Math.max(light.shadowHardness, 0), 1) * 4;
    if (isSpot) {
      this.spotLayerOwners[spots] = light;
      const rotation = light.worldRotation;
      const tanHalfFov = Math.tan((Math.min(Math.max(light.coneOuter, 0.5), 89.5) * Math.PI) / 180);
      const shadowView = this.nextLocalShadowView(spots, false, 0, rel, light.radius, tanHalfFov, resolution, cached, light);
      spotShadowClip(shadowView.clip, rel, rotation.forward, rotation.left, rotation.up, light.coneOuter, light.radius);
      clipPlanes(shadowView.planes, shadowView.clip);

      const o = LightingLayout.spotShadows + spots * PROJECTED_SHADOW_FLOATS;
      d.set(shadowTextureMatrix(this.shadowMatrix, shadowView.clip), o);
      d[o + 16] = 1 / resolution;
      d[o + 17] = hardness;
      d[o + 18] = spots;
      return spots;
    }

    this.cubeLayerOwners[cubes] = light;
    const o = LightingLayout.cubeShadows + cubes * PROJECTED_SHADOW_CUBE_FLOATS;
    for (let face = 0; face < 6; face++) {
      const shadowView = this.nextLocalShadowView(cubes * 6 + face, true, face, rel, light.radius, 1, resolution, cached, light);
      cubeShadowClip(shadowView.clip, rel, face, light.radius);
      clipPlanes(shadowView.planes, shadowView.clip);
      d.set(shadowView.clip, o + face * 16);
    }

    d[o + 96] = rel.x;
    d[o + 97] = rel.y;
    d[o + 98] = rel.z;
    d[o + 99] = cubes;
    d[o + 100] = 1 / resolution;
    d[o + 101] = hardness;
    return cubes;
  }

  /** The next free entry of {@link localShadowViews}. */
  private nextLocalShadowView(
    layer: number,
    cube: boolean,
    face: number,
    rel: { x: number; y: number; z: number },
    radius: number,
    tanHalfFov: number,
    resolution: number,
    cached: boolean,
    cacheKey: PointLight | SpotLight,
  ): LocalShadowView {
    let shadowView = this.localShadowViews[this.localShadowViewCount];
    if (!shadowView) {
      shadowView = {
        clip: new Float32Array(16),
        planes: new Float64Array(24),
        layer: 0,
        cube: false,
        face: 0,
        lightX: 0,
        lightY: 0,
        lightZ: 0,
        radius: 0,
        tanHalfFov: 1,
        resolution: 128,
        cached: false,
        cacheKey: null,
      };
      this.localShadowViews.push(shadowView);
    }

    this.localShadowViewCount++;
    shadowView.layer = layer;
    shadowView.cube = cube;
    shadowView.face = face;
    shadowView.lightX = rel.x;
    shadowView.lightY = rel.y;
    shadowView.lightZ = rel.z;
    shadowView.radius = radius;
    shadowView.tanHalfFov = tanHalfFov;
    shadowView.resolution = resolution;
    shadowView.cached = cached;
    shadowView.cacheKey = cacheKey;
    return shadowView;
  }

  /**
   * The spot shadow array and point shadow cube array (`depth16unorm`), capped under `localMaxVramBytes`
   * (preventing the 805 MB Ultra VRAM cliff) and shrunk with hysteresis after {@link LOCAL_SHADOW_SHRINK_FRAMES}
   * consecutive frames of lower demand.
   */
  private ensureLocalShadowMaps(spots: number, cubes: number, resolution: number): NonNullable<SceneLighting["localShadows"]> {
    const current = this.localShadows;
    const maxVramBytes = this.shadowSettings.localMaxVramBytes ?? LOCAL_SHADOW_DEFAULT_VRAM_BUDGET_BYTES;
    const cappedRes = capLocalShadowResolution(resolution, spots, cubes, maxVramBytes);

    if (current) {
      const needsGrow =
        current.spots < spots
        || current.cubes < cubes
        || (spots + cubes > 0 && current.resolution < cappedRes);
      const overBudget =
        spots + cubes > 0
        && maxVramBytes > 0
        && localShadowVramBytes(current.resolution, current.spots, current.cubes) > maxVramBytes;

      if (!needsGrow && !overBudget) {
        if (isLocalShadowOversized(current.resolution, current.spots, current.cubes, cappedRes, spots, cubes)) {
          this.localShadowOversizedFrames++;
          if (this.localShadowOversizedFrames < LOCAL_SHADOW_SHRINK_FRAMES)
            return current;
          this.localShadowOversizedFrames = 0;
        } else {
          this.localShadowOversizedFrames = 0;
          return current;
        }
      } else {
        this.localShadowOversizedFrames = 0;
      }
    }

    const spotCount = nextPow2Clamped(spots, MAX_SPOT_SHADOWS);
    const cubeCount = nextPow2Clamped(cubes, MAX_CUBE_SHADOWS);
    const texels = spots + cubes > 0 ? capLocalShadowResolution(cappedRes, spotCount, cubeCount, maxVramBytes) : 1;

    current?.spot.destroy();
    current?.cube.destroy();

    const usage =
      GPUTextureUsage.RENDER_ATTACHMENT
      | GPUTextureUsage.TEXTURE_BINDING
      | GPUTextureUsage.COPY_SRC
      | GPUTextureUsage.COPY_DST;
    const spot = this.device.createTexture({ label: "spot light shadow maps", size: [texels, texels, spotCount], format: LOCAL_SHADOW_DEPTH_FORMAT, usage });
    const cube = this.device.createTexture({ label: "point light shadow cubes", size: [texels, texels, cubeCount * 6], format: LOCAL_SHADOW_DEPTH_FORMAT, usage });
    this.localShadows = {
      resolution: texels,
      spots: spotCount,
      cubes: cubeCount,
      spot,
      cube,
      spotLayers: Array.from({ length: spotCount }, (_, i) => spot.createView({ dimension: "2d", baseArrayLayer: i, arrayLayerCount: 1 })),
      cubeLayers: Array.from({ length: cubeCount * 6 }, (_, i) => cube.createView({ dimension: "2d", baseArrayLayer: i, arrayLayerCount: 1 })),
    };

    this.spotLayerOwners.fill(null);
    this.cubeLayerOwners.fill(null);
    this.shadowCache.setResidentBytes(localShadowVramBytes(texels, spotCount, cubeCount));
    this.shadowCache.clear();
    this.group = null;
    return this.localShadows;
  }

  /** Create or resize the cascade array. */
  private ensureShadowMap(): void {
    const size = this.shadowSettings.cascadeResolution;
    if (this.shadowMap && this.shadowMap.width === size)
      return;

    this.shadowMap?.destroy();
    this.shadowMap = this.device.createTexture({
      label: "directional shadow map",
      size: [size, size, MAX_CASCADE_COUNT],
      format: "depth32float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.shadowLayerViews = Array.from({ length: MAX_CASCADE_COUNT }, (_, i) => this.shadowMap!.createView({ dimension: "2d", baseArrayLayer: i, arrayLayerCount: 1 }));
    this.cascadeEmptyCleared = 0;
    this.group = null;
  }

  /** Fit the sun's cascades to the view and write their shadow constants. */
  private fitCascades(sun: DirectionalLight, travel: Vector3, view: LightingView): void {
    const settings = this.shadowSettings;
    this.ensureShadowMap();
    const size = settings.cascadeResolution;
    const count = Math.min(Math.max(1, Math.trunc(sun.shadowCascadeCount)), settings.maxCascades, MAX_CASCADE_COUNT);

    // The cascades face the way the light travels, with the roll-free basis of its direction's angles.
    const pitch = Math.atan2(-travel.z, Math.hypot(travel.x, travel.y)) * (180 / Math.PI);
    const yaw = Math.atan2(travel.y, travel.x) * (180 / Math.PI);
    const basis = Rotation.from(pitch, yaw, 0);
    const lf = basis.forward, lr = basis.right, lu = basis.up;

    const rot = view.rotation;
    const tanHalfY = Math.tan((view.verticalFov * Math.PI) / 360);
    const cascadeView = this.scratchCascadeView;
    cascadeView.position = view.position;
    cascadeView.forward = rot.forward;
    cascadeView.left = rot.left;
    cascadeView.up = rot.up;
    cascadeView.tanHalfX = tanHalfY * view.aspect;
    cascadeView.tanHalfY = tanHalfY;
    cascadeView.zNear = view.zNear;

    const relCascadeView = this.scratchRelCascadeView;
    relCascadeView.forward = rot.forward;
    relCascadeView.left = rot.left;
    relCascadeView.up = rot.up;
    relCascadeView.tanHalfX = cascadeView.tanHalfX;
    relCascadeView.tanHalfY = cascadeView.tanHalfY;
    relCascadeView.zNear = cascadeView.zNear;

    const cascadeLight = this.scratchCascadeLight;
    cascadeLight.forward = lf;
    cascadeLight.right = lr;
    cascadeLight.up = lu;

    const distanceScale = Math.max(sun.cascadeDistanceScale, 0.01);
    const n = computeCascades(
      this.fitted,
      cascadeView,
      cascadeLight,
      count,
      settings.cascadeDistance * distanceScale,
      sun.shadowCascadeSplitRatio,
      size,
      CASCADE_CASTER_EXTENSION * distanceScale,
    );
    const d = this.data;
    const cam = view.position;
    const baseHardness = 1 + Math.min(Math.max(sun.shadowHardness, 0), 1) * 4;

    for (let i = 0; i < n; i++) {
      const c = this.fitted[i];
      const out = this.cascades[i];
      const w = c.width;
      const tR = (cam.x - c.originX) * lr.x + (cam.y - c.originY) * lr.y + (cam.z - c.originZ) * lr.z;
      const tU = (cam.x - c.originX) * lu.x + (cam.y - c.originY) * lu.y + (cam.z - c.originZ) * lu.z;
      const tF = (cam.x - c.originX) * lf.x + (cam.y - c.originY) * lf.y + (cam.z - c.originZ) * lf.z;

      const axes = out.axes;
      axes[0] = lr.x; axes[1] = lr.y; axes[2] = lr.z;
      axes[3] = lu.x; axes[4] = lu.y; axes[5] = lu.z;
      axes[6] = lf.x; axes[7] = lf.y; axes[8] = lf.z;
      out.offset[0] = tR; out.offset[1] = tU; out.offset[2] = tF;
      out.halfWidth = w / 2;
      out.far = c.far;
      out.texelSize = cascadeTexelSize(c, size);

      // Clip space: x, y in [-1, 1] across the ortho width, reverse-Z depth 1 at the origin to 0 at far.
      const m = out.clip;
      const invW = 1 / w;
      const invFar = 1 / c.far;
      m[0] = 2 * lr.x * invW; m[4] = 2 * lr.y * invW; m[8] = 2 * lr.z * invW; m[12] = 2 * tR * invW;
      m[1] = 2 * lu.x * invW; m[5] = 2 * lu.y * invW; m[9] = 2 * lu.z * invW; m[13] = 2 * tU * invW;
      m[2] = -lf.x * invFar; m[6] = -lf.y * invFar; m[10] = -lf.z * invFar; m[14] = 1 - tF * invFar;
      m[3] = 0; m[7] = 0; m[11] = 0; m[15] = 1;

      // Shadow texture space (the engine's scale-bias): u right, v down, depth unchanged.
      const rows = LightingLayout.shadowRows + i * 12;
      d[rows] = lr.x * invW; d[rows + 1] = lr.y * invW; d[rows + 2] = lr.z * invW; d[rows + 3] = 0.5 + tR * invW;
      d[rows + 4] = -lu.x * invW; d[rows + 5] = -lu.y * invW; d[rows + 6] = -lu.z * invW; d[rows + 7] = 0.5 - tU * invW;
      d[rows + 8] = -lf.x * invFar; d[rows + 9] = -lf.y * invFar; d[rows + 10] = -lf.z * invFar; d[rows + 11] = 1 - tF * invFar;

      const selection = cascadeSelectionRadius(c, i, n, size);
      const sp = LightingLayout.cascadeSpheres + i * 4;
      const s0x = c.sphereX - cam.x;
      const s0y = c.sphereY - cam.y;
      const s0z = c.sphereZ - cam.z;
      d[sp] = s0x;
      d[sp + 1] = s0y;
      d[sp + 2] = s0z;
      d[sp + 3] = selection * selection;
      d[LightingLayout.cascadeHardness + i] = i === 0 ? baseHardness : calculateCascadeHardness(sun.shadowHardness, w / this.fitted[0].width, settings.filterQuality);
      d[LightingLayout.shadowBias + i] = sun.shadowBias * cascadeBiasScale(c, this.fitted[0]);

      // Swept light-space ShadowReceivers volume in camera-relative space (12-texel margin).
      const prev = i > 0 ? this.fitted[i - 1] : c;
      const prevSelection = i > 0 ? cascadeSelectionRadius(prev, i - 1, n, size) : selection;
      this.scratchSphere0.x = s0x;
      this.scratchSphere0.y = s0y;
      this.scratchSphere0.z = s0z;
      this.scratchSphere1.x = prev.sphereX - cam.x;
      this.scratchSphere1.y = prev.sphereY - cam.y;
      this.scratchSphere1.z = prev.sphereZ - cam.z;
      ShadowReceivers.fromCamera(
        relCascadeView,
        lf,
        this.scratchSphere0,
        selection,
        this.scratchSphere1,
        prevSelection,
        RECEIVER_MARGIN_TEXELS * out.texelSize,
        false,
        out.receivers,
      );
    }

    this.cascadeCount = n;
  }

  /**
   * Point the envmap at the scene's SkyBox2D (engine makes the sky a lowest-priority, unbounded envmap probe).
   * EnvmapProbe components are not supported yet; the seam is here: engine blends every probe whose box contains
   * the pixel (`CalculateIndirectLighting`'s envmap loop, feathered by distance into the box). Supporting them
   * means turning `ViewLighting.EnvMap` into an array, binding a cube array, rendering each probe's six faces
   * through this renderer and filtering them with {@link EnvmapFilter} (`GGXFilterType.Fast` for realtime probes).
   */
  private updateSkyEnvmap(scene: Scene, view: LightingView, textures: TextureCache, bakedSky: BakedSkyCube | null): boolean {
    this.gatherEnvmapSky = null;
    scene.forEachComponent(SkyBox2D, this.visitEnvmapSky, false);
    const sky = this.gatherEnvmapSky as SkyBox2D | null;
    this.gatherEnvmapSky = null;
    if (!sky)
      return false;

    const path = sky.skyMaterial ? skyTexturePath(sky.skyMaterial) : null;
    if (path) {
      const { view: source, ready } = textures.get(path, "srgb", "black");
      const sourceTexture = textures.peekTexture(path, "srgb");
      if (!ready || !sourceTexture)
        return this.envmap !== null && this.envmapSource !== null;

      if (source !== this.envmapSource) {
        this.envmapSource = source;
        this.envmapCubeView = null;
        this.envmapCubeVersion = -1;
        this.envmap ??= this.envmapFilter.createCube(SKY_ENVMAP_SIZE, "sky envmap");
        const scratch = this.envmapFilter.createCube(SKY_ENVMAP_SIZE, "sky envmap scratch");
        const build = this.device.createCommandEncoder({ label: "sky envmap" });
        this.envmapFilter.fromEquirect(build, source, sourceTexture.width, this.envmap);
        this.envmapFilter.filter(build, this.envmap, scratch, GGXFilterType.Quality);
        this.device.queue.submit([build.finish()]);
        scratch.destroy();
        this.group = null;
      }
    } else if (bakedSky && bakedSky.sky === sky) {
      if (bakedSky.view !== this.envmapCubeView || bakedSky.version !== this.envmapCubeVersion) {
        this.envmapSource = null;
        this.envmapCubeView = bakedSky.view;
        this.envmapCubeVersion = bakedSky.version;
        this.envmap ??= this.envmapFilter.createCube(SKY_ENVMAP_SIZE, "sky envmap");
        const scratch = this.envmapFilter.createCube(SKY_ENVMAP_SIZE, "sky envmap scratch");
        const build = this.device.createCommandEncoder({ label: "sky envmap" });
        this.envmapFilter.fromCube(build, bakedSky.view, this.envmap);
        this.envmapFilter.filter(build, this.envmap, scratch, GGXFilterType.Quality);
        this.device.queue.submit([build.finish()]);
        scratch.destroy();
        this.group = null;
      }
    } else {
      return false;
    }

    // Unbounded box centred on the sky, rotated with it. Local axis r is the sky's world-space axis r, and
    // positions are camera relative, so the translation folds in the camera's offset from the sky.
    const d = this.data;
    const t = sky.worldTransform;
    const ox = view.position.x - t.position.x, oy = view.position.y - t.position.y, oz = view.position.z - t.position.z;
    const fwd = t.rotation.forward;
    const left = t.rotation.left;
    const up = t.rotation.up;
    const wl = LightingLayout.envMapWorldToLocal;
    d[wl] = fwd.x; d[wl + 1] = fwd.y; d[wl + 2] = fwd.z; d[wl + 3] = fwd.x * ox + fwd.y * oy + fwd.z * oz;
    d[wl + 4] = left.x; d[wl + 5] = left.y; d[wl + 6] = left.z; d[wl + 7] = left.x * ox + left.y * oy + left.z * oz;
    d[wl + 8] = up.x; d[wl + 9] = up.y; d[wl + 10] = up.z; d[wl + 11] = up.x * ox + up.y * oy + up.z * oz;

    const mins = LightingLayout.envMapBoxMins;
    d[mins] = -SKY_ENVMAP_EXTENT; d[mins + 1] = -SKY_ENVMAP_EXTENT; d[mins + 2] = -SKY_ENVMAP_EXTENT; d[mins + 3] = 0;
    const maxs = LightingLayout.envMapBoxMaxs;
    d[maxs] = SKY_ENVMAP_EXTENT; d[maxs + 1] = SKY_ENVMAP_EXTENT; d[maxs + 2] = SKY_ENVMAP_EXTENT; d[maxs + 3] = 0;
    const col = LightingLayout.envMapColor;
    d[col] = sky.tint.r; d[col + 1] = sky.tint.g; d[col + 2] = sky.tint.b; d[col + 3] = 0.01;
    d[LightingLayout.envMapParams] = ENVMAP_MIP_COUNT;
    return true;
  }

  /** Release directional and local shadow map textures when a pooled renderer goes idle (lazily recreated on use). */
  releaseShadowTargets(): void {
    this.shadowMap?.destroy();
    this.shadowMap = null;
    this.shadowLayerViews = [];
    this.localShadows?.spot.destroy();
    this.localShadows?.cube.destroy();
    this.localShadows = null;
    this.shadowCache.clear();
    this.shadowCache.setResidentBytes(0);
    this.group = null;
  }

  /** Destroy GPU buffers and textures owned by this lighting instance. */
  dispose(): void {
    this.uniform.destroy();
    this.clusterBinner.dispose();
    this.shadowMap?.destroy();
    this.shadowMap = null;
    this.localShadows?.spot.destroy();
    this.localShadows?.cube.destroy();
    this.localShadows = null;
    this.envmap?.destroy();
    this.envmap = null;
    this.fallbackCube.destroy();
    this.fallbackReflections.destroy();
    this.fallbackMask.destroy();
    this.fallbackDepthChain.destroy();
    this.fallbackFog.destroy();
    this.brdfLut.destroy();
    this.shadowCache.clear();
    this.group = null;
  }
}
