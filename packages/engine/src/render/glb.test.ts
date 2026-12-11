import { describe, expect, it } from "vitest";
import { parseGlb } from "./glb.ts";

/** Build a GLB holding one mesh with two single-triangle primitives on different materials. */
function makeGlb(): ArrayBuffer {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const uvs = new Float32Array([0, 0, 1, 0, 0, 1]);
  const indices = new Uint16Array([0, 1, 2, 0]);
  const bin = new Uint8Array(positions.byteLength + uvs.byteLength + indices.byteLength);
  bin.set(new Uint8Array(positions.buffer), 0);
  bin.set(new Uint8Array(uvs.buffer), positions.byteLength);
  bin.set(new Uint8Array(indices.buffer), positions.byteLength + uvs.byteLength);

  const json = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: uvs.byteLength },
      { buffer: 0, byteOffset: positions.byteLength + uvs.byteLength, byteLength: 6 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5126, count: 3, type: "VEC2" },
      { bufferView: 2, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    materials: [{ name: "hull" }, { name: "glass" }],
    meshes: [{
      primitives: [
        { attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 },
        { attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 1 },
        { attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 },
      ],
    }],
    // Parent translates +100 on X and scales by 2; the child carries the mesh.
    nodes: [{ children: [1], translation: [100, 0, 0], scale: [2, 2, 2] }, { mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  };

  let jsonText = JSON.stringify(json);
  while (jsonText.length % 4) jsonText += " ";
  const jsonBytes = new TextEncoder().encode(jsonText);
  const binPadded = new Uint8Array(Math.ceil(bin.byteLength / 4) * 4);
  binPadded.set(bin);

  const total = 12 + 8 + jsonBytes.byteLength + 8 + binPadded.byteLength;
  const out = new ArrayBuffer(total);
  const view = new DataView(out);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonBytes.byteLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  new Uint8Array(out, 20, jsonBytes.byteLength).set(jsonBytes);
  const binStart = 20 + jsonBytes.byteLength;
  view.setUint32(binStart, binPadded.byteLength, true);
  view.setUint32(binStart + 4, 0x004e4942, true);
  new Uint8Array(out, binStart + 8, binPadded.byteLength).set(binPadded);
  return out;
}

describe("parseGlb", () => {
  it("bakes node transforms, groups primitives by material and derives normals/tangents", () => {
    const mesh = parseGlb(makeGlb());

    expect(mesh.submeshes.map((s) => [s.material, s.indexCount])).toEqual([["hull", 6], ["glass", 3]]);
    expect(Array.from(mesh.positions.slice(0, 9))).toEqual([100, 0, 0, 102, 0, 0, 100, 2, 0]);
    expect(mesh.mins).toEqual([100, 0, 0]);
    expect(mesh.maxs).toEqual([102, 2, 0]);

    // Counter-clockwise triangle in the XY plane faces +Z; the UV gradient gives a +X tangent. V grows
    // toward +Y here, so "up the image" is -Y and the handedness flips the bitangent: w = -1.
    expect(Array.from(mesh.normals.slice(0, 3))).toEqual([0, 0, 1]);
    expect(Array.from(mesh.tangents.slice(0, 4))).toEqual([1, 0, 0, -1]);

    // Index ranges are rebased onto the merged vertex buffer.
    expect(mesh.indices[6]).toBe(mesh.positions.length / 3 - 3);
  });
});
