/**
 * A bounding volume hierarchy over one mesh's triangles, for CPU ray and sphere casts against render geometry (what
 * the engine's native `MeshTrace` does for `SceneWorld.Trace`, `Model.Trace` and `SceneTrace.UseRenderMeshes`). Isomorphic
 * and allocation-free once built: queries read typed arrays and write into a caller's {@link MeshHit}.
 *
 * Layout (all transferable typed arrays, so an asset worker can build it and post it back):
 * - `positions`: model-space xyz per vertex;
 * - `indices`: three per triangle, reordered so each leaf's triangles are contiguous;
 * - `triangleIds`: each reordered triangle's index in the source mesh (engine `HitTriangle`);
 * - `nodeBounds`: six floats per node (mins then maxs);
 * - `nodeData`: two words per node. A leaf holds its first triangle and its triangle count; an interior node holds
 *   its right child and 0 (its left child is the next node, depth-first order).
 *
 * Built with binned surface-area-heuristic splits over all three axes, at most {@link MAX_LEAF_TRIANGLES} triangles
 * per leaf.
 */

/** Triangles a leaf holds at most. */
export const MAX_LEAF_TRIANGLES = 4;

/** SAH bins per axis. */
const BIN_COUNT = 16;

/** Relative cost of visiting a node against testing one triangle, for the SAH. */
const TRAVERSAL_COST = 1;

/** Which faces a query hits (engine `MeshTraceInput.cullMode`): 0 both, 1 back faces only, 2 front faces only. */
export enum MeshCullMode {
  /** Hit front and back faces. */
  None = 0,
  /** Hit back faces only (engine `UseRenderMeshes(false, true)`). */
  Front = 1,
  /** Hit front faces only, the default of `SceneTrace.UseRenderMeshes()`. */
  Back = 2,
}

/** The arrays a {@link MeshBvh} is made of, as posted between threads. */
export interface MeshBvhBuffers {
  /** Model-space xyz per vertex. */
  positions: Float32Array;
  /** Triangle-list indices in leaf order. */
  indices: Uint32Array;
  /** Source triangle index of each leaf-ordered triangle. */
  triangleIds: Uint32Array;
  /** Six floats per node: mins, maxs. */
  nodeBounds: Float32Array;
  /** Two words per node: first triangle and count (leaf), or right child and 0 (interior). */
  nodeData: Uint32Array;
  /** Longest root-to-leaf path, which sizes the traversal stack. */
  depth: number;
}

/** One query's result, reused by the caller so queries allocate nothing. Model space throughout. */
export class MeshHit {
  /** 0-1 along the query's segment where it hit. */
  t = 1;
  /** Source triangle index (engine `HitTriangle`). */
  triangle = -1;
  /** Unit normal: the triangle's front-face normal for a ray, the contact normal (away from the surface) for a sphere. */
  nx = 0;
  /** Normal y. */
  ny = 0;
  /** Normal z. */
  nz = 0;
  /** Contact point on the surface, x. */
  px = 0;
  /** Contact point y. */
  py = 0;
  /** Contact point z. */
  pz = 0;
  /** Barycentric weight of the triangle's second vertex (engine `HitTriangleUv.x`); 0 for sphere casts. */
  u = 0;
  /** Barycentric weight of the triangle's third vertex (engine `HitTriangleUv.y`); 0 for sphere casts. */
  v = 0;
  /** Whether the hit triangle faces the query (front face for a ray). */
  frontFace = true;
  /** Whether a sphere cast started overlapping the surface (t is 0). */
  startedSolid = false;
}

/** Shared traversal stack: node indices, grown to the deepest tree queried. */
let stackNodes = new Int32Array(128);
/** Entry distances matching {@link stackNodes}. */
let stackEntry = new Float64Array(128);

/** Make sure the traversal stack holds a tree `depth` deep (two entries per level, plus slack). */
function ensureStack(depth: number): void {
  const need = depth * 2 + 8;
  if (stackNodes.length >= need)
    return;

  stackNodes = new Int32Array(need);
  stackEntry = new Float64Array(need);
}

/** Large stand-in for 1/0 so slab tests stay finite for axis-parallel directions. */
const HUGE = 1e30;

/**
 * Entry distance (0-1 along the segment) of a ray into node `node`'s box grown by `grow`, or Infinity when the
 * segment misses it before `tMax`.
 */
function slab(b: Float32Array, node: number, ox: number, oy: number, oz: number, ix: number, iy: number, iz: number, grow: number, tMax: number): number {
  const o = node * 6;
  let t1 = (b[o] - grow - ox) * ix;
  let t2 = (b[o + 3] + grow - ox) * ix;
  let near = t1 < t2 ? t1 : t2;
  let far = t1 < t2 ? t2 : t1;
  t1 = (b[o + 1] - grow - oy) * iy;
  t2 = (b[o + 4] + grow - oy) * iy;
  near = Math.max(near, t1 < t2 ? t1 : t2);
  far = Math.min(far, t1 < t2 ? t2 : t1);
  t1 = (b[o + 2] - grow - oz) * iz;
  t2 = (b[o + 5] + grow - oz) * iz;
  near = Math.max(near, t1 < t2 ? t1 : t2, 0);
  far = Math.min(far, t1 < t2 ? t2 : t1, tMax);
  return near <= far ? near : Infinity;
}

/** Scratch result for one sphere-vs-triangle test (feature contact), reused. */
const sphereScratch = { t: 0, px: 0, py: 0, pz: 0, nx: 0, ny: 0, nz: 0, overlap: false };

/**
 * A mesh's triangles in a BVH. Build with {@link MeshBvh.build} (or on an asset worker, then {@link MeshBvh.from}),
 * query with {@link raycast} and {@link sphereCast}.
 */
export class MeshBvh {
  /** Model-space xyz per vertex. */
  readonly positions: Float32Array;
  /** Triangle-list indices in leaf order. */
  readonly indices: Uint32Array;
  /** Source triangle index of each leaf-ordered triangle. */
  readonly triangleIds: Uint32Array;
  /** Six floats per node. */
  readonly nodeBounds: Float32Array;
  /** Two words per node. */
  readonly nodeData: Uint32Array;
  /** Longest root-to-leaf path. */
  readonly depth: number;

  /** Wrap built arrays. */
  private constructor(buffers: MeshBvhBuffers) {
    this.positions = buffers.positions;
    this.indices = buffers.indices;
    this.triangleIds = buffers.triangleIds;
    this.nodeBounds = buffers.nodeBounds;
    this.nodeData = buffers.nodeData;
    this.depth = buffers.depth;
  }

  /** A BVH from arrays another thread built (see {@link buffers}). */
  static from(buffers: MeshBvhBuffers): MeshBvh {
    return new MeshBvh(buffers);
  }

  /** The arrays, for posting to another thread (transfer their `.buffer`s). */
  get buffers(): MeshBvhBuffers {
    return { positions: this.positions, indices: this.indices, triangleIds: this.triangleIds, nodeBounds: this.nodeBounds, nodeData: this.nodeData, depth: this.depth };
  }

  /** Triangles in the mesh. */
  get triangleCount(): number {
    return this.indices.length / 3;
  }

  /** Nodes in the tree. */
  get nodeCount(): number {
    return this.nodeData.length / 2;
  }

  /** CPU bytes held by the arrays. */
  get byteLength(): number {
    return this.positions.byteLength + this.indices.byteLength + this.triangleIds.byteLength + this.nodeBounds.byteLength + this.nodeData.byteLength;
  }

  /** Model-space bounds of the whole mesh as [minX, minY, minZ, maxX, maxY, maxZ] (zeros when empty). */
  get bounds(): Float32Array {
    return this.nodeBounds.subarray(0, 6);
  }

  /**
   * Build over `positions` (xyz per vertex) and triangle-list `indices`. Keeps `positions` (not copied); `indices` is
   * copied into leaf order. Triangles with an out-of-range index are dropped.
   */
  static build(positions: Float32Array, indices: ArrayLike<number>): MeshBvh {
    const vertexCount = Math.floor(positions.length / 3);
    let triangles = Math.floor(indices.length / 3);
    const source = new Uint32Array(triangles * 3);
    let kept = 0;
    for (let t = 0; t < triangles; t++) {
      const a = indices[t * 3], b = indices[t * 3 + 1], c = indices[t * 3 + 2];
      if (a >= vertexCount || b >= vertexCount || c >= vertexCount)
        continue;

      source[kept * 3] = a;
      source[kept * 3 + 1] = b;
      source[kept * 3 + 2] = c;
      kept++;
    }

    const dropped = kept !== triangles;
    triangles = kept;
    if (triangles === 0) {
      return new MeshBvh({ positions, indices: new Uint32Array(0), triangleIds: new Uint32Array(0), nodeBounds: new Float32Array(6), nodeData: new Uint32Array([0, 0]), depth: 1 });
    }

    // Per-triangle bounds and centroids.
    const triBounds = new Float32Array(triangles * 6);
    const centroids = new Float32Array(triangles * 3);
    for (let t = 0; t < triangles; t++) {
      const a = source[t * 3] * 3, b = source[t * 3 + 1] * 3, c = source[t * 3 + 2] * 3;
      for (let axis = 0; axis < 3; axis++) {
        const va = positions[a + axis], vb = positions[b + axis], vc = positions[c + axis];
        const lo = Math.min(va, vb, vc), hi = Math.max(va, vb, vc);
        triBounds[t * 6 + axis] = lo;
        triBounds[t * 6 + 3 + axis] = hi;
        centroids[t * 3 + axis] = (lo + hi) * 0.5;
      }
    }

    const order = new Uint32Array(triangles);
    for (let t = 0; t < triangles; t++)
      order[t] = t;

    const capacity = Math.max(1, triangles * 2 - 1);
    const nodeBounds = new Float32Array(capacity * 6);
    const nodeData = new Uint32Array(capacity * 2);
    let nodeCount = 0;
    let depth = 1;

    // Bin scratch.
    const binCount = new Int32Array(BIN_COUNT);
    const binBounds = new Float64Array(BIN_COUNT * 6);
    const rightArea = new Float64Array(BIN_COUNT);
    const rightCount = new Int32Array(BIN_COUNT);

    // Work stack: parent to patch (-1 for a left child), range start, range end, depth.
    const work: number[] = [-1, 0, triangles, 1];
    while (work.length > 0) {
      const level = work.pop()!;
      const end = work.pop()!;
      const start = work.pop()!;
      const parent = work.pop()!;
      const node = nodeCount++;
      if (parent >= 0)
        nodeData[parent * 2] = node;

      depth = Math.max(depth, level);

      // Node bounds and centroid bounds.
      let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity, cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;
      for (let i = start; i < end; i++) {
        const t = order[i];
        const o = t * 6;
        minX = Math.min(minX, triBounds[o]);
        minY = Math.min(minY, triBounds[o + 1]);
        minZ = Math.min(minZ, triBounds[o + 2]);
        maxX = Math.max(maxX, triBounds[o + 3]);
        maxY = Math.max(maxY, triBounds[o + 4]);
        maxZ = Math.max(maxZ, triBounds[o + 5]);
        const cx = centroids[t * 3], cy = centroids[t * 3 + 1], cz = centroids[t * 3 + 2];
        cMinX = Math.min(cMinX, cx);
        cMinY = Math.min(cMinY, cy);
        cMinZ = Math.min(cMinZ, cz);
        cMaxX = Math.max(cMaxX, cx);
        cMaxY = Math.max(cMaxY, cy);
        cMaxZ = Math.max(cMaxZ, cz);
      }

      const nb = node * 6;
      nodeBounds[nb] = minX;
      nodeBounds[nb + 1] = minY;
      nodeBounds[nb + 2] = minZ;
      nodeBounds[nb + 3] = maxX;
      nodeBounds[nb + 4] = maxY;
      nodeBounds[nb + 5] = maxZ;

      const count = end - start;
      const makeLeaf = (): void => {
        nodeData[node * 2] = start;
        nodeData[node * 2 + 1] = count;
      };

      if (count <= MAX_LEAF_TRIANGLES) {
        makeLeaf();
        continue;
      }

      // Binned SAH over each axis with a centroid extent. Leaves stay capped at MAX_LEAF_TRIANGLES, so a range this
      // big always splits; the SAH only picks where.
      const parentArea = surfaceArea(maxX - minX, maxY - minY, maxZ - minZ);
      let bestCost = Infinity, bestAxis = -1, bestSplit = 0;
      const cMin = [cMinX, cMinY, cMinZ], cMax = [cMaxX, cMaxY, cMaxZ];
      for (let axis = 0; axis < 3; axis++) {
        const extent = cMax[axis] - cMin[axis];
        if (!(extent > 0))
          continue;

        const scale = BIN_COUNT / extent;
        binCount.fill(0);
        for (let b = 0; b < BIN_COUNT; b++) {
          binBounds[b * 6] = binBounds[b * 6 + 1] = binBounds[b * 6 + 2] = Infinity;
          binBounds[b * 6 + 3] = binBounds[b * 6 + 4] = binBounds[b * 6 + 5] = -Infinity;
        }

        for (let i = start; i < end; i++) {
          const t = order[i];
          const bin = Math.min(BIN_COUNT - 1, Math.floor((centroids[t * 3 + axis] - cMin[axis]) * scale));
          binCount[bin]++;
          const o = t * 6, bb = bin * 6;
          for (let k = 0; k < 3; k++) {
            binBounds[bb + k] = Math.min(binBounds[bb + k], triBounds[o + k]);
            binBounds[bb + 3 + k] = Math.max(binBounds[bb + 3 + k], triBounds[o + 3 + k]);
          }
        }

        // Sweep from the right, recording area and count of bins [b, BIN_COUNT).
        let rx0 = Infinity, ry0 = Infinity, rz0 = Infinity, rx1 = -Infinity, ry1 = -Infinity, rz1 = -Infinity, rc = 0;
        for (let b = BIN_COUNT - 1; b > 0; b--) {
          const bb = b * 6;
          rx0 = Math.min(rx0, binBounds[bb]); ry0 = Math.min(ry0, binBounds[bb + 1]); rz0 = Math.min(rz0, binBounds[bb + 2]);
          rx1 = Math.max(rx1, binBounds[bb + 3]); ry1 = Math.max(ry1, binBounds[bb + 4]); rz1 = Math.max(rz1, binBounds[bb + 5]);
          rc += binCount[b];
          rightCount[b] = rc;
          rightArea[b] = rc > 0 ? surfaceArea(rx1 - rx0, ry1 - ry0, rz1 - rz0) : 0;
        }

        // Sweep from the left: split before bin b.
        let lx0 = Infinity, ly0 = Infinity, lz0 = Infinity, lx1 = -Infinity, ly1 = -Infinity, lz1 = -Infinity, lc = 0;
        for (let b = 1; b < BIN_COUNT; b++) {
          const bb = (b - 1) * 6;
          lx0 = Math.min(lx0, binBounds[bb]); ly0 = Math.min(ly0, binBounds[bb + 1]); lz0 = Math.min(lz0, binBounds[bb + 2]);
          lx1 = Math.max(lx1, binBounds[bb + 3]); ly1 = Math.max(ly1, binBounds[bb + 4]); lz1 = Math.max(lz1, binBounds[bb + 5]);
          lc += binCount[b - 1];
          if (lc === 0 || rightCount[b] === 0)
            continue;

          const cost = TRAVERSAL_COST + (surfaceArea(lx1 - lx0, ly1 - ly0, lz1 - lz0) * lc + rightArea[b] * rightCount[b]) / Math.max(parentArea, 1e-30);
          if (cost < bestCost) {
            bestCost = cost;
            bestAxis = axis;
            bestSplit = b;
          }
        }
      }

      let mid: number;
      if (bestAxis < 0) {
        // Every centroid coincides: split the range in half so leaves stay small.
        mid = start + (count >> 1);
      } else {
        const scale = BIN_COUNT / (cMax[bestAxis] - cMin[bestAxis]);
        const base = cMin[bestAxis];
        let i = start, j = end - 1;
        while (i <= j) {
          const t = order[i];
          const bin = Math.min(BIN_COUNT - 1, Math.floor((centroids[t * 3 + bestAxis] - base) * scale));
          if (bin < bestSplit) {
            i++;
          } else {
            order[i] = order[j];
            order[j] = t;
            j--;
          }
        }

        mid = i;
        if (mid === start || mid === end)
          mid = start + (count >> 1);
      }

      nodeData[node * 2 + 1] = 0;
      // Right child first onto the stack so the left child is built next and lands at node + 1.
      work.push(node, mid, end, level + 1);
      work.push(-1, start, mid, level + 1);
    }

    const leafIndices = new Uint32Array(triangles * 3);
    for (let i = 0; i < triangles; i++) {
      const t = order[i];
      leafIndices[i * 3] = source[t * 3];
      leafIndices[i * 3 + 1] = source[t * 3 + 1];
      leafIndices[i * 3 + 2] = source[t * 3 + 2];
    }

    // Source triangle ids: positions in the caller's index list, skipping dropped triangles' slots.
    let triangleIds = order;
    if (dropped) {
      const map = new Uint32Array(triangles);
      for (let t = 0, k = 0; t < indices.length / 3; t++) {
        const a = indices[t * 3], b = indices[t * 3 + 1], c = indices[t * 3 + 2];
        if (a < vertexCount && b < vertexCount && c < vertexCount)
          map[k++] = t;
      }

      triangleIds = new Uint32Array(triangles);
      for (let i = 0; i < triangles; i++)
        triangleIds[i] = map[order[i]];
    }

    return new MeshBvh({
      positions,
      indices: leafIndices,
      triangleIds,
      nodeBounds: nodeBounds.slice(0, nodeCount * 6),
      nodeData: nodeData.slice(0, nodeCount * 2),
      depth,
    });
  }

  /**
   * Closest triangle the segment `o + t d` (t in 0..`tMax`) passes through, honouring `cull`. Writes `out` and
   * returns true on a hit; `out` is untouched on a miss. With `each`, every triangle crossed is written to `out` and
   * passed to `each` in traversal order instead (the engine's `RunAll` reports every crossing), and the return says
   * whether there was any.
   */
  raycast(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, tMax: number, cull: MeshCullMode, out: MeshHit, each: ((hit: MeshHit) => void) | null = null): boolean {
    if (this.indices.length === 0)
      return false;

    ensureStack(this.depth);
    const nodes = stackNodes, entries = stackEntry;
    const bounds = this.nodeBounds, data = this.nodeData, pos = this.positions, idx = this.indices;
    const ix = dx !== 0 ? 1 / dx : HUGE, iy = dy !== 0 ? 1 / dy : HUGE, iz = dz !== 0 ? 1 / dz : HUGE;
    let best = tMax;
    let bestTri = -1, bestU = 0, bestV = 0, bestFront = true;

    const rootEntry = slab(bounds, 0, ox, oy, oz, ix, iy, iz, 0, best);
    if (rootEntry === Infinity)
      return false;

    let sp = 0;
    nodes[sp] = 0;
    entries[sp++] = rootEntry;
    while (sp > 0) {
      const node = nodes[--sp];
      if (entries[sp] > best)
        continue;

      const count = data[node * 2 + 1];
      if (count > 0) {
        const first = data[node * 2];
        for (let tri = first; tri < first + count; tri++) {
          const a = idx[tri * 3] * 3, b = idx[tri * 3 + 1] * 3, c = idx[tri * 3 + 2] * 3;
          const ax = pos[a], ay = pos[a + 1], az = pos[a + 2];
          const e1x = pos[b] - ax, e1y = pos[b + 1] - ay, e1z = pos[b + 2] - az;
          const e2x = pos[c] - ax, e2y = pos[c + 1] - ay, e2z = pos[c + 2] - az;
          // Moller-Trumbore. det > 0 means the ray meets the front (counter-clockwise) face.
          const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
          const det = e1x * px + e1y * py + e1z * pz;
          if (det === 0 || (cull === MeshCullMode.Back && det < 0) || (cull === MeshCullMode.Front && det > 0))
            continue;

          const inv = 1 / det;
          const sx = ox - ax, sy = oy - ay, sz = oz - az;
          const u = (sx * px + sy * py + sz * pz) * inv;
          if (u < 0 || u > 1)
            continue;

          const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
          const v = (dx * qx + dy * qy + dz * qz) * inv;
          if (v < 0 || u + v > 1)
            continue;

          const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
          if (t < 0 || t >= best)
            continue;

          if (each) {
            this.writeRayHit(out, tri, t, u, v, det > 0, ox, oy, oz, dx, dy, dz);
            each(out);
            bestTri = tri;
            continue;
          }

          best = t;
          bestTri = tri;
          bestU = u;
          bestV = v;
          bestFront = det > 0;
        }

        continue;
      }

      const left = node + 1, right = data[node * 2];
      const tl = slab(bounds, left, ox, oy, oz, ix, iy, iz, 0, best);
      const tr = slab(bounds, right, ox, oy, oz, ix, iy, iz, 0, best);
      // Push the farther child first so the nearer one is visited next.
      if (tl <= tr) {
        if (tr !== Infinity) { nodes[sp] = right; entries[sp++] = tr; }
        if (tl !== Infinity) { nodes[sp] = left; entries[sp++] = tl; }
      } else {
        if (tl !== Infinity) { nodes[sp] = left; entries[sp++] = tl; }
        nodes[sp] = right; entries[sp++] = tr;
      }
    }

    if (bestTri < 0)
      return false;

    if (!each)
      this.writeRayHit(out, bestTri, best, bestU, bestV, bestFront, ox, oy, oz, dx, dy, dz);

    return true;
  }

  /** Fill `out` with a ray's hit on leaf-ordered triangle `tri` at `t`. */
  private writeRayHit(out: MeshHit, tri: number, t: number, u: number, v: number, front: boolean, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): void {
    const pos = this.positions, idx = this.indices;
    const a = idx[tri * 3] * 3, b = idx[tri * 3 + 1] * 3, c = idx[tri * 3 + 2] * 3;
    const e1x = pos[b] - pos[a], e1y = pos[b + 1] - pos[a + 1], e1z = pos[b + 2] - pos[a + 2];
    const e2x = pos[c] - pos[a], e2y = pos[c + 1] - pos[a + 1], e2z = pos[c + 2] - pos[a + 2];
    let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= len; ny /= len; nz /= len;

    out.t = t;
    out.triangle = this.triangleIds[tri];
    out.nx = nx;
    out.ny = ny;
    out.nz = nz;
    out.px = ox + dx * t;
    out.py = oy + dy * t;
    out.pz = oz + dz * t;
    out.u = u;
    out.v = v;
    out.frontFace = front;
    out.startedSolid = false;
  }

  /**
   * Closest contact of a sphere of `radius` swept along `o + t d` (t in 0..`tMax`). `cull` skips triangles the sphere
   * moves away from the front (Back) or back (Front) of. A sphere already touching the mesh at the start hits at t 0
   * with {@link MeshHit.startedSolid}. Writes `out` and returns true on a hit. With `each`, every triangle the sphere
   * touches is reported as in {@link raycast}.
   */
  sphereCast(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, radius: number, tMax: number, cull: MeshCullMode, out: MeshHit, each: ((hit: MeshHit) => void) | null = null): boolean {
    if (radius <= 0)
      return this.raycast(ox, oy, oz, dx, dy, dz, tMax, cull, out, each);

    if (this.indices.length === 0)
      return false;

    ensureStack(this.depth);
    const nodes = stackNodes, entries = stackEntry;
    const bounds = this.nodeBounds, data = this.nodeData, pos = this.positions, idx = this.indices;
    const ix = dx !== 0 ? 1 / dx : HUGE, iy = dy !== 0 ? 1 / dy : HUGE, iz = dz !== 0 ? 1 / dz : HUGE;
    const s = sphereScratch;
    let best = tMax;
    let found = false;
    let hitTri = -1, hpx = 0, hpy = 0, hpz = 0, hnx = 0, hny = 0, hnz = 0, hOverlap = false;

    const rootEntry = slab(bounds, 0, ox, oy, oz, ix, iy, iz, radius, best);
    if (rootEntry === Infinity)
      return false;

    let sp = 0;
    nodes[sp] = 0;
    entries[sp++] = rootEntry;
    while (sp > 0) {
      const node = nodes[--sp];
      if (entries[sp] > best)
        continue;

      const count = data[node * 2 + 1];
      if (count > 0) {
        const first = data[node * 2];
        for (let tri = first; tri < first + count; tri++) {
          const a = idx[tri * 3] * 3, b = idx[tri * 3 + 1] * 3, c = idx[tri * 3 + 2] * 3;
          if (!sweepTriangle(pos, a, b, c, ox, oy, oz, dx, dy, dz, radius, best, cull, s))
            continue;

          if (each) {
            writeSphereHit(out, this.triangleIds[tri], s);
            each(out);
            found = true;
            continue;
          }

          best = s.t;
          found = true;
          hitTri = tri;
          hpx = s.px; hpy = s.py; hpz = s.pz;
          hnx = s.nx; hny = s.ny; hnz = s.nz;
          hOverlap = s.overlap;
        }

        continue;
      }

      const left = node + 1, right = data[node * 2];
      const tl = slab(bounds, left, ox, oy, oz, ix, iy, iz, radius, best);
      const tr = slab(bounds, right, ox, oy, oz, ix, iy, iz, radius, best);
      if (tl <= tr) {
        if (tr !== Infinity) { nodes[sp] = right; entries[sp++] = tr; }
        if (tl !== Infinity) { nodes[sp] = left; entries[sp++] = tl; }
      } else {
        if (tl !== Infinity) { nodes[sp] = left; entries[sp++] = tl; }
        nodes[sp] = right; entries[sp++] = tr;
      }
    }

    if (!found)
      return false;

    if (each)
      return true;

    out.t = best;
    out.triangle = this.triangleIds[hitTri];
    out.nx = hnx;
    out.ny = hny;
    out.nz = hnz;
    out.px = hpx;
    out.py = hpy;
    out.pz = hpz;
    out.u = 0;
    out.v = 0;
    out.frontFace = true;
    out.startedSolid = hOverlap;
    return true;
  }
}

/** Fill `out` with a sphere's contact `s` on source triangle `triangle`. */
function writeSphereHit(out: MeshHit, triangle: number, s: typeof sphereScratch): void {
  out.t = s.t;
  out.triangle = triangle;
  out.nx = s.nx; out.ny = s.ny; out.nz = s.nz;
  out.px = s.px; out.py = s.py; out.pz = s.pz;
  out.u = 0;
  out.v = 0;
  out.frontFace = true;
  out.startedSolid = s.overlap;
}

/** Surface area of a box with sides `x`, `y`, `z` (half of it, which is all the SAH compares). */
function surfaceArea(x: number, y: number, z: number): number {
  return x * y + y * z + z * x;
}

/**
 * Earliest time in 0..`best` a sphere of radius `r` moving along `o + t d` touches triangle (a, b, c) (vertex offsets
 * into `pos`). Tests the face first, then its three edges (cylinders) and corners (spheres). Writes `s`.
 */
function sweepTriangle(pos: Float32Array, a: number, b: number, c: number, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, r: number, best: number, cull: MeshCullMode, s: typeof sphereScratch): boolean {
  const ax = pos[a], ay = pos[a + 1], az = pos[a + 2];
  const bx = pos[b], by = pos[b + 1], bz = pos[b + 2];
  const cx = pos[c], cy = pos[c + 1], cz = pos[c + 2];
  const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
  const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
  let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (len === 0)
    return false;

  nx /= len; ny /= len; nz /= len;
  const dn = dx * nx + dy * ny + dz * nz;
  if ((cull === MeshCullMode.Back && dn >= 0) || (cull === MeshCullMode.Front && dn <= 0))
    return false;

  const s0 = (ox - ax) * nx + (oy - ay) * ny + (oz - az) * nz;
  const side = s0 >= 0 ? 1 : -1;
  let found = false;
  let bestT = best;

  if (Math.abs(s0) <= r) {
    // Overlapping the face's slab at the start: touching the face itself when the centre projects inside it.
    const qx = ox - nx * s0, qy = oy - ny * s0, qz = oz - nz * s0;
    if (insideTriangle(qx, qy, qz, ax, ay, az, bx, by, bz, cx, cy, cz, nx, ny, nz)) {
      s.t = 0;
      s.px = qx; s.py = qy; s.pz = qz;
      s.nx = nx * side; s.ny = ny * side; s.nz = nz * side;
      s.overlap = true;
      return true;
    }
  } else {
    // Moving away from (or along) the face on the side it starts: it can never be reached.
    if (dn * side >= 0)
      return false;

    const t = (side * r - s0) / dn;
    if (t > bestT)
      return false;

    const qx = ox + dx * t - nx * side * r, qy = oy + dy * t - ny * side * r, qz = oz + dz * t - nz * side * r;
    if (insideTriangle(qx, qy, qz, ax, ay, az, bx, by, bz, cx, cy, cz, nx, ny, nz)) {
      s.t = t;
      s.px = qx; s.py = qy; s.pz = qz;
      s.nx = nx * side; s.ny = ny * side; s.nz = nz * side;
      s.overlap = false;
      return true;
    }
  }

  // The face was missed: the sphere can only first touch an edge or a corner.
  if (sweepEdge(ax, ay, az, bx, by, bz, ox, oy, oz, dx, dy, dz, r, bestT, s)) { bestT = s.t; found = true; }
  if (sweepEdge(bx, by, bz, cx, cy, cz, ox, oy, oz, dx, dy, dz, r, bestT, s)) { bestT = s.t; found = true; }
  if (sweepEdge(cx, cy, cz, ax, ay, az, ox, oy, oz, dx, dy, dz, r, bestT, s)) { bestT = s.t; found = true; }
  if (sweepPoint(ax, ay, az, ox, oy, oz, dx, dy, dz, r, bestT, s)) { bestT = s.t; found = true; }
  if (sweepPoint(bx, by, bz, ox, oy, oz, dx, dy, dz, r, bestT, s)) { bestT = s.t; found = true; }
  if (sweepPoint(cx, cy, cz, ox, oy, oz, dx, dy, dz, r, bestT, s)) { bestT = s.t; found = true; }
  if (!found)
    return false;

  // Each feature sweep wrote the scratch only when earlier, so it holds the earliest contact.
  return true;
}

/** Whether point q on the triangle's plane lies inside triangle (a, b, c) with unit normal n (edges inclusive). */
function insideTriangle(qx: number, qy: number, qz: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, nx: number, ny: number, nz: number): boolean {
  if (edgeSide(ax, ay, az, bx, by, bz, qx, qy, qz, nx, ny, nz) < 0)
    return false;

  if (edgeSide(bx, by, bz, cx, cy, cz, qx, qy, qz, nx, ny, nz) < 0)
    return false;

  return edgeSide(cx, cy, cz, ax, ay, az, qx, qy, qz, nx, ny, nz) >= 0;
}

/** The signed side of q relative to edge p -> r around normal n: `((r - p) x (q - p)) . n`, >= 0 inside. */
function edgeSide(px: number, py: number, pz: number, rx: number, ry: number, rz: number, qx: number, qy: number, qz: number, nx: number, ny: number, nz: number): number {
  const ex = rx - px, ey = ry - py, ez = rz - pz;
  const wx = qx - px, wy = qy - py, wz = qz - pz;
  return (ey * wz - ez * wy) * nx + (ez * wx - ex * wz) * ny + (ex * wy - ey * wx) * nz;
}

/** A sphere swept along `o + t d` against the cylinder around segment p -> q; writes `s` when earlier than `best`. */
function sweepEdge(px: number, py: number, pz: number, qx: number, qy: number, qz: number, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, r: number, best: number, s: typeof sphereScratch): boolean {
  const abx = qx - px, aby = qy - py, abz = qz - pz;
  const aox = ox - px, aoy = oy - py, aoz = oz - pz;
  const abab = abx * abx + aby * aby + abz * abz;
  if (abab === 0)
    return false;

  const abd = abx * dx + aby * dy + abz * dz;
  const abao = abx * aox + aby * aoy + abz * aoz;
  const dd = dx * dx + dy * dy + dz * dz;
  const aod = aox * dx + aoy * dy + aoz * dz;
  const aoao = aox * aox + aoy * aoy + aoz * aoz;
  const qa = abab * dd - abd * abd;
  const qb = abab * aod - abao * abd;
  const qc = abab * aoao - abao * abao - r * r * abab;
  let t: number;
  if (qc <= 0) {
    // Already within the infinite cylinder: touching when the closest point lies on the segment.
    t = 0;
  } else {
    if (qa <= 1e-12 * abab * dd)
      return false;

    const disc = qb * qb - qa * qc;
    if (disc < 0)
      return false;

    t = (-qb - Math.sqrt(disc)) / qa;
    if (t < 0)
      return false;
  }

  if (t >= best)
    return false;

  const sParam = (abao + t * abd) / abab;
  if (sParam < 0 || sParam > 1)
    return false;

  const cx = px + abx * sParam, cy = py + aby * sParam, cz = pz + abz * sParam;
  writeFeature(s, t, cx, cy, cz, ox + dx * t, oy + dy * t, oz + dz * t, qc <= 0);
  return true;
}

/** A sphere swept along `o + t d` against point p; writes `s` when earlier than `best`. */
function sweepPoint(px: number, py: number, pz: number, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, r: number, best: number, s: typeof sphereScratch): boolean {
  const mx = ox - px, my = oy - py, mz = oz - pz;
  const b = mx * dx + my * dy + mz * dz;
  const c = mx * mx + my * my + mz * mz - r * r;
  let t: number;
  if (c <= 0) {
    t = 0;
  } else {
    if (b >= 0)
      return false;

    const dd = dx * dx + dy * dy + dz * dz;
    const disc = b * b - dd * c;
    if (disc < 0)
      return false;

    t = (-b - Math.sqrt(disc)) / dd;
  }

  if (t >= best)
    return false;

  writeFeature(s, t, px, py, pz, ox + dx * t, oy + dy * t, oz + dz * t, c <= 0);
  return true;
}

/** Record a contact at feature point c with the sphere centred at m. */
function writeFeature(s: typeof sphereScratch, t: number, cx: number, cy: number, cz: number, mx: number, my: number, mz: number, overlap: boolean): void {
  let nx = mx - cx, ny = my - cy, nz = mz - cz;
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (len > 0) {
    nx /= len; ny /= len; nz /= len;
  } else {
    nx = 0; ny = 0; nz = 1;
  }

  s.t = t;
  s.px = cx; s.py = cy; s.pz = cz;
  s.nx = nx; s.ny = ny; s.nz = nz;
  s.overlap = overlap;
}
