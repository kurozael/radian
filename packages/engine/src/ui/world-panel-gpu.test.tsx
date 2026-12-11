import { describe, expect, it } from "vitest";
import { panelTexelDensity, panelTextureScale } from "./world-panel-gpu.ts";
import { panelToScreen, perspectiveTimesCamera } from "./world-panel.ts";

/** Clip space of a view-space point (x right, y up, z ahead) for a camera with focal scale `f` (reverse-Z, near 1). */
function clipOf(x: number, y: number, z: number, f: number): [number, number, number, number] {
  return [f * x, f * y, 1, z];
}

/** The density estimate's input: origin, +right and +down corners of a panel given in view space. */
function corners(origin: number[], right: number[], down: number[], f: number): Float64Array {
  return Float64Array.from([...clipOf(origin[0], origin[1], origin[2], f), ...clipOf(right[0], right[1], right[2], f), ...clipOf(down[0], down[1], down[2], f)]);
}

/** Brute force: the largest screen pixels per layout pixel over the visible part of the panel, by finite differences. */
function bruteDensity(origin: number[], right: number[], down: number[], f: number, width: number, height: number, layoutWidth: number, layoutHeight: number): number {
  const screen = (u: number, v: number): [number, number] | null => {
    const p = [0, 1, 2].map((i) => origin[i] + (right[i] - origin[i]) * u + (down[i] - origin[i]) * v);
    if (p[2] < 1)
      return null;

    const nx = (f * p[0]) / p[2];
    const ny = (f * p[1]) / p[2];
    if (Math.abs(nx) > 1 || Math.abs(ny) > 1)
      return null;

    return [(nx * 0.5 + 0.5) * width, (0.5 - ny * 0.5) * height];
  };
  let best = 0;
  const steps = 400;
  const e = 1e-4;
  for (let i = 0; i <= steps; i++) {
    for (let j = 0; j <= steps; j++) {
      const u = i / steps, v = j / steps;
      const s = screen(u, v);
      const su = screen(u + e, v);
      const sv = screen(u, v + e);
      if (!s || !su || !sv)
        continue;

      best = Math.max(best, Math.hypot(su[0] - s[0], su[1] - s[1]) / e / layoutWidth, Math.hypot(sv[0] - s[0], sv[1] - s[1]) / e / layoutHeight);
    }
  }

  return best;
}

describe("world panel texture density", () => {
  it("is screen pixels per layout pixel for a panel filling the view head on", () => {
    // At depth 10 with focal 1 the view spans -10..10; the panel covers it exactly.
    const clip = corners([-10, 10, 10], [10, 10, 10], [-10, -10, 10], 1);
    expect(panelTexelDensity(clip, 2000, 1000, 1000, 500)).toBeCloseTo(2, 6);
  });

  it("takes the nearest visible point of a tilted panel", () => {
    // A floor panel seen at a grazing angle: near edge at depth 2, far edge at depth 40.
    const origin = [-30, -3, 40], right = [30, -3, 40], down = [-30, -3, 2];
    const clip = corners(origin, right, down, 1.2);
    const expected = bruteDensity(origin, right, down, 1.2, 1920, 1080, 2000, 2000);
    expect(expected).toBeGreaterThan(0);
    expect(panelTexelDensity(clip, 1920, 1080, 2000, 2000)).toBeCloseTo(expected, 1);
  });

  it("only counts the part in front of the camera", () => {
    // The panel runs from behind the eye to depth 20; the visible part is clipped at the near plane.
    const origin = [-5, -2, 20], right = [5, -2, 20], down = [-5, -2, -20];
    const clip = corners(origin, right, down, 1);
    const density = panelTexelDensity(clip, 1000, 1000, 500, 500);
    // The peak sits exactly on the near plane, which a sampling grid only approaches from inside.
    const sampled = bruteDensity(origin, right, down, 1, 1000, 1000, 500, 500);
    expect(Number.isFinite(density)).toBe(true);
    expect(density).toBeGreaterThanOrEqual(sampled * 0.999);
    expect(density).toBeLessThan(sampled * 1.15);
  });

  it("is zero for panels out of view", () => {
    expect(panelTexelDensity(corners([-5, 5, -10], [5, 5, -10], [-5, -5, -10], 1), 1000, 1000, 100, 100)).toBe(0);
    expect(panelTexelDensity(corners([50, 5, 10], [60, 5, 10], [50, -5, 10], 1), 1000, 1000, 100, 100)).toBe(0);
  });
});

describe("world panel texture scale", () => {
  it("rounds the density up to a power of two", () => {
    expect(panelTextureScale(0.3, 512, 512, 4096)).toBe(0.5);
    expect(panelTextureScale(1, 512, 512, 4096)).toBe(1);
    expect(panelTextureScale(1.1, 512, 512, 4096)).toBe(2);
  });

  it("caps the longer side at the size limit and the scale at 4", () => {
    expect(panelTextureScale(2.1, 2000, 1000, 2048)).toBeCloseTo(2048 / 2000, 9);
    expect(panelTextureScale(100, 64, 64, 8192)).toBe(4);
  });

  it("keeps a few texels for panels far away", () => {
    expect(panelTextureScale(1e-5, 1000, 500, 2048) * 1000).toBeCloseTo(16, 9);
  });
});

describe("world panel hit-test transform", () => {
  /** Map (x, y, 0) through a column-major 4x4 and divide by w. */
  function apply(m: Float64Array, x: number, y: number): [number, number] {
    const w = m[3] * x + m[7] * y + m[15];
    return [(m[0] * x + m[4] * y + m[12]) / w, (m[1] * x + m[5] * y + m[13]) / w];
  }

  it("projects like the CSS perspective container and camera element", () => {
    const width = 1600, height = 900, perspective = 700;
    // Camera looking down -Z in CSS space (the camera element's rotation is identity here).
    const camera = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, width / 2, height / 2, perspective, 1]);
    const projection = new Float64Array(16);
    perspectiveTimesCamera(width, height, perspective, camera, projection);
    // A panel 2 units per layout pixel, 1400 units ahead and 300 to the right, facing the camera.
    const panel = Float64Array.from([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, 300, 0, -1400, 1]);
    const screen = new Float64Array(16);
    panelToScreen(projection, panel, screen);
    const [x, y] = apply(screen, 0, 0);
    expect(x).toBeCloseTo(width / 2 + (300 * perspective) / 1400, 9);
    expect(y).toBeCloseTo(height / 2, 9);
    const [x2] = apply(screen, 100, 0);
    expect(x2 - x).toBeCloseTo((200 * perspective) / 1400, 9);
  });
});
