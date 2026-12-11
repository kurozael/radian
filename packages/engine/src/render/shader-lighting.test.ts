import { describe, expect, it } from "vitest";
import { LightType } from "./light-packing.ts";
import { LIGHTING_WGSL } from "./shaders/lighting.ts";
import { depthChainResolveHalfWgsl } from "./shaders/ssr.ts";

describe("binned directional lights (vr_lighting.fxc ComputeDirectLightingForLight)", () => {
  it("are shadowed by the sun's cascades", () => {
    // They have no shadow map of their own; engine samples the sun's CSM for them.
    const start = LIGHTING_WGSL.indexOf("fn ComputeDirectLightingForLight(");
    expect(start).toBeGreaterThanOrEqual(0);
    const body = LIGHTING_WGSL.slice(start, LIGHTING_WGSL.indexOf("fn ComputeDirectionalLight(", start));
    const branch = body.indexOf(`if (lightType == ${LightType.Directional} && DirectionalLightCascadeCount() > 0) {`);
    expect(branch).toBeGreaterThan(0);
    const sample = body.indexOf("shadowScalar = DirectionalLightShadow_GetVisibilityWithOffset(", branch);
    expect(sample).toBeGreaterThan(branch);
    expect(sample).toBeLessThan(body.indexOf("if (shadowScalar <= 0.0)"));
  });
});

describe("half-resolution depth chain resolve shader", () => {
  it("writes only mip 1 without full-res writes or workgroup barriers", () => {
    const single = depthChainResolveHalfWgsl(false);
    const msaa = depthChainResolveHalfWgsl(true);
    expect(single).toContain("var SourceDepth: texture_depth_2d;");
    expect(msaa).toContain("var SourceDepth: texture_depth_multisampled_2d;");
    expect(single).toContain("fn resolveHalf(");
    expect(single).toContain("DestMip1");
    expect(single).not.toContain("DestMip0");
    expect(single).not.toContain("workgroupBarrier");
  });
});
