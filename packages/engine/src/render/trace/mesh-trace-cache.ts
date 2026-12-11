import { Log } from "../../core/log.ts";
import type { Model } from "../../resources/assets.ts";
import { ResourceLibrary } from "../../resources/resource-library.ts";
import { parseGlb } from "../glb.ts";
import { MeshBvh, type MeshBvhBuffers } from "./mesh-bvh.ts";
import { getProceduralTriangles } from "./procedural-triangles.ts";

/** Render-mesh trace memory and work, for profiling and tests. */
export const MeshTraceStats = {
  /** Models whose BVH is resident. */
  models: 0,
  /** CPU bytes the resident BVHs hold (positions, indices, nodes). */
  bytes: 0,
  /** Loads in flight. */
  loading: 0,
  /** BVHs built since start. */
  built: 0,
  /** Milliseconds spent building BVHs (on workers in the browser). */
  buildMs: 0,
  /** BVHs dropped to stay within {@link MeshTraceCache.budgetBytes}. */
  evicted: 0,
  /** Loads that failed (missing or unreadable mesh). */
  failed: 0,
};

/**
 * Reads a mesh file and builds its BVH off the main thread (the browser's asset workers install it), given the file's
 * URL or bytes.
 */
export type MeshBvhWorkerBuild = (source: { url?: string; bytes?: ArrayBuffer; triangles?: { positions: Float32Array; indices: Uint32Array } }) => Promise<{ bvh: MeshBvhBuffers; buildMs: number }>;

/** Procedural meshes up to this many triangles build on the calling thread (well under a millisecond). */
const SYNC_BUILD_TRIANGLES = 4096;

/** One model's trace data. */
interface CacheEntry {
  /** The model version it was built from; a reloaded model rebuilds. */
  version: number;
  /** The BVH once built. */
  bvh: MeshBvh | null;
  /** The load in flight, or the settled one. */
  promise: Promise<MeshBvh | null> | null;
  /** Whether the load failed (not retried until the model reloads). */
  failed: boolean;
  /** {@link useClock} at the last lookup, for least-recently-used eviction. */
  lastUsed: number;
}

/** Lookup counter driving LRU order (no clock reads on the hot path). */
let useClock = 0;

/**
 * CPU triangle data for render-mesh traces, per model: loaded the first time a model is traced and only for models
 * that are traced, built into a {@link MeshBvh} once, and kept until the memory budget evicts it (least recently
 * traced first). The GPU copy the renderer owns is never read back.
 *
 * - Browser: the model's compiled (meshopt) GLB, else its source GLB, is fetched, decoded and built into a BVH on an
 *   asset worker, and the finished arrays are transferred to the main thread. A model is traceable once that lands;
 *   until then lookups return null and traces miss it, so callers that must not miss {@link load} first.
 * - Node (dedicated server, tools): the source GLB is read and built synchronously on first lookup, like the engine's
 *   synchronous resource loads.
 * - Procedural models: built synchronously from their CPU mesh data.
 */
export class MeshTraceCache {
  /** CPU memory the resident BVHs may hold before least-recently-traced models are dropped. */
  static budgetBytes = 128 * 1024 * 1024;

  /** Off-thread BVH builds; the client's asset workers install this, so null on Node and in tests. */
  static workerBuild: MeshBvhWorkerBuild | null = null;

  /** Resident and loading entries by model. */
  private static readonly entries = new Map<Model, CacheEntry>();

  /**
   * `model`'s BVH if it is ready, else null, starting the load when it has not begun (synchronously on Node and for
   * procedural models, so those return the BVH on the first call).
   */
  static get(model: Model): MeshBvh | null {
    const entries = MeshTraceCache.entries;
    let entry = entries.get(model);
    if (entry && entry.version !== model.version) {
      MeshTraceCache.drop(model, entry);
      entry = undefined;
    }

    if (!entry) {
      if (!model.isLoaded)
        return null;

      entry = { version: model.version, bvh: null, promise: null, failed: false, lastUsed: ++useClock };
      entries.set(model, entry);
      MeshTraceCache.start(model, entry);
    }

    entry.lastUsed = ++useClock;
    return entry.bvh;
  }

  /** `model`'s BVH, loading it if needed; null when the model has no readable mesh. */
  static load(model: Model): Promise<MeshBvh | null> {
    const ready = MeshTraceCache.get(model);
    if (ready)
      return Promise.resolve(ready);

    const entry = MeshTraceCache.entries.get(model);
    if (entry?.promise)
      return entry.promise;

    if (!model.isLoaded)
      return model.ready.then(() => (model.isLoaded ? MeshTraceCache.load(model) : null), () => null);

    return Promise.resolve(null);
  }

  /** Whether `model` has a resident BVH. */
  static has(model: Model): boolean {
    return MeshTraceCache.entries.get(model)?.bvh != null;
  }

  /** Drop `model`'s trace data (it reloads on the next trace). */
  static evict(model: Model): void {
    const entry = MeshTraceCache.entries.get(model);
    if (entry)
      MeshTraceCache.drop(model, entry);
  }

  /** Drop every model's trace data. */
  static clear(): void {
    for (const [model, entry] of [...MeshTraceCache.entries])
      MeshTraceCache.drop(model, entry);
  }

  /** Begin building `model`'s BVH into `entry`. */
  private static start(model: Model, entry: CacheEntry): void {
    const procedural = getProceduralTriangles(model) ?? pendingMeshData(model);
    if (procedural) {
      const workerBuild = MeshTraceCache.workerBuild;
      if (!workerBuild || procedural.indices.length <= SYNC_BUILD_TRIANGLES * 3) {
        MeshTraceCache.settle(model, entry, MeshTraceCache.buildTimed(procedural.positions, procedural.indices));
        return;
      }

      // A big procedural mesh (a planet sphere) builds on a worker from copies, so tracing it never hitches a frame.
      MeshTraceCache.track(model, entry, workerBuild({ triangles: { positions: procedural.positions.slice(), indices: procedural.indices.slice() } }).then((result) => {
        MeshTraceStats.buildMs += result.buildMs;
        return MeshBvh.from(result.bvh);
      }));
      return;
    }

    const meshPath = model.meshPath;
    const provider = ResourceLibrary.provider;
    if (!meshPath || !provider) {
      MeshTraceCache.fail(model, entry, null);
      return;
    }

    const path = ResourceLibrary.normalizePath(meshPath);
    if (provider.readBinarySync && !MeshTraceCache.workerBuild) {
      // Node: synchronous, from the source GLB.
      try {
        const bytes = provider.readBinarySync(path);
        if (!bytes)
          throw new Error(`missing ${path}`);

        const data = parseGlb(bytes);
        MeshTraceCache.settle(model, entry, MeshTraceCache.buildTimed(data.positions, data.indices));
      } catch (error) {
        MeshTraceCache.fail(model, entry, error);
      }

      return;
    }

    MeshTraceCache.track(model, entry, loadAsync(path));
  }

  /** Settle `entry` when `load` finishes (unless the entry was dropped meanwhile). */
  private static track(model: Model, entry: CacheEntry, load: Promise<MeshBvh>): void {
    MeshTraceStats.loading++;
    entry.promise = load.then(
      (bvh) => {
        MeshTraceStats.loading--;
        if (MeshTraceCache.entries.get(model) !== entry)
          return null;

        MeshTraceCache.settle(model, entry, bvh);
        return bvh;
      },
      (error: unknown) => {
        MeshTraceStats.loading--;
        if (MeshTraceCache.entries.get(model) === entry)
          MeshTraceCache.fail(model, entry, error);

        return null;
      },
    );
  }

  /** Build a BVH here, counting the time. */
  private static buildTimed(positions: Float32Array, indices: Uint32Array): MeshBvh {
    const started = performance.now();
    const bvh = MeshBvh.build(positions, indices);
    MeshTraceStats.buildMs += performance.now() - started;
    return bvh;
  }

  /** Make `bvh` resident for `model`, then evict down to the budget. */
  private static settle(model: Model, entry: CacheEntry, bvh: MeshBvh): void {
    entry.bvh = bvh;
    entry.promise ??= Promise.resolve(bvh);
    MeshTraceStats.models++;
    MeshTraceStats.built++;
    MeshTraceStats.bytes += bvh.byteLength;
    MeshTraceCache.trim(model);
  }

  /** Mark `model`'s load failed, logging why once. */
  private static fail(model: Model, entry: CacheEntry, error: unknown): void {
    entry.failed = true;
    entry.promise ??= Promise.resolve(null);
    MeshTraceStats.failed++;
    if (error)
      Log.warning(`Render-mesh trace data for ${model.path} failed: ${error instanceof Error ? error.message : error}`);
  }

  /** Drop least-recently-traced BVHs until the resident bytes fit the budget, never `keep` (the one just built). */
  private static trim(keep: Model): void {
    while (MeshTraceStats.bytes > MeshTraceCache.budgetBytes) {
      let oldest: Model | null = null;
      let oldestUse = Infinity;
      for (const [model, entry] of MeshTraceCache.entries) {
        if (model !== keep && entry.bvh && entry.lastUsed < oldestUse) {
          oldest = model;
          oldestUse = entry.lastUsed;
        }
      }

      if (!oldest)
        return;

      MeshTraceCache.drop(oldest, MeshTraceCache.entries.get(oldest)!);
      MeshTraceStats.evicted++;
    }
  }

  /** Forget `model`'s entry and release its bytes from the stats. */
  private static drop(model: Model, entry: CacheEntry): void {
    MeshTraceCache.entries.delete(model);
    if (entry.bvh) {
      MeshTraceStats.models--;
      MeshTraceStats.bytes -= entry.bvh.byteLength;
      entry.bvh = null;
    }
  }
}

/** A procedural model's CPU mesh data while the renderer has not uploaded (and dropped) it yet. */
function pendingMeshData(model: Model): { positions: Float32Array; indices: Uint32Array } | null {
  const pending = (model.renderData as { pending?: { positions: Float32Array; indices: Uint32Array } } | null)?.pending;
  return model.isProcedural && pending ? pending : null;
}

/**
 * Fetch, decode and build `path`'s BVH off the main thread when asset workers exist (the compiled mesh first, like
 * the renderer), else here from the source GLB.
 */
async function loadAsync(path: string): Promise<MeshBvh> {
  const provider = ResourceLibrary.provider!;
  const workerBuild = MeshTraceCache.workerBuild;
  if (workerBuild) {
    const build = async (file: string): Promise<MeshBvh> => {
      const url = provider.url?.(file);
      const result = await workerBuild(url ? { url } : { bytes: await provider.readBinary(file) });
      MeshTraceStats.buildMs += result.buildMs;
      return MeshBvh.from(result.bvh);
    };

    const compiled = (await provider.compiled?.())?.meshes[path];
    if (compiled) {
      try {
        return await build(compiled.file);
      } catch (error) {
        Log.warning(`Compiled mesh for ${path} failed for tracing, reading the source: ${error instanceof Error ? error.message : error}`);
      }
    }

    return build(path);
  }

  const data = parseGlb(await provider.readBinary(path));
  const started = performance.now();
  const bvh = MeshBvh.build(data.positions, data.indices);
  MeshTraceStats.buildMs += performance.now() - started;
  return bvh;
}
