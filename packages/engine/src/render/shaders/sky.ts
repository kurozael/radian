/**
 * The vertex stage and inputs of sky shaders (`ShaderDefinition.kind = "sky"`), the WGSL form of an engine sky material
 * such as `atmosphere_sky.shader`: engine draws those on a skybox mesh that rides the camera at (near + far) scale with
 * depth test GREATER_EQUAL and no depth write, so the sky sits behind everything. Here a fullscreen triangle on the
 * far plane (reverse-Z depth 0) does the same job, depth tested after the opaque pass so it fills only what is empty.
 *
 * A sky shader's `source` defines `@fragment fn fs(in: SkyVertexOut) -> @location(0) vec4f` and reads its view ray
 * with {@link SKY_VERTEX_WGSL}'s helpers. The sky's own values arrive in `skyObject` (an `Instance`): `model` is the
 * SkyBox2D's world rotation, `tint` its Tint, and `attr_<Name>(skyObject)` reads its `sceneObject.attributes` (engine
 * `SceneSkyBox.Attributes`), falling back to material parameters of the same name.
 */
export const SKY_VERTEX_WGSL = /* wgsl */ `
struct SkyVertexOut {
  @builtin(position) position: vec4f,
  @location(0) ndc: vec2f,
};

@vertex fn vs(@builtin(vertex_index) i: u32) -> SkyVertexOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var out: SkyVertexOut;
  out.ndc = p * 2.0 - 1.0;
  // Depth 0 is infinitely far away with reverse-Z.
  out.position = vec4f(out.ndc, 0.0, 1.0);
  return out;
}

// World-space view direction through this pixel, from the camera (the engine's skybox vertex position minus the camera).
fn SkyDirectionWs(in: SkyVertexOut) -> vec3f {
  let world = frame.invViewProj * vec4f(in.ndc, 1.0, 1.0);
  return normalize(world.xyz / world.w);
}

// The view direction in the sky's object space: the world direction rotated by the inverse of the SkyBox2D rotation.
fn SkyDirectionOs(in: SkyVertexOut) -> vec3f {
  let dir = SkyDirectionWs(in);
  return vec3f(dot(dir, skyObject.model[0].xyz), dot(dir, skyObject.model[1].xyz), dot(dir, skyObject.model[2].xyz));
}
`;
