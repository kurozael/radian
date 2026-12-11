import { describe, expect, it } from "vitest";
import { planStagingChunks } from "./textures.ts";

/** A BC-style mip chain (4x4 blocks, `blockBytes` per block) laid out the way the asset worker writes it. */
function chain(size: number, blockBytes: number): { offset: number; bytesPerRow: number; rowsPerImage: number; width: number; height: number }[] {
  const levels = [];
  let offset = 0;
  for (let s = size; s >= 1; s >>= 1) {
    const blocks = Math.ceil(s / 4);
    const bytesPerRow = Math.ceil((blocks * blockBytes) / 256) * 256;
    levels.push({ offset, bytesPerRow, rowsPerImage: blocks, width: blocks * 4, height: blocks * 4 });
    offset += bytesPerRow * blocks;
  }
  return levels;
}

describe("planStagingChunks", () => {
  it("covers every byte and row once, in order, within the chunk size", () => {
    const levels = chain(4096, 16);
    const total = levels[levels.length - 1].offset + levels[levels.length - 1].bytesPerRow * levels[levels.length - 1].rowsPerImage;
    const max = 4 * 1024 * 1024;
    const chunks = planStagingChunks(levels, max);
    expect(chunks.length).toBe(Math.ceil(total / max));
    let at = 0;
    const rows = levels.map(() => 0);
    for (const chunk of chunks) {
      expect(chunk.start).toBe(at);
      expect(chunk.end - chunk.start).toBeLessThanOrEqual(max);
      let inChunk = 0;
      for (const copy of chunk.copies) {
        expect(copy.offset).toBe(inChunk);
        expect(copy.originY).toBe(rows[copy.mipLevel] * 4);
        expect(copy.height).toBe(copy.rows * 4);
        rows[copy.mipLevel] += copy.rows;
        inChunk += copy.rows * copy.bytesPerRow;
      }
      expect(inChunk).toBe(chunk.end - chunk.start);
      at = chunk.end;
    }
    expect(at).toBe(total);
    expect(rows).toEqual(levels.map((level) => level.rowsPerImage));
  });

  it("keeps a texture smaller than the chunk size in one chunk with one copy per mip", () => {
    const levels = chain(256, 8);
    const chunks = planStagingChunks(levels, 4 * 1024 * 1024);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].copies.map((copy) => copy.mipLevel)).toEqual(levels.map((_, i) => i));
  });

  it("gives a row wider than the chunk size a chunk of its own", () => {
    const levels = [{ offset: 0, bytesPerRow: 1024, rowsPerImage: 3, width: 256, height: 3 }];
    const chunks = planStagingChunks(levels, 512);
    expect(chunks.map((chunk) => [chunk.start, chunk.end])).toEqual([[0, 1024], [1024, 2048], [2048, 3072]]);
  });
});
