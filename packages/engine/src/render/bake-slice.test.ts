import { describe, expect, it, vi } from "vitest";
import { BAKE_BAND_ROWS, BakeSliceDispatcher } from "./bake-slice.ts";

function fakeDevice(alignment = 256) {
  const g = globalThis as unknown as Record<string, unknown>;
  g.GPUBufferUsage ??= { COPY_DST: 0x08, UNIFORM: 0x40 };
  g.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };

  const writes: Uint32Array[] = [];
  const dispatches: Array<{ offset: number; x: number; y: number; z: number }> = [];
  let submits = 0;

  const device = {
    limits: { minUniformBufferOffsetAlignment: alignment },
    createBindGroupLayout: vi.fn((desc: unknown) => ({ desc })),
    createBuffer: vi.fn((desc: { size: number }) => ({ size: desc.size, destroy: vi.fn() })),
    createBindGroup: vi.fn((desc: unknown) => ({ desc })),
    createCommandEncoder: vi.fn(() => {
      let lastOffset = -1;
      return {
        beginComputePass: vi.fn(() => ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn((index: number, _bg: unknown, offsets?: number[]) => {
            if (index === 1 && offsets)
              lastOffset = offsets[0];
          }),
          dispatchWorkgroups: vi.fn((x: number, y: number, z: number) => {
            dispatches.push({ offset: lastOffset, x, y, z });
          }),
          end: vi.fn(),
        })),
        finish: vi.fn(() => ({})),
      };
    }),
    queue: {
      writeBuffer: vi.fn((_buf: unknown, _off: number, data: ArrayBufferView) => {
        writes.push(new Uint32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
      }),
      submit: vi.fn(() => {
        submits++;
      }),
    },
  } as unknown as GPUDevice;

  return { device, writes, dispatches, getSubmits: () => submits };
}

describe("BakeSliceDispatcher", () => {
  it("slices a 1536x1536x6 sky bake into 72 per-band submits with exact (rowOffset, face) uniforms", () => {
    const { device, writes, dispatches, getSubmits } = fakeDevice(256);
    const dispatcher = new BakeSliceDispatcher(device);
    const count = dispatcher.dispatchCubemap({} as GPUComputePipeline, {} as GPUBindGroup, 1536, "sky bake");

    const bandsPerFace = 1536 / BAKE_BAND_ROWS; // 12
    expect(count).toBe(6 * bandsPerFace);
    expect(getSubmits()).toBe(72);
    expect(dispatches).toHaveLength(72);

    const table = writes[0];
    const covered = new Set<string>();
    for (const d of dispatches) {
      expect(d.x).toBe(1536 / 8);
      expect(d.y).toBe(BAKE_BAND_ROWS / 8);
      expect(d.z).toBe(1);
      const base = d.offset / 4;
      const rowOffset = table[base];
      const face = table[base + 1];
      covered.add(`${face}:${rowOffset}`);
    }
    expect(covered.size).toBe(72);
    for (let face = 0; face < 6; face++)
      for (let band = 0; band < bandsPerFace; band++)
        expect(covered.has(`${face}:${band * BAKE_BAND_ROWS}`)).toBe(true);
  });

  it("paces progressive dispatchSlices calls across frames and reuses the uniform table for smaller cubemaps", () => {
    const { device, writes, dispatches } = fakeDevice(256);
    const dispatcher = new BakeSliceDispatcher(device);
    dispatcher.dispatchCubemap({} as GPUComputePipeline, {} as GPUBindGroup, 1536, "sky bake");
    dispatches.length = 0;

    const total = dispatcher.totalSlices(1024);
    expect(total).toBe(48);
    let cursor = 0;
    let frames = 0;
    while (cursor < total) {
      const step = dispatcher.dispatchSlices({} as GPUComputePipeline, {} as GPUBindGroup, 1024, "mesh cubemap bake", cursor, 2);
      expect(step.submits).toBeLessThanOrEqual(2);
      cursor = step.nextSlice;
      frames++;
    }
    expect(frames).toBe(24);
    expect(writes).toHaveLength(1); // Reused existing buffer without reallocating.

    const table = writes[0];
    const pairs = dispatches.map((d) => `${table[d.offset / 4 + 1]}:${table[d.offset / 4]}`);
    expect(new Set(pairs).size).toBe(48);
    for (let face = 0; face < 6; face++)
      for (let band = 0; band < 8; band++)
        expect(pairs).toContain(`${face}:${band * BAKE_BAND_ROWS}`);
  });
});
