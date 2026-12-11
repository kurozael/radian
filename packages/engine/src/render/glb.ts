/**
 * Minimal glTF 2.0 binary (.glb) reader. The importer writes GLBs whose vertex data is already in the engine
 * model space (Z-up, +X forward, inches, import scale applied), so no axis conversion happens here - node
 * transforms are simply baked into the vertices and every primitive is flattened into one mesh.
 *
 * Also reads the asset compiler's output: `EXT_meshopt_compression` buffer views (given a decoder) and
 * `KHR_mesh_quantization` normalized integer attributes.
 */

/** A contiguous index range drawn with one material. */
export interface SubMesh {
  firstIndex: number;
  indexCount: number;
  /** glTF material name ("" when the primitive had none). */
  material: string;
}

/** Flattened CPU-side mesh: interleavable attribute arrays plus material-grouped index ranges. */
export interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  /** xyz tangent + w handedness. */
  tangents: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  submeshes: SubMesh[];
  mins: [number, number, number];
  maxs: [number, number, number];
}

interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  count: number;
  type: string;
  normalized?: boolean;
}

interface GltfBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
  extensions?: { EXT_meshopt_compression?: GltfMeshoptView; KHR_meshopt_compression?: GltfMeshoptView };
}

/** A meshopt-compressed buffer view (EXT_meshopt_compression / KHR_meshopt_compression). */
interface GltfMeshoptView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride: number;
  count: number;
  mode: "ATTRIBUTES" | "TRIANGLES" | "INDICES";
  filter?: "NONE" | "OCTAHEDRAL" | "QUATERNION" | "EXPONENTIAL" | "COLOR";
}

/** The part of meshoptimizer's `MeshoptDecoder` (WebAssembly, initialised) the reader needs. */
export interface MeshoptDecoderLike {
  /** Decode one glTF buffer view into `target` (`count * size` bytes). */
  decodeGltfBuffer(target: Uint8Array, count: number, size: number, source: Uint8Array, mode: string, filter?: string): void;
}

/** Optional codecs for compressed GLBs. */
export interface GlbDecoders {
  /** Required to read `EXT_meshopt_compression` buffer views. */
  meshopt?: MeshoptDecoderLike;
}

interface GltfPrimitive {
  attributes: Record<string, number>;
  indices?: number;
  material?: number;
  mode?: number;
}

interface GltfNode {
  mesh?: number;
  children?: number[];
  matrix?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
}

interface GltfJson {
  extensionsRequired?: string[];
  accessors?: GltfAccessor[];
  bufferViews?: GltfBufferView[];
  meshes?: Array<{ primitives: GltfPrimitive[] }>;
  materials?: Array<{ name?: string }>;
  nodes?: GltfNode[];
  scenes?: Array<{ nodes?: number[] }>;
  scene?: number;
}

const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

/** Buffer view bytes: the view's DataView and where the view starts in it. */
type ViewSource = (index: number) => { data: DataView; byteOffset: number };

function readAccessor(json: GltfJson, views: ViewSource, index: number): Float32Array | Uint32Array {
  const accessor = json.accessors![index];
  const components = COMPONENTS[accessor.type] ?? 1;
  const count = accessor.count;
  const isIndex = accessor.componentType === 5125 || ((accessor.componentType === 5123 || accessor.componentType === 5121) && components === 1 && !accessor.normalized);
  const out = isIndex ? new Uint32Array(count * components) : new Float32Array(count * components);

  if (accessor.bufferView === undefined)
    return out;

  const view = json.bufferViews![accessor.bufferView];
  const { data: bin, byteOffset: viewOffset } = views(accessor.bufferView);
  const componentSize = accessor.componentType === 5126 || accessor.componentType === 5125 ? 4 : accessor.componentType === 5123 || accessor.componentType === 5122 ? 2 : 1;
  const stride = view.byteStride || componentSize * components;
  const base = viewOffset + (accessor.byteOffset ?? 0);
  const start = bin.byteOffset + base;

  // Tightly packed, aligned 32-bit data and 16-bit indices copy in bulk (glTF is little-endian, as are browsers).
  if (stride === componentSize * components && (accessor.componentType === 5126 || accessor.componentType === 5125) && start % 4 === 0) {
    out.set(accessor.componentType === 5126 ? new Float32Array(bin.buffer, start, count * components) : new Uint32Array(bin.buffer, start, count * components));
    return out;
  }

  if (isIndex && accessor.componentType === 5123 && stride === 2 && start % 2 === 0) {
    out.set(new Uint16Array(bin.buffer, start, count));
    return out;
  }

  for (let i = 0; i < count; i++) {
    for (let c = 0; c < components; c++) {
      const offset = base + i * stride + c * componentSize;
      let value: number;
      switch (accessor.componentType) {
        case 5126: value = bin.getFloat32(offset, true); break;
        case 5125: value = bin.getUint32(offset, true); break;
        case 5123: value = bin.getUint16(offset, true); if (accessor.normalized) value /= 65535; break;
        case 5122: value = bin.getInt16(offset, true); if (accessor.normalized) value = Math.max(value / 32767, -1); break;
        case 5121: value = bin.getUint8(offset); if (accessor.normalized) value /= 255; break;
        case 5120: value = bin.getInt8(offset); if (accessor.normalized) value = Math.max(value / 127, -1); break;
        default: value = 0;
      }

      out[i * components + c] = value;
    }
  }

  return out;
}

type Mat4 = Float64Array;

function identity(): Mat4 {
  const m = new Float64Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

function multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col++)
    for (let row = 0; row < 4; row++)
      out[col * 4 + row] = a[row] * b[col * 4] + a[4 + row] * b[col * 4 + 1] + a[8 + row] * b[col * 4 + 2] + a[12 + row] * b[col * 4 + 3];

  return out;
}

function nodeMatrix(node: GltfNode): Mat4 {
  if (node.matrix)
    return Float64Array.from(node.matrix);

  const [tx, ty, tz] = node.translation ?? [0, 0, 0];
  const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];
  const m = new Float64Array(16);
  m[0] = (1 - 2 * (y * y + z * z)) * sx;
  m[1] = 2 * (x * y + z * w) * sx;
  m[2] = 2 * (x * z - y * w) * sx;
  m[4] = 2 * (x * y - z * w) * sy;
  m[5] = (1 - 2 * (x * x + z * z)) * sy;
  m[6] = 2 * (y * z + x * w) * sy;
  m[8] = 2 * (x * z + y * w) * sz;
  m[9] = 2 * (y * z - x * w) * sz;
  m[10] = (1 - 2 * (x * x + y * y)) * sz;
  m[12] = tx;
  m[13] = ty;
  m[14] = tz;
  m[15] = 1;
  return m;
}

interface PendingPrimitive {
  positions: Float32Array;
  normals: Float32Array | null;
  tangents: Float32Array | null;
  uvs: Float32Array | null;
  indices: Uint32Array;
  material: string;
}

/** Parse a .glb buffer into a single flattened {@link MeshData}. Compressed GLBs need their codec in `decoders`. */
export function parseGlb(buffer: ArrayBuffer, decoders: GlbDecoders = {}): MeshData {
  const header = new DataView(buffer);
  if (header.getUint32(0, true) !== 0x46546c67)
    throw new Error("Not a GLB file");

  let offset = 12;
  let json: GltfJson | null = null;
  let bin: DataView | null = null;

  while (offset < buffer.byteLength) {
    const length = header.getUint32(offset, true);
    const type = header.getUint32(offset + 4, true);
    const start = offset + 8;

    if (type === 0x4e4f534a)
      json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, start, length)));
    else if (type === 0x004e4942)
      bin = new DataView(buffer, start, length);

    offset = start + length;
  }

  if (!json)
    throw new Error("GLB has no JSON chunk");

  const data = bin ?? new DataView(new ArrayBuffer(0));
  const views = viewSource(json, data, decoders);
  const primitives: PendingPrimitive[] = [];

  const visit = (nodeIndex: number, parent: Mat4) => {
    const node = json!.nodes![nodeIndex];
    const world = multiply(parent, nodeMatrix(node));

    if (node.mesh !== undefined)
      for (const primitive of json!.meshes![node.mesh].primitives)
        if ((primitive.mode ?? 4) === 4)
          primitives.push(bakePrimitive(json!, views, primitive, world));

    for (const child of node.children ?? [])
      visit(child, world);
  };

  const scene = json.scenes?.[json.scene ?? 0];
  if (scene?.nodes) {
    for (const root of scene.nodes)
      visit(root, identity());
  } else if (json.meshes) {
    for (const mesh of json.meshes)
      for (const primitive of mesh.primitives)
        primitives.push(bakePrimitive(json, views, primitive, identity()));
  }

  return mergePrimitives(primitives);
}

/**
 * Resolves buffer views to bytes. Plain views read straight from the GLB's BIN chunk; meshopt-compressed views are
 * decoded once into their own buffer.
 */
function viewSource(json: GltfJson, bin: DataView, decoders: GlbDecoders): ViewSource {
  const decoded = new Map<number, DataView>();
  const required = json.extensionsRequired ?? [];
  if ((required.includes("EXT_meshopt_compression") || required.includes("KHR_meshopt_compression")) && !decoders.meshopt)
    throw new Error("GLB uses meshopt compression but no meshopt decoder was given");

  return (index) => {
    const view = json.bufferViews![index];
    const meshopt = view.extensions?.EXT_meshopt_compression ?? view.extensions?.KHR_meshopt_compression;
    if (!meshopt || !decoders.meshopt)
      return { data: bin, byteOffset: view.byteOffset ?? 0 };

    let data = decoded.get(index);
    if (!data) {
      if (meshopt.buffer !== 0)
        throw new Error("Meshopt-compressed views must live in the GLB's BIN chunk");

      const target = new Uint8Array(meshopt.count * meshopt.byteStride);
      const source = new Uint8Array(bin.buffer, bin.byteOffset + (meshopt.byteOffset ?? 0), meshopt.byteLength);
      decoders.meshopt.decodeGltfBuffer(target, meshopt.count, meshopt.byteStride, source, meshopt.mode, meshopt.filter);
      data = new DataView(target.buffer);
      decoded.set(index, data);
    }

    return { data, byteOffset: 0 };
  };
}

function bakePrimitive(json: GltfJson, views: ViewSource, primitive: GltfPrimitive, world: Mat4): PendingPrimitive {
  const attrs = primitive.attributes;
  const positions = readAccessor(json, views, attrs.POSITION) as Float32Array;
  const normals = attrs.NORMAL !== undefined ? (readAccessor(json, views, attrs.NORMAL) as Float32Array) : null;
  const tangents = attrs.TANGENT !== undefined ? (readAccessor(json, views, attrs.TANGENT) as Float32Array) : null;
  const uvs = attrs.TEXCOORD_0 !== undefined ? (readAccessor(json, views, attrs.TEXCOORD_0) as Float32Array) : null;
  const vertexCount = positions.length / 3;

  let indices: Uint32Array;
  if (primitive.indices !== undefined) {
    const raw = readAccessor(json, views, primitive.indices);
    indices = raw instanceof Uint32Array ? raw : Uint32Array.from(raw);
  } else {
    indices = new Uint32Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) indices[i] = i;
  }

  // Bake the node transform. Normals use the cofactor matrix so non-uniform scale stays correct.
  const m = world;
  const isIdentity = m.every((v, i) => v === (i % 5 === 0 ? 1 : 0));
  if (!isIdentity) {
    for (let i = 0; i < vertexCount; i++) {
      const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
      positions[i * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
      positions[i * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
      positions[i * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
    }

    const c0 = [m[0], m[1], m[2]], c1 = [m[4], m[5], m[6]], c2 = [m[8], m[9], m[10]];
    const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const n0 = cross(c1, c2), n1 = cross(c2, c0), n2 = cross(c0, c1);
    const transformDir = (arr: Float32Array, stride: number, normalMatrix: boolean) => {
      for (let i = 0; i < vertexCount; i++) {
        const x = arr[i * stride], y = arr[i * stride + 1], z = arr[i * stride + 2];
        let nx: number, ny: number, nz: number;
        if (normalMatrix) {
          nx = n0[0] * x + n1[0] * y + n2[0] * z;
          ny = n0[1] * x + n1[1] * y + n2[1] * z;
          nz = n0[2] * x + n1[2] * y + n2[2] * z;
        } else {
          nx = c0[0] * x + c1[0] * y + c2[0] * z;
          ny = c0[1] * x + c1[1] * y + c2[1] * z;
          nz = c0[2] * x + c1[2] * y + c2[2] * z;
        }

        const len = Math.hypot(nx, ny, nz) || 1;
        arr[i * stride] = nx / len;
        arr[i * stride + 1] = ny / len;
        arr[i * stride + 2] = nz / len;
      }
    };

    if (normals)
      transformDir(normals, 3, true);

    if (tangents)
      transformDir(tangents, 4, false);
  }

  const materialIndex = primitive.material;
  const material = materialIndex !== undefined ? json.materials?.[materialIndex]?.name ?? `material_${materialIndex}` : "";
  return { positions, normals, tangents, uvs, indices, material };
}

function mergePrimitives(primitives: PendingPrimitive[]): MeshData {
  let vertexCount = 0;
  let indexCount = 0;
  for (const p of primitives) {
    vertexCount += p.positions.length / 3;
    indexCount += p.indices.length;
  }

  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const tangents = new Float32Array(vertexCount * 4);
  const uvs = new Float32Array(vertexCount * 2);
  const indices = new Uint32Array(indexCount);
  const submeshes: SubMesh[] = [];

  // Group primitives by material so each material is one contiguous index range (one draw).
  const byMaterial = new Map<string, PendingPrimitive[]>();
  for (const p of primitives) {
    const list = byMaterial.get(p.material) ?? [];
    list.push(p);
    byMaterial.set(p.material, list);
  }

  let vertexBase = 0;
  let indexBase = 0;
  for (const [material, list] of byMaterial) {
    const firstIndex = indexBase;
    for (const p of list) {
      const count = p.positions.length / 3;
      positions.set(p.positions, vertexBase * 3);

      const normal = p.normals ?? computeNormals(p.positions, p.indices);
      normals.set(normal, vertexBase * 3);

      if (p.uvs)
        uvs.set(p.uvs, vertexBase * 2);

      const tangent = p.tangents ?? computeTangents(p.positions, normal, p.uvs, p.indices);
      tangents.set(tangent, vertexBase * 4);

      for (let i = 0; i < p.indices.length; i++)
        indices[indexBase + i] = p.indices[i] + vertexBase;

      vertexBase += count;
      indexBase += p.indices.length;
    }

    submeshes.push({ firstIndex, indexCount: indexBase - firstIndex, material });
  }

  return { positions, normals, tangents, uvs, indices, submeshes, ...computeBounds(positions) };
}

/** Axis-aligned bounds of a position array. */
export function computeBounds(positions: Float32Array): { mins: [number, number, number]; maxs: [number, number, number] } {
  const mins: [number, number, number] = [Infinity, Infinity, Infinity];
  const maxs: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let c = 0; c < 3; c++) {
      const v = positions[i + c];
      if (v < mins[c]) mins[c] = v;
      if (v > maxs[c]) maxs[c] = v;
    }
  }

  if (positions.length === 0)
    return { mins: [0, 0, 0], maxs: [0, 0, 0] };

  return { mins, maxs };
}

/** Smooth vertex normals from triangle faces (area weighted). */
export function computeNormals(positions: Float32Array, indices: Uint32Array): Float32Array {
  const normals = new Float32Array(positions.length);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3, b = indices[t + 1] * 3, c = indices[t + 2] * 3;
    const e1x = positions[b] - positions[a], e1y = positions[b + 1] - positions[a + 1], e1z = positions[b + 2] - positions[a + 2];
    const e2x = positions[c] - positions[a], e2y = positions[c + 1] - positions[a + 1], e2z = positions[c + 2] - positions[a + 2];
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    for (const v of [a, b, c]) {
      normals[v] += nx;
      normals[v + 1] += ny;
      normals[v + 2] += nz;
    }
  }

  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    normals[i] /= len;
    normals[i + 1] /= len;
    normals[i + 2] /= len;
  }

  return normals;
}

/** Per-vertex tangents from UV gradients; falls back to an arbitrary perpendicular without UVs. */
export function computeTangents(positions: Float32Array, normals: Float32Array, uvs: Float32Array | null, indices: Uint32Array): Float32Array {
  const vertexCount = positions.length / 3;
  const tan = new Float32Array(vertexCount * 3);
  const bit = new Float32Array(vertexCount * 3);

  if (uvs) {
    for (let t = 0; t < indices.length; t += 3) {
      const i0 = indices[t], i1 = indices[t + 1], i2 = indices[t + 2];
      const x1 = positions[i1 * 3] - positions[i0 * 3], y1 = positions[i1 * 3 + 1] - positions[i0 * 3 + 1], z1 = positions[i1 * 3 + 2] - positions[i0 * 3 + 2];
      const x2 = positions[i2 * 3] - positions[i0 * 3], y2 = positions[i2 * 3 + 1] - positions[i0 * 3 + 1], z2 = positions[i2 * 3 + 2] - positions[i0 * 3 + 2];
      // glTF UVs have a top-left origin; flip V so the bitangent points up the image, matching the
      // OpenGL (+Y up) normal maps glTF specifies.
      const s1 = uvs[i1 * 2] - uvs[i0 * 2], t1 = uvs[i0 * 2 + 1] - uvs[i1 * 2 + 1];
      const s2 = uvs[i2 * 2] - uvs[i0 * 2], t2 = uvs[i0 * 2 + 1] - uvs[i2 * 2 + 1];
      const det = s1 * t2 - s2 * t1;
      if (Math.abs(det) < 1e-12)
        continue;

      const r = 1 / det;
      const sx = (t2 * x1 - t1 * x2) * r, sy = (t2 * y1 - t1 * y2) * r, sz = (t2 * z1 - t1 * z2) * r;
      const bx = (s1 * x2 - s2 * x1) * r, by = (s1 * y2 - s2 * y1) * r, bz = (s1 * z2 - s2 * z1) * r;
      for (const v of [i0, i1, i2]) {
        tan[v * 3] += sx; tan[v * 3 + 1] += sy; tan[v * 3 + 2] += sz;
        bit[v * 3] += bx; bit[v * 3 + 1] += by; bit[v * 3 + 2] += bz;
      }
    }
  }

  const out = new Float32Array(vertexCount * 4);
  for (let v = 0; v < vertexCount; v++) {
    const nx = normals[v * 3], ny = normals[v * 3 + 1], nz = normals[v * 3 + 2];
    let tx = tan[v * 3], ty = tan[v * 3 + 1], tz = tan[v * 3 + 2];

    // Gram-Schmidt against the normal.
    const d = nx * tx + ny * ty + nz * tz;
    tx -= nx * d; ty -= ny * d; tz -= nz * d;
    let len = Math.hypot(tx, ty, tz);

    if (len < 1e-8) {
      // No usable UV gradient: any vector perpendicular to the normal.
      if (Math.abs(nz) < 0.999) { tx = -ny; ty = nx; tz = 0; } else { tx = 1; ty = 0; tz = 0; }
      len = Math.hypot(tx, ty, tz);
    }

    tx /= len; ty /= len; tz /= len;
    const cx = ny * tz - nz * ty, cy = nz * tx - nx * tz, cz = nx * ty - ny * tx;
    const w = cx * bit[v * 3] + cy * bit[v * 3 + 1] + cz * bit[v * 3 + 2] < 0 ? -1 : 1;
    out[v * 4] = tx; out[v * 4 + 1] = ty; out[v * 4 + 2] = tz; out[v * 4 + 3] = w;
  }

  return out;
}
