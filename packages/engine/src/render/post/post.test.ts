import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  Bloom,
  Color,
  ColorGrading,
  Curve,
  CurveHandleMode,
  GameObject,
  PostProcessVolume,
  Scene,
  Sharpen,
  Tonemapping,
  TonemappingMode,
  TypeLibrary,
  Vector3,
  VolumetricFogVolume,
  applyComponentJson,
  serializeComponent,
  type Component,
} from "../../index.ts";
import {
  HISTOGRAM_BINS,
  adaptExposure,
  computeExposureTarget,
  evaluateGradingCurve,
  exposureOutput,
  GRADING_CURVE_FLOATS,
  histogramBin,
  histogramBinLuminance,
  packGradingCurve,
  temperatureToRgb,
} from "./post-math.ts";
import { PostProcessStack, getWeighted } from "./post-stack.ts";

const repo = (path: string) => fileURLToPath(new URL(`../../../../../${path}`, import.meta.url));

describe("Curve", () => {
  it("parses engine frame arrays and writes them back unchanged", () => {
    const json = [
      { x: 0, y: 0.5, in: 0, out: 0, mode: "Mirrored" },
      { x: 1, y: 1, in: 0, out: 0, mode: "Mirrored" },
    ];
    const curve = Curve.from(json);
    expect(curve.length).toBe(2);
    expect(curve.frames[0].mode).toBe(CurveHandleMode.Mirrored);
    expect(curve.toJson()).toEqual(json);
    expect(Curve.from(json)).toBe(curve);
  });

  it("keeps non-default ranges in the object form", () => {
    const curve = Curve.from({ rangex: "0,2", rangey: "0,10", frames: [{ x: 0, y: 0, in: 0, out: 0, mode: "Linear" }, { x: 1, y: 1, in: 0, out: 0, mode: "Linear" }] });
    expect(curve.evaluate(1)).toBeCloseTo(5);
    expect(curve.toJson()).toEqual({ rangex: "0,2", rangey: "0,10", frames: [{ x: 0, y: 0, in: 0, out: 0, mode: "Linear" }, { x: 1, y: 1, in: 0, out: 0, mode: "Linear" }] });
  });

  it("evaluates Hermite segments, clamps outside the frames and steps", () => {
    const ease = new Curve([Curve.frame(0, 0), Curve.frame(1, 1)]);
    expect(ease.evaluate(0.5)).toBeCloseTo(0.5);
    expect(ease.evaluate(0.25)).toBeCloseTo(3 * 0.25 ** 2 - 2 * 0.25 ** 3);
    expect(ease.evaluate(-1)).toBe(0);
    expect(ease.evaluate(2)).toBe(1);

    const stepped = new Curve([Curve.frame(0, 0.2, 0, 0, CurveHandleMode.Stepped), Curve.frame(1, 0.8)]);
    expect(stepped.evaluate(0.9)).toBe(0.2);
  });
});

describe("Color grading maths", () => {
  it("converts colour temperature like ColorGrading.shader", () => {
    const [r, g, b] = temperatureToRgb(6500);
    expect(r).toBe(1);
    expect(g).toBeCloseTo(0.39008157876901960784 * Math.log(65) - 0.63184144378862745098, 6);
    expect(b).toBeCloseTo(0.54320678911019607843 * Math.log(55) - 1.19625408914, 6);
    expect(temperatureToRgb(1000)[2]).toBe(0);
    expect(temperatureToRgb(40000)[2]).toBe(1);
    expect(temperatureToRgb(40000)[0]).toBeLessThan(1);
    expect(temperatureToRgb(500)).toEqual(temperatureToRgb(1000));
  });

  it("packs curves like ProcessCurve and evaluates them like GetYonCurve", () => {
    const json = [
      { x: 0, y: 0.1, in: 0.5, out: 0.5, mode: "Mirrored" },
      { x: 0.4, y: 0.6, in: -0.2, out: 1.2, mode: "Split" },
      { x: 1, y: 0.9, in: 0, out: 0, mode: "Mirrored" },
    ];
    const curve = Curve.from(json);
    const packed = new Float32Array(GRADING_CURVE_FLOATS);
    packGradingCurve(curve, packed, 0);

    expect(packed[20]).toBe(3);
    expect(packed[16]).toBeCloseTo(1 / 0.4);
    expect(packed[17]).toBeCloseTo(1 / 0.6);
    expect(packed[18]).toBe(0);
    for (const x of [-0.5, 0, 0.1, 0.3, 0.4, 0.55, 0.8, 1, 1.5])
      expect(evaluateGradingCurve(packed, 0, x)).toBeCloseTo(curve.evaluate(x), 5);
  });

  it("uses at most four frames", () => {
    const curve = new Curve([0, 0.2, 0.4, 0.6, 0.8].map((t) => Curve.frame(t, t)));
    const packed = new Float32Array(GRADING_CURVE_FLOATS);
    packGradingCurve(curve, packed, 0);
    expect(packed[20]).toBe(4);
  });
});

describe("Auto exposure", () => {
  const settings = { minimum: 1, maximum: 3, compensation: 0, rate: 1 };
  const histogramOf = (luminances: number[]) => {
    const h = new Uint32Array(HISTOGRAM_BINS);
    for (const l of luminances)
      h[histogramBin(l)]++;
    return h;
  };

  it("bins luminance on a log2 scale with a black bin", () => {
    expect(histogramBin(0)).toBe(0);
    expect(histogramBin(Number.NaN)).toBe(0);
    expect(histogramBin(1e9)).toBe(HISTOGRAM_BINS - 1);
    expect(histogramBin(1)).toBeGreaterThan(histogramBin(0.5));
    for (let bin = 1; bin < HISTOGRAM_BINS; bin++)
      expect(histogramBin(histogramBinLuminance(bin))).toBe(bin);
  });

  it("pins dark scenes at the maximum and bright scenes at the minimum", () => {
    expect(computeExposureTarget(histogramOf(Array(1000).fill(0.001)), settings)).toBe(3);
    expect(computeExposureTarget(histogramOf(Array(1000).fill(20)), settings)).toBe(1);
  });

  it("meters the median like the engine, so bright effects under half the screen leave exposure alone", () => {
    const open = { minimum: 0.01, maximum: 100, compensation: 0, rate: 1 };
    // A uniform frame lands on the key, 0.25 (engine: 0.5 -> 0.51, 4 -> 0.0625).
    for (const l of [0.05, 0.5, 4])
      expect(Math.log2(computeExposureTarget(histogramOf(Array(1000).fill(l)), open) * l / 0.25)).toBeCloseTo(0, 0);

    // 45% of the screen at 4 over near-black space: the median is space, floored (engine settles at 34.8).
    const mostlySpace = [...Array(550).fill(0.002), ...Array(450).fill(4)];
    expect(computeExposureTarget(histogramOf(mostlySpace), open)).toBeCloseTo(0.25 / 0.0072, 0);
    // 55% at 4: the bright pixels are now the median (engine 0.065).
    const mostlyBright = [...Array(450).fill(0.002), ...Array(550).fill(4)];
    expect(Math.log2(computeExposureTarget(histogramOf(mostlyBright), open) / 0.0625)).toBeCloseTo(0, 0);
  });

  it("adapts in stops: 1 per second up, 2 down, easing in near the target, and applies compensation afterwards", () => {
    expect(adaptExposure(1, 64, 1, 1)).toBeCloseTo(2);
    expect(adaptExposure(64, 1, 1, 1)).toBeCloseTo(16);
    expect(adaptExposure(1, 2, 1, 1)).toBeCloseTo(2 ** 0.4);
    expect(adaptExposure(1, 64, 2, 0.5)).toBeCloseTo(2);
    expect(adaptExposure(1, 3, 1, 1000)).toBeCloseTo(3);
    expect(exposureOutput(2, 1)).toBe(4);
    expect(exposureOutput(2, -1)).toBe(1);
  });

  it("falls back to 1 within the range with no data", () => {
    expect(computeExposureTarget(new Uint32Array(HISTOGRAM_BINS), { ...settings, minimum: 1.5, maximum: 2.2 })).toBe(1.5);
  });
});

describe("Post process stack", () => {
  it("weights the camera's effects then each containing volume by priority", () => {
    const scene = new Scene();
    const camera = new GameObject(true, "Camera", scene);
    const bloom = camera.addComponent(Bloom);
    bloom.strength = 1;
    bloom.tint = Color.white;

    const near = new GameObject(true, "Near Volume", scene);
    const nearVolume = near.addComponent(PostProcessVolume);
    nearVolume.priority = 5;
    nearVolume.blendDistance = 0;
    nearVolume.blendWeight = 0.5;
    near.addComponent(Bloom).strength = 3;

    const far = new GameObject(true, "Far Volume", scene);
    const farVolume = far.addComponent(PostProcessVolume);
    farVolume.priority = 1;
    farVolume.blendDistance = 0;
    farVolume.blendWeight = 1;
    const farBloom = far.addComponent(Bloom);
    farBloom.strength = 5;
    far.addComponent(Sharpen).scale = 0.5;

    const outside = new GameObject(true, "Outside Volume", scene);
    outside.worldPosition = new Vector3(10000, 0, 0);
    outside.addComponent(PostProcessVolume).blendDistance = 0;
    outside.addComponent(Bloom).strength = 100;

    const stack = new PostProcessStack();
    stack.collect(scene, camera, Vector3.zero);

    const group = stack.group(Bloom)!;
    expect(group.map((e) => e.effect)).toEqual([bloom, farBloom, near.getComponent(Bloom)]);
    expect(group.map((e) => e.weight)).toEqual([1, 1, 0.5]);
    // 0 -> 1 (camera, weight 1) -> 5 (far, weight 1) -> lerp(5, 3, 0.5) = 4.
    expect(getWeighted(group, (e) => e.strength, 0)).toBeCloseTo(4);
    expect(getWeighted(group, (e) => e.tint, Color.black).r).toBeCloseTo(1);
    expect(stack.group(Sharpen)!.length).toBe(1);
    expect(stack.count).toBe(2);
  });

  it("ramps a volume's weight over its blend distance", () => {
    const scene = new Scene();
    const go = new GameObject(true, "Volume", scene);
    const volume = go.addComponent(PostProcessVolume);
    volume.blendDistance = 50;
    volume.blendWeight = 1;
    expect(volume.test(Vector3.zero)).toBe(true);
    expect(volume.test(new Vector3(60, 0, 0))).toBe(false);
    expect(volume.getWeight(Vector3.zero)).toBe(1);
    expect(volume.getWeight(new Vector3(25, 0, 0))).toBeCloseTo(0.5);
  });

  it("only lerps between volumes when asked", () => {
    const scene = new Scene();
    const camera = new GameObject(true, "Camera", scene);
    camera.addComponent(Sharpen).scale = 2;
    const stack = new PostProcessStack();
    stack.collect(scene, camera, Vector3.zero);
    const group = stack.group(Sharpen)!;
    group[0].weight = 0.5;
    expect(getWeighted(group, (e) => e.scale, 0)).toBe(1);
    expect(getWeighted(group, (e) => e.scale, 0, true)).toBe(2);
  });
});

describe("Post process components", () => {
  it("use the engine's enum values and defaults", () => {
    expect(TonemappingMode.HableFilmic).toBe(1);
    expect(TonemappingMode.AgX).toBe(5);
    const tonemapping = new Tonemapping();
    expect(tonemapping.mode).toBe(TonemappingMode.HableFilmic);
    expect(new Sharpen().scale).toBe(2);
    expect(new ColorGrading().colorTempK).toBe(6500);
  });

  const postTypes = new Set([
    "Sandbox.Bloom", "Sandbox.Tonemapping", "Sandbox.Sharpen", "Sandbox.ColorGrading", "Sandbox.VolumetricFogVolume",
    "Sandbox.Vignette", "Sandbox.ChromaticAberration", "Sandbox.FilmGrain", "Sandbox.Blur", "Sandbox.Pixelate",
    "Sandbox.ColorAdjustments", "Sandbox.DepthOfField", "Sandbox.MotionBlur", "Sandbox.BlitOverlay", "Sandbox.PostProcessVolume",
  ]);

  const collect = (objects: Array<Record<string, unknown>>, out: Array<Record<string, unknown>>) => {
    for (const go of objects) {
      for (const c of (go.Components as Array<Record<string, unknown>> | undefined) ?? [])
        if (postTypes.has(c.__type as string))
          out.push(c);

      collect((go.Children as Array<Record<string, unknown>> | undefined) ?? [], out);
    }

    return out;
  };

  it("round-trips post-processing scene components unchanged", () => {
    const components: Array<Record<string, unknown>> = [
      { __type: "Sandbox.Bloom", __guid: "00000000-0000-4000-8000-000000000001", __enabled: true, Flags: 0, Mode: "Additive", Strength: 0.45, Threshold: 1.15, Gamma: 2.2 },
      { __type: "Sandbox.Tonemapping", __guid: "00000000-0000-4000-8000-000000000002", __enabled: true, Flags: 0, Mode: "AgX", ExposureBias: 0.25 },
      { __type: "Sandbox.Sharpen", __guid: "00000000-0000-4000-8000-000000000003", __enabled: true, Flags: 0, Scale: 1.5 },
      { __type: "Sandbox.ColorGrading", __guid: "00000000-0000-4000-8000-000000000004", __enabled: true, Flags: 0, ColorTempK: 6500 },
    ];
    for (const json of components) {
      const component = TypeLibrary.create<Component>(json.__type as string)!;
      expect(component).toBeTruthy();
      component.id = json.__guid as string;
      component.flags = (json.Flags as number) ?? 0;
      applyComponentJson(component, json, null);
      const written = serializeComponent(component);
      const parsed = JSON.parse(JSON.stringify(written)) as Record<string, unknown>;
      for (const [k, v] of Object.entries(json))
        expect(parsed[k]).toEqual(v);
    }
  });

  it("reads the fog volume's bounds", () => {
    const fog = new VolumetricFogVolume();
    applyComponentJson(fog, { Bounds: { Mins: "-30000,-30000,-30000", Maxs: "30000,30000,30000" }, Strength: 0.02 }, null);
    expect(fog.bounds.maxs.x).toBe(30000);
    expect(fog.strength).toBe(0.02);
    expect(serializeComponent(fog).Bounds).toEqual({ Mins: "-30000,-30000,-30000", Maxs: "30000,30000,30000" });
  });
});
