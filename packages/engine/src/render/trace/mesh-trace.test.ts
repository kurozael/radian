import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Scene } from "../../core/scene.ts";
import { ModelRenderer } from "../../components/rendering.ts";
import { Model } from "../../resources/assets.ts";
import { ResourceLibrary } from "../../resources/resource-library.ts";
import { Rotation } from "../../math/rotation.ts";
import { Vector3 } from "../../math/vector3.ts";
import { parseGlb, type MeshData } from "../glb.ts";
import { MeshBvh, MeshCullMode, MeshHit } from "./mesh-bvh.ts";
import { MeshTraceCache, MeshTraceStats } from "./mesh-trace-cache.ts";
import "./mesh-trace.ts";
import "../../physics/scene-physics-system.ts";

/** Repo root, for reading committed assets. */
const ROOT = join(import.meta.dirname, "../../../../..");

/** A small deterministic PRNG (mulberry32). */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** An axis-aligned box of half-size `h` centred on the origin, wound counter-clockwise seen from outside. */
function boxTriangles(h: number): { positions: Float32Array; indices: Uint32Array } {
  // Each face: normal axis and sign, then in-plane axes u and v with u x v = normal.
  const faces: Array<[number[], number[], number[]]> = [
    [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    [[-1, 0, 0], [0, -1, 0], [0, 0, 1]],
    [[0, 1, 0], [0, 0, 1], [1, 0, 0]],
    [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
    [[0, 0, -1], [0, 1, 0], [1, 0, 0]],
  ];
  const positions: number[] = [];
  const indices: number[] = [];
  for (const [n, u, v] of faces) {
    const base = positions.length / 3;
    for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]])
      for (let k = 0; k < 3; k++)
        positions.push((n[k] + u[k] * su + v[k] * sv) * h);

    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

/** A procedural model from triangles (the other attributes are zero). */
function modelOf(name: string, tris: { positions: Float32Array; indices: Uint32Array }): Model {
  const vertexCount = tris.positions.length / 3;
  let mins: [number, number, number] = [Infinity, Infinity, Infinity], maxs: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < tris.positions.length; i++) {
    mins[i % 3] = Math.min(mins[i % 3], tris.positions[i]);
    maxs[i % 3] = Math.max(maxs[i % 3], tris.positions[i]);
  }

  if (vertexCount === 0) {
    mins = [0, 0, 0];
    maxs = [0, 0, 0];
  }

  const data: MeshData = {
    positions: tris.positions,
    normals: new Float32Array(vertexCount * 3),
    tangents: new Float32Array(vertexCount * 4),
    uvs: new Float32Array(vertexCount * 2),
    indices: tris.indices,
    submeshes: [{ firstIndex: 0, indexCount: tris.indices.length, material: "" }],
    mins,
    maxs,
  };
  return Model.fromMeshData(`procedural/test-${name}.model`, data);
}

/** A random triangle soup of `count` triangles within a cube of half-size `extent`. */
function soup(count: number, extent: number, seed: number): { positions: Float32Array; indices: Uint32Array } {
  const rand = random(seed);
  const positions = new Float32Array(count * 9);
  const indices = new Uint32Array(count * 3);
  for (let t = 0; t < count; t++) {
    const cx = (rand() * 2 - 1) * extent, cy = (rand() * 2 - 1) * extent, cz = (rand() * 2 - 1) * extent;
    for (let v = 0; v < 3; v++) {
      positions[t * 9 + v * 3] = cx + (rand() * 2 - 1) * extent * 0.1;
      positions[t * 9 + v * 3 + 1] = cy + (rand() * 2 - 1) * extent * 0.1;
      positions[t * 9 + v * 3 + 2] = cz + (rand() * 2 - 1) * extent * 0.1;
      indices[t * 3 + v] = t * 3 + v;
    }
  }

  return { positions, indices };
}

/** Brute force: the earliest hit over one-triangle BVHs (no tree pruning), for checking traversal. */
function bruteForce(tris: { positions: Float32Array; indices: Uint32Array }, ray: number[], radius: number, cull: MeshCullMode): number {
  let best = Infinity;
  const hit = new MeshHit();
  for (let t = 0; t < tris.indices.length / 3; t++) {
    const single = MeshBvh.build(tris.positions, tris.indices.subarray(t * 3, t * 3 + 3));
    const [ox, oy, oz, dx, dy, dz] = ray;
    if (single.sphereCast(ox, oy, oz, dx, dy, dz, radius, 1, cull, hit))
      best = Math.min(best, hit.t);
  }

  return best;
}

afterEach(() => {
  MeshTraceCache.clear();
  MeshTraceCache.budgetBytes = 128 * 1024 * 1024;
});

describe("MeshBvh", () => {
  it("hits a box face at the right distance, with the outward normal and the triangle index", () => {
    const box = boxTriangles(50);
    const bvh = MeshBvh.build(box.positions, box.indices);
    const hit = new MeshHit();
    // From x = 200 toward -x: the +X face at x = 50, 150 units along a 400-unit segment.
    expect(bvh.raycast(200, 10, -20, -400, 0, 0, 1, MeshCullMode.Back, hit)).toBe(true);
    expect(hit.t).toBeCloseTo(150 / 400, 6);
    expect([hit.px, hit.py, hit.pz]).toEqual([50, 10, -20].map((v) => expect.closeTo(v, 4)));
    expect([hit.nx, hit.ny, hit.nz]).toEqual([1, 0, 0].map((v) => expect.closeTo(v, 6)));
    expect(hit.frontFace).toBe(true);
    expect(hit.triangle === 0 || hit.triangle === 1).toBe(true);
  });

  it("honours cull modes: front only misses the inside of a box, both faces or back only hit it", () => {
    const box = boxTriangles(50);
    const bvh = MeshBvh.build(box.positions, box.indices);
    const hit = new MeshHit();
    expect(bvh.raycast(0, 0, 0, 0, 0, 100, 1, MeshCullMode.Back, hit)).toBe(false);
    expect(bvh.raycast(0, 0, 0, 0, 0, 100, 1, MeshCullMode.None, hit)).toBe(true);
    expect(hit.t).toBeCloseTo(0.5, 6);
    expect(hit.frontFace).toBe(false);
    expect(bvh.raycast(0, 0, 0, 0, 0, 100, 1, MeshCullMode.Front, hit)).toBe(true);
    // From outside, back faces only: the far face, not the near one.
    expect(bvh.raycast(0, 0, 200, 0, 0, -400, 1, MeshCullMode.Front, hit)).toBe(true);
    expect(hit.t).toBeCloseTo(250 / 400, 6);
  });

  it("stops at tMax and misses rays that pass beside it", () => {
    const bvh = MeshBvh.build(boxTriangles(50).positions, boxTriangles(50).indices);
    const hit = new MeshHit();
    expect(bvh.raycast(200, 0, 0, -400, 0, 0, 0.3, MeshCullMode.None, hit)).toBe(false);
    expect(bvh.raycast(200, 60, 0, -400, 0, 0, 1, MeshCullMode.None, hit)).toBe(false);
    expect(bvh.raycast(200, 0, 0, 400, 0, 0, 1, MeshCullMode.None, hit)).toBe(false);
  });

  it("sphere-casts against faces, edges and corners", () => {
    const box = boxTriangles(50);
    const bvh = MeshBvh.build(box.positions, box.indices);
    const hit = new MeshHit();
    // Face: centre stops 10 units off the +X face.
    expect(bvh.sphereCast(200, 0, 0, -400, 0, 0, 10, 1, MeshCullMode.Back, hit)).toBe(true);
    expect(hit.t).toBeCloseTo(140 / 400, 6);
    expect([hit.nx, hit.ny, hit.nz]).toEqual([1, 0, 0].map((v) => expect.closeTo(v, 6)));
    expect(hit.px).toBeCloseTo(50, 4);
    // Edge: a sphere sliding past the +X/+Y edge (x = y = 50) along z touches it when its centre is 10 away.
    const offset = 50 + 10 / Math.SQRT2;
    expect(bvh.sphereCast(offset + 20, offset + 20, 0, -40, -40, 0, 10, 1, MeshCullMode.None, hit)).toBe(true);
    expect(hit.t).toBeCloseTo(0.5, 4);
    expect([hit.px, hit.py]).toEqual([50, 50].map((v) => expect.closeTo(v, 3)));
    // Corner: along the diagonal toward (50, 50, 50).
    const d = 10 / Math.sqrt(3);
    expect(bvh.sphereCast(100, 100, 100, -100, -100, -100, 10, 1, MeshCullMode.None, hit)).toBe(true);
    expect(hit.t).toBeCloseTo((50 - d) / 100, 4);
    expect([hit.px, hit.py, hit.pz]).toEqual([50, 50, 50].map((v) => expect.closeTo(v, 3)));
    // A sphere that clears the box by 1 unit misses.
    expect(bvh.sphereCast(200, 61, 0, -400, 0, 0, 10, 1, MeshCullMode.None, hit)).toBe(false);
    // Starting overlapped reports t 0.
    expect(bvh.sphereCast(55, 0, 0, 100, 0, 0, 10, 1, MeshCullMode.None, hit)).toBe(true);
    expect(hit.t).toBe(0);
    expect(hit.startedSolid).toBe(true);
  });

  it("matches brute force on a random triangle soup for rays and spheres", () => {
    const tris = soup(400, 100, 7);
    const bvh = MeshBvh.build(tris.positions, tris.indices);
    expect(bvh.triangleCount).toBe(400);
    const rand = random(11);
    const hit = new MeshHit();
    let hits = 0;
    for (let i = 0; i < 300; i++) {
      // From anywhere around the soup toward a point inside it, overshooting by half.
      const ox = (rand() * 2 - 1) * 200, oy = (rand() * 2 - 1) * 200, oz = (rand() * 2 - 1) * 200;
      const tx = (rand() * 2 - 1) * 100, ty = (rand() * 2 - 1) * 100, tz = (rand() * 2 - 1) * 100;
      const ray = [ox, oy, oz, (tx - ox) * 1.5, (ty - oy) * 1.5, (tz - oz) * 1.5];
      const radius = i % 2 === 0 ? 0 : rand() * 8;
      const expected = bruteForce(tris, ray, radius, MeshCullMode.None);
      const [dx, dy, dz] = ray.slice(3);
      const got = bvh.sphereCast(ox, oy, oz, dx, dy, dz, radius, 1, MeshCullMode.None, hit) ? hit.t : Infinity;
      if (expected === Infinity) {
        expect(got).toBe(Infinity);
      } else {
        hits++;
        expect(got).toBeCloseTo(expected, 9);
      }
    }

    expect(hits).toBeGreaterThan(100);
  });

  it("round-trips through its buffers (what an asset worker posts back)", () => {
    const tris = soup(50, 10, 3);
    const built = MeshBvh.build(tris.positions, tris.indices);
    const copy = MeshBvh.from(structuredClone(built.buffers));
    const a = new MeshHit(), b = new MeshHit();
    expect(built.raycast(-20, 0, 0, 40, 0.3, 0.1, 1, MeshCullMode.None, a)).toBe(copy.raycast(-20, 0, 0, 40, 0.3, 0.1, 1, MeshCullMode.None, b));
    expect(a.t).toBe(b.t);
    expect(copy.byteLength).toBe(built.byteLength);
  });

  it("drops triangles with out-of-range indices and keeps source triangle ids", () => {
    const box = boxTriangles(1);
    const indices = new Uint32Array([...box.indices.subarray(0, 3), 999, 0, 1, ...box.indices.subarray(3)]);
    const bvh = MeshBvh.build(box.positions, indices);
    expect(bvh.triangleCount).toBe(12);
    expect([...bvh.triangleIds].sort((x, y) => x - y)).toEqual([0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  const asteroid = join(ROOT, "games/vast/assets/models/asteroids/metal/asteroid_1c.glb");
  it.runIf(existsSync(asteroid))("traces an imported asteroid: outside rays toward the centre meet front faces and agree with brute force", () => {
    const bytes = readFileSync(asteroid);
    const data = parseGlb(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const bvh = MeshBvh.build(data.positions, data.indices);
    const cx = (data.mins[0] + data.maxs[0]) / 2, cy = (data.mins[1] + data.maxs[1]) / 2, cz = (data.mins[2] + data.maxs[2]) / 2;
    const reach = Math.hypot(data.maxs[0] - data.mins[0], data.maxs[1] - data.mins[1], data.maxs[2] - data.mins[2]);
    const rand = random(5);
    const hit = new MeshHit();
    let front = 0, total = 0;
    for (let i = 0; i < 200; i++) {
      const theta = rand() * Math.PI * 2, z = rand() * 2 - 1, r = Math.sqrt(1 - z * z);
      const ox = cx + Math.cos(theta) * r * reach, oy = cy + Math.sin(theta) * r * reach, oz = cz + z * reach;
      if (bvh.raycast(ox, oy, oz, cx - ox, cy - oy, cz - oz, 1, MeshCullMode.None, hit)) {
        total++;
        if (hit.frontFace)
          front++;
      }
    }

    // The importer keeps glTF's counter-clockwise front faces, so the outside of the rock faces outward.
    expect(total).toBeGreaterThan(150);
    expect(front / total).toBeGreaterThan(0.95);

    // Brute force on a sample of rays.
    const tris = { positions: data.positions, indices: data.indices };
    for (let i = 0; i < 4; i++) {
      const ray = [cx + reach, cy + (rand() - 0.5) * reach * 0.5, cz + (rand() - 0.5) * reach * 0.5, -2 * reach, 0, 0];
      const [ox, oy, oz, dx, dy, dz] = ray;
      const got = bvh.raycast(ox, oy, oz, dx, dy, dz, 1, MeshCullMode.None, hit) ? hit.t : Infinity;
      let best = Infinity;
      const probe = new MeshHit();
      const n = tris.indices.length / 3;
      // Same per-triangle test, no tree: one leaf at a time over a flat scan of 4-triangle chunks.
      for (let t = 0; t < n; t += 4) {
        const chunk = MeshBvh.build(tris.positions, tris.indices.subarray(t * 3, Math.min(n, t + 4) * 3));
        if (chunk.raycast(ox, oy, oz, dx, dy, dz, 1, MeshCullMode.None, probe))
          best = Math.min(best, probe.t);
      }

      expect(got).toBe(best);
    }
  });
});

describe("SceneWorld trace", () => {
  /**
   * A scene with box A (100 units, at x 500, tagged rock) and box B (200 units, yawed 45 degrees, at x 1000, tagged
   * wreck). Test rays run at y 7, z 3, off the faces' diagonals: a ray exactly along a shared edge reports both
   * triangles, as the engine's native trace reports duplicate crossings.
   */
  function sceneWithBox(): { scene: Scene; a: ModelRenderer; b: ModelRenderer } {
    const scene = new Scene({ activate: false });
    const model = modelOf("box", boxTriangles(50));
    const a = scene.createObject(true, "A").addComponent(ModelRenderer);
    a.model = model;
    a.gameObject.worldPosition = new Vector3(500, 0, 0);
    a.gameObject.tags.add("rock");
    const b = scene.createObject(true, "B").addComponent(ModelRenderer);
    b.model = model;
    b.gameObject.worldPosition = new Vector3(1000, 0, 0);
    b.gameObject.worldRotation = Rotation.fromYaw(45);
    b.gameObject.localScale = 2;
    b.gameObject.tags.add("wreck");
    return { scene, a, b };
  }

  it("returns the closest renderer's hit in world space", () => {
    const { scene, a } = sceneWithBox();
    const result = scene.sceneWorld.trace.ray(new Vector3(0, 7, 3), new Vector3(2000, 7, 3)).run();
    expect(result.hit).toBe(true);
    expect(result.component).toBe(a);
    expect(result.gameObject).toBe(a.gameObject);
    expect(result.sceneObject).toBe(a.sceneObject);
    expect(result.hitPosition.x).toBeCloseTo(450, 3);
    expect(result.distance).toBeCloseTo(450, 3);
    expect(result.fraction).toBeCloseTo(450 / 2000, 6);
    expect(result.normal.x).toBeCloseTo(-1, 6);
  });

  it("runAll returns every surface crossed, nearest first, with rotation and scale applied (as the engine's native RunAll)", () => {
    const { scene, a, b } = sceneWithBox();
    const results = scene.sceneWorld.trace.ray(new Vector3(0, 7, 3), new Vector3(2000, 7, 3)).runAll();
    // Both faces by default, so each box is crossed going in and coming out.
    expect(results.map((r) => r.component)).toEqual([a, a, b, b]);
    expect(results.map((r) => r.frontFace)).toEqual([true, false, true, false]);
    expect(results[1].hitPosition.x).toBeCloseTo(550, 3);
    // B: a 200-unit box yawed 45 degrees: its corner edges sit 100 * sqrt(2) either side of its centre, and at y 7
    // the 45-degree faces are 7 units further in.
    expect(results[2].hitPosition.x).toBeCloseTo(1000 - 100 * Math.SQRT2 + 7, 2);
    expect(results[3].hitPosition.x).toBeCloseTo(1000 + 100 * Math.SQRT2 - 7, 2);
    // Both faces (SceneWorld's default cull mode): a ray starting inside A hits A's far face first.
    const inside = scene.sceneWorld.trace.ray(new Vector3(500, 7, 3), new Vector3(2000, 7, 3)).run();
    expect(inside.component).toBe(a);
    expect(inside.hitPosition.x).toBeCloseTo(550, 3);
  });

  it("filters by tags like the engine's trace builder", () => {
    const { scene, a, b } = sceneWithBox();
    const ray = scene.sceneWorld.trace.ray(new Vector3(0, 7, 3), new Vector3(2000, 7, 3));
    expect(ray.withTag("wreck").run().component).toBe(b);
    expect(ray.withoutTags("rock").run().component).toBe(b);
    expect(ray.withAnyTags("rock", "wreck").runAll().length).toBe(4);
    expect(ray.withAllTags("rock", "wreck").runAll().length).toBe(0);
    // Tags inherit from ancestors.
    const parent = scene.createObject(true, "Parent");
    parent.tags.add("debris");
    a.gameObject.setParent(parent, true);
    expect(ray.withTag("debris").run().component).toBe(a);
    // Disabled renderers drop out of the world.
    a.enabled = false;
    expect(ray.run().component).toBe(b);
  });

  it("sweeps spheres in world space", () => {
    const { scene, a } = sceneWithBox();
    const result = scene.sceneWorld.trace.sphere(20, new Vector3(500, 200, 0), new Vector3(500, -200, 0)).run();
    expect(result.component).toBe(a);
    expect(result.endPosition.y).toBeCloseTo(70, 3);
    expect(result.hitPosition.y).toBeCloseTo(50, 3);
    expect(result.normal.y).toBeCloseTo(1, 6);
  });

  it("joins SceneTrace with useRenderMeshes, honouring ignore lists and front-face culling", () => {
    const { scene, a, b } = sceneWithBox();
    const trace = scene.trace.ray(new Vector3(0, 7, 3), new Vector3(2000, 7, 3)).usePhysicsWorld(false);
    expect(trace.run().hit).toBe(false);
    const hit = trace.useRenderMeshes().run();
    expect(hit.hit).toBe(true);
    expect(hit.gameObject).toBe(a.gameObject);
    expect(hit.hasTag("rock")).toBe(true);
    expect(trace.useRenderMeshes().ignoreGameObject(a.gameObject).run().gameObject).toBe(b.gameObject);
    expect(trace.useRenderMeshes().runAll().length).toBe(2);
    // Front faces only (the default): starting inside A, A's far face is a back face.
    const inside = scene.trace.ray(new Vector3(500, 7, 3), new Vector3(2000, 7, 3)).usePhysicsWorld(false);
    expect(inside.useRenderMeshes().run().gameObject).toBe(b.gameObject);
    expect(inside.useRenderMeshes(true, true).run().gameObject).toBe(a.gameObject);
  });

  it("traces a model in model space (Model.trace)", () => {
    const model = modelOf("plain", boxTriangles(10));
    const result = model.trace.ray(new Vector3(0, 0, 100), Vector3.zero).run();
    expect(result.hit).toBe(true);
    expect(result.hitPosition.z).toBeCloseTo(10, 4);
    expect(result.sceneObject).toBe(null);
  });
});

describe("MeshTraceCache", () => {
  afterEach(() => {
    ResourceLibrary.provider = null;
  });

  it("builds once per model and evicts the least recently traced past its budget", () => {
    const models = [0, 1, 2].map((i) => modelOf(`budget${i}`, soup(200, 10, i)));
    const first = MeshTraceCache.get(models[0])!;
    expect(first).not.toBeNull();
    expect(MeshTraceCache.get(models[0])).toBe(first);
    MeshTraceCache.budgetBytes = first.byteLength * 2.5;
    MeshTraceCache.get(models[1]);
    MeshTraceCache.get(models[0]);
    MeshTraceCache.get(models[2]);
    // Model 1 was traced least recently.
    expect(MeshTraceCache.has(models[1])).toBe(false);
    expect(MeshTraceCache.has(models[0])).toBe(true);
    expect(MeshTraceCache.has(models[2])).toBe(true);
    expect(MeshTraceStats.bytes).toBeLessThanOrEqual(MeshTraceCache.budgetBytes);
  });

  it("rebuilds after the model reloads", () => {
    const model = modelOf("reload", boxTriangles(5));
    const before = MeshTraceCache.get(model);
    model.version++;
    expect(MeshTraceCache.get(model)).not.toBe(before);
  });

  const assets = join(ROOT, "games/vast/assets");
  it.runIf(existsSync(join(assets, "models/asteroids/metal/asteroid_1c.glb")))("loads a model's source GLB synchronously from a Node provider", async () => {
    const { FileAssetProvider } = await import("../../node.ts");
    ResourceLibrary.setProvider(new FileAssetProvider(assets));
    const model = Model.load("models/asteroids/metal/asteroid_1c.vmdl");
    expect(model.isLoaded).toBe(true);
    const bvh = MeshTraceCache.get(model);
    expect(bvh).not.toBeNull();
    expect(bvh!.triangleCount).toBeGreaterThan(1000);
  });
});
