import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_REBASE_DISTANCE,
  DIRTY_SPAN_GAP,
  INSTANCE_BASE_BYTES,
  INSTANCE_BASE_FLOATS,
  KEPT_SLOT_LIFETIME,
  KEPT_SWEEP_INTERVAL,
  TransformBuffer,
} from "./transform-buffer.ts";

beforeAll(() => {
  const g = globalThis as Record<string, unknown>;
  g.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
});

function mockDevice() {
  const writes: Array<{ buffer: unknown; offset: number; byteLength: number }> = [];
  let nextBufId = 1;
  const device = {
    createBuffer: vi.fn((desc: GPUBufferDescriptor) => ({
      id: nextBufId++,
      size: desc.size,
      destroy: vi.fn(),
    })),
    queue: {
      writeBuffer: vi.fn((buffer: unknown, offset: number, _data: ArrayBuffer, _dataOffset: number, byteLength: number) => {
        writes.push({ buffer, offset, byteLength });
      }),
    },
  } as unknown as GPUDevice;
  return { device, writes };
}

describe("TransformBuffer", () => {
  it("assigns stable kept slots and skips writes/uploads when unchanged", () => {
    const tb = new TransformBuffer({ initialKeptEntries: 32 });
    const { device, writes } = mockDevice();
    const objs = Array.from({ length: 8 }, (_, i) => ({ name: `obj_${i}` }));

    tb.beginFrame();
    let writerCalls = 0;
    const slots = objs.map((obj, i) =>
      tb.keptSlotFor(obj, 1, (dst, _u32, off) => {
        writerCalls++;
        dst[off] = i + 1;
      }),
    );
    expect(slots).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(writerCalls).toBe(8);

    // First upload creates GPU buffers and uploads kept region.
    expect(tb.upload(device)).toBe(true);
    expect(tb.bufferVersion).toBeGreaterThan(0);

    // Next frame with same versions: ZERO writer calls, ZERO dirty spans uploaded.
    writes.length = 0;
    tb.beginFrame();
    for (let i = 0; i < objs.length; i++)
      expect(tb.keptSlotFor(objs[i], 1, () => { writerCalls++; })).toBe(slots[i]);
    expect(writerCalls).toBe(8);

    expect(tb.upload(device)).toBe(false);
    expect(tb.stats.lastUploadedFloats).toBe(0);
    expect(tb.stats.lastUploadSpans).toBe(0);
    expect(writes.length).toBe(0);

    // Bump version on objs[1] only (1/8 = 12.5% <= 25%) -> uploads only objs[1]'s single slot!
    tb.beginFrame();
    for (let i = 0; i < objs.length; i++) {
      tb.keptSlotFor(objs[i], i === 1 ? 2 : 1, (dst, _u32, off) => {
        writerCalls++;
        dst[off] = 123;
      });
    }
    expect(writerCalls).toBe(9);

    tb.upload(device);
    expect(tb.stats.lastFullUpload).toBe(false);
    expect(tb.stats.lastUploadSpans).toBe(1);
    expect(tb.stats.lastUploadedFloats).toBe(INSTANCE_BASE_FLOATS);
    expect(writes[0].offset).toBe(INSTANCE_BASE_BYTES);
    expect(writes[0].byteLength).toBe(INSTANCE_BASE_BYTES);
  });

  it("coalesces dirty spans within Gap = 8 and falls back to full upload above 25% dirty", () => {
    const tb = new TransformBuffer({ initialKeptEntries: 64 });
    const { device } = mockDevice();
    const objs = Array.from({ length: 64 }, (_, i) => ({ id: i }));

    tb.beginFrame();
    for (const o of objs)
      tb.keptSlotFor(o, 1, () => {});
    tb.upload(device);

    // Dirty slots 2 and 7 (gap = 4 <= 8) and slot 40 (far apart -> separate span).
    tb.beginFrame();
    tb.keptSlotFor(objs[2], 2, () => {});
    tb.keptSlotFor(objs[7], 2, () => {});
    tb.keptSlotFor(objs[40], 2, () => {});

    const { fullUpload, spans } = tb.computeDirtySpans();
    expect(fullUpload).toBe(false);
    expect(DIRTY_SPAN_GAP).toBe(8);
    expect(spans).toHaveLength(2);
    expect(spans[0].startFloat).toBe(2 * INSTANCE_BASE_FLOATS);
    expect(spans[0].floatCount).toBe(6 * INSTANCE_BASE_FLOATS); // slots 2..7 inclusive
    expect(spans[1].startFloat).toBe(40 * INSTANCE_BASE_FLOATS);
    expect(spans[1].floatCount).toBe(INSTANCE_BASE_FLOATS);

    tb.upload(device);

    // Dirty 20 of 64 slots (> 25%) -> triggers full-upload fallback (1 span covering all 64).
    tb.beginFrame();
    for (let i = 0; i < 20; i++)
      tb.keptSlotFor(objs[i * 3], 3, () => {});

    const fallback = tb.computeDirtySpans();
    expect(fallback.fullUpload).toBe(true);
    expect(fallback.spans).toHaveLength(1);
    expect(fallback.spans[0].startFloat).toBe(0);
    expect(fallback.spans[0].floatCount).toBe(64 * INSTANCE_BASE_FLOATS);
  });

  it("supports variable custom-slot strides aligned cleanly in the same single buffer", () => {
    const tb = new TransformBuffer({ initialKeptEntries: 32 });
    const objStd = { k: "std" };
    const objCustom2 = { k: "custom2" }; // customSlots = 2 -> strideFloats = 32
    const objCustom3 = { k: "custom3" }; // customSlots = 3 -> strideFloats = 36

    tb.beginFrame();
    const s0 = tb.keptSlotFor(objStd, 1, (dst, _u32, off) => { dst[off] = 1; }, 24);
    const s1 = tb.keptSlotFor(objCustom2, 1, (dst, _u32, off) => {
      expect(off % 32).toBe(0);
      dst[off + 31] = 7.5;
    }, 32);
    const s2 = tb.keptSlotFor(objCustom3, 1, (dst, _u32, off) => {
      expect(off % 36).toBe(0);
      dst[off + 35] = 9.25;
    }, 36);

    // Verify exact WGSL indexing: instances[slot] reads float offset `slot * strideFloats`.
    expect(tb.cpuData[s0 * 24]).toBe(1);
    expect(tb.cpuData[s1 * 32 + 31]).toBe(7.5);
    expect(tb.cpuData[s2 * 36 + 35]).toBe(9.25);

    // Variable-stride per-frame tail entry also aligns cleanly.
    const tailData = new Float32Array(28);
    tailData[27] = 55;
    const tailSlot = tb.writeVariableFrameEntry(tailData, 28 * 4);
    expect(Number.isInteger(tailSlot)).toBe(true);
    expect(tb.cpuData[tailSlot * 28 + 27]).toBe(55);
  });

  it("rebases sector anchor beyond 4 km and forces kept rewrites relative to new anchor", () => {
    const tb = new TransformBuffer({ initialKeptEntries: 16 });
    expect(tb.rebaseDistance).toBe(DEFAULT_REBASE_DISTANCE);
    expect(DEFAULT_REBASE_DISTANCE).toBe(4000);

    // Camera starts near origin -> no rebase.
    expect(tb.updateAnchor(100, 0, 0)).toBe(false);
    expect(tb.cameraOffset(100, 50, -25)).toEqual([100, 50, -25]);

    const asteroid = { id: "rock" };
    tb.beginFrame();
    tb.keptSlotFor(asteroid, 1, (dst, _u32, off, ax) => {
      dst[off + 12] = 5000 - ax;
    });
    expect(tb.cpuData[12]).toBe(5000);

    // Camera warps 5000 units (> 4000) -> anchor rebases to (5000, 0, 0).
    expect(tb.updateAnchor(5000, 0, 0)).toBe(true);
    expect(tb.stats.anchorRebases).toBe(1);
    expect(tb.cameraOffset(5000, 0, 0)).toEqual([0, 0, 0]);

    // Same object version (1), but anchorGeneration changed -> writer runs again with new anchor!
    tb.beginFrame();
    tb.keptSlotFor(asteroid, 1, (dst, _u32, off, ax) => {
      dst[off + 12] = 5000 - ax;
    });
    expect(tb.cpuData[12]).toBe(0);
  });

  it("grows kept capacity after overflow, sweeps expired slots, and uploads InstanceIds ring", () => {
    const tb = new TransformBuffer({ initialKeptEntries: 16, initialInstanceIds: 16 });
    const { device, writes } = mockDevice();

    // Fill more than 16 kept slots on frame 1 -> extras spill to per-frame tail and trigger growth on frame 2.
    tb.beginFrame();
    const objs = Array.from({ length: 20 }, (_, i) => ({ i }));
    for (const o of objs) {
      const slot = tb.keptSlotFor(o, 1, () => {});
      tb.appendInstanceId(slot);
    }
    expect(tb.stats.frameEntries).toBe(4);
    expect(tb.instanceIdCount).toBe(20);
    tb.upload(device);
    expect(writes.some((w) => w.buffer === tb.instanceIdsBuffer && w.byteLength === 20 * 4)).toBe(true);

    // Frame 2 grows kept capacity to accommodate all 20 objects.
    tb.beginFrame();
    expect(tb.stats.keptFloats).toBeGreaterThanOrEqual(32 * INSTANCE_BASE_FLOATS);
    for (const o of objs)
      tb.keptSlotFor(o, 1, () => {});
    expect(tb.stats.keptUsed).toBe(20);

    // Advance past KEPT_SLOT_LIFETIME + sweep interval without touching objects -> all 20 swept and reclaimed.
    for (let f = 0; f <= KEPT_SLOT_LIFETIME + KEPT_SWEEP_INTERVAL; f++)
      tb.beginFrame();
    expect(tb.stats.keptUsed).toBe(0);

    tb.dispose();
    expect(tb.buffer).toBeNull();
    expect(tb.instanceIdsBuffer).toBeNull();
  });
});
