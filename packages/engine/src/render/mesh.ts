import { MeshoptSimplifier } from "meshoptimizer/simplifier";
import { Log } from "../core/log.ts";
import { Model } from "../resources/assets.ts";
import { ResourceLibrary } from "../resources/resource-library.ts";
import { AssetDownloads, type AssetDownload } from "../resources/downloads.ts";
import { BBox } from "../math/bbox.ts";
import { Vector3 } from "../math/vector3.ts";
import { computeBounds, computeNormals, computeTangents, parseGlb, type MeshData, type SubMesh } from "./glb.ts";
import { AssetWorkers, type MeshLodConfig } from "./codecs/asset-workers.ts";
import { packMesh, PACKED_VERTEX_STRIDE, type PackedMesh } from "./codecs/mesh-packing.ts";
import { setProceduralTriangles } from "./trace/procedural-triangles.ts";
import type { UploadQueue } from "./upload-budget.ts";

/** Interleaved vertex: position float32x3, normal snorm16x4, tangent snorm16x4 (w = bitangent sign), uv float32x2 = 36 bytes. */
export const VERTEX_STRIDE = PACKED_VERTEX_STRIDE;

/** The vertex buffer layout every mesh pipeline shares. Shaders declare normal as vec3f and tangent as vec4f. */
export const VERTEX_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x3" },
    { shaderLocation: 1, offset: 12, format: "snorm16x4" },
    { shaderLocation: 2, offset: 20, format: "snorm16x4" },
    { shaderLocation: 3, offset: 28, format: "float32x2" },
  ],
};

let nextMeshId = 1;

/** One LOD level on a {@link GpuMesh}, sharing the mesh's vertex and index buffers. */
export interface GpuMeshLod {
  /** Cumulative geometric error normalized by model-space bounding sphere radius (0 for LOD 0). */
  readonly error: number;
  /** Per-submesh index ranges inside {@link GpuMesh.indexBuffer}. */
  readonly submeshes: readonly SubMesh[];
}

/** A mesh living on the GPU, split into material ranges (and optional LOD levels). */
export interface GpuMesh {
  /** Unique per upload; draw batching keys on it. */
  readonly id: number;
  /** {@link VERTEX_LAYOUT} vertices. */
  readonly vertexBuffer: GPUBuffer;
  /** Triangle-list indices (LOD 0 followed by any generated LOD 1..N ranges). */
  readonly indexBuffer: GPUBuffer;
  /** Width of {@link indexBuffer}'s indices. */
  readonly indexFormat: GPUIndexFormat;
  /** Material ranges of LOD 0 in the index buffer. */
  readonly submeshes: SubMesh[];
  /** Model-space bounds. */
  readonly bounds: BBox;
  /** Bounding sphere radius around the bounds center (model space, unscaled). */
  readonly radius: number;
  /** Optional LOD chain (`lods[0]` = full detail, `lods[1..N]` = simplified ranges sharing vertex/index buffers). */
  readonly lods?: readonly GpuMeshLod[];
  /** Normalized error per LOD level (`lodErrors[k] === lods[k].error`), for `chooseLodLevel` / `chooseLodByTexels`. */
  readonly lodErrors?: readonly number[];
}

/** GPU memory held by uploaded meshes, and mesh loads still in flight (profiling, load screens). */
export const MeshStats = {
  /** Meshes uploaded. */
  meshes: 0,
  /** Vertices uploaded. */
  vertices: 0,
  /** Indices uploaded. */
  indices: 0,
  /** Bytes of vertex buffers. */
  vertexBytes: 0,
  /** Bytes of index buffers. */
  indexBytes: 0,
  /** Mesh files fetched (compiled or source). */
  downloadBytes: 0,
  /** Loads started and not finished. */
  pending: 0,
  /** Milliseconds the main thread spent creating and filling mesh buffers. */
  mainThreadMs: 0,
  /** `performance.now()` when the latest load finished. */
  lastLoadedAt: 0,
};

/** Options for {@link loadGpuMesh}. */
export interface LoadGpuMeshOptions {
  /** Use the compiled meshopt GLB when available. */
  compiled: boolean;
  /** Optional frame-budgeted upload queue; falls back to immediate upload when omitted or inactive. */
  uploadQueue?: UploadQueue;
  /** When true, generates simplified LOD index ranges sharing the 36-byte vertex buffer. */
  generateLods?: boolean;
  /** Optional LOD simplification tuning. */
  lodConfig?: MeshLodConfig;
}

/**
 * Generate simplified LOD index ranges sharing `packed.vertices` and appended to `packed.indices`,
 * using `MeshoptSimplifier` (ported from Borealis `LodBuilder.cs`).
 */
export async function generateMeshLods(
  data: MeshData,
  packed: PackedMesh,
  config?: MeshLodConfig,
): Promise<{ packed: PackedMesh; lods: GpuMeshLod[] } | null> {
  const maxLevels = Math.max(1, Math.min(6, config?.maxLevels ?? 3));
  const ratio = config?.ratio ?? 0.5;
  const keepRatio = config?.keepRatio ?? 0.8;
  const minTriangles = Math.max(4, config?.minTriangles ?? 16);
  const minRangeTriangles = Math.max(minTriangles, config?.minRangeTriangles ?? 64);

  const ex = (data.maxs[0] - data.mins[0]) * 0.5;
  const ey = (data.maxs[1] - data.mins[1]) * 0.5;
  const ez = (data.maxs[2] - data.mins[2]) * 0.5;
  const radius = Math.sqrt(ex * ex + ey * ey + ez * ez);
  if (!(radius > 0) || !Number.isFinite(radius))
    return null;

  await MeshoptSimplifier.ready;

  const subChains: Array<Array<{ indices: Uint32Array; error: number }>> = [];
  let maxDepth = 0;

  for (let s = 0; s < data.submeshes.length; s++) {
    const sub = data.submeshes[s];
    const baseSlice = data.indices.subarray(sub.firstIndex, sub.firstIndex + sub.indexCount);
    const chain: Array<{ indices: Uint32Array; error: number }> = [{ indices: baseSlice, error: 0 }];

    if (sub.indexCount / 3 >= minRangeTriangles) {
      let current = baseSlice;
      let cumulativeError = 0;
      for (let level = 0; level < maxLevels; level++) {
        const curTris = Math.floor(current.length / 3);
        if (curTris <= minTriangles)
          break;

        const targetIndices = Math.min(Math.max(Math.floor(curTris * ratio), minTriangles) * 3, current.length);
        const [simplified, stepError] = MeshoptSimplifier.simplify(
          current,
          data.positions,
          3,
          targetIndices,
          1e9,
          ["ErrorAbsolute"],
        );

        if (simplified.length < 3 || simplified.length > current.length * keepRatio || !Number.isFinite(stepError))
          break;

        cumulativeError += stepError;
        chain.push({ indices: simplified, error: cumulativeError / radius });
        current = simplified;
      }
    }

    if (chain.length - 1 > maxDepth)
      maxDepth = chain.length - 1;
    subChains.push(chain);
  }

  if (maxDepth === 0)
    return null;

  const baseIndexCount = data.indices.length;
  let extraIndices = 0;
  for (let level = 1; level <= maxDepth; level++) {
    for (let s = 0; s < subChains.length; s++) {
      const chain = subChains[s];
      if (level < chain.length)
        extraIndices += chain[level].indices.length;
    }
  }

  const totalIndices = baseIndexCount + extraIndices;
  const narrow = packed.indexFormat === "uint16";
  const combinedCount = narrow && totalIndices % 2 !== 0 ? totalIndices + 1 : totalIndices;
  const combined = narrow ? new Uint16Array(combinedCount) : new Uint32Array(combinedCount);
  combined.set(data.indices, 0);

  const lods: GpuMeshLod[] = [{ error: 0, submeshes: packed.submeshes }];
  let cursor = baseIndexCount;

  for (let level = 1; level <= maxDepth; level++) {
    const levelSubmeshes: SubMesh[] = [];
    let levelError = 0;

    for (let s = 0; s < data.submeshes.length; s++) {
      const chain = subChains[s];
      if (level < chain.length) {
        const entry = chain[level];
        combined.set(entry.indices, cursor);
        levelSubmeshes.push({ firstIndex: cursor, indexCount: entry.indices.length, material: data.submeshes[s].material });
        cursor += entry.indices.length;
        if (entry.error > levelError)
          levelError = entry.error;
      } else {
        const prev = lods[level - 1].submeshes[s];
        levelSubmeshes.push(prev);
        const lastError = chain[chain.length - 1].error;
        if (lastError > levelError)
          levelError = lastError;
      }
    }

    lods.push({ error: levelError, submeshes: levelSubmeshes });
  }

  return {
    packed: { ...packed, indices: combined.buffer },
    lods,
  };
}

/** Return the submesh index range for `lod` on `mesh`, falling back to LOD 0 when absent. */
export function meshSubmeshForLod(mesh: GpuMesh, submesh: number, lod: number): SubMesh {
  if (lod > 0 && mesh.lods && lod < mesh.lods.length)
    return mesh.lods[lod].submeshes[submesh] ?? mesh.submeshes[submesh];
  return mesh.submeshes[submesh];
}

/** Upload CPU mesh data (procedural meshes). */
export function uploadMesh(device: GPUDevice, data: MeshData, label = "mesh"): GpuMesh {
  return uploadPackedMesh(device, packMesh(data), label);
}

/** Upload a mesh already in the GPU layout, optionally attaching generated LOD ranges. */
export function uploadPackedMesh(device: GPUDevice, packed: PackedMesh, label = "mesh", lods?: readonly GpuMeshLod[]): GpuMesh {
  const started = performance.now();
  // Mapped at creation: filled in place, without queue.writeBuffer's staging copy or its waits on a busy GPU process.
  const filled = (data: ArrayBuffer, usage: GPUBufferUsageFlags, name: string) => {
    const buffer = device.createBuffer({ label: `${label} ${name}`, size: Math.max(16, Math.ceil(data.byteLength / 4) * 4), usage, mappedAtCreation: true });
    new Uint8Array(buffer.getMappedRange(), 0, data.byteLength).set(new Uint8Array(data));
    buffer.unmap();
    return buffer;
  };

  const vertexBuffer = filled(packed.vertices, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, "vertices");
  const indexBuffer = filled(packed.indices, GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST, "indices");

  MeshStats.meshes++;
  MeshStats.vertices += packed.vertexCount;
  const maxSubmeshIndex = packed.submeshes.reduce((total, submesh) => Math.max(total, submesh.firstIndex + submesh.indexCount), 0);
  const maxLodIndex = lods
    ? lods.reduce(
        (best, lod) => Math.max(best, lod.submeshes.reduce((t, s) => Math.max(t, s.firstIndex + s.indexCount), 0)),
        maxSubmeshIndex,
      )
    : maxSubmeshIndex;
  MeshStats.indices += maxLodIndex;
  MeshStats.vertexBytes += vertexBuffer.size;
  MeshStats.indexBytes += indexBuffer.size;

  const bounds = new BBox(Vector3.fromArray(packed.mins), Vector3.fromArray(packed.maxs));
  MeshStats.mainThreadMs += performance.now() - started;

  const hasLods = lods !== undefined && lods.length > 1;
  return {
    id: nextMeshId++,
    vertexBuffer,
    indexBuffer,
    indexFormat: packed.indexFormat,
    submeshes: packed.submeshes,
    bounds,
    radius: bounds.extents.length,
    lods: hasLods ? lods : undefined,
    lodErrors: hasLods ? lods.map((l) => l.error) : undefined,
  };
}

/**
 * Load a model's GLB onto the GPU. The compiled mesh (meshopt-compressed, normals and tangents baked) is used when
 * the asset provider lists one and `compiled` allows it; otherwise the source GLB. Fetching, decoding and vertex
 * packing run on an asset worker, so the main thread only copies the finished buffers; without workers it all runs
 * here (tests).
 */
export async function loadGpuMesh(device: GPUDevice, meshPath: string, label: string, options: LoadGpuMeshOptions): Promise<GpuMesh> {
  const provider = ResourceLibrary.provider;
  if (!provider)
    throw new Error("no asset provider");

  const path = ResourceLibrary.normalizePath(meshPath);
  const workers = AssetWorkers.shared;
  MeshStats.pending++;
  let download: AssetDownload | null = null;
  try {
    const compiled = options.compiled ? (await provider.compiled?.())?.meshes[path] : undefined;
    // Tracked from fetch to upload, so loading screens count the mesh until it is resident.
    download = AssetDownloads.begin(path, compiled?.bytes ?? ResourceLibrary.manifestEntry(path)?.size ?? 0, "meshes");
    const decode = async (file: string): Promise<{ packed: PackedMesh; lods?: readonly GpuMeshLod[] }> => {
      const url = provider.url?.(file);
      if (workers) {
        const decoded = await workers.decodeMesh(url ? { url } : { bytes: await provider.readBinary(file) }, {
          generateLods: options.generateLods,
          lodConfig: options.lodConfig,
        });
        MeshStats.downloadBytes += decoded.downloadBytes;
        return { packed: decoded.mesh, lods: decoded.lods };
      }

      const bytes = await provider.readBinary(file);
      MeshStats.downloadBytes += bytes.byteLength;
      const parsed = parseGlb(bytes);
      const packed = packMesh(parsed);
      if (options.generateLods) {
        const built = await generateMeshLods(parsed, packed, options.lodConfig);
        if (built)
          return built;
      }
      return { packed };
    };

    let result: { packed: PackedMesh; lods?: readonly GpuMeshLod[] } | null = null;
    if (compiled) {
      try {
        result = await decode(compiled.file);
      } catch (error) {
        Log.warning(`Compiled mesh for ${path} failed, loading the source: ${error instanceof Error ? error.message : error}`);
      }
    }

    const finalResult = result ?? (await decode(path));
    const uploadQueue = options.uploadQueue;
    if (uploadQueue) {
      let uploaded: GpuMesh | null = null;
      const bytes = finalResult.packed.vertices.byteLength + finalResult.packed.indices.byteLength;
      await uploadQueue.enqueue(device, {
        category: finalResult.lods ? "lods" : "meshes",
        bytes,
        label,
        needsSubmit: false,
        execute: () => {
          uploaded = uploadPackedMesh(device, finalResult.packed, label, finalResult.lods);
        },
      });
      return uploaded!;
    }

    return uploadPackedMesh(device, finalResult.packed, label, finalResult.lods);
  } catch (error) {
    download?.fail();
    throw error;
  } finally {
    download?.end();
    MeshStats.pending--;
    MeshStats.lastLoadedAt = performance.now();
  }
}

/** Build MeshData from raw positions/uvs/indices, deriving normals and tangents. */
export function buildMeshData(positions: number[], uvs: number[], indices: number[], normals?: number[], material = ""): MeshData {
  const p = new Float32Array(positions);
  const idx = new Uint32Array(indices);
  const uv = new Float32Array(uvs);
  const n = normals ? new Float32Array(normals) : computeNormals(p, idx);
  const t = computeTangents(p, n, uv, idx);
  return { positions: p, normals: n, tangents: t, uvs: uv, indices: idx, submeshes: [{ firstIndex: 0, indexCount: idx.length, material }], ...computeBounds(p) };
}

/** Axis-aligned box centered on the origin with per-face normals. */
export function boxMeshData(size: Vector3): MeshData {
  const h = size.mul(0.5);
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const faces: Array<[number[], number[], number[]]> = [
    [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    [[-1, 0, 0], [0, -1, 0], [0, 0, 1]],
    [[0, 1, 0], [-1, 0, 0], [0, 0, 1]],
    [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
    [[0, 0, 1], [0, 1, 0], [-1, 0, 0]],
    [[0, 0, -1], [0, 1, 0], [1, 0, 0]],
  ];

  for (const [n, u, v] of faces) {
    const base = positions.length / 3;
    for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      positions.push((n[0] + u[0] * su + v[0] * sv) * h.x, (n[1] + u[1] * su + v[1] * sv) * h.y, (n[2] + u[2] * su + v[2] * sv) * h.z);
      normals.push(n[0], n[1], n[2]);
      uvs.push((su + 1) / 2, 1 - (sv + 1) / 2);
    }

    // Wind counter-clockwise when viewed from outside (front faces are CCW).
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  return buildMeshData(positions, uvs, indices, normals);
}

/**
 * UV sphere centered on the origin, built the way ModelDoc's `RenderPrimitiveSphere` builds the engine's
 * `models/dev/sphere.vmdl` (radius 32, 64 x 64): `segmentsV - 1` rings of `segmentsU + 1` vertices (the seam
 * duplicated) at theta = PI j / segmentsV from +Z and phi = 2 PI i / segmentsU from +X toward +Y, in single precision.
 * Each pole is a fan whose pole vertex is split per segment, taking the u of the segment's left edge. u runs from -0.5
 * to 0.5 around the equator (0 at -X), v from 0 at the north pole to 1 at the south pole. Matches the importer's
 * primitive (tools/importer/src/primitives.ts), which is checked against the compiled model.
 */
export function sphereMeshData(radius: number, segmentsU = 64, segmentsV = 64): MeshData {
  const f = Math.fround;
  const su = Math.max(3, Math.round(segmentsU));
  const sv = Math.max(2, Math.round(segmentsV));
  const r = f(radius);
  const pi = f(Math.PI), twoPi = f(2 * Math.PI);
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  /** Append the vertex at segment `i`, ring `j`; returns its index. */
  const vertex = (i: number, j: number): number => {
    const theta = f(f(pi * j) / sv);
    const phi = f(f(twoPi * i) / su);
    const st = f(Math.sin(theta)), ct = f(Math.cos(theta)), sp = f(Math.sin(phi)), cp = f(Math.cos(phi));
    const x = f(f(r * st) * cp), y = f(f(r * st) * sp), z = f(r * ct);
    const length = Math.hypot(x, y, z) || 1;
    positions.push(x, y, z);
    normals.push(x / length, y / length, z / length);
    uvs.push(i / su - 0.5, j / sv);
    return positions.length / 3 - 1;
  };

  const north: number[] = [];
  for (let i = 0; i < su; i++)
    north.push(vertex(i, 0));

  // ring(j)[i] for j in 1 .. sv - 1, i in 0 .. su.
  const rings: number[][] = [];
  for (let j = 1; j < sv; j++) {
    const ring: number[] = [];
    for (let i = 0; i <= su; i++)
      ring.push(vertex(i, j));
    rings.push(ring);
  }

  const south: number[] = [];
  for (let i = 0; i < su; i++)
    south.push(vertex(i, sv));

  for (let i = 0; i < su; i++)
    indices.push(north[i], rings[0][i], rings[0][i + 1]);

  for (let j = 0; j < rings.length - 1; j++) {
    for (let i = 0; i < su; i++) {
      const a = rings[j][i], b = rings[j + 1][i], c = rings[j + 1][i + 1], d = rings[j][i + 1];
      indices.push(a, b, c, a, c, d);
    }
  }

  const last = rings[rings.length - 1];
  for (let i = 0; i < su; i++)
    indices.push(south[i], last[i + 1], last[i]);

  return buildMeshData(positions, uvs, indices, normals);
}

/** Flat square on the XY plane facing +Z. */
export function planeMeshData(size: number): MeshData {
  const h = size / 2;
  return buildMeshData([-h, -h, 0, h, -h, 0, h, h, 0, -h, h, 0], [0, 1, 1, 1, 1, 0, 0, 0], [0, 1, 2, 0, 2, 3], [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
}

/** Render-side state attached to `Model.renderData`. */
export interface ModelRenderData {
  status: "loading" | "ready" | "error";
  mesh: GpuMesh | null;
  /** Procedural meshes are uploaded on first use from this CPU data. */
  pending?: MeshData;
  /** The model version this mesh was built from. */
  version: number;
}

function proceduralModel(name: string, data: MeshData): Model {
  const model = new Model(`procedural/${name}.model`);
  model.state = "loaded";
  model.isProcedural = true;
  model.bounds = new BBox(Vector3.fromArray(data.mins), Vector3.fromArray(data.maxs));
  model.renderData = { status: "loading", mesh: null, pending: data, version: model.version } satisfies ModelRenderData;
  setProceduralTriangles(model, data.positions, data.indices);
  return model;
}

let cube: Model | null = null;
let sphere: Model | null = null;
let plane: Model | null = null;

/**
 * Built-in models that need no asset files (engine `models/dev/box.vmdl`, `models/dev/sphere.vmdl`,
 * `models/dev/plane.vmdl`). Sizes match the engine dev models: a 50 unit box, a sphere of radius 32 (64 x 64
 * segments) and a 100 unit plane.
 */
export const ProceduralModels = {
  get cube(): Model {
    return (cube ??= proceduralModel("cube", boxMeshData(Vector3.all(50))));
  },
  get sphere(): Model {
    return (sphere ??= proceduralModel("sphere", sphereMeshData(32, 64, 64)));
  },
  get plane(): Model {
    return (plane ??= proceduralModel("plane", planeMeshData(100)));
  },
};
