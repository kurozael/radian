import type { MeshData, SubMesh } from "../glb.ts";

/**
 * Interleaved GPU vertex, 36 bytes: position float32x3 (0), normal snorm16x4 (12), tangent snorm16x4 with the
 * bitangent sign in w (20), uv float32x2 (28). Shaders read normal and tangent as vec3f / vec4f as before; 16-bit
 * normalized directions are within 0.002 degrees of the float originals.
 */
export const PACKED_VERTEX_STRIDE = 36;

/** A mesh in its GPU layout, ready to copy into buffers (built in a worker, uploaded on the main thread). */
export interface PackedMesh {
  /** {@link PACKED_VERTEX_STRIDE}-byte interleaved vertices. */
  vertices: ArrayBuffer;
  /** Indices, 16-bit when every vertex index fits. */
  indices: ArrayBuffer;
  /** Index width. */
  indexFormat: GPUIndexFormat;
  /** Vertex count. */
  vertexCount: number;
  /** Material ranges. */
  submeshes: SubMesh[];
  /** Model-space bounds. */
  mins: [number, number, number];
  /** Model-space bounds. */
  maxs: [number, number, number];
}

/** Float in [-1, 1] to a 16-bit signed normalized integer. */
function snorm16(value: number): number {
  return Math.round(Math.max(-1, Math.min(1, value)) * 32767);
}

/** Interleave {@link MeshData} into the GPU vertex layout and narrow indices when they fit in 16 bits. */
export function packMesh(data: MeshData): PackedMesh {
  const vertexCount = data.positions.length / 3;
  const vertices = new ArrayBuffer(vertexCount * PACKED_VERTEX_STRIDE);
  const f32 = new Float32Array(vertices);
  const i16 = new Int16Array(vertices);
  const { positions, normals, tangents, uvs } = data;

  for (let v = 0; v < vertexCount; v++) {
    const f = v * 9;
    const s = v * 18;
    f32[f] = positions[v * 3];
    f32[f + 1] = positions[v * 3 + 1];
    f32[f + 2] = positions[v * 3 + 2];
    i16[s + 6] = snorm16(normals[v * 3]);
    i16[s + 7] = snorm16(normals[v * 3 + 1]);
    i16[s + 8] = snorm16(normals[v * 3 + 2]);
    i16[s + 9] = 0;
    i16[s + 10] = snorm16(tangents[v * 4]);
    i16[s + 11] = snorm16(tangents[v * 4 + 1]);
    i16[s + 12] = snorm16(tangents[v * 4 + 2]);
    i16[s + 13] = tangents[v * 4 + 3] < 0 ? -32767 : 32767;
    f32[f + 7] = uvs[v * 2];
    f32[f + 8] = uvs[v * 2 + 1];
  }

  const narrow = vertexCount <= 65536;
  // Index buffers are copied in 4-byte multiples, so a 16-bit buffer gets one pad index when the count is odd.
  const indices = narrow ? Uint16Array.from(data.indices).buffer : data.indices.slice().buffer;
  return { vertices, indices: narrow && data.indices.length % 2 ? padTo4(indices) : indices, indexFormat: narrow ? "uint16" : "uint32", vertexCount, submeshes: data.submeshes, mins: data.mins, maxs: data.maxs };
}

/** Copy into a buffer rounded up to four bytes. */
function padTo4(buffer: ArrayBuffer): ArrayBuffer {
  const out = new Uint8Array(Math.ceil(buffer.byteLength / 4) * 4);
  out.set(new Uint8Array(buffer));
  return out.buffer;
}
