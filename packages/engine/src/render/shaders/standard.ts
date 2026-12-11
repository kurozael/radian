import type { ShaderDefinition } from "../shader-registry.ts";

/**
 * The standard lit material: a port of the engine's `complex.shader` pixel code (`vr_shared_standard_ps_code.fxc`,
 * `PS_SharedStandardProcessing`) for the features materials use, shaded with the engine's `ShadingModelStandard`:
 *
 * - colour, normal, roughness (`pow( r, g_flRoughnessScaleFactor )`), AO and the tint mask;
 * - metalness from `F_METALNESS_TEXTURE`'s texture or `g_flMetalness`;
 * - `F_SELF_ILLUM`: the mask scrolled and offset, scaled by `2^g_flSelfIllumBrightness`, `saturate( g_flSelfIllumScale )`
 *   and the linearized tint, then multiplied toward the albedo by `g_flSelfIllumAlbedoFactor`;
 * - `F_SCALE_NORMAL_MAP` (`g_flNormalMapScaleFactor`);
 * - the static combos `F_TRANSLUCENT` (straight alpha, opacity from the translucency texture times `g_flOpacityScale`),
 *   `F_ALPHA_TEST` (alpha to coverage with the engine's mip-compensated edge) and `F_RENDER_BACKFACES` (no culling).
 *
 * The uv scale, offset and scroll are applied here (engine does it in the vertex shader). Unknown shaders fall back to
 * this, so every material renders something sensible before its bespoke port exists.
 */
export const StandardShader: ShaderDefinition = {
  name: "shaders/complex.shader",
  params: [
    { name: "g_flTintColor", default: [1, 1, 1, 1], aliases: ["g_vColorTint"] },
    { name: "g_flRoughnessScaleFactor", default: 1 },
    { name: "g_flMetalness", default: 0 },
    { name: "F_METALNESS_TEXTURE", default: 0 },
    { name: "F_SELF_ILLUM", default: 0 },
    { name: "g_vSelfIllumTint", default: [1, 1, 1, 1] },
    { name: "g_flSelfIllumBrightness", default: 0 },
    { name: "g_flSelfIllumScale", default: 1 },
    { name: "g_vSelfIllumOffset", default: [0, 0] },
    { name: "g_vSelfIllumScrollSpeed", default: [0, 0] },
    { name: "g_flSelfIllumAlbedoFactor", default: 1 },
    { name: "g_vTexCoordScale", default: [1, 1] },
    { name: "g_vTexCoordOffset", default: [0, 0] },
    { name: "g_vTexCoordScrollSpeed", default: [0, 0] },
    { name: "F_SCALE_NORMAL_MAP", default: 0 },
    { name: "g_flNormalMapScaleFactor", default: 1 },
    { name: "g_flOpacityScale", default: 1 },
    { name: "g_flAlphaTestReference", default: 0.5 },
    { name: "g_flAntiAliasedEdgeStrength", default: 1 },
    { name: "g_flAmbientOcclusionDirectDiffuse", default: 0 },
    { name: "g_flAmbientOcclusionDirectSpecular", default: 0 },
  ],
  textures: [
    { name: "TextureColor", colorSpace: "srgb", fallback: "white" },
    { name: "TextureTranslucency", colorSpace: "linear", fallback: "white" },
    { name: "TextureNormal", colorSpace: "linear", fallback: "normal" },
    { name: "TextureRoughness", colorSpace: "linear", fallback: "grey" },
    { name: "TextureMetalness", colorSpace: "linear", fallback: "black" },
    { name: "TextureAmbientOcclusion", colorSpace: "linear", fallback: "white" },
    { name: "TextureTintMask", colorSpace: "linear", fallback: "white" },
    { name: "TextureSelfIllum", colorSpace: "srgb", fallback: "black", aliases: ["TextureSelfIllumMask"] },
  ],
  attributes: [],
  combos: [
    { feature: "F_TRANSLUCENT", apply: { blend: "translucent" } },
    { feature: "F_ALPHA_TEST", apply: { blend: "alphatest" } },
    { feature: "F_RENDER_BACKFACES", apply: { cullMode: "none" } },
  ],
  source: /* wgsl */ `
fn StandardSrgbGammaToLinear(c: vec3f) -> vec3f {
  return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045));
}

// vr_common.fxc AdjustOpacityForAlphaToCoverage, multisampled path: mip-compensated alpha sharpened to a one-pixel edge.
fn AdjustOpacityForAlphaToCoverage(opacity: f32, reference: f32, edgeStrength: f32, uv: vec2f, alphaTextureSize: vec2f) -> f32 {
  let texel = uv * alphaTextureSize;
  let dx = dpdx(texel);
  let dy = dpdy(texel);
  let mipLevel = max(0.0, 0.5 * log2(max(dot(dx, dx), dot(dy, dy))));
  let compensated = opacity * (1.0 + mipLevel * 0.25);
  let edge = saturate(0.5 + (compensated - reference) / max(fwidth(compensated), 0.000001));
  return mix(saturate(compensated), edge, edgeStrength);
}

fn StandardEvaluate(in: VertexOut) -> FragMrtOut {
  let inst = instances[in.instance];
  let time = frame.timeParams.x;
  let uv = in.uv * material.g_vTexCoordScale.xy + material.g_vTexCoordOffset.xy + material.g_vTexCoordScrollSpeed.xy * time;
  let color = textureSample(t_TextureColor, materialSampler, uv);
  var translucency = 1.0;
  if (S_ALPHA_TEST || S_TRANSLUCENT) {
    translucency = textureSample(t_TextureTranslucency, materialSampler, uv).r;
  }
  let normalSample = textureSample(t_TextureNormal, materialSampler, uv).xyz;
  let roughness = textureSample(t_TextureRoughness, materialSampler, uv).r;
  let ao = textureSample(t_TextureAmbientOcclusion, materialSampler, uv).r;
  let tintMask = textureSample(t_TextureTintMask, materialSampler, uv).r;

  var m = Material_From(in);

  // The vertex colour: the material tint times the object's tint (and its alpha).
  let vertexColor = vec4f(material.g_flTintColor.rgb * inst.tint.rgb, inst.tint.a);
  m.Opacity = vertexColor.a;
  m.TintMask = tintMask;

  // The translucent and alpha-tested colour textures carry the translucency texture in alpha.
  if (S_ALPHA_TEST) {
    m.Opacity = translucency * m.Opacity;
    let rawOpacity = m.Opacity;
    m.Opacity = AdjustOpacityForAlphaToCoverage(m.Opacity, material.g_flAlphaTestReference.x, material.g_flAntiAliasedEdgeStrength.x, uv, vec2f(textureDimensions(t_TextureTranslucency, 0)));
    if (min(rawOpacity - 1.0 / 255.0, m.Opacity - 0.000001) < 0.0) {
      discard;
    }
  }

  m.Albedo = mix(color.rgb, color.rgb * vertexColor.rgb, tintMask);

  if (material.F_SELF_ILLUM.x > 0.5) {
    let selfIllumUv = material.g_vSelfIllumOffset.xy + uv + fract(time * material.g_vSelfIllumScrollSpeed.xy);
    let selfIllumMask = textureSample(t_TextureSelfIllum, materialSampler, selfIllumUv).rgb;
    let tintScaled = vec3f(pow(2.0, material.g_flSelfIllumBrightness.x)) * saturate(material.g_flSelfIllumScale.x) * StandardSrgbGammaToLinear(material.g_vSelfIllumTint.rgb);
    m.Emission = selfIllumMask * tintScaled;
    m.Emission = mix(m.Emission, m.Emission * m.Albedo, material.g_flSelfIllumAlbedoFactor.x);
  }

  m.AmbientOcclusion = ao;

  if (S_TRANSLUCENT) {
    m.Opacity *= translucency * material.g_flOpacityScale.x;
  }

  if (material.F_METALNESS_TEXTURE.x > 0.5) {
    m.Metalness = textureSample(t_TextureMetalness, materialSampler, uv).r;
  } else {
    m.Metalness = material.g_flMetalness.x;
  }

  var normalTs = DecodeNormal(normalSample);
  m.Roughness = pow(roughness, material.g_flRoughnessScaleFactor.x);
  if (material.F_SCALE_NORMAL_MAP.x > 0.5) {
    normalTs = normalize(mix(vec3f(0.0, 0.0, 1.0), normalTs, material.g_flNormalMapScaleFactor.x));
  }
  m.Normal = TransformNormal(normalTs, m.GeometricNormal, m.WorldTangentU, m.WorldTangentV);

  let shaded = ShadingModelStandard_ShadeAO(m, material.g_flAmbientOcclusionDirectDiffuse.x, material.g_flAmbientOcclusionDirectSpecular.x);

  // Opaque: the engine's post processing forces alpha 1; blended and alpha-to-coverage variants keep their opacity.
  var out: FragMrtOut;
  out.color = vec4f(shaded.rgb, select(1.0, shaded.a, S_TRANSLUCENT || S_ALPHA_TEST));
  // Alpha-tested surfaces keep roughness 1.0 in the MRT G-buffer (matching engine alpha-to-one) so foliage skips SSR.
  out.normals = PackNormalsRoughness(m.Normal, select(m.Roughness, 1.0, S_ALPHA_TEST));
  return out;
}

@fragment fn fs(in: VertexOut) -> @location(0) vec4f {
  let time = frame.timeParams.x;
  let uv = in.uv * material.g_vTexCoordScale.xy + material.g_vTexCoordOffset.xy + material.g_vTexCoordScrollSpeed.xy * time;

  // Depth-normals prepass fast path for non-alpha-tested standard surfaces: skip albedo, metalness, AO, tint and
  // self-illum texture fetches that DepthNormals_Output discards.
  if (S_MODE_DEPTH && !S_ALPHA_TEST) {
    let normalSample = textureSample(t_TextureNormal, materialSampler, uv).xyz;
    let roughness = textureSample(t_TextureRoughness, materialSampler, uv).r;
    var m = Material_From(in);
    var normalTs = DecodeNormal(normalSample);
    if (material.F_SCALE_NORMAL_MAP.x > 0.5) {
      normalTs = normalize(mix(vec3f(0.0, 0.0, 1.0), normalTs, material.g_flNormalMapScaleFactor.x));
    }
    let worldNormal = TransformNormal(normalTs, m.GeometricNormal, m.WorldTangentU, m.WorldTangentV);
    return DepthNormals_Output(worldNormal, pow(roughness, material.g_flRoughnessScaleFactor.x), 1.0);
  }

  return StandardEvaluate(in).color;
}

@fragment fn fsMrt(in: VertexOut) -> FragMrtOut {
  return StandardEvaluate(in);
}
`,
};
