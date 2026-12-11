/**
 * WGSL shared by the screen-space compute passes (SSR, contact shadows, AO): the view uniform and the engine's `Depth`,
 * `Normals`, `Roughness` and `Motion` accessors. Ported from the engine `game/core/shaders/common/classes/Depth.hlsl`,
 * `Normals.hlsl`, `Motion.hlsl` and `common.fxc` (`Position4WsToPs`, `ReprojectFromLastFrameSs`) (engine, MIT).
 *
 * Positions are camera relative like the rest of the renderer: the engine's "world" positions here are relative to the
 * camera, `Position4WsToPs` is the camera-relative view-projection and `ReprojectFromLastFrameSs` adds the camera's
 * movement since last frame before applying last frame's camera-relative view-projection.
 */

/** Float offsets into the {@link SCREEN_SPACE_VIEW_WGSL} uniform. */
export const ScreenSpaceViewLayout = {
  viewProj: 0,
  invViewProj: 16,
  prevViewProj: 32,
  viewport: 48,
  cameraDelta: 52,
  depthParams: 56,
  ssr: 60,
  /** Total floats. */
  size: 64,
} as const;

/** The view uniform every screen-space pass binds at group 0, binding 0. */
export const SCREEN_SPACE_VIEW_WGSL = /* wgsl */ `
struct ScreenSpaceView {
  // Camera-relative world to clip (reverse-Z, engine g_matWorldToProjection with g_vWorldToCameraOffset folded in).
  viewProj: mat4x4f,
  // Clip to camera-relative world (engine g_matProjectionToWorld).
  invViewProj: mat4x4f,
  // Last frame's camera-relative view-projection, relative to last frame's camera.
  prevViewProj: mat4x4f,
  // Width, height, 1 / width, 1 / height (engine g_vViewportSize, g_vInvViewportSize).
  viewport: vec4f,
  // xyz: camera position minus last frame's camera position.
  cameraDelta: vec4f,
  // x, y: linear depth = 1 / (depth * x + y) (engine g_vInvProjRow3.zw); z, w: viewport min and max Z.
  depthParams: vec4f,
  // x: roughness cutoff, y: Scale, z: ScaleInv (screen_space_reflections_cs), w: 1 when g_tNormalsGBuffer holds
  // previous-frame MRT rgb10a2unorm normals (reprojected via Motion_Get).
  ssr: vec4f,
};
`;

/**
 * `Depth`, `Normals`, `Roughness` and `Motion`, given `view: ScreenSpaceView`, `g_tDepthChain` (the RG32F min/max
 * depth chain) and, when `normals` is set, `g_tNormalsGBuffer` (the depth-normals prepass G-buffer: rgb normal,
 * a roughness), multisampled when `msaaNormals` is set (engine `D_MSAA_NORMALS`).
 */
export function screenSpaceAccessorsWgsl(options: { normals: boolean; msaaNormals: boolean }): string {
  const normalsLoad = !options.normals
    ? "return vec4f(0.0, 0.0, 1.0, 0.0);"
    : options.msaaNormals
      ? "return textureLoad(g_tNormalsGBuffer, screenPos, i32(msaaSampleIndex));"
      : "return textureLoad(g_tNormalsGBuffer, screenPos, 0);";

  return /* wgsl */ `
fn RemapValClamped(value: f32, a: f32, b: f32, c: f32, d: f32) -> f32 {
  if (a == b) {
    return select(c, d, value >= b);
  }
  return c + (d - c) * saturate((value - a) / (b - a));
}

// True for NaN, robust against fast-math folding of x != x.
fn IsNan4(v: vec4f) -> vec4<bool> {
  return (bitcast<vec4u>(v) & vec4u(0x7fffffffu)) > vec4u(0x7f800000u);
}

fn IsFinite3(v: vec3f) -> bool {
  return all((bitcast<vec3u>(v) & vec3u(0x7fffffffu)) < vec3u(0x7f800000u));
}

// common.fxc Position4WsToPs.
fn Position4WsToPs(positionWs: vec4f) -> vec4f {
  return view.viewProj * positionWs;
}

// Depth::Get: the depth chain's first mip, zero (far) off screen.
fn Depth_Get(screenPosition: vec2f) -> f32 {
  let p = vec2i(screenPosition);
  let size = vec2i(textureDimensions(g_tDepthChain, 0));
  if (any(p < vec2i(0)) || any(p >= size)) {
    return 0.0;
  }
  return textureLoad(g_tDepthChain, p, 0).r;
}

fn Depth_Normalize(depth: f32) -> f32 {
  return RemapValClamped(depth, view.depthParams.z, view.depthParams.w, 0.0, 1.0);
}

fn Depth_GetNormalized(screenPosition: vec2f) -> f32 {
  return Depth_Normalize(Depth_Get(screenPosition));
}

// Depth::Linearize: view-space distance along the camera's forward for a normalized depth.
fn Depth_Linearize(depth: f32) -> f32 {
  return 1.0 / max(depth * view.depthParams.x + view.depthParams.y, 1e-30);
}

fn Depth_GetLinear(screenPosition: vec2f) -> f32 {
  return Depth_Linearize(Depth_GetNormalized(screenPosition));
}

// Depth::GetWorldPosition, camera relative.
fn Depth_GetWorldPosition(screenPosition: vec2f) -> vec3f {
  let depth = Depth_GetNormalized(screenPosition);
  var ray = vec3f(screenPosition * view.viewport.zw, depth);
  ray.y = 1.0 - ray.y;
  ray = vec3f(2.0 * ray.xy - 1.0, ray.z);
  let world = view.invViewProj * vec4f(ray, 1.0);
  return world.xyz / max(world.w, 1e-10);
}

fn Normals_LoadAt(screenPos: vec2i, msaaSampleIndex: u32) -> vec4f {
  ${normalsLoad}
}

fn Normals_Load(screenPos: vec2i, msaaSampleIndex: u32) -> vec4f {
  if (view.ssr.w > 0.5) {
    let prev = Motion_Get(vec2f(screenPos) + 0.5);
    let prevPx = vec2i(prev.xy);
    let dims = vec2i(view.viewport.xy);
    if (any(prevPx < vec2i(0)) || any(prevPx >= dims)) {
      return vec4f(0.0, 0.0, 1.0, 0.0);
    }
    return Normals_LoadAt(prevPx, msaaSampleIndex);
  }
  return Normals_LoadAt(screenPos, msaaSampleIndex);
}

// Normals::SampleFromDepth.
fn Normals_SampleFromDepth(screenPos: vec2i) -> vec3f {
  let posCenter = Depth_GetWorldPosition(vec2f(screenPos));
  let posRight = Depth_GetWorldPosition(vec2f(screenPos + vec2i(1, 0)));
  let posUp = Depth_GetWorldPosition(vec2f(screenPos + vec2i(0, 1)));
  return -normalize(cross(posRight - posCenter, posUp - posCenter));
}

// Decode 10-bit octahedral normal stored in [0, 1]^2 RG of rgb10a2unorm.
fn UnpackOctNormal(encoded: vec2f) -> vec3f {
  let e = encoded * 2.0 - 1.0;
  var n = vec3f(e, 1.0 - abs(e.x) - abs(e.y));
  let t = saturate(-n.z);
  n = vec3f(n.xy + select(vec2f(t), vec2f(-t), n.xy >= vec2f(0.0)), n.z);
  return normalize(n);
}

// Normals::Sample: the rgb10a2unorm G-buffer normal (octahedral in rg, validity in a >= 0.5), rebuilt from depth
// where unwritten or cleared.
fn Normals_Sample(screenPos: vec2i) -> vec3f {
  let gbuf = Normals_Load(screenPos, 0u);
  if (gbuf.a < 0.5 || all(gbuf.xy == vec2f(0.0))) {
    return Normals_SampleFromDepth(screenPos);
  }
  return UnpackOctNormal(gbuf.xy);
}

// Roughness::Sample: the rgb10a2unorm G-buffer's b; returns 1.0 when invalid (a < 0.5) so frame-0 and custom-shader
// pixels never trace mirror reflections.
fn Roughness_Sample(screenPos: vec2i) -> f32 {
  let gbuf = Normals_Load(screenPos, 0u);
  if (gbuf.a < 0.5) {
    return 1.0;
  }
  return gbuf.z;
}

// common.fxc ReprojectFromLastFrameSs: last frame's pixel position and depth of a camera-relative position.
fn ReprojectFromLastFrameSs(positionWs: vec3f) -> vec3f {
  let previous = view.prevViewProj * vec4f(positionWs + view.cameraDelta.xyz, 1.0);
  let ndc = previous.xyz / previous.w;
  return vec3f((ndc.x * 0.5 + 0.5) * view.viewport.x, (0.5 - ndc.y * 0.5) * view.viewport.y, ndc.z);
}

// Motion::Get: where the surface under a pixel was last frame, in pixels, with its depth in z.
fn Motion_Get(screenPosition: vec2f) -> vec3f {
  // Too close, e.g. viewmodels: the screen position as-is instead of reprojecting.
  if (Depth_GetLinear(screenPosition) <= 32.0) {
    return vec3f(screenPosition, 0.0);
  }
  return ReprojectFromLastFrameSs(Depth_GetWorldPosition(screenPosition));
}
`;
}
