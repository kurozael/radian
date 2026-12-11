/**
 * WGSL shared by the post passes. Colour helpers are ported from the engine `game/core/shaders` (MIT): `rgb2hsv` /
 * `hsv2rgb` from `tonemapping.shader` and `ColorGrading.shader`, `GetLuminance` from `postprocess/common.hlsl`.
 */

/** Fullscreen triangle: `uv` is 0,0 at the top left like the engine texture coordinates. */
export const FULLSCREEN_WGSL = /* wgsl */ `
struct ScreenOut { @builtin(position) position: vec4f, @location(0) uv: vec2f };

@vertex fn vsFullscreen(@builtin(vertex_index) i: u32) -> ScreenOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var out: ScreenOut;
  out.position = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(p.x, 1.0 - p.y);
  return out;
}
`;

/** Colour helpers. */
export const COLOR_WGSL = /* wgsl */ `
// postprocess/common.hlsl GetLuminance: XYZ Y.
fn getLuminance(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126729, 0.7151522, 0.0721750));
}

// Rec. 709 luma, as the tonemapping and grading shaders' CalculateLuminance.
fn calculateLuminance(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

// All components 0-1, including hue.
fn rgb2hsv(c: vec3f) -> vec3f {
  let K = vec4f(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  let p = mix(vec4f(c.bg, K.wz), vec4f(c.gb, K.xy), step(c.b, c.g));
  let q = mix(vec4f(p.xyw, c.r), vec4f(c.r, p.yzx), step(p.x, c.r));
  let d = q.x - min(q.w, q.y);
  let e = 1.0e-10;
  return vec3f(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / max(q.x, e), q.x);
}

fn hsv2rgb(c: vec3f) -> vec3f {
  let K = vec4f(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
  let p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
  return c.z * mix(K.xxx, saturate(p - K.xxx), c.y);
}

fn linearToSrgb(c: vec3f) -> vec3f {
  let lo = c * 12.92;
  let hi = 1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055;
  return select(hi, lo, c <= vec3f(0.0031308));
}
`;

/** Both of the above. */
export const POST_PRELUDE_WGSL = FULLSCREEN_WGSL + COLOR_WGSL;
