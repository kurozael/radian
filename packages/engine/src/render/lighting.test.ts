import { describe, expect, it } from "vitest";
import {
  calculateCascadeHardness,
  calculateFarPlaneScale,
  calculateSplitDistances,
  cascadeBiasScale,
  cascadeSelectionRadius,
  cascadeTexelSize,
  CASCADE_CASTER_EXTENSION,
  computeCascades,
  defaultShadowSettings,
  type Cascade,
  type CascadeLight,
  type CascadeView,
} from "./shadows.ts";
import { coefficientIndex, filterCoefficients, filterTapCount, GGXFilterType, ENVMAP_MIP_COUNT } from "./envmap-coeffs.ts";
import { compareDraws, type SortableDraw } from "./draw-order.ts";
import { BINNED_LIGHT_FLOATS, lightRenderColor, packBinnedLight, temperatureColor } from "./light-packing.ts";

/** A camera at `position` looking along +X with the engine's 60 degree horizontal FOV at 16:9. */
function forwardView(position = { x: 0, y: 0, z: 0 }): CascadeView {
  const tanHalfX = Math.tan((60 * Math.PI) / 360);
  return { position, forward: { x: 1, y: 0, z: 0 }, left: { x: 0, y: 1, z: 0 }, up: { x: 0, y: 0, z: 1 }, tanHalfX, tanHalfY: tanHalfX / (16 / 9), zNear: 10 };
}

/** A sun shining straight down (+X right... any orthonormal basis with forward -Z). */
const downLight: CascadeLight = { forward: { x: 0, y: 0, z: -1 }, right: { x: 0, y: -1, z: 0 }, up: { x: 1, y: 0, z: 0 } };

describe("cascade splits (ShadowMapper.CalculateSplitDistances)", () => {
  it("ends at the far plane and increases", () => {
    const splits = new Float64Array(4);
    calculateSplitDistances(splits, 4, 15000, 0.91);
    expect(splits[3]).toBeCloseTo(1, 10);
    for (let i = 1; i < 4; i++)
      expect(splits[i]).toBeGreaterThan(splits[i - 1]);
  });

  it("is uniform at lambda 0 and logarithmic at lambda 1", () => {
    const uniform = new Float64Array(3);
    calculateSplitDistances(uniform, 3, 3001, 0);
    expect(uniform[0] * 3001).toBeCloseTo(1 + 3000 / 3, 6);

    const log = new Float64Array(2);
    calculateSplitDistances(log, 2, 10000, 1);
    expect(log[0] * 10000).toBeCloseTo(100, 6);
  });
});

describe("cascade far plane and hardness", () => {
  it("leaves the far plane alone at a 180 degree FOV and shrinks it for a wide diagonal", () => {
    expect(calculateFarPlaneScale(180, 1)).toBeCloseTo(1, 10);
    expect(calculateFarPlaneScale(60, 1.3)).toBeLessThan(1);
  });

  it("keeps default hardness at 1 for every cascade", () => {
    expect(calculateCascadeHardness(0, 1, 3)).toBe(1);
    expect(calculateCascadeHardness(0, 8, 3)).toBe(1);
    expect(calculateCascadeHardness(1, 0.5, 3)).toBeCloseTo(2.5, 10);
    expect(calculateCascadeHardness(1, 8, 3)).toBeCloseTo(4.5, 10);
  });
});

describe("computeCascades (ShadowMapper.GetCascades)", () => {
  it("fits growing spheres along the view and pulls the shadow camera back toward the light", () => {
    const out: Cascade[] = [];
    const count = computeCascades(out, forwardView(), downLight, 3, 15000, 0.91, 2048);
    expect(count).toBe(3);

    for (let i = 0; i < count; i++) {
      const c = out[i];
      expect(c.width).toBe(c.sphereRadius * 2);
      expect(c.far).toBe(c.sphereRadius * 2 + CASCADE_CASTER_EXTENSION);
      // The camera sits above the sphere center along -light.forward, within one texel of exact.
      const texel = c.width / 2048;
      expect(c.originZ - c.sphereZ).toBeCloseTo(c.sphereRadius + CASCADE_CASTER_EXTENSION, 6);
      expect(Math.abs(c.originX - c.sphereX)).toBeLessThanOrEqual(texel);
      expect(Math.abs(c.originY - c.sphereY)).toBeLessThanOrEqual(texel);
      if (i > 0) {
        expect(c.sphereRadius).toBeGreaterThan(out[i - 1].sphereRadius);
        expect(c.sphereX).toBeGreaterThan(out[i - 1].sphereX);
      }
    }
  });

  it("snaps the shadow camera to whole texels in light space", () => {
    const out: Cascade[] = [];
    computeCascades(out, forwardView({ x: 1234.567, y: -890.123, z: 55 }), downLight, 1, 15000, 0.91, 2048);
    const c = out[0];
    const texel = c.width / 2048;
    const right = -c.originY;
    const up = c.originX;
    expect(Math.abs(right / texel - Math.round(right / texel))).toBeLessThan(1e-6);
    expect(Math.abs(up / texel - Math.round(up / texel))).toBeLessThan(1e-6);
  });

  it("keeps cascade sizes independent of the camera position", () => {
    const a: Cascade[] = [];
    const b: Cascade[] = [];
    computeCascades(a, forwardView(), downLight, 2, 15000, 0.91, 2048);
    computeCascades(b, forwardView({ x: 98765.4, y: 4321.5, z: -777 }), downLight, 2, 15000, 0.91, 2048);
    expect(b[1].sphereRadius).toBe(a[1].sphereRadius);
  });

  it("stretches the per-cascade caster capture window when casterExtension is scaled", () => {
    const out: Cascade[] = [];
    const scale = 4;
    const ext = CASCADE_CASTER_EXTENSION * scale;
    const count = computeCascades(out, forwardView(), downLight, 3, 15000 * scale, 0.91, 2048, ext);
    expect(count).toBe(3);
    for (let i = 0; i < count; i++) {
      const c = out[i];
      expect(c.far).toBe(c.sphereRadius * 2 + ext);
      expect(c.originZ - c.sphereZ).toBeCloseTo(c.sphereRadius + ext, 6);
    }
  });

  it("shrinks all but the last selection sphere by a PCF margin and scales bias by texel size", () => {
    const out: Cascade[] = [];
    computeCascades(out, forwardView(), downLight, 2, 15000, 0.91, 2048);
    expect(cascadeSelectionRadius(out[0], 0, 2, 2048)).toBeCloseTo(out[0].sphereRadius * (1 - 8 / 2048), 10);
    expect(cascadeSelectionRadius(out[1], 1, 2, 2048)).toBe(out[1].sphereRadius);
    expect(cascadeBiasScale(out[0], out[0])).toBe(1);
    expect(cascadeBiasScale(out[1], out[0])).toBeGreaterThan(1);
    expect(cascadeTexelSize(out[0], 2048)).toBeCloseTo(out[0].width / 2048, 10);
    expect(defaultShadowSettings().localMaxVramBytes).toBe(32 * 1024 * 1024);
  });
});

describe("envmap filter coefficients (envmap_filtering.hlsl)", () => {
  for (const type of [GGXFilterType.Fast, GGXFilterType.Quality]) {
    const taps = filterTapCount(type);
    const table = filterCoefficients(type);

    it(`has the coeffs[7][5][3 * ${taps} / 4] float4 layout`, () => {
      expect(table.length).toBe(ENVMAP_MIP_COUNT * 5 * ((3 * taps) / 4) * 4);
    });

    it(`stores unit tap directions for every filtered mip (${taps} taps)`, () => {
      for (let mip = 1; mip < ENVMAP_MIP_COUNT; mip++) {
        for (let axis = 0; axis < 3; axis++) {
          for (let superTap = 0; superTap < taps / 4; superTap++) {
            for (let sub = 0; sub < 4; sub++) {
              const x = table[coefficientIndex(taps, mip, 0, axis, superTap) + sub];
              const y = table[coefficientIndex(taps, mip, 1, axis, superTap) + sub];
              const z = table[coefficientIndex(taps, mip, 2, axis, superTap) + sub];
              expect(Math.hypot(x, y, z)).toBeCloseTo(1, 6);
            }
          }
        }
      }
    });
  }
});

describe("draw order", () => {
  const draw = (translucent: boolean, sortKey: number, distance: number): SortableDraw => ({ translucent, sortKey, distance });

  it("draws opaque by batching key, then translucent back to front", () => {
    const draws = [draw(true, 1, 100), draw(false, 9, 5), draw(true, 2, 500), draw(false, 3, 900), draw(true, 3, 300)];
    draws.sort(compareDraws);
    expect(draws.map((d) => [d.translucent, d.translucent ? d.distance : d.sortKey])).toEqual([
      [false, 3],
      [false, 9],
      [true, 500],
      [true, 300],
      [true, 100],
    ]);
  });

  it("orders equally distant translucent draws by key so batches stay stable", () => {
    const draws = [draw(true, 7, 50), draw(true, 2, 50)];
    draws.sort(compareDraws);
    expect(draws[0].sortKey).toBe(2);
  });
});

describe("light packing (LightBinnerFeature.Pack)", () => {
  /** Shadows/Obsolete.hlsl CalculateDistanceFalloff. */
  function falloff(distSq: number, linear: number, quadratic: number, bias: number): number {
    const d2 = Math.max(distSq, 1);
    const dot = Math.sqrt(d2) * linear + d2 * quadratic;
    return Math.min(Math.max(1 / dot - bias, 0), 1);
  }

  it("falls off to exactly zero at the radius", () => {
    const out = new Float32Array(BINNED_LIGHT_FLOATS);
    packBinnedLight(out, 0, { x: 0, y: 0, z: 0 }, null, 400, 1, 0, 0);
    expect(out[13]).toBeCloseTo(1e-4, 10);
    expect(falloff(400 * 400, out[12], out[13], out[14])).toBeCloseTo(0, 5);
    expect(falloff(100 * 100, out[12], out[13], out[14])).toBeCloseTo(1 - 10000 / 160000, 4);
    expect(out[16]).toBe(0);
    expect(out[17]).toBe(-1);
  });

  it("keeps a point light's linear term and still falls off to zero at the radius", () => {
    // A ParticleLightRenderer light: LinearAttenuation 1, quadratic at the ScenePointLight default.
    const out = new Float32Array(BINNED_LIGHT_FLOATS);
    packBinnedLight(out, 0, { x: 0, y: 0, z: 0 }, null, 4000, 1, 0, 0, 1);
    expect(out[12]).toBe(1);
    expect(out[13]).toBeCloseTo(1e-4, 10);
    expect(falloff(4000 * 4000, out[12], out[13], out[14])).toBeCloseTo(0, 5);
    expect(falloff(200 * 200, out[12], out[13], out[14])).toBeCloseTo(1 / (200 + 4) - 1 / (4000 + 1600), 4);
  });

  it("packs spot cones as cosines of the half angles", () => {
    const out = new Float32Array(BINNED_LIGHT_FLOATS);
    packBinnedLight(out, 0, { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, 500, 1, 15, 45);
    expect(out[16]).toBeCloseTo(Math.cos(Math.PI / 12), 6);
    expect(out[17]).toBeCloseTo(Math.cos(Math.PI / 4), 6);
    expect(out[18]).toBeCloseTo(1 / (out[16] - out[17]), 3);
  });
});

describe("light color (Light.ApplyLightColor)", () => {
  it("leaves the tint unchanged at 6500 K", () => {
    const out = new Float32Array(3);
    lightRenderColor(out, 0, { r: 0.5, g: 0.25, b: 1 }, 2, 6500);
    expect([...out]).toEqual([1, 0.5, 2].map((v) => Math.fround(v)));
  });

  it("warms low temperatures and cools high ones", () => {
    const warm = temperatureColor(2000);
    const cool = temperatureColor(12000);
    expect(warm[0]).toBeGreaterThan(warm[2]);
    expect(cool[2]).toBeGreaterThan(cool[0]);
  });
});
