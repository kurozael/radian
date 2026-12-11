import { MAX_DYNAMIC_LIGHTS } from "./lighting.ts";

/** Dynamic lights shaded per view (the lights now live in the lighting uniform, see `shaders/lighting.ts`). */
export const MAX_POINT_LIGHTS = MAX_DYNAMIC_LIGHTS;

/** Float offsets into the frame uniform, mirrored by {@link FRAME_WGSL}. */
export const FrameLayout = {
  viewProj: 0,
  invViewProj: 16,
  sunDirection: 32,
  sunColor: 36,
  ambientColor: 40,
  skyTint: 44,
  viewport: 48,
  timeParams: 52,
  cameraWorld: 56,
  fog: 60,
  renderMode: 64,
  anchorOffset: 68,
  /** Total floats (72 floats = 288 bytes). */
  size: 72,
} as const;

/**
 * The per-frame uniform block shared by every pipeline (group 0, binding 0). Shadow passes bind a copy whose
 * `viewProj` is the cascade's. The sun and ambient fields are a convenience for unlit effect shaders; lit shaders
 * use the lighting uniform (`lighting`, group 2).
 */
export const FRAME_WGSL = /* wgsl */ `
struct Frame {
  // Camera-relative view-projection (reverse-Z, infinite far plane).
  viewProj: mat4x4f,
  invViewProj: mat4x4f,
  // xyz = direction the sun's light travels, w = 1 when a sun exists.
  sunDirection: vec4f,
  // rgb sun color (tint * intensity * temperature), w its fog strength (engine g_DirectionalLightColor).
  sunColor: vec4f,
  // Flat ambient color, w = how much of it replaces the envmap's diffuse.
  ambientColor: vec4f,
  skyTint: vec4f,
  // width, height, 1/width, 1/height in pixels.
  viewport: vec4f,
  // time, delta, dynamic light count, exposure.
  timeParams: vec4f,
  // Camera world position (f32 - only for effects that need absolute world space).
  cameraWorld: vec4f,
  // rgb fog color, w fog strength.
  fog: vec4f,
  // x: 1 in the depth-normals prepass (engine S_MODE_DEPTH, see DepthNormals_WantsDepthNormals), y: 1 for translucent
  // draws (S_TRANSLUCENT, which skip contact shadows).
  renderMode: vec4f,
  // xyz: camera world position minus sector anchor (for sector-anchor persistent transforms); w: unused.
  anchorOffset: vec4f,
};
`;

/** Helpers every mesh shader can call. */
export const COMMON_WGSL = /* wgsl */ `
const PI: f32 = 3.14159265359;

// Cofactor matrix: proportional to the inverse transpose, so non-uniform scale shades correctly.
fn normalMatrix(m: mat4x4f) -> mat3x3f {
  let c0 = m[0].xyz;
  let c1 = m[1].xyz;
  let c2 = m[2].xyz;
  return mat3x3f(cross(c1, c2), cross(c2, c0), cross(c0, c1));
}

fn hash31(p: vec3f) -> f32 {
  var q = fract(p * 0.1031);
  q += dot(q, q.zyx + 31.32);
  return fract((q.x + q.y) * q.z);
}

fn valueNoise(p: vec3f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(hash31(i), hash31(i + vec3f(1, 0, 0)), u.x), mix(hash31(i + vec3f(0, 1, 0)), hash31(i + vec3f(1, 1, 0)), u.x), u.y),
    mix(mix(hash31(i + vec3f(0, 0, 1)), hash31(i + vec3f(1, 0, 1)), u.x), mix(hash31(i + vec3f(0, 1, 1)), hash31(i + vec3f(1, 1, 1)), u.x), u.y),
    u.z);
}

fn fbm(p: vec3f, octaves: i32) -> f32 {
  var sum = 0.0;
  var amp = 0.5;
  var q = p;
  for (var i = 0; i < octaves; i++) {
    sum += valueNoise(q) * amp;
    q *= 2.0;
    amp *= 0.5;
  }
  return sum;
}

// Ordered 4x4 Bayer threshold in [0, 1) for screen-door transparency.
fn ditherThreshold(pixel: vec2f) -> f32 {
  let x = u32(pixel.x) % 4u;
  let y = u32(pixel.y) % 4u;
  let bayer = array<f32, 16>(0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0);
  return (bayer[y * 4u + x] + 0.5) / 16.0;
}

fn luminance(c: vec3f) -> f32 {
  return dot(c, vec3f(0.299, 0.587, 0.114));
}
`;
