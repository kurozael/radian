// Asset decoding worker: fetches compiled and source assets and turns them into GPU-ready bytes off the main
// thread. KTX2 textures go through Basis Universal's transcoder (WebAssembly); GLB meshes through meshoptimizer's
// decoder (WebAssembly), the glTF reader and the vertex packer (plus optional async LOD simplification).
// Render-mesh trace BVHs build here too.
import transcoderSource from "three/examples/jsm/libs/basis/basis_transcoder.js?raw";
import transcoderWasmUrl from "three/examples/jsm/libs/basis/basis_transcoder.wasm?url";
import { MeshoptDecoder } from "meshoptimizer/decoder";
import { MeshoptSimplifier } from "meshoptimizer/simplifier";
import { parseGlb, type MeshData, type SubMesh } from "../glb.ts";
import { packMesh, type PackedMesh } from "./mesh-packing.ts";
import { MeshBvh } from "../trace/mesh-bvh.ts";
import type {
  AssetWorkerRequest,
  AssetWorkerResponse,
  MeshLodConfig,
  PackedMeshLod,
  TranscodedLevel,
  TranscodedTexture,
  TranscodeTexture,
} from "./asset-workers.ts";

/** The slice of Basis Universal's KTX2File binding the worker uses. */
interface Ktx2File {
  /** basis_wrappers.cpp `isValid`. */
  isValid(): boolean;
  /** basis_wrappers.cpp `getLevels`. */
  getLevels(): number;
  /** basis_wrappers.cpp `startTranscoding`. */
  startTranscoding(): boolean;
  /** basis_wrappers.cpp `getImageLevelInfo`. */
  getImageLevelInfo(level: number, layer: number, face: number): { origWidth: number; origHeight: number };
  /** basis_wrappers.cpp `getImageTranscodedSizeInBytes`. */
  getImageTranscodedSizeInBytes(level: number, layer: number, face: number, format: number): number;
  /** basis_wrappers.cpp `transcodeImage`. */
  transcodeImage(output: Uint8Array, level: number, layer: number, face: number, format: number, getAlphaForOpaqueFormats: number, channel0: number, channel1: number): number;
  /** basis_wrappers.cpp `close`. */
  close(): void;
  /** basis_wrappers.cpp `delete`. */
  delete(): void;
}

/** The emscripten module of Basis Universal's transcoder. */
interface BasisTranscoder {
  /** KTX2 reader/transcoder constructor. */
  KTX2File: new (data: Uint8Array) => Ktx2File;
  /** One-time codec table setup. */
  initializeBasis(): void;
}

/** The worker global, typed for what this file uses. */
const scope = globalThis as unknown as {
  /** Request handler. */
  onmessage: ((event: MessageEvent<AssetWorkerRequest>) => void) | null;
  /** Reply to the main thread. */
  postMessage(message: AssetWorkerResponse, transfer: Transferable[]): void;
};

/** The transcoder, loaded on the first texture request. */
let transcoder: Promise<BasisTranscoder> | null = null;

/**
 * The transcoder module, created on first use. Its script is an emscripten UMD build (three.js ships it), so it is
 * evaluated as source and handed its WebAssembly bytes directly instead of letting it locate them.
 */
function loadTranscoder(): Promise<BasisTranscoder> {
  transcoder ??= (async () => {
    const factory = new Function(`${transcoderSource}\nreturn BASIS;`)() as (options: { wasmBinary: ArrayBuffer }) => Promise<BasisTranscoder>;
    const response = await fetch(transcoderWasmUrl);
    if (!response.ok)
      throw new Error(`HTTP ${response.status} for the Basis transcoder`);

    const module = await factory({ wasmBinary: await response.arrayBuffer() });
    module.initializeBasis();
    return module;
  })();

  return transcoder;
}

/** The request's bytes: posted along with it, or fetched here. */
async function requestBytes(request: { url?: string; bytes?: ArrayBuffer }): Promise<ArrayBuffer> {
  if (request.bytes)
    return request.bytes;

  const response = await fetch(request.url!);
  if (!response.ok)
    throw new Error(`HTTP ${response.status} for ${request.url}`);

  return response.arrayBuffer();
}

/** Row pitch `copyBufferToTexture` needs. */
const COPY_ROW_ALIGNMENT = 256;

/**
 * Transcode every retained mip level of a KTX2 file to the requested target, laid out in one buffer the main thread
 * can copy straight into a mapped staging buffer: rows padded to 256 bytes, levels back to back.
 * When `request.maxDimension` is set, oversized top mip levels are skipped (respecting block alignment).
 */
async function transcode(request: TranscodeTexture): Promise<TranscodedTexture> {
  const [basis, bytes] = await Promise.all([loadTranscoder(), requestBytes(request)]);
  const { target, maxDimension } = request;
  const file = new basis.KTX2File(new Uint8Array(bytes));
  try {
    if (!file.isValid() || !file.startTranscoding())
      throw new Error("not a Basis Universal KTX2 file");

    const totalLevels = file.getLevels();
    let startLevel = 0;
    if (maxDimension && maxDimension > 0 && totalLevels > 1) {
      for (let level = 0; level < totalLevels - 1; level++) {
        const info = file.getImageLevelInfo(level, 0, 0);
        if (Math.max(info.origWidth, info.origHeight) <= maxDimension)
          break;

        const nextInfo = file.getImageLevelInfo(level + 1, 0, 0);
        // Never skip to a mip that breaks WebGPU's block-compressed texture dimension alignment.
        if (target.blockSize > 1 && (nextInfo.origWidth % target.blockSize !== 0 || nextInfo.origHeight % target.blockSize !== 0))
          break;

        startLevel = level + 1;
      }
    }

    const tight: Array<{ data: Uint8Array; rowBytes: number; rows: number; width: number; height: number }> = [];
    let width = 0;
    let height = 0;
    for (let level = startLevel; level < totalLevels; level++) {
      const info = file.getImageLevelInfo(level, 0, 0);
      if (level === startLevel) {
        width = info.origWidth;
        height = info.origHeight;
      }

      const output = new Uint8Array(file.getImageTranscodedSizeInBytes(level, 0, 0, target.basisFormat));
      if (!file.transcodeImage(output, level, 0, 0, target.basisFormat, 0, -1, -1))
        throw new Error(`transcoding mip ${level} failed`);

      if (target.blockSize > 1) {
        const blocksX = Math.ceil(info.origWidth / target.blockSize);
        const blocksY = Math.ceil(info.origHeight / target.blockSize);
        tight.push({ data: output, rowBytes: blocksX * target.blockBytes, rows: blocksY, width: blocksX * target.blockSize, height: blocksY * target.blockSize });
        continue;
      }

      const texels = info.origWidth * info.origHeight;
      let data = output;
      if (target.repack) {
        const channels = target.repack === "r" ? 1 : 2;
        data = new Uint8Array(texels * channels);
        for (let i = 0; i < texels; i++) {
          data[i * channels] = output[i * 4];
          if (channels === 2)
            data[i * 2 + 1] = output[i * 4 + 3];
        }
      }

      tight.push({ data, rowBytes: info.origWidth * target.blockBytes, rows: info.origHeight, width: info.origWidth, height: info.origHeight });
    }

    const levels: TranscodedLevel[] = [];
    let size = 0;
    for (const level of tight) {
      const bytesPerRow = Math.ceil(level.rowBytes / COPY_ROW_ALIGNMENT) * COPY_ROW_ALIGNMENT;
      levels.push({ offset: size, bytesPerRow, rowsPerImage: level.rows, width: level.width, height: level.height });
      size += bytesPerRow * level.rows;
    }

    const data = new Uint8Array(size);
    tight.forEach((level, i) => {
      const { offset, bytesPerRow } = levels[i];
      if (bytesPerRow === level.rowBytes) {
        data.set(level.data.subarray(0, level.rowBytes * level.rows), offset);
        return;
      }

      for (let row = 0; row < level.rows; row++)
        data.set(level.data.subarray(row * level.rowBytes, (row + 1) * level.rowBytes), offset + row * bytesPerRow);
    });

    return { data: data.buffer, levels, width, height, downloadBytes: bytes.byteLength };
  } finally {
    file.close();
    file.delete();
  }
}

/**
 * Generate simplified LOD index ranges sharing `packed.vertices` and appended onto `packed.indices`,
 * using `MeshoptSimplifier` (ported from Borealis `LodBuilder.cs`).
 */
async function buildWorkerLods(data: MeshData, packed: PackedMesh, config?: MeshLodConfig): Promise<{ packed: PackedMesh; lods: PackedMeshLod[] } | null> {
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

  // Flat/planar meshes (e.g. planetary rings, discs, thin panels) report near-zero 3D quadric plane error even when
  // edge collapses shred their circular silhouette, especially when double-sided windings hide open borders.
  if (Math.min(ex, ey, ez) < radius * 0.02)
    return null;

  await MeshoptSimplifier.ready;

  // Build per-submesh LOD chains, then align into unified mesh LOD levels 0..N.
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
          ["ErrorAbsolute", "LockBorder"],
        );

        if (simplified.length < 3 || simplified.length > current.length * keepRatio || !Number.isFinite(stepError))
          break;

        // Never allow a zero-error LOD (which would cause chooseLodLevel to pick coarsest LOD right in front of the camera).
        cumulativeError += Math.max(stepError, radius * 0.0015);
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

  // Base LOD 0 stays in place at its original firstIndex offsets; append LOD 1..maxDepth right after.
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

  const lods: PackedMeshLod[] = [{ error: 0, submeshes: packed.submeshes }];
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
        // Submesh stopped simplifying earlier: reuse its coarsest available submesh range.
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

scope.onmessage = (event) => {
  const request = event.data;
  void (async () => {
    try {
      if (request.kind === "texture") {
        const result = await transcode(request);
        scope.postMessage({ id: request.id, ok: true, kind: "texture", ...result }, [result.data]);
      } else if (request.kind === "bvh") {
        let data: { positions: Float32Array; indices: Uint32Array };
        let downloadBytes = 0;
        if (request.triangles) {
          data = request.triangles;
        } else {
          const bytes = await requestBytes(request);
          await MeshoptDecoder.ready;
          data = parseGlb(bytes, { meshopt: MeshoptDecoder });
          downloadBytes = bytes.byteLength;
        }

        const started = performance.now();
        const bvh = MeshBvh.build(data.positions, data.indices).buffers;
        const buildMs = performance.now() - started;
        const transfer = [bvh.positions.buffer, bvh.indices.buffer, bvh.triangleIds.buffer, bvh.nodeBounds.buffer, bvh.nodeData.buffer] as ArrayBuffer[];
        scope.postMessage({ id: request.id, ok: true, kind: "bvh", bvh, buildMs, downloadBytes }, transfer);
      } else {
        const bytes = await requestBytes(request);
        await MeshoptDecoder.ready;
        const meshData = parseGlb(bytes, { meshopt: MeshoptDecoder });
        let mesh = packMesh(meshData);
        let lods: PackedMeshLod[] | undefined;
        if (request.generateLods) {
          const built = await buildWorkerLods(meshData, mesh, request.lodConfig);
          if (built) {
            mesh = built.packed;
            lods = built.lods;
          }
        }
        scope.postMessage({ id: request.id, ok: true, kind: "mesh", mesh, lods, downloadBytes: bytes.byteLength }, [mesh.vertices, mesh.indices]);
      }
    } catch (error) {
      scope.postMessage({ id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) }, []);
    }
  })();
};
