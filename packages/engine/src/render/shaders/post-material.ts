import { POST_PRELUDE_WGSL } from "../post/wgsl.ts";

/** Float offsets into the uniform block of a post process material (`PostFrame` in {@link postMaterialPreludeWgsl}). */
export const PostMaterialFrameLayout = {
  viewProj: 0,
  invViewProj: 16,
  sunDirection: 32,
  sunColor: 36,
  viewport: 40,
  timeParams: 44,
  cameraWorld: 48,
  cameraDir: 52,
  /** Total floats. */
  size: 56,
} as const;

/** Bindings 1-6 of a post process material's bind group; material textures follow from {@link POST_MATERIAL_FIRST_TEXTURE}. */
export const POST_MATERIAL_FIRST_TEXTURE = 7;

/**
 * The prelude of post process shaders (`ShaderDefinition.kind = "postprocess"`), the WGSL form of the engine's
 * `postprocess/shared.hlsl`, `postprocess/common.hlsl` and `common/classes/Depth.hlsl` as a custom post process
 * material sees them. Such a shader is drawn by `BasePostProcess.blit` as a fullscreen triangle, and its `source`
 * defines `@fragment fn fs(in: ScreenOut) -> @location(0) vec4f` (`in.uv` is 0,0 at the top left).
 *
 * It declares `frame` (the view, see `PostFrame`), `material` (one `vec4f` per param), `postObject` (an `Instance`
 * whose `attr_<Name>(postObject)` accessors read the effect's `Attributes`, falling back to material parameters),
 * `g_tColorBuffer` (the engine's "ColorBuffer" backbuffer copy, linear), `g_sBilinearMirror`, the scene depth through
 * `Depth_Get*`, `materialSampler` and `t_<Name>` material textures.
 */
export function postMaterialPreludeWgsl(instanceStruct: string, paramFields: string, textureNames: readonly string[], accessors: string, common: string): string {
  const textures = textureNames
    .map((name, i) => `@group(0) @binding(${i + POST_MATERIAL_FIRST_TEXTURE}) var t_${name}: texture_2d<f32>;`)
    .join("\n");

  return /* wgsl */ `${POST_PRELUDE_WGSL}

// The view being post processed. Matrices are camera relative (the camera sits at the origin), reverse-Z.
struct PostFrame {
  // Engine g_matWorldToProjection without the camera translation.
  viewProj: mat4x4f,
  // Engine g_matProjectionToWorld without the camera translation.
  invViewProj: mat4x4f,
  // xyz direction the sun's light travels, w 1 when a sun exists.
  sunDirection: vec4f,
  sunColor: vec4f,
  // width, height, 1/width, 1/height in pixels (g_vRenderTargetSize, g_vInvViewportSize).
  viewport: vec4f,
  // time (g_flTime), delta, unused, exposure.
  timeParams: vec4f,
  // Camera world position (g_vCameraPositionWs).
  cameraWorld: vec4f,
  // xyz camera forward (g_vCameraDirWs), w near plane distance.
  cameraDir: vec4f,
};

${instanceStruct}

struct MaterialParams {
${paramFields}
};

@group(0) @binding(0) var<uniform> frame: PostFrame;
@group(0) @binding(1) var<storage, read> material: MaterialParams;
@group(0) @binding(2) var<storage, read> postObject: Instance;
@group(0) @binding(3) var g_tColorBuffer: texture_2d<f32>;
@group(0) @binding(4) var g_sBilinearMirror: sampler;
@group(0) @binding(5) var g_tDepthBuffer: texture_depth_2d;
@group(0) @binding(6) var materialSampler: sampler;
${textures}

${accessors}

${common}

fn CameraPositionWs() -> vec3f {
  return frame.cameraWorld.xyz;
}

fn CameraDirWs() -> vec3f {
  return frame.cameraDir.xyz;
}

// postprocess/common.hlsl CalculateViewportUv: pixel position to 0-1 uv.
fn CalculateViewportUv(pixel: vec2f) -> vec2f {
  return pixel * frame.viewport.zw;
}

// Depth::GetNormalized: the scene depth at a pixel, reverse-Z (1 at the near plane, 0 where nothing was drawn).
fn Depth_GetNormalized(pixel: vec2f) -> f32 {
  let size = vec2i(textureDimensions(g_tDepthBuffer));
  return textureLoad(g_tDepthBuffer, clamp(vec2i(pixel), vec2i(0), size - 1), 0);
}

// Depth::Linearize: view-space depth in world units. The projection has no far plane, so empty sky (depth 0)
// linearizes to 1e9 units, past anything drawn.
fn Depth_Linearize(depth: f32) -> f32 {
  let zNear = frame.cameraDir.w;
  return zNear / max(depth, zNear * 1e-9);
}

// Depth::GetLinear.
fn Depth_GetLinear(pixel: vec2f) -> f32 {
  return Depth_Linearize(Depth_GetNormalized(pixel));
}

// Depth::GetWorldPosition, camera relative: where the scene surface under a pixel is, minus the camera position.
fn Depth_GetWorldPositionWithOffset(pixel: vec2f) -> vec3f {
  let uv = pixel * frame.viewport.zw;
  let clip = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, max(Depth_GetNormalized(pixel), 1e-9), 1.0);
  let world = frame.invViewProj * clip;
  return world.xyz / world.w;
}
`;
}
