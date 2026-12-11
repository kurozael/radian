import { describe, expect, it } from "vitest";
import {
  capLocalShadowResolution,
  clipPlanes,
  computeBiasScale,
  cubemapFace,
  cubeShadowClip,
  getDesiredResolution,
  isLocalShadowOversized,
  LOCAL_SHADOW_DEFAULT_VRAM_BUDGET_BYTES,
  LOCAL_SHADOW_DEPTH_FORMAT,
  localShadowVramBytes,
  shadowTextureMatrix,
  sphereInPlanes,
  spotShadowClip,
  transformPoint,
} from "./local-shadows.ts";

/** Determinant of the (x, y, w) rows' linear part: the same sign as the camera's keeps triangle winding. */
function windingSign(m: Float32Array): number {
  const r = (row: number) => [m[row], m[4 + row], m[8 + row]];
  const [a, b, c] = [r(0), r(1), r(3)];
  return Math.sign(a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]));
}

/** The main camera's mapping (+X forward, +Y left, +Z up): x = -y, y = z, w = x. */
const CAMERA_WINDING = -1;

describe("local light shadow maths", () => {
  it("picks the engine's resolutions and bias scales", () => {
    expect(getDesiredResolution(1, 1920)).toBe(1024);
    expect(getDesiredResolution(0.01, 1920)).toBe(128);
    expect(getDesiredResolution(0.1, 1920)).toBe(512);
    expect(computeBiasScale(45, 1024)).toBeCloseTo(1);
    expect(computeBiasScale(45, 512)).toBe(1);
    expect(computeBiasScale(30, 1024)).toBeCloseTo(Math.tan(Math.PI / 6));
  });

  it("projects a spot light's cone onto its shadow map with reverse-Z depth", () => {
    const light = { x: 100, y: -50, z: 20 };
    const forward = { x: 1, y: 0, z: 0 }, left = { x: 0, y: 1, z: 0 }, up = { x: 0, y: 0, z: 1 };
    const clip = spotShadowClip(new Float32Array(16), light, forward, left, up, 45, 500);
    expect(windingSign(clip)).toBe(CAMERA_WINDING);

    const texture = shadowTextureMatrix(new Float32Array(16), clip);
    const at = (x: number, y: number, z: number) => {
      const p = transformPoint(texture, x, y, z);
      return [p[0] / p[3], p[1] / p[3], p[2] / p[3]];
    };

    // On the axis: the middle of the map; depth 1 at the near plane, 0 at the radius.
    expect(at(101, -50, 20)).toEqual([expect.closeTo(0.5), expect.closeTo(0.5), expect.closeTo(1)]);
    expect(at(600, -50, 20)[2]).toBeCloseTo(0);
    // The cone edge (45 degrees): left of the light lands on the left edge, above it on the top edge.
    expect(at(300, 150, 20)[0]).toBeCloseTo(0);
    expect(at(300, -50, 220)[1]).toBeCloseTo(0);
  });

  it("renders cube faces where GPU cube sampling reads them", () => {
    const light = { x: -30, y: 12, z: 5 };
    const radius = 400;
    let seed = 1;
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;

    for (let face = 0; face < 6; face++)
      expect(windingSign(cubeShadowClip(new Float32Array(16), light, face, radius))).toBe(CAMERA_WINDING);

    for (let i = 0; i < 200; i++) {
      const p = { x: light.x + random() * 300, y: light.y + random() * 300, z: light.z + random() * 300 };
      // The shader samples with the direction from the surface to the light.
      const d = { x: light.x - p.x, y: light.y - p.y, z: light.z - p.z };
      const face = cubemapFace(d.x, d.y, d.z);
      const clip = cubeShadowClip(new Float32Array(16), light, face, radius);
      const [x, y, z, w] = transformPoint(clip, p.x, p.y, p.z);
      const u = (x / w + 1) / 2, v = (1 - y / w) / 2;

      // The D3D/WebGPU cube addressing of d.
      const ax = Math.abs(d.x), ay = Math.abs(d.y), az = Math.abs(d.z);
      let sc: number, tc: number, ma: number;
      if (face < 2) { ma = ax; sc = d.x > 0 ? -d.z : d.z; tc = -d.y; }
      else if (face < 4) { ma = ay; sc = d.x; tc = d.y > 0 ? d.z : -d.z; }
      else { ma = az; sc = d.z > 0 ? d.x : -d.x; tc = -d.y; }

      expect(u).toBeCloseTo((sc / ma + 1) / 2, 5);
      expect(v).toBeCloseTo((tc / ma + 1) / 2, 5);
      expect(w).toBeCloseTo(ma, 4);
      // view_z = R / ((R - 1) * depth + 1), as the shaders linearize it.
      expect(radius / ((radius - 1) * (z / w) + 1)).toBeCloseTo(ma, 3);
    }
  });

  it("culls casters outside a shadow view", () => {
    const light = { x: 0, y: 0, z: 0 };
    const clip = spotShadowClip(new Float32Array(16), light, { x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 }, 30, 200);
    const planes = clipPlanes(new Float64Array(24), clip);
    expect(sphereInPlanes(planes, 100, 0, 0, 5)).toBe(true);
    expect(sphereInPlanes(planes, -100, 0, 0, 5)).toBe(false);
    expect(sphereInPlanes(planes, 300, 0, 0, 5)).toBe(false);
    expect(sphereInPlanes(planes, 100, 100, 0, 5)).toBe(false);
    expect(sphereInPlanes(planes, 100, 60, 0, 10)).toBe(true);
  });

  it("uses depth16unorm and caps Ultra local shadow resolution under the VRAM budget", () => {
    expect(LOCAL_SHADOW_DEPTH_FORMAT).toBe("depth16unorm");
    // 1 spot + 1 cube at 1024 with depth16unorm = 14 MiB <= 32 MiB.
    expect(capLocalShadowResolution(1024, 1, 1)).toBe(1024);
    expect(localShadowVramBytes(1024, 1, 1)).toBe(14 * 1024 * 1024);
    // Ultra 2048 desired with 8 cubes + 16 spots caps to 512 (32 MiB instead of 805 MB!).
    const cappedUltra = capLocalShadowResolution(2048, 16, 8, LOCAL_SHADOW_DEFAULT_VRAM_BUDGET_BYTES);
    expect(cappedUltra).toBe(512);
    expect(localShadowVramBytes(cappedUltra, 16, 8)).toBeLessThanOrEqual(LOCAL_SHADOW_DEFAULT_VRAM_BUDGET_BYTES);
    // Zero lights returns 1-texel placeholder.
    expect(capLocalShadowResolution(1024, 0, 0)).toBe(1);
  });

  it("detects oversized local shadow allocations for shrink hysteresis", () => {
    expect(isLocalShadowOversized(1024, 4, 4, 1024, 4, 4)).toBe(false);
    expect(isLocalShadowOversized(1024, 4, 4, 512, 4, 4)).toBe(true);
    expect(isLocalShadowOversized(512, 8, 4, 512, 2, 4)).toBe(true);
    expect(isLocalShadowOversized(512, 1, 1, 1, 0, 0)).toBe(true);
    expect(isLocalShadowOversized(128, 1, 1, 1, 0, 0)).toBe(false);
  });
});
