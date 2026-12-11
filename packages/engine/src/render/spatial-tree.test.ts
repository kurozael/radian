import { describe, expect, it } from "vitest";
import {
  AabbSpatialQuery,
  Containment,
  FrustumSpatialQuery,
  SizeCull,
  SpatialIndex,
  SpatialTree,
  SphereSpatialQuery,
  classifyAabbFrustum,
  type SpatialQuery,
} from "./spatial-tree.ts";

describe("SpatialTree", () => {
  it("inserts, balances, moves with fat-AABB hysteresis, and removes while staying valid", () => {
    const tree = new SpatialTree(8);
    const leaves: number[] = [];

    for (let i = 0; i < 120; i++) {
      const x = (i * 37) % 500;
      const y = (i * 71) % 500;
      const z = (i * 19) % 500;
      leaves.push(tree.add(x, y, z, x + 4, y + 4, z + 4, i));
    }

    tree.validate();
    expect(tree.nodeCount).toBe(2 * 120 - 1);
    expect(tree.height).toBeLessThan(14);

    // Small movement within fat AABB margin (>= 1.0) should NOT trigger reinsertion.
    const vBefore = tree.version;
    expect(tree.move(leaves[0], 0.2, 0.2, 0.2, 4.2, 4.2, 4.2)).toBe(false);
    expect(tree.version).toBe(vBefore);

    // Large movement escaping fat AABB MUST reinsert and bump version.
    expect(tree.move(leaves[0], 900, 900, 900, 904, 904, 904)).toBe(true);
    expect(tree.version).toBeGreaterThan(vBefore);
    tree.validate();

    // Shrinking a huge box drastically should trigger shrink hysteresis reinsertion.
    const hugeLeaf = tree.add(0, 0, 0, 1000, 1000, 1000, 999);
    expect(tree.move(hugeLeaf, 500, 500, 500, 501, 501, 501)).toBe(true);
    tree.validate();

    // Remove half the leaves and validate.
    for (let i = 0; i < 60; i++)
      tree.remove(leaves[i]);
    tree.remove(hugeLeaf);
    tree.validate();
    expect(tree.nodeCount).toBe(2 * 60 - 1);
  });

  it("returns classified (item << 1) | inside bits and skips child plane tests when fully inside", () => {
    const tree = new SpatialTree();
    // Cluster 1: completely inside [-50, 50]^3
    for (let i = 0; i < 16; i++)
      tree.add(-10 + i, -10, -10, -8 + i, -8, -8, i);

    // Cluster 2: straddles the x = 50 boundary
    tree.add(45, 0, 0, 55, 5, 5, 100);
    // Cluster 3: completely outside
    tree.add(200, 200, 200, 210, 210, 210, 200);

    let testCalls = 0;
    const inner = new AabbSpatialQuery(-50, -50, -50, 50, 50, 50);
    const countingQuery: SpatialQuery = {
      test(x0, y0, z0, x1, y1, z1) {
        testCalls++;
        return inner.test(x0, y0, z0, x1, y1, z1);
      },
      reject: () => false,
    };

    const results: number[] = [];
    tree.queryClassified(countingQuery, results);

    const decoded = new Map<number, boolean>();
    for (const entry of results)
      decoded.set(entry >> 1, (entry & 1) === 1);

    // Every item in Cluster 1 is found and marked fully inside.
    for (let i = 0; i < 16; i++)
      expect(decoded.get(i)).toBe(true);

    // Straddling item is found and marked intersecting (not inside).
    expect(decoded.get(100)).toBe(false);
    // Outside item is culled.
    expect(decoded.has(200)).toBe(false);

    // Because Cluster 1's parent branch is fully inside, child test() calls were skipped (< total nodes).
    expect(testCalls).toBeLessThan(tree.nodeCount);
  });

  it("rejects whole subtrees with SizeCull.cullsAll and counts rejected leaves", () => {
    const tree = new SpatialTree();
    // Distant cluster of tiny 1-unit asteroids 20 km away (20000 units)
    for (let i = 0; i < 20; i++)
      tree.add(20000 + i * 2, 0, 0, 20001 + i * 2, 1, 1, i);

    // Nearby large station 200 units away
    tree.add(150, -50, -50, 250, 50, 50, 500);

    // Camera at origin, 60 deg FOV, threshold 0.01 (1% of viewport)
    const sizeCull = SizeCull.perspective(0, 0, 0, 60, 0.01);
    const query = new AabbSpatialQuery(-100000, -100000, -100000, 100000, 100000, 100000, sizeCull);

    const results: number[] = [];
    const rejected = tree.queryClassified(query, results);

    expect(results.map((r) => r >> 1)).toEqual([500]);
    expect(rejected).toBe(20);
  });

  it("supports frustum and sphere queries plus subtree mark() pruning", () => {
    const tree = new SpatialTree();
    tree.add(0, 0, 0, 2, 2, 2, 0);
    tree.add(10, 0, 0, 12, 2, 2, 1);
    tree.add(100, 0, 0, 102, 2, 2, 2);

    // Sphere of radius 25 centered at origin includes 0 and 1, excludes 2.
    const sphereRes: number[] = [];
    tree.queryClassified(new SphereSpatialQuery(0, 0, 0, 25), sphereRes);
    expect(sphereRes.map((r) => r >> 1).sort((a, b) => a - b)).toEqual([0, 1]);

    // Mark item 1 as leftOut -> query should only return item 0.
    const leftOut = new Uint8Array([0, 1, 0]);
    const kept = tree.mark(leftOut);
    const filtered: number[] = [];
    tree.queryClassified(new SphereSpatialQuery(0, 0, 0, 25), filtered, kept);
    expect(filtered.map((r) => r >> 1)).toEqual([0]);

    // 6-plane box frustum [-20, 20]^3 in camera-relative space with origin at (10, 0, 0)
    const planes = new Float32Array([
      1, 0, 0, 20,
      -1, 0, 0, 20,
      0, 1, 0, 20,
      0, -1, 0, 20,
      0, 0, 1, 20,
      0, 0, -1, 20,
    ]);
    expect(classifyAabbFrustum(planes, 6, -5, -5, -5, 5, 5, 5)).toBe(Containment.Inside);
    expect(classifyAabbFrustum(planes, 6, 15, -5, -5, 25, 5, 5)).toBe(Containment.Intersects);
    expect(classifyAabbFrustum(planes, 6, 25, -5, -5, 35, 5, 5)).toBe(Containment.Outside);

    const frustumRes: number[] = [];
    tree.queryClassified(new FrustumSpatialQuery(planes, 6, SizeCull.disabled(), 10, 0, 0), frustumRes);
    expect(frustumRes.map((r) => r >> 1).sort((a, b) => a - b)).toEqual([0, 1]);
  });

  it("handles SizeCull orthographic, cascade, local shadow, and inside-sphere edge cases", () => {
    // Camera inside bounding sphere is never culled.
    const persp = SizeCull.perspective(5, 5, 5, 60, 0.5);
    expect(persp.cullsSphere(5, 5, 5, 10)).toBe(false);
    expect(persp.culls(5, 5, 5, 10, 10, 10)).toBe(false);

    // Cascade texel culling: 1024-unit cascade at 1024 res => 1 unit/texel, minTexels=2 => minRadius=1.0
    const cascade = SizeCull.forCascade(1024, 1024, 2.0);
    expect(cascade.cullsSphere(0, 0, 0, 0.5)).toBe(true);
    expect(cascade.cullsSphere(0, 0, 0, 2.0)).toBe(false);

    // Local shadow texel culling
    const local = SizeCull.forLocalShadow(0, 0, 0, 90, 512, 2.0);
    expect(local.enabled).toBe(true);
    expect(local.cullsSphere(1000, 0, 0, 1.0)).toBe(true);
    expect(local.cullsSphere(10, 0, 0, 2.0)).toBe(false);

    // Orthographic
    const ortho = SizeCull.orthographic(100, 0.04);
    expect(ortho.cullsSphere(0, 0, 0, 1.5)).toBe(true);
    expect(ortho.cullsSphere(0, 0, 0, 2.5)).toBe(false);
  });

  it("separates static and dynamic trees in SpatialIndex and migrates handles cleanly", () => {
    const index = new SpatialIndex();
    const hStatic = index.add(1, 0, 0, 0, 10, 10, 10, true);
    const hDyn = index.add(2, 20, 0, 0, 30, 10, 10, false);

    expect(index.staticTree.nodeCount).toBe(1);
    expect(index.dynamicTree.nodeCount).toBe(1);

    const out: number[] = [];
    index.queryClassified(new AabbSpatialQuery(-5, -5, -5, 40, 20, 20), out);
    expect(out.map((e) => e >> 1).sort((a, b) => a - b)).toEqual([1, 2]);

    // Migrate dynamic item to static tree
    index.setStatic(hDyn, true, 20, 0, 0, 30, 10, 10);
    expect(index.staticTree.nodeCount).toBe(3); // 2 leaves + 1 parent
    expect(index.dynamicTree.nodeCount).toBe(0);

    index.remove(hStatic);
    index.remove(hDyn);
    expect(index.staticTree.nodeCount).toBe(0);
  });
});
