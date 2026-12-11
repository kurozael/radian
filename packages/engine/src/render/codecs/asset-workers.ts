import type { PackedMesh } from "./mesh-packing.ts";
import type { SubMesh } from "../glb.ts";
import type { MeshBvhBuffers } from "../trace/mesh-bvh.ts";
import { MeshTraceCache } from "../trace/mesh-trace-cache.ts";
import { defaultAssetWorkerCount } from "../device-profile.ts";
import type { TranscodeTarget } from "./texture-formats.ts";

/** Tuning knobs for async meshoptimizer LOD generation (matches Borealis `LodConfig`). */
export interface MeshLodConfig {
  /** Maximum number of simplified LOD levels to generate beyond LOD 0 (default 3). */
  maxLevels?: number;
  /** Target triangle ratio per step relative to previous level (default 0.5). */
  ratio?: number;
  /** Discard a generated level if it failed to reduce triangles below this ratio (default 0.8). */
  keepRatio?: number;
  /** Stop simplifying once a submesh reaches this triangle count (default 16). */
  minTriangles?: number;
  /** Skip LOD generation for tiny submeshes below this triangle count (default 64). */
  minRangeTriangles?: number;
}

/** One LOD level sharing the mesh's vertex and index buffers. */
export interface PackedMeshLod {
  /** Cumulative geometric error normalized by model-space bounding sphere radius (0 for LOD 0). */
  error: number;
  /** Per-submesh index ranges inside the mesh's shared index buffer. */
  submeshes: SubMesh[];
}

/** Ask a worker to transcode a KTX2 texture. Exactly one of `url` and `bytes` is set. */
export interface TranscodeTexture {
  /** Request id. */
  id: number;
  /** Discriminant. */
  kind: "texture";
  /** Where the worker fetches the file. */
  url?: string;
  /** The file, when the asset provider has no URLs. */
  bytes?: ArrayBuffer;
  /** Format to transcode to. */
  target: TranscodeTarget;
  /** Optional max width/height (`MaxSide`): skips finer KTX2 mips above this dimension. */
  maxDimension?: number;
}

/** Ask a worker to read a GLB (compiled or source) into the GPU vertex layout. */
export interface DecodeMesh {
  /** Request id. */
  id: number;
  /** Discriminant. */
  kind: "mesh";
  /** Where the worker fetches the file. */
  url?: string;
  /** The file, when the asset provider has no URLs. */
  bytes?: ArrayBuffer;
  /** When true, generates simplified LOD index ranges sharing the vertex buffer. */
  generateLods?: boolean;
  /** Optional LOD generation tuning. */
  lodConfig?: MeshLodConfig;
}

/**
 * Ask a worker to build a render-mesh trace BVH (see `MeshTraceCache`) over a GLB's triangles, or over triangles
 * given directly (procedural models). Exactly one of `url`, `bytes` and `triangles` is set.
 */
export interface BuildMeshBvh {
  /** Request id. */
  id: number;
  /** Discriminant. */
  kind: "bvh";
  /** Where the worker fetches the file. */
  url?: string;
  /** The file, when the asset provider has no URLs. */
  bytes?: ArrayBuffer;
  /** Triangles to build over instead of a file (transferred, so pass copies). */
  triangles?: { positions: Float32Array; indices: Uint32Array };
}

/** Messages to the asset worker. */
export type AssetWorkerRequest = TranscodeTexture | DecodeMesh | BuildMeshBvh;

/** Where one transcoded mip level sits in {@link TranscodedTexture.data}, laid out for `copyBufferToTexture`. */
export interface TranscodedLevel {
  /** Byte offset of the level. */
  offset: number;
  /** Bytes per row of texels or blocks, a multiple of 256. */
  bytesPerRow: number;
  /** Rows of texels or blocks. */
  rowsPerImage: number;
  /** Copy width: the level's width, rounded up to whole blocks. */
  width: number;
  /** Copy height: the level's height, rounded up to whole blocks. */
  height: number;
}

/** A transcoded texture. */
export interface TranscodedTexture {
  /** Every mip level, rows padded to 256 bytes. */
  data: ArrayBuffer;
  /** Mip chain, largest first. */
  levels: TranscodedLevel[];
  /** Mip 0 size. */
  width: number;
  /** Mip 0 size. */
  height: number;
  /** Bytes fetched. */
  downloadBytes: number;
}

/** A decoded mesh. */
export interface DecodedMesh {
  /** GPU-ready vertex and index data. */
  mesh: PackedMesh;
  /** Bytes fetched. */
  downloadBytes: number;
  /** Optional LOD chain (LOD 0..N) sharing `mesh.vertices` and `mesh.indices`. */
  lods?: PackedMeshLod[];
}

/** Messages from the asset worker. */
export type AssetWorkerResponse =
  | ({ id: number; ok: true; kind: "texture" } & TranscodedTexture)
  | ({ id: number; ok: true; kind: "mesh" } & DecodedMesh)
  | { id: number; ok: true; kind: "bvh"; bvh: MeshBvhBuffers; buildMs: number; downloadBytes: number }
  | { id: number; ok: false; error: string };

/** A request waiting on its worker. */
interface PendingRequest {
  /** Settles the caller's promise with the worker's answer. */
  resolve(response: AssetWorkerResponse): void;
  /** Fails the caller's promise (the worker crashed). */
  reject(error: Error): void;
  /** Index of the worker handling it. */
  worker: number;
}

/**
 * A small pool of asset workers. Textures transcode and meshes decode in parallel across them, and the main thread
 * only copies finished bytes into GPU resources. Workers start on first use; each loads the Basis transcoder the first
 * time it is given a texture.
 */
export class AssetWorkers {
  /** The shared pool; null when workers are unavailable, undefined until first asked for. */
  private static instance: AssetWorkers | null | undefined;

  /** The workers. */
  private readonly workers: Worker[] = [];
  /** Requests in flight per worker, for picking the least busy. */
  private readonly load: number[] = [];
  /** Requests in flight by id. */
  private readonly pending = new Map<number, PendingRequest>();
  /** Next request id. */
  private nextId = 1;
  /** Optional async gate awaited before dispatching new texture/mesh decodes (UploadQueue read-ahead backpressure). */
  private backpressureGate: (() => Promise<void>) | null = null;

  /** Start `count` workers. */
  private constructor(count: number) {
    for (let i = 0; i < count; i++) {
      const worker = new Worker(new URL("./asset-worker.ts", import.meta.url), { type: "module", name: `assets ${i + 1}` });
      worker.onmessage = (event: MessageEvent<AssetWorkerResponse>) => this.settle(event.data);
      worker.onerror = (event) => this.fail(i, new Error(event.message || "asset worker failed"));
      this.workers.push(worker);
      this.load.push(0);
    }
  }

  /** The shared pool, or null where workers are unavailable (tests, the server). */
  static get shared(): AssetWorkers | null {
    if (AssetWorkers.instance === undefined) {
      AssetWorkers.instance = typeof Worker === "undefined" ? null : new AssetWorkers(defaultAssetWorkerCount());
    }

    return AssetWorkers.instance;
  }

  /**
   * Wire an upload-queue backpressure gate (e.g. `() => uploadQueue.waitForReadAheadRoom()`).
   * When set, new texture/mesh decodes wait when decoded payloads awaiting GPU upload exceed the cap.
   */
  setBackpressureGate(gate: (() => Promise<void>) | null): void {
    this.backpressureGate = gate;
  }

  /** Transcode a KTX2 file (fetched from `source.url`, or given as `source.bytes`) to `target`. */
  async transcodeTexture(
    source: { url?: string; bytes?: ArrayBuffer },
    target: TranscodeTarget,
    options?: { maxDimension?: number },
  ): Promise<TranscodedTexture> {
    if (this.backpressureGate)
      await this.backpressureGate();

    const response = await this.send(
      { id: 0, kind: "texture", ...source, target, maxDimension: options?.maxDimension },
      source.bytes ? [source.bytes] : [],
    );
    if (response.ok && response.kind === "texture")
      return response;

    throw new Error(response.ok ? "unexpected worker response" : response.error);
  }

  /** Read a GLB (fetched from `source.url`, or given as `source.bytes`) into the GPU vertex layout. */
  async decodeMesh(
    source: { url?: string; bytes?: ArrayBuffer },
    options?: { generateLods?: boolean; lodConfig?: MeshLodConfig },
  ): Promise<DecodedMesh> {
    if (this.backpressureGate)
      await this.backpressureGate();

    const response = await this.send(
      { id: 0, kind: "mesh", ...source, generateLods: options?.generateLods, lodConfig: options?.lodConfig },
      source.bytes ? [source.bytes] : [],
    );
    if (response.ok && response.kind === "mesh")
      return response;

    throw new Error(response.ok ? "unexpected worker response" : response.error);
  }

  /**
   * Build a trace BVH over a GLB's triangles (fetched from `source.url`, or given as `source.bytes`) or over
   * `source.triangles` (transferred).
   */
  async buildMeshBvh(source: { url?: string; bytes?: ArrayBuffer; triangles?: { positions: Float32Array; indices: Uint32Array } }): Promise<{ bvh: MeshBvhBuffers; buildMs: number; downloadBytes: number }> {
    const transfer: ArrayBuffer[] = source.bytes ? [source.bytes] : source.triangles ? [source.triangles.positions.buffer as ArrayBuffer, source.triangles.indices.buffer as ArrayBuffer] : [];
    const response = await this.send({ id: 0, kind: "bvh", ...source }, transfer);
    if (response.ok && response.kind === "bvh")
      return response;

    throw new Error(response.ok ? "unexpected worker response" : response.error);
  }

  /** Post a request to the least busy worker, transferring `transfer`. */
  private send(request: AssetWorkerRequest, transfer: Transferable[]): Promise<AssetWorkerResponse> {
    let worker = 0;
    for (let i = 1; i < this.workers.length; i++)
      if (this.load[i] < this.load[worker])
        worker = i;

    request.id = this.nextId++;
    this.load[worker]++;
    return new Promise((resolve, reject) => {
      this.pending.set(request.id, { resolve, reject, worker });
      this.workers[worker].postMessage(request, transfer);
    });
  }

  /** Hand a worker's answer to the request waiting for it. */
  private settle(response: AssetWorkerResponse): void {
    const pending = this.pending.get(response.id);
    if (!pending)
      return;

    this.pending.delete(response.id);
    this.load[pending.worker]--;
    pending.resolve(response);
  }

  /** Fail every request a crashed worker had. */
  private fail(worker: number, error: Error): void {
    for (const [id, pending] of this.pending) {
      if (pending.worker !== worker)
        continue;

      this.pending.delete(id);
      this.load[worker]--;
      pending.reject(error);
    }
  }
}

// Render-mesh trace BVHs build on the asset workers wherever workers exist (the browser client and editor).
if (typeof Worker !== "undefined")
  MeshTraceCache.workerBuild = (source) => AssetWorkers.shared!.buildMeshBvh(source);
