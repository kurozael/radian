import { describe, expect, it } from "vitest";
import {
  DrawBinTable,
  KeptCache,
  LOD_LEVEL_HYSTERESIS,
  chooseLodByTexels,
  chooseLodLevel,
  compareBins,
  type DrawBin,
} from "./draw-bins.ts";

describe("DrawBinTable and groupByBin", () => {
  it("reuses persistent bins for matching keys and sorts runs by pipeline -> material -> mesh -> submesh -> lod", () => {
    const table = new DrawBinTable();
    const b1 = table.binFor(2, 10, 5, 0, 0);
    const b2 = table.binFor(1, 20, 3, 1, 0);
    const b3 = table.binFor(1, 20, 3, 0, 0);
    const b4 = table.binFor(1, 20, 3, 0, 1);
    const b1Again = table.binFor(2, 10, 5, 0, 0);

    expect(b1Again).toBe(b1);
    expect(table.binCount).toBe(4);

    // Assign items in scrambled order across the 4 bins.
    const itemBins: DrawBin[] = [b1, b2, b1, b4, b3, b2, b3, b1];
    const items = [0, 1, 2, 3, 4, 5, 6, 7];
    const runs = table.groupByBin(items, items.length, (idx) => itemBins[idx]);

    // Expected bin order: b3 (1,20,3,0,0), b4 (1,20,3,0,1), b2 (1,20,3,1,0), b1 (2,10,5,0,0)
    expect(runs.map((r) => r.bin)).toEqual([b3, b4, b2, b1]);
    expect(runs.map((r) => [r.start, r.count])).toEqual([
      [0, 2],
      [2, 1],
      [3, 2],
      [5, 3],
    ]);

    // Relative order inside each bin is preserved (stable counting-sort scatter).
    expect(items).toEqual([4, 6, 3, 1, 5, 0, 2, 7]);
    expect(compareBins(b3, b4)).toBeLessThan(0);
  });

  it("evicts stale bins on sweepUnused and marks them dropped for KeptCache invalidation", () => {
    const table = new DrawBinTable();
    const cache = new KeptCache<object>();
    const obj = {};

    const oldBin = table.binFor(1, 1, 1, 0, 0);
    cache.set(obj, {
      meshId: 1,
      modelVersion: 1,
      registryVersion: 1,
      pipelineVersion: 1,
      lod: 0,
      overrideRef: null,
      materialGroup: null,
      bins: [oldBin],
      submeshes: [],
      hasTranslucent: false,
      hasCaster: true,
      keptLod: 0,
    });

    expect(cache.getValid(obj, 1, 1, 1, 1, 0, null, null)).not.toBeNull();

    // Advance past lifetime and sweep with keptLimit = 0.
    const evicted = table.sweepUnused(2000, 1024, 1, 0);
    expect(evicted).toBe(1);
    expect(oldBin.dropped).toBe(true);
    expect(table.binCount).toBe(0);

    // KeptCache automatically detects dropped bin and invalidates!
    expect(cache.getValid(obj, 1, 1, 1, 1, 0, null, null)).toBeNull();
  });

  it("skips sorting when touched bins are already sorted or only one bin is active", () => {
    const table = new DrawBinTable();
    const a = table.binFor(1, 1, 1, 0, 0);
    const b = table.binFor(2, 1, 1, 0, 0);

    table.groupByBin([0, 1], 2, () => a);
    expect(table.bucketsSorted).toBe(0);

    const bins = [a, b];
    table.groupByBin([0, 1], 2, (i) => bins[i]);
    expect(table.bucketsSorted).toBe(0);

    table.groupByBin([1, 0], 2, (i) => bins[i]);
    expect(table.bucketsSorted).toBe(1);
  });
});

describe("LOD selection (chooseLodLevel and chooseLodByTexels)", () => {
  const errors = [0, 0.01, 0.04, 0.12];

  it("selects LOD 0 when camera is inside bounds or very close, and coarser LODs at distance", () => {
    // Camera inside bounds -> always LOD 0
    expect(chooseLodLevel(errors, 2, 0, 0, 0, 10, 10, 10, 5, 0, 0, 0.577, 1920, 1.5)).toBe(0);

    // Very far away -> coarsest LOD (3)
    expect(chooseLodLevel(errors, 0, 100000, 0, 0, 10, 10, 10, 0, 0, 0, 0.577, 1920, 1.5)).toBe(3);

    // Override takes precedence and clamps
    expect(chooseLodLevel(errors, 0, 0, 0, 0, 10, 10, 10, 0, 0, 0, 0.577, 1920, 1.5, 2)).toBe(2);
    expect(chooseLodLevel(errors, 0, 0, 0, 0, 10, 10, 10, 0, 0, 0, 0.577, 1920, 1.5, 99)).toBe(3);
  });

  it("applies 0.75 hysteresis to prevent LOD flickering near thresholds", () => {
    // Choose a distance where errors[1] * units is 0.85 (between 0.75 and 1.0):
    // radius = sqrt(3) * 10 = 17.3205, screenWidth * 0.5 / (tanHalfFov * maxPixelError) = 1000
    // Set tanHalfFov = 1, screenWidth = 200, maxPixelError = 1 => factor = 100
    // extents = (10, 0, 0) => radius = 10, center = (dist + 10, 0, 0), outside = dist
    // units = 10 * 100 / dist = 1000 / dist.
    // For errors[1] = 0.01, errors[1] * units = 10 / dist.
    // At dist = 10 / 0.85 = 11.7647: errors[1] * units = 0.85 (<= 1.0, > 0.75).
    const distInBand = 10 / 0.85;
    expect(LOD_LEVEL_HYSTERESIS).toBe(0.75);

    // Coming from LOD 0: 0.85 > 0.75, so it stays at LOD 0 (does not jump to LOD 1 yet).
    expect(chooseLodLevel(errors, 0, distInBand + 10, 0, 0, 10, 0, 0, 0, 0, 0, 1, 200, 1)).toBe(0);

    // Coming from LOD 1: 0.85 <= 1.0, so it stays at LOD 1 (does not jump back to LOD 0).
    expect(chooseLodLevel(errors, 1, distInBand + 10, 0, 0, 10, 0, 0, 0, 0, 0, 1, 200, 1)).toBe(1);

    // Once error drops below 0.75 (dist = 10 / 0.70), coming from LOD 0 transitions to LOD 1.
    const distBelowHysteresis = 10 / 0.7;
    expect(chooseLodLevel(errors, 0, distBelowHysteresis + 10, 0, 0, 10, 0, 0, 0, 0, 0, 1, 200, 1)).toBe(1);

    // Once error rises above 1.0 (dist = 10 / 1.1), coming from LOD 1 transitions back to LOD 0.
    const distAboveLimit = 10 / 1.1;
    expect(chooseLodLevel(errors, 1, distAboveLimit + 10, 0, 0, 10, 0, 0, 0, 0, 0, 1, 200, 1)).toBe(0);
  });

  it("selects shadow LOD by texels per world unit", () => {
    // High density (near cascade: 10 texels/unit, radius 20) -> units = 200 -> LOD 0 (0.01*200 = 2 > 1)
    expect(chooseLodByTexels(errors, 20, 10, 1.0)).toBe(0);
    // Medium density (far cascade: 1 texel/unit, radius 20) -> units = 20 -> LOD 2 (0.04*20 = 0.8 <= 1, 0.12*20 = 2.4 > 1)
    expect(chooseLodByTexels(errors, 20, 1, 1.0)).toBe(2);
    // Very low density (distant cascade: 0.2 texels/unit, radius 20) -> units = 4 -> LOD 3 (0.12*4 = 0.48 <= 1)
    expect(chooseLodByTexels(errors, 20, 0.2, 1.0)).toBe(3);
  });
});
