import { ShaderRegistry, type ShaderDefinition } from "@radianengine/engine/client";

/**
 * Clean PBR + Snell screen-space optical refraction shader for the Radian Sandbox demo.
 * Supports full metallic/roughness PBR, HDR emission, and live per-object `Refract` combo triggering
 * (demonstrating `triggerAttributes` + `needsSceneColor` + `SceneColor_Sample`).
 */
export const RadianDemoPbrShader: ShaderDefinition = {
  name: "shaders/radian_demo_pbr.shader",
  mrtFragment: true,
  params: [
    { name: "BaseColor", default: [0.22, 0.25, 0.32, 1] },
    { name: "Roughness", default: 0.28 },
    { name: "Metalness", default: 0.8 },
    { name: "EmissiveColor", default: [0.9, 0.64, 0.25, 0] },
  ],
  textures: [],
  attributes: [
    { name: "Refract", size: 1, default: 0 },
  ],
  combos: [
    {
      feature: "F_OPTICAL_REFRACT",
      triggerAttributes: [{ name: "Refract", gt: 0.001 }],
      apply: {
        translucent: true,
        needsSceneColor: true,
        blend: "opaque",
        depthWrite: true,
        castShadows: false,
      },
    },
  ],
  source: /* wgsl */ `
fn DemoSrgbToLinear(c: vec3f) -> vec3f {
  return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045));
}

fn DemoEvaluate(in: VertexOut) -> FragMrtOut {
  let inst = instances[in.instance];
  var m = Material_From(in);
  m.Albedo = DemoSrgbToLinear(material.BaseColor.rgb) * inst.tint.rgb;
  m.Roughness = clamp(material.Roughness.x, 0.04, 0.98);
  m.Metalness = clamp(material.Metalness.x, 0.0, 1.0);
  m.AmbientOcclusion = 1.0;
  m.Opacity = 1.0;
  m.Emission = DemoSrgbToLinear(material.EmissiveColor.rgb) * material.EmissiveColor.w;

  let shaded = ShadingModelStandard_Shade(m);
  var out: FragMrtOut;
  out.color = shaded;
  out.normals = PackNormalsRoughness(m.Normal, m.Roughness);

  if (S_OPTICAL_REFRACT) {
    let refractAmount = clamp(attr_Refract(inst), 0.0, 1.0);
    let viewDir = normalize(-in.worldPos);
    let ndotv = max(dot(m.Normal, viewDir), 0.0);
    let fresnel = pow(1.0 - ndotv, 3.0);

    let screenUv = in.position.xy * frame.viewport.zw;
    let refr = refract(-viewDir, m.Normal, 1.0 / 1.38);
    let offset = (refr.xy - (-viewDir).xy) * 0.075 * refractAmount;
    let disp = offset * 0.18;

    let bgR = SceneColor_Sample(clamp(screenUv + offset + disp, vec2f(0.002), vec2f(0.998))).r;
    let bgG = SceneColor_Sample(clamp(screenUv + offset, vec2f(0.002), vec2f(0.998))).g;
    let bgB = SceneColor_Sample(clamp(screenUv + offset - disp, vec2f(0.002), vec2f(0.998))).b;
    let refracted = vec3f(bgR, bgG, bgB);

    let rimTint = mix(vec3f(0.92, 0.72, 0.35), vec3f(0.45, 0.76, 1.0), 0.45) * fresnel * 1.15;
    let glass = refracted * mix(vec3f(1.0), m.Albedo * 1.4 + vec3f(0.35), 0.25) + rimTint + m.Emission;
    out.color = vec4f(mix(shaded.rgb, glass, refractAmount), 1.0);
  }

  return out;
}

@fragment fn fs(in: VertexOut) -> @location(0) vec4f {
  if (S_MODE_DEPTH) {
    let m = Material_From(in);
    return DepthNormals_Output(m.Normal, clamp(material.Roughness.x, 0.04, 0.98), 1.0);
  }
  return DemoEvaluate(in).color;
}

@fragment fn fsMrt(in: VertexOut) -> FragMrtOut {
  return DemoEvaluate(in);
}
`,
};

export function registerDemoShaders(): void {
  ShaderRegistry.register(RadianDemoPbrShader);
}
