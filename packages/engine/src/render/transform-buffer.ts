/**
 * Sector-anchor persistent `TransformBuffer` with stable slots, variable custom-attribute stride alignment,
 * dirty-span coalescing (`Gap = 8`, 25% full-upload fallback), and a reusable `u32` `InstanceIds` ring
 * for cross-view indirection, ported from Borealis (`Borealis/Gpu/TransformBuffer.cs`).
 *
 * All shaders keep the exact `Instance` WGSL layout:
 *   `model: mat4x4f` (16 floats), `tint: vec4f` (4 floats), `misc: vec4f` (4 floats),
 *   optional `custom: array<vec4f, customSlots>` (`customSlots * 4` floats).
 *
 * Base stride is 24 floats (96 bytes). Shaders with `customSlots > 0` use `strideFloats = 24 + customSlots * 4`.
 * Every allocated kept or per-frame entry is aligned to a multiple of its `strideFloats` inside the single
 * GPU storage buffer so `instances[slot]` (where `slot = floatOffset / strideFloats`) indexes the exact entry
 * for every shader in the scene without extra bind groups.
 */

/** Base `Instance` size in 32-bit floats (`mat4x4f` + `vec4f` tint + `vec4f` misc). */
export const INSTANCE_BASE_FLOATS = 24;

/** Base `Instance` size in bytes (96 bytes). */
export const INSTANCE_BASE_BYTES = INSTANCE_BASE_FLOATS * 4;

/** Default distance (in world units) the camera may travel from the sector anchor before rebasing. */
export const DEFAULT_REBASE_DISTANCE = 4000;

/** Maximum gap in base-entry units across which two dirty spans are coalesced into one `writeBuffer`. */
export const DIRTY_SPAN_GAP = 8;

/** Frames an unused kept slot is retained before being reclaimed into its stride's free list. */
export const KEPT_SLOT_LIFETIME = 256;

/** How often (in frames) {@link TransformBuffer.beginFrame} sweeps expired kept slots. */
export const KEPT_SWEEP_INTERVAL = 64;

/** One coalesced byte/float upload span computed by {@link TransformBuffer.computeDirtySpans}. */
export interface DirtySpan {
  /** Start offset in 32-bit floats. */
  startFloat: number;
  /** Length in 32-bit floats. */
  floatCount: number;
  /** Start offset in bytes. */
  byteOffset: number;
  /** Length in bytes. */
  byteLength: number;
}

/** Diagnostic counters for {@link TransformBuffer}. */
export interface TransformBufferStats {
  /** Floats reserved for persistent kept entries. */
  keptFloats: number;
  /** Active kept entries owned by scene objects. */
  keptUsed: number;
  /** Per-frame tail entries written this frame. */
  frameEntries: number;
  /** Instance IDs written this frame across all views. */
  instanceIdCount: number;
  /** Floats uploaded from the kept region in the last {@link TransformBuffer.upload}. */
  lastUploadedFloats: number;
  /** Number of coalesced `writeBuffer` spans issued for kept entries in the last upload. */
  lastUploadSpans: number;
  /** True if the last upload used the full-upload path (anchor rebase, growth, or >25% dirty). */
  lastFullUpload: boolean;
  /** Total sector-anchor rebases performed. */
  anchorRebases: number;
}

/** Callback that writes an object's instance floats at `floatOffset` relative to `(anchorX, anchorY, anchorZ)`. */
export type TransformWriter = (
  dst: Float32Array,
  dstU32: Uint32Array,
  floatOffset: number,
  anchorX: number,
  anchorY: number,
  anchorZ: number,
) => void;

interface KeptMeta {
  owner: object;
  floatOffset: number;
  strideFloats: number;
  version: number;
  anchorGeneration: number;
  lastUsedFrame: number;
}

interface DirtyRange {
  start: number;
  end: number;
}

/**
 * Sector-anchor persistent transform storage + `u32` `InstanceIds` indirection ring.
 */
export class TransformBuffer {
  /** Current sector anchor in world space; transforms are stored relative to this origin. */
  readonly anchor = { x: 0, y: 0, z: 0 };

  /** Distance from {@link anchor} that triggers an automatic rebase in {@link updateAnchor}. */
  rebaseDistance: number;

  /** Diagnostic statistics updated every frame/upload. */
  readonly stats: TransformBufferStats = {
    keptFloats: 0,
    keptUsed: 0,
    frameEntries: 0,
    instanceIdCount: 0,
    lastUploadedFloats: 0,
    lastUploadSpans: 0,
    lastFullUpload: false,
    anchorRebases: 0,
  };

  private anchorInitialized = false;
  private _anchorGeneration = 0;
  private _frame = 0;
  private _bufferVersion = 0;

  // Backing CPU float/u32 buffer: [0 .. keptCapacityFloats) is kept region, [keptCapacityFloats .. frameCursorFloats) is per-frame tail.
  private data: Float32Array;
  private dataU32: Uint32Array;
  private keptCapacityFloats: number;
  private keptAllocCursor = 0;
  private frameCursorFloats: number;
  private frameEntryCount = 0;
  private wantedKeptFloats = 0;
  private needsFullKeptUpload = true;

  // Persistent slot ownership and stride-keyed free lists.
  private readonly ownerToMeta = new Map<object, KeptMeta>();
  private readonly freeByStride = new Map<number, number[]>();

  // Dirty ranges accumulated since last upload (kept region only).
  private readonly dirtyRanges: DirtyRange[] = [];
  private dirtyFloatEstimate = 0;

  // Reusable u32 InstanceIds array for cross-view indirection.
  private _instanceIds: Uint32Array;
  private _instanceIdCount = 0;

  // GPU buffers.
  private _buffer: GPUBuffer | null = null;
  private _instanceIdsBuffer: GPUBuffer | null = null;

  constructor(options?: { initialKeptEntries?: number; initialInstanceIds?: number; rebaseDistance?: number }) {
    const initialEntries = Math.max(16, options?.initialKeptEntries ?? 256);
    this.keptCapacityFloats = initialEntries * INSTANCE_BASE_FLOATS;
    const totalFloats = this.keptCapacityFloats * 2;
    this.data = new Float32Array(totalFloats);
    this.dataU32 = new Uint32Array(this.data.buffer);
    this.frameCursorFloats = this.keptCapacityFloats;
    this._instanceIds = new Uint32Array(Math.max(64, options?.initialInstanceIds ?? 1024));
    this.rebaseDistance = options?.rebaseDistance ?? DEFAULT_REBASE_DISTANCE;
    this.stats.keptFloats = this.keptCapacityFloats;
  }

  /** Monotonic counter incremented on every anchor rebase. */
  get anchorGeneration(): number {
    return this._anchorGeneration;
  }

  /** Monotonic counter incremented whenever the GPU `buffer` or `instanceIdsBuffer` is created or resized. */
  get bufferVersion(): number {
    return this._bufferVersion;
  }

  /** Current GPU storage buffer holding kept + per-frame `Instance` records (`@group(0) @binding(1)`). */
  get buffer(): GPUBuffer | null {
    return this._buffer;
  }

  /** Current GPU storage buffer holding per-view `u32` slot indices (`@group(0) @binding(2)`). */
  get instanceIdsBuffer(): GPUBuffer | null {
    return this._instanceIdsBuffer;
  }

  /** CPU view of the `u32` instance IDs appended this frame. */
  get instanceIds(): Uint32Array {
    return this._instanceIds;
  }

  /** Number of instance IDs appended this frame. */
  get instanceIdCount(): number {
    return this._instanceIdCount;
  }

  /** Float offset where per-frame transient entries begin. */
  get frameBaseFloats(): number {
    return this.keptCapacityFloats;
  }

  /** Backing CPU Float32Array (exposed for inspection and tests). */
  get cpuData(): Float32Array {
    return this.data;
  }

  /**
   * Check whether the camera has moved more than {@link rebaseDistance} from {@link anchor}.
   * When it has (or on first call if far from origin), snaps {@link anchor} to the camera position,
   * increments {@link anchorGeneration}, flags a full kept re-upload, and returns true.
   */
  updateAnchor(camX: number, camY: number, camZ: number): boolean {
    if (!this.anchorInitialized) {
      this.anchorInitialized = true;
      const distSqOrigin = camX * camX + camY * camY + camZ * camZ;
      if (distSqOrigin > this.rebaseDistance * this.rebaseDistance) {
        this.anchor.x = camX;
        this.anchor.y = camY;
        this.anchor.z = camZ;
        this._anchorGeneration++;
        this.needsFullKeptUpload = true;
        this.stats.anchorRebases++;
        return true;
      }
      return false;
    }

    const dx = camX - this.anchor.x;
    const dy = camY - this.anchor.y;
    const dz = camZ - this.anchor.z;
    if (dx * dx + dy * dy + dz * dz <= this.rebaseDistance * this.rebaseDistance)
      return false;

    this.anchor.x = camX;
    this.anchor.y = camY;
    this.anchor.z = camZ;
    this._anchorGeneration++;
    this.needsFullKeptUpload = true;
    this.stats.anchorRebases++;
    return true;
  }

  /**
   * Camera position relative to {@link anchor} (`cam - anchor`), passed to WGSL as `frame.anchorOffset.xyz`.
   */
  cameraOffset(camX: number, camY: number, camZ: number, out?: Float32Array, offset = 0): [number, number, number] {
    const ox = camX - this.anchor.x;
    const oy = camY - this.anchor.y;
    const oz = camZ - this.anchor.z;
    if (out) {
      out[offset] = ox;
      out[offset + 1] = oy;
      out[offset + 2] = oz;
    }
    return [ox, oy, oz];
  }

  /**
   * Start a new render frame: resets per-frame entries and instance IDs, grows the kept region if
   * overflow occurred last frame, and periodically sweeps stale kept slots.
   */
  beginFrame(): void {
    this._frame++;
    this.frameEntryCount = 0;
    this._instanceIdCount = 0;

    if (this.wantedKeptFloats > 0) {
      this.growKept(this.wantedKeptFloats);
      this.wantedKeptFloats = 0;
    }

    if (this._frame % KEPT_SWEEP_INTERVAL === 0)
      this.sweep();

    this.frameCursorFloats = this.keptCapacityFloats;
    this.stats.keptFloats = this.keptCapacityFloats;
    this.stats.keptUsed = this.ownerToMeta.size;
    this.stats.frameEntries = 0;
    this.stats.instanceIdCount = 0;
  }

  /**
   * Acquire or reuse a persistent kept slot for `owner` with entry stride `strideFloats` (default 24).
   *
   * - If `owner` already owns a kept slot of the same `strideFloats`, and both `version` and
   *   `anchorGeneration` match, returns its WGSL slot index (`floatOffset / strideFloats`) with ZERO writes!
   * - If `version` or `anchorGeneration` changed, invokes `writer` into the existing slot and marks it dirty.
   * - If no kept space remains this frame, falls back to a per-frame tail slot and schedules kept-region
   *   growth on the next {@link beginFrame}.
   */
  keptSlotFor(owner: object, version: number, writer: TransformWriter, strideFloats = INSTANCE_BASE_FLOATS): number {
    const existing = this.ownerToMeta.get(owner);
    if (existing) {
      if (existing.strideFloats === strideFloats) {
        existing.lastUsedFrame = this._frame;
        if (existing.version !== version || existing.anchorGeneration !== this._anchorGeneration) {
          writer(this.data, this.dataU32, existing.floatOffset, this.anchor.x, this.anchor.y, this.anchor.z);
          existing.version = version;
          existing.anchorGeneration = this._anchorGeneration;
          this.markDirty(existing.floatOffset, strideFloats);
        }
        return existing.floatOffset / strideFloats;
      }

      // Owner's shader customSlots changed -> recycle old kept slot and allocate one with the new stride.
      this.recycleMeta(existing);
      this.ownerToMeta.delete(owner);
    }

    const floatOffset = this.allocateKeptOffset(strideFloats);
    if (floatOffset < 0) {
      this.wantedKeptFloats += strideFloats;
      return this.writeFrameEntry(writer, strideFloats);
    }

    const meta: KeptMeta = {
      owner,
      floatOffset,
      strideFloats,
      version,
      anchorGeneration: this._anchorGeneration,
      lastUsedFrame: this._frame,
    };
    this.ownerToMeta.set(owner, meta);
    writer(this.data, this.dataU32, floatOffset, this.anchor.x, this.anchor.y, this.anchor.z);
    this.markDirty(floatOffset, strideFloats);
    this.stats.keptUsed = this.ownerToMeta.size;
    return floatOffset / strideFloats;
  }

  /**
   * Convenience helper to write a kept 96-byte base entry (`model` + `tint` + `pickId` + `selected`).
   * `modelMatrix` should already be in sector-anchor space (translation = worldPos - anchor).
   */
  writeKeptMatrix(
    owner: object,
    version: number,
    modelMatrix: ArrayLike<number>,
    tintR: number,
    tintG: number,
    tintB: number,
    tintA: number,
    pickId: number,
    selected: number,
  ): number {
    return this.keptSlotFor(owner, version, (dst, dstU32, off) => {
      for (let i = 0; i < 16; i++)
        dst[off + i] = modelMatrix[i];
      dst[off + 16] = tintR;
      dst[off + 17] = tintG;
      dst[off + 18] = tintB;
      dst[off + 19] = tintA;
      dstU32[off + 20] = pickId;
      dst[off + 21] = selected;
      dst[off + 22] = 0;
      dst[off + 23] = 0;
    });
  }

  /**
   * Allocate and populate a per-frame transient entry aligned to `strideFloats` in the tail region.
   * Returns its WGSL slot index (`alignedFloatOffset / strideFloats`).
   */
  writeFrameEntry(writer: TransformWriter, strideFloats = INSTANCE_BASE_FLOATS): number {
    const aligned = Math.ceil(this.frameCursorFloats / strideFloats) * strideFloats;
    const needed = aligned + strideFloats;
    this.ensureCpuCapacity(needed);
    writer(this.data, this.dataU32, aligned, this.anchor.x, this.anchor.y, this.anchor.z);
    this.frameCursorFloats = needed;
    this.frameEntryCount++;
    this.stats.frameEntries = this.frameEntryCount;
    return aligned / strideFloats;
  }

  /**
   * Copy a pre-packed `Instance` float array directly into a stride-aligned per-frame tail slot.
   * Returns its WGSL slot index (`alignedFloatOffset / strideFloats`).
   */
  writeVariableFrameEntry(source: Float32Array, strideBytes = source.byteLength): number {
    const strideFloats = strideBytes / 4;
    const aligned = Math.ceil(this.frameCursorFloats / strideFloats) * strideFloats;
    const needed = aligned + strideFloats;
    this.ensureCpuCapacity(needed);
    this.data.set(source.length === strideFloats ? source : source.subarray(0, strideFloats), aligned);
    this.frameCursorFloats = needed;
    this.frameEntryCount++;
    this.stats.frameEntries = this.frameEntryCount;
    return aligned / strideFloats;
  }

  /** Explicitly release an owner's kept slot (e.g. when a component is destroyed). */
  releaseOwner(owner: object): void {
    const meta = this.ownerToMeta.get(owner);
    if (!meta)
      return;
    this.recycleMeta(meta);
    this.ownerToMeta.delete(owner);
    this.stats.keptUsed = this.ownerToMeta.size;
  }

  /** Append one `u32` slot index to the cross-view `InstanceIds` ring and return its index in `instanceIds`. */
  appendInstanceId(slot: number): number {
    const idx = this._instanceIdCount++;
    if (idx >= this._instanceIds.length) {
      const next = new Uint32Array(this._instanceIds.length * 2);
      next.set(this._instanceIds);
      this._instanceIds = next;
    }
    this._instanceIds[idx] = slot >>> 0;
    this.stats.instanceIdCount = this._instanceIdCount;
    return idx;
  }

  /** Reserve `count` contiguous `u32` entries in `instanceIds` and return the starting index and backing array. */
  reserveInstanceIds(count: number): { firstIndex: number; target: Uint32Array } {
    const firstIndex = this._instanceIdCount;
    const end = firstIndex + count;
    if (end > this._instanceIds.length) {
      let cap = this._instanceIds.length;
      while (cap < end)
        cap *= 2;
      const next = new Uint32Array(cap);
      next.set(this._instanceIds);
      this._instanceIds = next;
    }
    this._instanceIdCount = end;
    this.stats.instanceIdCount = this._instanceIdCount;
    return { firstIndex, target: this._instanceIds };
  }

  /**
   * Compute the coalesced dirty spans for the kept region:
   * - Full-upload fallback when `needsFullKeptUpload` is set OR dirty floats exceed 25% of allocated kept floats.
   * - Otherwise sorts dirty ranges and merges adjacent spans within `DIRTY_SPAN_GAP * INSTANCE_BASE_FLOATS` floats.
   */
  computeDirtySpans(outSpans?: DirtySpan[]): { fullUpload: boolean; spans: DirtySpan[] } {
    const spans = outSpans ?? [];
    spans.length = 0;

    if (this.keptAllocCursor === 0)
      return { fullUpload: false, spans };

    if (this.needsFullKeptUpload || this.dirtyFloatEstimate > this.keptAllocCursor / 4) {
      spans.push({
        startFloat: 0,
        floatCount: this.keptAllocCursor,
        byteOffset: 0,
        byteLength: this.keptAllocCursor * 4,
      });
      return { fullUpload: true, spans };
    }

    const dirty = this.dirtyRanges;
    if (dirty.length === 0)
      return { fullUpload: false, spans };

    if (dirty.length > 1)
      dirty.sort((a, b) => a.start - b.start);

    const gapFloats = DIRTY_SPAN_GAP * INSTANCE_BASE_FLOATS;
    let curStart = dirty[0].start;
    let curEnd = dirty[0].end;

    for (let i = 1; i < dirty.length; i++) {
      const r = dirty[i];
      if (r.start <= curEnd + gapFloats) {
        if (r.end > curEnd)
          curEnd = r.end;
      } else {
        spans.push({
          startFloat: curStart,
          floatCount: curEnd - curStart,
          byteOffset: curStart * 4,
          byteLength: (curEnd - curStart) * 4,
        });
        curStart = r.start;
        curEnd = r.end;
      }
    }

    spans.push({
      startFloat: curStart,
      floatCount: curEnd - curStart,
      byteOffset: curStart * 4,
      byteLength: (curEnd - curStart) * 4,
    });

    return { fullUpload: false, spans };
  }

  /**
   * Upload dirty kept spans, the per-frame tail, and `instanceIds` to the GPU.
   * Ensures both GPU buffers exist with non-zero size (at least 1 element) so WebGPU bind groups stay valid.
   * Returns true if either GPU buffer was created or resized (bind group must be rebuilt).
   */
  upload(device: GPUDevice): boolean {
    let resized = false;
    const neededDataBytes = Math.max(INSTANCE_BASE_BYTES, this.frameCursorFloats * 4);
    if (!this._buffer || this._buffer.size < neededDataBytes) {
      let size = Math.max(INSTANCE_BASE_BYTES, this.data.byteLength);
      while (size < neededDataBytes)
        size *= 2;
      this._buffer?.destroy();
      this._buffer = device.createBuffer({
        label: "transform buffer",
        size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this.needsFullKeptUpload = true;
      this._bufferVersion++;
      resized = true;
    }

    const neededIdBytes = Math.max(16, this._instanceIdCount * 4);
    if (!this._instanceIdsBuffer || this._instanceIdsBuffer.size < neededIdBytes) {
      let size = Math.max(64, this._instanceIds.byteLength);
      while (size < neededIdBytes)
        size *= 2;
      this._instanceIdsBuffer?.destroy();
      this._instanceIdsBuffer = device.createBuffer({
        label: "instance ids",
        size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this._bufferVersion++;
      resized = true;
    }

    const { fullUpload, spans } = this.computeDirtySpans();
    let uploadedFloats = 0;
    for (let i = 0; i < spans.length; i++) {
      const span = spans[i];
      device.queue.writeBuffer(this._buffer, span.byteOffset, this.data.buffer, span.byteOffset, span.byteLength);
      uploadedFloats += span.floatCount;
    }

    this.dirtyRanges.length = 0;
    this.dirtyFloatEstimate = 0;
    this.needsFullKeptUpload = false;

    this.stats.lastUploadedFloats = uploadedFloats;
    this.stats.lastUploadSpans = spans.length;
    this.stats.lastFullUpload = fullUpload;

    // Upload per-frame tail in one contiguous write.
    const tailFloats = this.frameCursorFloats - this.keptCapacityFloats;
    if (tailFloats > 0) {
      const tailOffsetBytes = this.keptCapacityFloats * 4;
      device.queue.writeBuffer(this._buffer, tailOffsetBytes, this.data.buffer, tailOffsetBytes, tailFloats * 4);
    }

    // Upload active instance IDs in one contiguous write.
    if (this._instanceIdCount > 0) {
      device.queue.writeBuffer(this._instanceIdsBuffer, 0, this._instanceIds.buffer, 0, this._instanceIdCount * 4);
    }

    return resized;
  }

  /** Destroy GPU buffers and clear ownership tables. */
  dispose(): void {
    this._buffer?.destroy();
    this._buffer = null;
    this._instanceIdsBuffer?.destroy();
    this._instanceIdsBuffer = null;
    this.ownerToMeta.clear();
    this.freeByStride.clear();
    this.dirtyRanges.length = 0;
    this.dirtyFloatEstimate = 0;
    this.keptAllocCursor = 0;
    this.frameCursorFloats = this.keptCapacityFloats;
    this._instanceIdCount = 0;
    this._bufferVersion++;
  }

  private allocateKeptOffset(strideFloats: number): number {
    const freeList = this.freeByStride.get(strideFloats);
    if (freeList && freeList.length > 0)
      return freeList.pop()!;

    const aligned = Math.ceil(this.keptAllocCursor / strideFloats) * strideFloats;
    if (aligned + strideFloats > this.keptCapacityFloats)
      return -1;

    this.keptAllocCursor = aligned + strideFloats;
    return aligned;
  }

  private recycleMeta(meta: KeptMeta): void {
    let list = this.freeByStride.get(meta.strideFloats);
    if (!list) {
      list = [];
      this.freeByStride.set(meta.strideFloats, list);
    }
    list.push(meta.floatOffset);
  }

  private markDirty(start: number, length: number): void {
    this.dirtyRanges.push({ start, end: start + length });
    this.dirtyFloatEstimate += length;
  }

  private growKept(additionalFloats: number): void {
    let nextKept = this.keptCapacityFloats;
    const minNeeded = this.keptCapacityFloats + additionalFloats;
    while (nextKept < minNeeded)
      nextKept *= 2;

    this.ensureCpuCapacity(nextKept * 2);
    this.keptCapacityFloats = nextKept;
    this.needsFullKeptUpload = true;
    this.stats.keptFloats = this.keptCapacityFloats;
  }

  private ensureCpuCapacity(requiredFloats: number): void {
    if (requiredFloats <= this.data.length)
      return;

    let cap = this.data.length;
    while (cap < requiredFloats)
      cap *= 2;

    const next = new Float32Array(cap);
    next.set(this.data);
    this.data = next;
    this.dataU32 = new Uint32Array(next.buffer);
  }

  private sweep(): void {
    const cutoff = this._frame - KEPT_SLOT_LIFETIME;
    for (const [owner, meta] of this.ownerToMeta) {
      if (meta.lastUsedFrame > cutoff)
        continue;
      this.recycleMeta(meta);
      this.ownerToMeta.delete(owner);
    }
    this.stats.keptUsed = this.ownerToMeta.size;
  }
}
