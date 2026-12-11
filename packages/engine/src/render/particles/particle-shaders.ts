import { COMMON_WGSL, FRAME_WGSL } from "../shaders/common.ts";
import { LIGHTING_BINDINGS_WGSL, LIGHTING_WGSL } from "../shaders/lighting.ts";

/** Floats per sprite instance in the sprite storage buffer, mirrored by `Sprite` in {@link SPRITE_WGSL}. */
export const SPRITE_FLOATS = 40;

/** Floats per line vertex, mirrored by `LineIn` in {@link LINE_WGSL}. */
export const LINE_VERTEX_FLOATS = 16;

/** Floats in the particle view uniform, mirrored by `ParticleView`. */
export const PARTICLE_VIEW_FLOATS = 16;

/**
 * The particle lighting froxel grid (engine `ParticleLightingSystem`): 4x4x2 froxels per light cluster of a 24x16x48
 * cluster grid, depth sliced exponentially between the near and far planes like the engine's clusters.
 */
export const FROXELS = { x: 96, y: 64, z: 96, clustersZ: 48, tilesX: 12 } as const;

/** The froxel atlas: the grid's depth slices laid out as {@link FROXELS}.tilesX by 8 tiles of 96x64 texels. */
export const FROXEL_ATLAS = { width: FROXELS.x * FROXELS.tilesX, height: FROXELS.y * (FROXELS.z / FROXELS.tilesX) } as const;

/** Shared declarations: the frame, the particle view, scene depth, lighting, and the engine sprite helpers. */
const PRELUDE_WGSL = /* wgsl */ `
${FRAME_WGSL}

@group(0) @binding(0) var<uniform> frame: Frame;

// The camera basis (engine g_vCameraDirWs and g_vCameraUpDirWs, plus right), and the froxel grid's depth slicing
// (engine ClusterZParams: log scale, log bias, near, far).
struct ParticleView {
  forward: vec4f,
  up: vec4f,
  right: vec4f,
  froxel: vec4f,
};

@group(1) @binding(0) var<uniform> particleView: ParticleView;
@group(1) @binding(2) var sceneDepth: texture_depth_2d;

${LIGHTING_BINDINGS_WGSL}

@group(3) @binding(0) var colorTexture: texture_2d<f32>;
@group(3) @binding(1) var colorSampler: sampler;
// Lit sprites' light per froxel (see FROXEL_WGSL), and a bilinear clamp sampler for it.
@group(3) @binding(2) var froxelLight: texture_2d<f32>;
@group(3) @binding(3) var froxelSampler: sampler;

${COMMON_WGSL}

${LIGHTING_WGSL}

// Depth::GetWorldPosition, camera relative. False for the far plane (nothing drawn there).
fn SceneRelativePosition(pixel: vec2f, outPosition: ptr<function, vec3f>) -> bool {
  let size = vec2i(textureDimensions(sceneDepth));
  let p = clamp(vec2i(pixel), vec2i(0), size - 1);
  let depth = textureLoad(sceneDepth, p, 0);
  if (depth <= 0.0) {
    return false;
  }

  let uv = (vec2f(p) + 0.5) / vec2f(size);
  let clip = frame.invViewProj * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
  *outPosition = clip.xyz / clip.w;
  return true;
}

// Opacity scale for soft intersections with the scene (sprite_ps DepthFeather).
fn DepthFeatherFactor(pixel: vec2f, relativePosition: vec3f, feather: f32) -> f32 {
  if (feather <= 0.0) {
    return 1.0;
  }

  var scene = vec3f(0.0);
  if (!SceneRelativePosition(pixel, &scene)) {
    return 1.0;
  }

  return clamp(distance(scene, relativePosition) / feather, 0.0, 1.0);
}

// Light reaching a sprite from every direction, as the engine's ParticleLightingSystem lights lit sprites (sun with
// shadows, dynamic lights without N.L, and the envmap or ambient seen from the camera).
fn ParticleLighting(relativePosition: vec3f, screenPosition: vec4f) -> vec3f {
  var light = vec3f(0.0);
  let toCamera = NormalizeSafe(-relativePosition);

  if (lighting.Sun.Direction.w > 0.5) {
    var shadow = 1.0;
    if (DirectionalLightCascadeCount() > 0) {
      let cascade = FindCascadeWithOffset(relativePosition);
      if (cascade >= 0) {
        shadow = DirectionalLightShadow_SampleCascadeWithOffset(cascade, relativePosition, toCamera, vec2f(0.0));
      }
    }
    light += lighting.Sun.Color.rgb * shadow;
  }

  let count = u32(lighting.Counts.x);
  for (var i = 0u; i < count; i++) {
    let l = lighting.Lights[i];
    if ((u32(l.ColorFlags.w) & LightFlags_DiffuseEnabled) == 0u) {
      continue;
    }

    let toLight = l.PositionRadius.xyz - relativePosition;
    let distSq = max(dot(toLight, toLight), 0.0001);
    let dir = toLight * inverseSqrt(distSq);
    let cone = dot(dir, -l.DirectionType.xyz) - l.SpotLightInnerOuterConeCosines.y;
    if (distSq > l.Falloff.w || cone <= 0.0) {
      continue;
    }

    let falloff = CalculateDistanceFalloff(distSq, l.Falloff.x, l.Falloff.y, l.Falloff.z, 1.0);
    light += l.ColorFlags.rgb * falloff * cone * l.SpotLightInnerOuterConeCosines.z;
  }

  let ambientLight = lighting.AmbientLightColor;
  let ambient = mix(vec3f(1.0), ambientLight.rgb, ambientLight.a);
  var cube = vec3f(0.0);
  if (lighting.Counts.y > 0.5) {
    cube = SampleEnvironmentMapLevel(EnvMapWorldToLocalDirection(toCamera), 1.0);
  }
  light += mix(cube, ambient, ambientLight.w);
  return light;
}

const FROXELS = vec3f(${FROXELS.x}.0, ${FROXELS.y}.0, ${FROXELS.z}.0);
const FROXEL_TILES_X = ${FROXELS.tilesX}u;
const FROXEL_ATLAS = vec2f(${FROXEL_ATLAS.width}.0, ${FROXEL_ATLAS.height}.0);

// Atlas uv of viewport uv in depth slice z, kept half a texel inside the slice's tile.
fn FroxelAtlasUv(uv: vec2f, z: u32) -> vec2f {
  let tile = vec2f(f32(z % FROXEL_TILES_X), f32(z / FROXEL_TILES_X));
  let texel = clamp(uv * FROXELS.xy, vec2f(0.5), FROXELS.xy - 0.5);
  return (tile * FROXELS.xy + texel) / FROXEL_ATLAS;
}

// sprite_ps's lit path: the froxel light at a camera-relative position, trilinear across depth slices.
fn ParticleFroxelLighting(relativePosition: vec3f, pixel: vec2f) -> vec3f {
  let z = particleView.froxel;
  let depth = clamp(dot(relativePosition, particleView.forward.xyz), z.z, z.w);
  let slice = (z.x * log(depth) + z.y) / ${FROXELS.clustersZ}.0;
  let uv = pixel * frame.viewport.zw;
  let w = clamp(slice * FROXELS.z - 0.5, 0.0, FROXELS.z - 1.0);
  let z0 = floor(w);
  let z1 = min(z0 + 1.0, FROXELS.z - 1.0);
  let a = textureSampleLevel(froxelLight, froxelSampler, FroxelAtlasUv(uv, u32(z0)), 0.0).rgb;
  let b = textureSampleLevel(froxelLight, froxelSampler, FroxelAtlasUv(uv, u32(z1)), 0.0).rgb;
  return mix(a, b, w - z0);
}

// sprite_ps's Fog::Apply / Fog::Transmittance with a fog strength: distance, height and (in the translucent frame)
// volumetric fog at the sprite's own depth. Additive sprites fade by the transmittance, blended ones are fogged.
fn ApplyParticleFog(color: vec4f, relativePosition: vec3f, screenPosition: vec2f, strength: f32, additive: bool) -> vec4f {
  if (strength <= 0.0) {
    return color;
  }

  let world = relativePosition + CameraPositionWs();
  if (additive) {
    return vec4f(color.rgb, color.a * mix(1.0, Fog_Transmittance(world, screenPosition), strength));
  }
  return vec4f(mix(color.rgb, Fog_Apply(world, screenPosition, color.rgb), strength), color.a);
}

// Rotate v about a unit axis by degrees (engine MatrixBuildRotationAboutAxis).
fn RotateAboutAxis(v: vec3f, axis: vec3f, degrees: f32) -> vec3f {
  let r = radians(degrees);
  let c = cos(r);
  let s = sin(r);
  return v * c + cross(axis, v) * s + axis * dot(axis, v) * (1.0 - c);
}

// Source AngleVectors: forward, left and up of pitch/yaw/roll in degrees.
fn AngleBasis(angles: vec3f) -> mat3x3f {
  let p = radians(angles.x);
  let y = radians(angles.y);
  let r = radians(angles.z);
  let sp = sin(p); let cp = cos(p);
  let sy = sin(y); let cy = cos(y);
  let sr = sin(r); let cr = cos(r);
  let forward = vec3f(cp * cy, cp * sy, -sp);
  let right = vec3f(-sr * sp * cy + cr * sy, -sr * sp * sy - cr * cy, -sr * cp);
  let up = vec3f(cr * sp * cy + sr * sy, cr * sp * sy - sr * cy, cr * cp);
  return mat3x3f(forward, -right, up);
}

fn SrgbGammaToLinear(c: vec3f) -> vec3f {
  let s = max(c, vec3f(0.0));
  return select(pow((s + 0.055) / 1.055, vec3f(2.4)), s / 12.92, s <= vec3f(0.04045));
}
`;

/**
 * Particle and SpriteRenderer sprites, ported from the engine `sprite/sprite_ps.shader` and `sprite/sprite_cs.shader`
 * (MIT): billboard matrices, velocity facing, sheet frame blending, overlay, alpha cutoff, depth feathering,
 * camera fade, particle lighting and fog. One instance per sprite (motion blur copies are expanded on the CPU);
 * pipelines with `SORTED_LOOKUP` read their instances through the GPU sort's order.
 */
export const SPRITE_WGSL = /* wgsl */ `
${PRELUDE_WGSL}

struct Sprite {
  // xyz camera-relative position, w billboard mode (0 always, 1 y-only, 2/3 rotated).
  position: vec4f,
  // pitch, yaw, roll (degrees), w velocity-facing offset in degrees or -1.
  rotation: vec4f,
  // xy half extents, zw pivot.
  scalePivot: vec4f,
  tint: vec4f,
  overlay: vec4f,
  // xyz velocity, w flags (1 flip u, 2 flip v).
  velocity: vec4f,
  rectA: vec4f,
  rectB: vec4f,
  // x sheet blend, y depth feather, z fog strength, w alpha cutoff.
  params: vec4f,
  // x camera fade near, y camera fade far, z lit, w additive.
  fade: vec4f,
};

@group(1) @binding(1) var<storage, read> sprites: array<Sprite>;

// Back-to-front order of sorted groups the GPU wrote (see particle-gpu.ts): the draw's instances read through it.
@group(1) @binding(3) var<storage, read> spriteOrder: array<u32>;
override SORTED_LOOKUP: bool = false;

struct VsOut {
  @builtin(position) position: vec4f,
  @location(0) uvA: vec2f,
  @location(1) uvB: vec2f,
  @location(2) @interpolate(flat) instance: u32,
  @location(3) relativePosition: vec3f,
};

@vertex fn vs(@builtin(vertex_index) vertexIndex: u32, @builtin(instance_index) instance: u32) -> VsOut {
  var corners = array<vec2f, 6>(vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0), vec2f(-1.0, -1.0), vec2f(1.0, 1.0), vec2f(-1.0, 1.0));
  let corner = corners[vertexIndex];
  var index = instance;
  if (SORTED_LOOKUP) {
    index = spriteOrder[instance];
  }
  let s = sprites[index];

  var rotation = s.rotation.xyz;
  if (s.rotation.w > -1.0) {
    let screen = vec2f(dot(s.velocity.xyz, particleView.right.xyz), dot(s.velocity.xyz, particleView.up.xyz));
    if (dot(screen, screen) > 0.0) {
      let dir = normalize(screen);
      rotation.z += degrees(atan2(dir.x, dir.y)) + s.rotation.w;
    }
  }

  var scale = s.scalePivot.xy;
  let pivot = s.scalePivot.zw;
  let mode = u32(s.position.w + 0.5);
  var axisX: vec3f;
  var axisY: vec3f;
  var offset: vec3f;

  if (mode <= 1u) {
    var forward = particleView.forward.xyz;
    var right: vec3f;
    var up: vec3f;
    if (mode == 1u) {
      forward = vec3f(forward.xy, 0.0);
      let len = length(forward);
      forward = select(vec3f(1.0, 0.0, 0.0), forward / len, len >= 0.001);
      right = normalize(cross(vec3f(0.0, 0.0, 1.0), -forward));
      up = vec3f(0.0, 0.0, 1.0);
      scale.y = -scale.y;
    } else {
      let cameraUp = -particleView.up.xyz;
      right = normalize(cross(cameraUp, forward));
      up = normalize(cross(forward, right));
    }

    if (rotation.z != 0.0) {
      right = RotateAboutAxis(right, forward, rotation.z);
      up = RotateAboutAxis(up, forward, rotation.z);
    }

    axisX = right;
    axisY = up;
    offset = (pivot.x - 0.5) * -right * scale.x * 2.0 + (pivot.y - 0.5) * -up * scale.y * 2.0;
  } else {
    let basis = AngleBasis(rotation);
    axisX = basis[1];
    axisY = -basis[2];
    offset = (pivot.x - 0.5) * basis[1] * scale.x * 2.0 + (pivot.y - 0.5) * basis[2] * scale.y * 2.0;
  }

  let relative = s.position.xyz + offset + axisX * (corner.x * scale.x) + axisY * (corner.y * scale.y);

  var uv = corner * 0.5 + 0.5;
  let flags = u32(s.velocity.w + 0.5);
  if ((flags & 1u) != 0u) { uv.x = 1.0 - uv.x; }
  if ((flags & 2u) != 0u) { uv.y = 1.0 - uv.y; }

  var out: VsOut;
  out.position = frame.viewProj * vec4f(relative, 1.0);
  out.uvA = mix(s.rectA.xy, s.rectA.zw, uv);
  out.uvB = mix(s.rectB.xy, s.rectB.zw, uv);
  out.instance = index;
  out.relativePosition = relative;
  return out;
}

@fragment fn fs(in: VsOut) -> @location(0) vec4f {
  let s = sprites[in.instance];
  let a = textureSample(colorTexture, colorSampler, in.uvA);
  let b = textureSample(colorTexture, colorSampler, in.uvB);
  var color = mix(a, b, s.params.x);

  if (s.overlay.a > 0.0) {
    color = vec4f(mix(color.rgb, s.overlay.rgb, s.overlay.a), color.a);
  }

  // Cutoff on the untinted alpha so tint opacity doesn't move the threshold.
  if (color.a < s.params.w) {
    discard;
  }

  color *= s.tint;
  color.a *= DepthFeatherFactor(in.position.xy, in.relativePosition, s.params.y);

  if (s.fade.y > s.fade.x) {
    color.a *= clamp((length(in.relativePosition) - s.fade.x) / (s.fade.y - s.fade.x), 0.0, 1.0);
  }

  if (s.fade.z > 0.5) {
    color = vec4f(color.rgb * ParticleFroxelLighting(in.relativePosition, in.position.xy), color.a);
  }

  return ApplyParticleFog(color, in.relativePosition, in.position.xy, s.params.z, s.fade.w > 0.5);
}
`;

/**
 * Lights the froxel grid for lit sprites, ported from the engine `particle_lighting_cs.shader`'s light pass: each froxel
 * gets the sun (with its shadow), the dynamic lights without N.L and the indirect light seen from the camera, as
 * `ParticleLighting` lights a pixel. One fullscreen draw over the froxel atlas; sprites then read their light from it
 * instead of lighting every pixel. Froxels are lit at their centres, every frame, so the engine's jittered positions and
 * temporal denoise (which converge on the froxel's average) are not needed.
 */
export const FROXEL_WGSL = /* wgsl */ `
${PRELUDE_WGSL}

@vertex fn vs(@builtin(vertex_index) vertexIndex: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((vertexIndex << 1u) & 2u), f32(vertexIndex & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

// The sun's shadow at a froxel with one bilinear PCF tap (engine lights particles with FORCE_BILINEAR_PCF_SHADOWS_ONLY).
fn FroxelSunVisibility(relativePosition: vec3f) -> f32 {
  if (DirectionalLightCascadeCount() <= 0) {
    return 1.0;
  }

  let cascade = FindCascadeWithOffset(relativePosition);
  if (cascade < 0) {
    return 1.0;
  }

  var i: ShadowPCFInput;
  i.Cascade = cascade;
  i.ShadowPos = CascadeShadowPosition(cascade, relativePosition);
  i.Bias = lighting.Sun.ShadowBias[cascade];
  return SampleShadowCmp(i, i.ShadowPos.xy, saturate(i.ShadowPos.z + i.Bias));
}

// particle_lighting_cs's LightPass: the sun, the dynamic lights without N.L and the indirect light seen from the
// camera, as ParticleLighting lights a pixel but with the cheaper shadow tap.
fn FroxelLighting(relativePosition: vec3f) -> vec3f {
  var light = vec3f(0.0);
  let toCamera = NormalizeSafe(-relativePosition);

  if (lighting.Sun.Direction.w > 0.5) {
    light += lighting.Sun.Color.rgb * FroxelSunVisibility(relativePosition);
  }

  let count = u32(lighting.Counts.x);
  for (var i = 0u; i < count; i++) {
    let l = lighting.Lights[i];
    if ((u32(l.ColorFlags.w) & LightFlags_DiffuseEnabled) == 0u) {
      continue;
    }

    let toLight = l.PositionRadius.xyz - relativePosition;
    let distSq = max(dot(toLight, toLight), 0.0001);
    let dir = toLight * inverseSqrt(distSq);
    let cone = dot(dir, -l.DirectionType.xyz) - l.SpotLightInnerOuterConeCosines.y;
    if (distSq > l.Falloff.w || cone <= 0.0) {
      continue;
    }

    let falloff = CalculateDistanceFalloff(distSq, l.Falloff.x, l.Falloff.y, l.Falloff.z, 1.0);
    light += l.ColorFlags.rgb * falloff * cone * l.SpotLightInnerOuterConeCosines.z;
  }

  let ambientLight = lighting.AmbientLightColor;
  let ambient = mix(vec3f(1.0), ambientLight.rgb, ambientLight.a);
  var cube = vec3f(0.0);
  if (lighting.Counts.y > 0.5) {
    cube = SampleEnvironmentMapLevel(EnvMapWorldToLocalDirection(toCamera), 1.0);
  }
  light += mix(cube, ambient, ambientLight.w);
  return light;
}

@fragment fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let texel = vec2u(position.xy);
  let size = vec2u(FROXELS.xy);
  let slice = (texel.y / size.y) * FROXEL_TILES_X + texel.x / size.x;
  let uvw = (vec3f(vec2f(texel % size), f32(slice)) + 0.5) / FROXELS;

  // Cluster::SliceToDepth, then the camera ray through the froxel's viewport uv to that view depth.
  let z = particleView.froxel;
  let depth = exp((uvw.z * ${FROXELS.clustersZ}.0 - z.y) / z.x);
  let clip = frame.invViewProj * vec4f(uvw.x * 2.0 - 1.0, 1.0 - uvw.y * 2.0, 0.5, 1.0);
  let onRay = clip.xyz / clip.w;
  let relative = onRay * (depth / dot(onRay, particleView.forward.xyz));
  return vec4f(clamp(FroxelLighting(relative), vec3f(0.0), vec3f(65000.0)), 1.0);
}
`;

/**
 * LineRenderer ribbons, ported from the engine `line.shader` (MIT): vertex color read as gamma, texture, depth
 * feathering, non-directional lighting and fog. Vertices are built on the CPU (engine builds them in `line_cs`).
 */
export const LINE_WGSL = /* wgsl */ `
${PRELUDE_WGSL}

struct LineIn {
  // xyz camera-relative position, w texture u.
  @location(0) positionU: vec4f,
  @location(1) color: vec4f,
  // x texture v, y depth feather, z fog strength, w lit.
  @location(2) params: vec4f,
  // x additive.
  @location(3) flags: vec4f,
};

struct VsOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) color: vec4f,
  @location(2) params: vec4f,
  @location(3) relativePosition: vec3f,
  @location(4) @interpolate(flat) additive: f32,
};

@vertex fn vs(v: LineIn) -> VsOut {
  var out: VsOut;
  out.position = frame.viewProj * vec4f(v.positionU.xyz, 1.0);
  out.uv = vec2f(v.positionU.w, v.params.x);
  out.color = v.color;
  out.params = v.params;
  out.relativePosition = v.positionU.xyz;
  out.additive = v.flags.x;
  return out;
}

@fragment fn fs(in: VsOut) -> @location(0) vec4f {
  var color = textureSample(colorTexture, colorSampler, in.uv) * vec4f(SrgbGammaToLinear(in.color.rgb), in.color.a);
  color.a *= DepthFeatherFactor(in.position.xy, in.relativePosition, in.params.y);
  if (color.a < 0.0001) {
    discard;
  }

  if (in.params.w > 0.5) {
    color = vec4f(color.rgb * ParticleLighting(in.relativePosition, in.position), color.a);
  }

  return ApplyParticleFog(color, in.relativePosition, in.position.xy, in.params.z, in.additive > 0.5);
}
`;
