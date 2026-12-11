import { describe, expect, it } from "vitest";
import { BasePostProcess, BlitMode, GameObject, Material, RenderStage, Scene, Vector3, type PostProcessContext } from "../index.ts";
import { blendStateFor, ShaderRegistry, type ShaderDefinition } from "./shader-registry.ts";
import { HISTOGRAM_BINS, histogramBin } from "./post/post-math.ts";
import { ExposureState, TonemappingEffect } from "./post/tonemapping.ts";

/** A custom effect that blits twice with different attribute values, like an engine `BasePostProcess.Render`. */
class TwoBlits extends BasePostProcess {
  /** The material both blits draw. */
  material = Material.create("two blits", "shaders/test_post.shader");

  /** Blit at two stages, changing an attribute in between. */
  override render(): void {
    this.attributes.set("amount", 0.25);
    this.blit(BlitMode.withBackbuffer(this.material, RenderStage.AfterPostProcess, 50), "First");
    this.attributes.set("amount", 0.75);
    this.attributes.set("tint", new Vector3(1, 0, 0));
    this.blitSimple(this.material, RenderStage.AfterUI, 10, "Second");
  }
}

describe("post process blits", () => {
  it("collects each blit with its attributes as they were when scheduled", () => {
    const scene = new Scene();
    const effect = new GameObject(true, "Camera", scene).addComponent(TwoBlits);
    const context: PostProcessContext = { camera: null, components: [{ effect, weight: 1 }], blits: [] };

    effect.build(context);

    expect(context.blits.map((b) => [b.debugName, b.mode.renderStage, b.mode.order, b.mode.wantsBackbuffer])).toEqual([
      ["First", RenderStage.AfterPostProcess, 50, true],
      ["Second", RenderStage.AfterUI, 10, false],
    ]);
    expect(context.blits[0].attributes.get("amount")).toBe(0.25);
    expect(context.blits[0].attributes.get("tint")).toBeUndefined();
    expect(context.blits[1].attributes.get("amount")).toBe(0.75);
  });

  it("clears the effect's attributes before every build and skips blits without a material", () => {
    const scene = new Scene();
    const effect = new GameObject(true, "Camera", scene).addComponent(TwoBlits);
    const context: PostProcessContext = { camera: null, components: [{ effect, weight: 1 }], blits: [] };
    effect.build(context);
    effect.material = null as unknown as Material;
    context.blits.length = 0;

    effect.build(context);

    expect(context.blits).toEqual([]);
  });
});

describe("shader kinds", () => {
  const attributes: ShaderDefinition["attributes"] = [{ name: "SkySeed", size: 1, default: 17 }, { name: "BandColor", size: 3, default: [1, 1, 1] }];

  it("compiles a sky shader with the sky vertex stage and its object after the material textures", () => {
    const info = ShaderRegistry.register({ name: "shaders/test_sky.shader", kind: "sky", params: [], textures: [{ name: "Stars", colorSpace: "srgb", fallback: "black" }], attributes, source: "" });
    expect(info.code).toContain("@group(1) @binding(3) var<uniform> skyObject: Instance;");
    expect(info.code).toContain("fn SkyDirectionWs(in: SkyVertexOut)");
    expect(info.code).toContain("fn attr_SkySeed(inst: Instance) -> f32");
    expect(info.code).not.toContain("struct VertexIn");
  });

  it("compiles a post process shader with the post bindings and no mesh stage", () => {
    const info = ShaderRegistry.register({ name: "shaders/test_post.shader", kind: "postprocess", params: [{ name: "GlowStrength", default: 1 }], textures: [], attributes, source: "" });
    expect(info.code).toContain("@group(0) @binding(0) var<uniform> frame: PostFrame;");
    expect(info.code).toContain("@group(0) @binding(2) var<storage, read> postObject: Instance;");
    expect(info.code).toContain("var g_tColorBuffer: texture_2d<f32>;");
    expect(info.code).toContain("fn Depth_GetLinear(pixel: vec2f) -> f32");
    expect(info.code).not.toContain("ShadingModelStandard_Shade");
  });

  it("turns off WGSL's derivative uniformity check, which HLSL does not have", () => {
    const info = ShaderRegistry.register({ name: "shaders/test_mesh.shader", params: [], textures: [], attributes: [], source: "" });
    expect(info.code.startsWith("diagnostic(off, derivative_uniformity);")).toBe(true);
  });
});

describe("unfogged shaders", () => {
  const base: ShaderDefinition = { name: "shaders/test_fog.shader", params: [], textures: [], attributes: [], source: "" };

  it("leaves fogged shaders' blending alone", () => {
    expect(blendStateFor(base)).toBeUndefined();
    expect(blendStateFor({ ...base, blend: "additive" })?.alpha).toEqual({ srcFactor: "one", dstFactor: "one" });
  });

  it("writes zero fog weight for opaque pixels and scales it by coverage for blended ones", () => {
    expect(blendStateFor({ ...base, fog: false })).toEqual({ color: { srcFactor: "one", dstFactor: "zero" }, alpha: { srcFactor: "zero", dstFactor: "zero" } });
    expect(blendStateFor({ ...base, fog: false, blend: "premultiplied" })?.alpha).toEqual({ srcFactor: "zero", dstFactor: "one-minus-src-alpha" });
    expect(blendStateFor({ ...base, fog: false, blend: "translucent" })?.color).toEqual({ srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" });
    expect(blendStateFor({ ...base, fog: false, blend: "additive" })?.alpha).toEqual({ srcFactor: "zero", dstFactor: "one" });
  });
});

describe("sky cubemap baking and exposure persistence", () => {
  it("emits a cubemap bake compute shader and skyBakedCube binding when bakeSource is set", () => {
    const info = ShaderRegistry.register({
      name: "shaders/test_baked_sky.shader",
      kind: "sky",
      params: [],
      textures: [],
      attributes: [{ name: "Seed", size: 1, default: 1 }],
      bakeSize: 256,
      bakeSource: "fn bakeSky(dir: vec3f) -> vec4f { return vec4f(dir * 0.5 + 0.5, 1.0); }",
      source: "@fragment fn fs(in: SkyVertexOut) -> @location(0) vec4f { return textureSampleLevel(skyBakedCube, materialSampler, SkyDirectionWs(in), 0.0); }",
    });
    expect(info.code).toContain("var skyBakedCube: texture_cube<f32>;");
    expect(info.bakeCode).toContain("var skyBakeOutput: texture_storage_2d_array<rgba16float, write>;");
    expect(info.bakeCode).toContain("let size = textureDimensions(skyBakeOutput).x;");
  });

  it("keeps per-camera exposure settings across post-processing toggles without resetting to 1", () => {
    const histogramOf = (luminances: number[]) => {
      const h = new Uint32Array(HISTOGRAM_BINS);
      for (const l of luminances)
        h[histogramBin(l)]++;
      return h;
    };
    const state = new ExposureState();
    const dark = histogramOf(Array(1000).fill(0.001));
    const bright = histogramOf(Array(1000).fill(0.5));
    const camSettings = { minimum: 1.5, maximum: 2.2, compensation: 0, rate: 1 };

    state.settings = camSettings;
    state.histogram = dark;
    expect(TonemappingEffect.updateExposure(state, state.settings, 0.016)).toBeCloseTo(2.2, 5);
    expect(state.initialized).toBe(true);

    state.histogram = bright;
    const adapted = TonemappingEffect.updateExposure(state, state.settings, 0.5);
    expect(adapted).toBeGreaterThan(1.5);
    expect(adapted).toBeLessThan(2.2);

    state.settings = null;
    expect(TonemappingEffect.updateExposure(state, state.settings, 0.016)).toBe(1);
    expect(state.initialized).toBe(false);
  });
});
