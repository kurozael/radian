import type { ShaderParam, ShaderTexture } from "../shader-registry.ts";

/**
 * The texture inputs the engine's `common/utils/Material.CommonInputs.hlsl` declares, with its defaults: white colour,
 * flat normal, roughness 0.5, metalness 1 and AO 1. Spread into a {@link ShaderDefinition}'s `textures` to use
 * {@link MATERIAL_COMMON_INPUTS_WGSL}.
 */
export const MATERIAL_COMMON_INPUTS_TEXTURES: ShaderTexture[] = [
  { name: "TextureColor", colorSpace: "srgb", fallback: "white" },
  { name: "TextureNormal", colorSpace: "linear", fallback: "normal" },
  { name: "TextureRoughness", colorSpace: "linear", fallback: "grey" },
  { name: "TextureMetalness", colorSpace: "linear", fallback: "white" },
  { name: "TextureAmbientOcclusion", colorSpace: "linear", fallback: "white" },
];

/** `g_flTintColor`, the colour Material.CommonInputs multiplies the albedo by. Spread into a definition's `params`. */
export const MATERIAL_COMMON_INPUTS_PARAMS: ShaderParam[] = [{ name: "g_flTintColor", default: [1, 1, 1, 1] }];

/**
 * Engine `Material::From( PixelInput )` with `Material.CommonInputs.hlsl` included: the standard vertex inputs plus
 * the sampled colour, normal, roughness, metalness and AO, tinted by `g_flTintColor` and the object's tint (the engine's
 * vertex colour). Needs {@link MATERIAL_COMMON_INPUTS_TEXTURES} and {@link MATERIAL_COMMON_INPUTS_PARAMS} in the
 * definition and the standard `VertexOut`. It samples with implicit derivatives: call it from uniform control flow.
 */
export const MATERIAL_COMMON_INPUTS_WGSL = /* wgsl */ `
fn Material_FromCommonInputs(in: VertexOut) -> Material {
  var m = Material_From(in);
  let normalTs = textureSample(t_TextureNormal, materialSampler, in.uv).xyz;
  let roughness = textureSample(t_TextureRoughness, materialSampler, in.uv).r;
  m.Roughness = roughness;
  m.Normal = TransformNormal(DecodeNormal(normalTs), m.GeometricNormal, m.WorldTangentU, m.WorldTangentV);

  // Depth-only and depth-normals prepasses never consume albedo, metalness or AO.
  if (S_MODE_DEPTH) {
    return m;
  }

  let inst = instances[in.instance];
  let color = textureSample(t_TextureColor, materialSampler, in.uv);
  let metalness = textureSample(t_TextureMetalness, materialSampler, in.uv).r;
  let ao = textureSample(t_TextureAmbientOcclusion, materialSampler, in.uv).r;

  m.Albedo = color.rgb * material.g_flTintColor.rgb * inst.tint.rgb;
  m.Opacity = color.a;
  m.Metalness = metalness;
  m.AmbientOcclusion = ao;
  return m;
}
`;
