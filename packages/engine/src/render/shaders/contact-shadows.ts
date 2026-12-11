import { SCREEN_SPACE_VIEW_WGSL } from "./screen-space.ts";
import { SSS_WAVE_SIZE } from "../contact-shadow-dispatch.ts";

/** Float/int offsets into the per-dispatch `SssConstants` uniform (engine `ContactShadows.SssConstants`). */
export const SssConstantsLayout = {
  lightCoordinate: 0,
  waveOffset: 4,
  invDepthTextureSize: 6,
  depthBounds: 8,
  surfaceThickness: 10,
  bilinearThreshold: 11,
  shadowContrast: 12,
  farDepthValue: 13,
  nearDepthValue: 14,
  ignoreEdgePixels: 15,
  usePrecisionOffset: 16,
  bilinearSamplingOffsetMode: 17,
  useEarlyOut: 18,
  /** Bytes, padded to the uniform's 16 byte alignment. */
  size: 80,
} as const;

/**
 * Build Bend Studio's wavefront screen-space shadow compute shader for a given `sampleCount` (60 at full resolution,
 * 32 at half resolution for equivalent screen-space reach). Performs early-out workgroup sky rejection right after
 * sample 0 before loading lookahead depth taps.
 */
export function contactShadowsWgsl(sampleCount: number): string {
  const readCount = Math.trunc(sampleCount / SSS_WAVE_SIZE) + 2;
  return /* wgsl */ `
${SCREEN_SPACE_VIEW_WGSL}

struct SssConstants {
  LightCoordinate: vec4f,
  WaveOffset: vec2i,
  InvDepthTextureSize: vec2f,
  DepthBounds: vec2f,
  SurfaceThickness: f32,
  BilinearThreshold: f32,
  ShadowContrast: f32,
  FarDepthValue: f32,
  NearDepthValue: f32,
  IgnoreEdgePixels: i32,
  UsePrecisionOffset: i32,
  BilinearSamplingOffsetMode: i32,
  UseEarlyOut: i32,
};

@group(0) @binding(0) var<uniform> view: ScreenSpaceView;
@group(0) @binding(1) var g_tSssDepth: texture_2d<f32>;
@group(0) @binding(2) var g_outShadow: texture_storage_2d<r32float, write>;
@group(0) @binding(3) var<uniform> g_Sss: SssConstants;

const WAVE_SIZE: i32 = ${SSS_WAVE_SIZE};
const SAMPLE_COUNT: i32 = ${sampleCount};
const HARD_SHADOW_SAMPLES: i32 = ${Math.max(2, Math.round(sampleCount / 15))};
const FADE_OUT_SAMPLES: i32 = ${Math.max(4, Math.round(sampleCount / 7.5))};
// Engine: distance in pixels between shadow samples along the ray.
const SAMPLE_STRIDE: i32 = 1;
// Number of bilinear sample reads performed per-thread.
const READ_COUNT: i32 = ${readCount};

var<workgroup> DepthData: array<f32, ${readCount * SSS_WAVE_SIZE}>;
var<workgroup> LdsEarlyOut: u32;

fn Depth_Normalize(depth: f32) -> f32 {
  let a = view.depthParams.z;
  let b = view.depthParams.w;
  if (a == b) {
    return select(0.0, 1.0, depth >= b);
  }
  return saturate((depth - a) / (b - a));
}

fn Depth_Linearize(depth: f32) -> f32 {
  return 1.0 / max(depth * view.depthParams.x + view.depthParams.y, 1e-30);
}

// Point load clamped to far-depth border (0 in reverse-Z). Reads .g (nearest surface on mip >= 1, identical to .r on mip 0).
fn SampleDepth(uv: vec2f) -> f32 {
  let size = vec2f(textureDimensions(g_tSssDepth, 0));
  let p = floor(uv * size);
  if (any(p < vec2f(0.0)) || any(p >= size)) {
    return 0.0;
  }
  return textureLoad(g_tSssDepth, vec2i(p), 0).g;
}

fn EarlyOutPixel(pixel_xy: vec2i, depth: f32) -> bool {
  return depth >= g_Sss.DepthBounds.y || depth <= g_Sss.DepthBounds.x;
}

struct WavefrontExtents {
  DeltaXY: vec2f,
  PixelXY: vec2f,
  PixelDistance: f32,
  MajorAxisX: bool,
};

// Gets the start pixel coordinates for the pixels in the wavefront, and the delta to get to the next pixel after
// WAVE_SIZE pixels along the ray.
fn ComputeWavefrontExtents(inGroupID: vec3i, inGroupThreadID: u32) -> WavefrontExtents {
  var xy = inGroupID.yz * WAVE_SIZE + g_Sss.WaveOffset;

  // Integer light position / fractional component.
  let light_xy = floor(g_Sss.LightCoordinate.xy) + 0.5;
  let light_xy_fraction = g_Sss.LightCoordinate.xy - light_xy;
  let reverse_direction = g_Sss.LightCoordinate.w > 0.0;

  let sign_xy = sign(xy);
  let horizontal = abs(xy.x + sign_xy.y) < abs(xy.y - sign_xy.x);

  let axis = vec2i(select(0, sign_xy.y, horizontal), select(-sign_xy.x, 0, horizontal));

  // Apply wave offset.
  xy = axis * inGroupID.x + xy;
  let xy_f = vec2f(xy);

  // For interpolation to the light center, we only really care about the larger of the two axis.
  let x_axis_major = abs(xy_f.x) > abs(xy_f.y);
  let major_axis = select(xy_f.y, xy_f.x, x_axis_major);

  let major_axis_start = abs(major_axis);
  let major_axis_end = abs(major_axis) - f32(WAVE_SIZE);

  var ma_light_frac = select(light_xy_fraction.y, light_xy_fraction.x, x_axis_major);
  ma_light_frac = select(ma_light_frac, -ma_light_frac, major_axis > 0.0);

  // Back in to screen direction.
  let start_xy = xy_f + light_xy;

  // For the very inner most ring, we need to interpolate to a pixel centered UV, so the UV->pixel rounding doesn't skip
  // output pixels.
  let end_xy = mix(g_Sss.LightCoordinate.xy, start_xy, (major_axis_end + ma_light_frac) / (major_axis_start + ma_light_frac));

  // The major axis should be a round number.
  let xy_delta = start_xy - end_xy;

  // Inverse the read order when reverse direction is true.
  let thread_step = f32(inGroupThreadID ^ select(u32(WAVE_SIZE - 1), 0u, reverse_direction));

  var o: WavefrontExtents;
  o.PixelXY = mix(start_xy, end_xy, thread_step / f32(WAVE_SIZE));
  o.PixelDistance = major_axis_start - thread_step + ma_light_frac;
  o.DeltaXY = xy_delta;
  o.MajorAxisX = x_axis_major;
  return o;
}

fn ReadDepthTap(pixel_xy: vec2f, x_axis_major: bool, z_sign: f32) -> vec3f {
  var read_xy = floor(pixel_xy);
  let minor_axis = select(pixel_xy.x, pixel_xy.y, x_axis_major);
  let edge_skip = 1e20;
  var bilinear = fract(minor_axis) - 0.5;
  read_xy += 0.5;

  let bias = select(-1.0, 1.0, bilinear > 0.0);
  let offset_xy = vec2f(select(bias, 0.0, x_axis_major), select(0.0, bias, x_axis_major));

  let depths = vec2f(
    Depth_Normalize(SampleDepth(read_xy * g_Sss.InvDepthTextureSize)),
    Depth_Normalize(SampleDepth((read_xy + offset_xy) * g_Sss.InvDepthTextureSize)));

  let thicknessScale = abs(g_Sss.FarDepthValue - depths.x);
  let use_point_filter = abs(depths.x - depths.y) > thicknessScale * g_Sss.BilinearThreshold;

  var sampDepth: f32;
  var shadDepth: f32;
  if (g_Sss.BilinearSamplingOffsetMode != 0) {
    bilinear = select(bilinear, 0.0, use_point_filter);
    sampDepth = mix(depths.x, depths.y, abs(bilinear));
    shadDepth = select(sampDepth, edge_skip, g_Sss.IgnoreEdgePixels != 0 && use_point_filter);
  } else {
    sampDepth = depths.x;
    let edge_depth = select(depths.x, edge_skip, g_Sss.IgnoreEdgePixels != 0);
    let shadow_depth = depths.x + abs(depths.x - depths.y) * z_sign;
    shadDepth = select(shadow_depth, edge_depth, use_point_filter);
  }
  return vec3f(sampDepth, shadDepth, thicknessScale);
}

@compute @workgroup_size(${SSS_WAVE_SIZE}, 1, 1)
fn main(@builtin(workgroup_id) groupId: vec3u, @builtin(local_invocation_index) groupThreadId: u32) {
  let inGroupID = vec3i(groupId);
  let extents = ComputeWavefrontExtents(inGroupID, groupThreadId);
  let xy_delta = extents.DeltaXY;
  var pixel_xy = extents.PixelXY;
  let pixel_distance = extents.PixelDistance;
  let x_axis_major = extents.MajorAxisX;

  var sampling_depth: array<f32, READ_COUNT>;
  var shadowing_depth: array<f32, READ_COUNT>;
  var depth_thickness_scale: array<f32, READ_COUNT>;
  var sample_distance: array<f32, READ_COUNT>;

  let direction = -g_Sss.LightCoordinate.w;
  let z_sign = select(1.0, -1.0, g_Sss.NearDepthValue > g_Sss.FarDepthValue);

  var skip_pixel = false;
  let write_xy = floor(pixel_xy);

  // Read tap 0 first and bail out whole empty/sky waves before fetching lookahead taps.
  let tap0 = ReadDepthTap(pixel_xy, x_axis_major, z_sign);
  sampling_depth[0] = tap0.x;
  shadowing_depth[0] = tap0.y;
  depth_thickness_scale[0] = tap0.z;
  sample_distance[0] = pixel_distance;
  pixel_xy += xy_delta * direction;

  if (g_Sss.UseEarlyOut != 0) {
    skip_pixel = EarlyOutPixel(vec2i(write_xy), sampling_depth[0]);
    LdsEarlyOut = 1u;
    workgroupBarrier();
    if (!skip_pixel) {
      LdsEarlyOut = 0u;
    }
    if (workgroupUniformLoad(&LdsEarlyOut) != 0u) {
      return;
    }
  }

  for (var i = 1; i < READ_COUNT; i++) {
    let tap = ReadDepthTap(pixel_xy, x_axis_major, z_sign);
    sampling_depth[i] = tap.x;
    shadowing_depth[i] = tap.y;
    depth_thickness_scale[i] = tap.z;
    sample_distance[i] = pixel_distance + f32(WAVE_SIZE * i) * direction;
    pixel_xy += xy_delta * direction;
  }

  // Write the shadow depths to LDS.
  for (var i = 0; i < READ_COUNT; i++) {
    var stored_depth = (shadowing_depth[i] - g_Sss.LightCoordinate.z) / sample_distance[i];
    if (i != 0) {
      stored_depth = select(1e10, stored_depth, sample_distance[i] > 0.0);
    }
    DepthData[i * WAVE_SIZE + i32(groupThreadId)] = stored_depth;
  }

  workgroupBarrier();

  if (skip_pixel) {
    return;
  }

  var start_depth = sampling_depth[0];

  // Engine: try to guess the viewmodel, just use the stencil state eventually.
  let near_sharpen = Depth_Linearize(start_depth) < 24.0;
  let shadow_contrast = select(g_Sss.ShadowContrast, max(g_Sss.ShadowContrast, 2.0), near_sharpen);

  if (g_Sss.UsePrecisionOffset != 0) {
    start_depth = mix(start_depth, g_Sss.FarDepthValue, -1.0 / 65535.0);
  }

  start_depth = (start_depth - g_Sss.LightCoordinate.z) / sample_distance[0];
  let sample_index = i32(groupThreadId) + 1;

  var shadow_value = vec4f(1.0);
  var hard_shadow = 1.0;

  let depth_scale = min(sample_distance[0] + direction, 1.0 / g_Sss.SurfaceThickness) * sample_distance[0] / depth_thickness_scale[0];
  start_depth = start_depth * depth_scale - z_sign;
  let end_depth = DepthData[sample_index + SAMPLE_COUNT - 1] * depth_scale;

  for (var i = 0; i < HARD_SHADOW_SAMPLES; i++) {
    let depth_delta = abs(start_depth - DepthData[sample_index + i] * depth_scale);
    hard_shadow = min(hard_shadow, depth_delta);
  }

  for (var i = HARD_SHADOW_SAMPLES; i < SAMPLE_COUNT; i++) {
    let toward_light = (start_depth - DepthData[sample_index + i] * depth_scale) * z_sign;
    let backface_hit = near_sharpen && toward_light > 0.0 && (start_depth - end_depth) * z_sign > 0.0;
    let depth_delta = select(abs(toward_light), 0.0, backface_hit);
    let fade_out = f32(i + 1 - HARD_SHADOW_SAMPLES) / f32(SAMPLE_COUNT - HARD_SHADOW_SAMPLES) * 0.75;
    let lane = i & 3;
    shadow_value[lane] = min(shadow_value[lane], depth_delta + select(fade_out, 0.0, near_sharpen));
  }

  shadow_value = saturate(shadow_value * shadow_contrast + (1.0 - shadow_contrast));
  hard_shadow = saturate(hard_shadow * shadow_contrast + (1.0 - shadow_contrast));

  var result = dot(shadow_value, vec4f(0.25));
  result = min(hard_shadow, result);

  let size = vec2i(textureDimensions(g_outShadow));
  let p = vec2i(write_xy);
  if (all(p >= vec2i(0)) && all(p < size)) {
    textureStore(g_outShadow, p, vec4f(result, 0.0, 0.0, 1.0));
  }
}
`;
}

/** Full-resolution Bend Studio contact shadow WGSL (60 samples). */
export const CONTACT_SHADOWS_WGSL = contactShadowsWgsl(60);

/** Half-resolution Bend Studio contact shadow WGSL (32 samples, covering 64 full-res pixels at ~6x lower GPU cost). */
export const CONTACT_SHADOWS_HALF_WGSL = contactShadowsWgsl(32);
