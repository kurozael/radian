import { describe, expect, it } from "vitest";
import { packMesh, PACKED_VERTEX_STRIDE } from "./mesh-packing.ts";
import type { MeshData } from "../glb.ts";

/** One triangle with distinct, easily checked attributes. */
function triangle(vertexCount = 3): MeshData {
  const positions = new Float32Array(vertexCount * 3).map((_, i) => i + 0.5);
  const normals = new Float32Array(vertexCount * 3);
  const tangents = new Float32Array(vertexCount * 4);
  const uvs = new Float32Array(vertexCount * 2).map((_, i) => i * 0.25);
  for (let v = 0; v < vertexCount; v++) {
    normals.set([0, 0, 1], v * 3);
    tangents.set([Math.SQRT1_2, -Math.SQRT1_2, 0, v % 2 ? -1 : 1], v * 4);
  }

  return { positions, normals, tangents, uvs, indices: new Uint32Array([0, 1, 2]), submeshes: [{ firstIndex: 0, indexCount: 3, material: "hull" }], mins: [0, 0, 0], maxs: [1, 1, 1] };
}

describe("packMesh", () => {
  it("interleaves float positions and UVs with snorm16 normals and tangents", () => {
    const packed = packMesh(triangle());
    expect(packed.vertices.byteLength).toBe(3 * PACKED_VERTEX_STRIDE);
    const view = new DataView(packed.vertices);
    const vertex = PACKED_VERTEX_STRIDE;

    expect(view.getFloat32(vertex + 0, true)).toBe(3.5);
    expect(view.getFloat32(vertex + 8, true)).toBe(5.5);
    expect(view.getInt16(vertex + 12 + 4, true)).toBe(32767);
    expect(view.getInt16(vertex + 20, true) / 32767).toBeCloseTo(Math.SQRT1_2, 4);
    expect(view.getInt16(vertex + 20 + 6, true)).toBe(-32767);
    expect(view.getFloat32(vertex + 28, true)).toBe(0.5);
    expect(view.getFloat32(vertex + 32, true)).toBe(0.75);
  });

  it("narrows indices to 16 bits when every vertex fits, padding to 4 bytes", () => {
    const narrow = packMesh(triangle());
    expect(narrow.indexFormat).toBe("uint16");
    expect(narrow.indices.byteLength).toBe(8);
    expect(Array.from(new Uint16Array(narrow.indices, 0, 3))).toEqual([0, 1, 2]);

    const wide = packMesh(triangle(70000));
    expect(wide.indexFormat).toBe("uint32");
    expect(wide.indices.byteLength).toBe(12);
  });
});
