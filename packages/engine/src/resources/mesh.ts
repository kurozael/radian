import { BBox } from "../math/bbox.ts";
import { Vector2 } from "../math/vector2.ts";
import { Vector3 } from "../math/vector3.ts";
import type { MeshData } from "../render/glb.ts";
import { Material, Model } from "./assets.ts";

/** What one vertex attribute holds (engine `VertexAttributeType`). */
export type VertexAttributeType = "position" | "normal" | "tangent" | "texcoord" | "color";

/** One attribute of a vertex layout (engine `VertexAttribute`). */
export interface VertexAttribute {
  /** What the attribute holds. */
  readonly type: VertexAttributeType;
  /** Components (3 for a position, 2 for a texture coordinate...). */
  readonly components: number;
}

/**
 * A position, normal, tangent and texture coordinate (engine `SimpleVertex`): the layout procedural meshes build
 * with, and the one every engine mesh pipeline draws.
 */
export class SimpleVertex {
  /** The attributes of a SimpleVertex buffer (engine `SimpleVertex.Layout`). */
  static readonly layout: readonly VertexAttribute[] = [
    { type: "position", components: 3 },
    { type: "normal", components: 3 },
    { type: "tangent", components: 3 },
    { type: "texcoord", components: 2 },
  ];

  /** Model-space position. */
  readonly position: Vector3;

  /** Unit normal. */
  readonly normal: Vector3;

  /** Unit tangent (the bitangent is `cross(normal, tangent)`). */
  readonly tangent: Vector3;

  /** Texture coordinate. */
  readonly texcoord: Vector2;

  /** A vertex; omitted parts are zero (C# `default`). */
  constructor(position: Vector3 = Vector3.zero, normal: Vector3 = Vector3.zero, tangent: Vector3 = Vector3.zero, texcoord: Vector2 = Vector2.zero) {
    this.position = position;
    this.normal = normal;
    this.tangent = tangent;
    this.texcoord = texcoord;
  }
}

/**
 * Procedural geometry with one material (engine `Mesh`): fill it with {@link createVertexBuffer} and
 * {@link createIndexBuffer}, set {@link bounds}, and turn it into a {@link Model} with `Model.builder`. The data
 * stays on the CPU until a renderer draws the model (the dedicated server never uploads it).
 */
export class Mesh {
  /** The material it draws with. */
  material: Material | null;

  /** The bounds set through {@link bounds}, or null to compute them from the vertices. */
  private explicitBounds: BBox | null = null;

  /** Interleaved vertex data, per attribute. */
  private positions = new Float32Array(0);
  private normals = new Float32Array(0);
  private tangents = new Float32Array(0);
  private uvs = new Float32Array(0);

  /** Triangle-list indices. */
  private indices = new Uint32Array(0);

  /** A mesh drawing with `material` (null: the default material). */
  constructor(material: Material | null = null) {
    this.material = material;
  }

  /** Vertices in the buffer. */
  get vertexCount(): number {
    return this.positions.length / 3;
  }

  /** Indices in the buffer. */
  get indexCount(): number {
    return this.indices.length;
  }

  /**
   * Fill the vertex buffer with the first `count` vertices (engine `CreateVertexBuffer<T>`). `layout` describes the
   * vertex type; {@link SimpleVertex} is the one supported.
   */
  createVertexBuffer(count: number, layout: readonly VertexAttribute[], vertices: readonly SimpleVertex[]): void {
    if (layout !== SimpleVertex.layout)
      throw new Error("Mesh.createVertexBuffer supports SimpleVertex.layout");

    const n = Math.min(count, vertices.length);
    const positions = new Float32Array(n * 3);
    const normals = new Float32Array(n * 3);
    const tangents = new Float32Array(n * 4);
    const uvs = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      const v = vertices[i];
      positions[i * 3] = v.position.x;
      positions[i * 3 + 1] = v.position.y;
      positions[i * 3 + 2] = v.position.z;
      normals[i * 3] = v.normal.x;
      normals[i * 3 + 1] = v.normal.y;
      normals[i * 3 + 2] = v.normal.z;
      tangents[i * 4] = v.tangent.x;
      tangents[i * 4 + 1] = v.tangent.y;
      tangents[i * 4 + 2] = v.tangent.z;
      tangents[i * 4 + 3] = 1;
      uvs[i * 2] = v.texcoord.x;
      uvs[i * 2 + 1] = v.texcoord.y;
    }

    this.positions = positions;
    this.normals = normals;
    this.tangents = tangents;
    this.uvs = uvs;
  }

  /** Fill the index buffer with the first `count` triangle-list indices (engine `CreateIndexBuffer`). */
  createIndexBuffer(count: number, indices: readonly number[]): void {
    const n = Math.min(count, indices.length);
    const out = new Uint32Array(n);
    for (let i = 0; i < n; i++)
      out[i] = indices[i];

    this.indices = out;
  }

  /** Model-space bounds (culling and the model's bounds); computed from the vertices until set (engine `Bounds`). */
  get bounds(): BBox {
    return this.explicitBounds ?? this.computeBounds();
  }

  set bounds(value: BBox) {
    this.explicitBounds = value;
  }

  /** The bounds of the vertices (zero when there are none). */
  private computeBounds(): BBox {
    let bounds = BBox.zero;
    if (this.positions.length > 0) {
      let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (let i = 0; i < this.positions.length; i += 3) {
        const x = this.positions[i], y = this.positions[i + 1], z = this.positions[i + 2];
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        minZ = Math.min(minZ, z);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
        maxZ = Math.max(maxZ, z);
      }

      bounds = new BBox(new Vector3(minX, minY, minZ), new Vector3(maxX, maxY, maxZ));
    }

    return bounds;
  }

  /** @internal The mesh as renderer data, its submesh using material name `materialName`. */
  _toMeshData(materialName: string): MeshData {
    const bounds = this.bounds;
    return {
      positions: this.positions,
      normals: this.normals,
      tangents: this.tangents,
      uvs: this.uvs,
      indices: this.indices,
      submeshes: [{ firstIndex: 0, indexCount: this.indices.length, material: materialName }],
      mins: [bounds.mins.x, bounds.mins.y, bounds.mins.z],
      maxs: [bounds.maxs.x, bounds.maxs.y, bounds.maxs.z],
    };
  }
}

/** Counter for procedural model names. */
let builtModels = 0;

/**
 * Builds a {@link Model} from procedural meshes (engine `ModelBuilder`, `Model.Builder`): `addMesh` each mesh, then
 * `create()`. Each mesh becomes a submesh drawing with its own material.
 */
export class ModelBuilder {
  /** The meshes added so far. */
  private readonly meshes: Mesh[] = [];

  /** The model name (engine `WithName`). */
  private modelName: string | null = null;

  /** Add a mesh (engine `AddMesh`). */
  addMesh(mesh: Mesh): this {
    this.meshes.push(mesh);
    return this;
  }

  /** Add several meshes (engine `AddMeshes`). */
  addMeshes(meshes: readonly Mesh[]): this {
    this.meshes.push(...meshes);
    return this;
  }

  /** Name the model (engine `WithName`). */
  withName(name: string): this {
    this.modelName = name;
    return this;
  }

  /** The model (engine `Create`). */
  create(): Model {
    const name = this.modelName ?? `built${++builtModels}`;
    const parts = this.meshes.map((mesh, i) => mesh._toMeshData(`mesh${i}`));
    let vertexOffset = 0;
    let indexOffset = 0;
    const vertexCount = parts.reduce((n, p) => n + p.positions.length / 3, 0);
    const indexCount = parts.reduce((n, p) => n + p.indices.length, 0);
    const merged: MeshData = {
      positions: new Float32Array(vertexCount * 3),
      normals: new Float32Array(vertexCount * 3),
      tangents: new Float32Array(vertexCount * 4),
      uvs: new Float32Array(vertexCount * 2),
      indices: new Uint32Array(indexCount),
      submeshes: [],
      mins: [Infinity, Infinity, Infinity],
      maxs: [-Infinity, -Infinity, -Infinity],
    };

    const materials = new Map<string, Material>();
    parts.forEach((data, i) => {
      merged.positions.set(data.positions, vertexOffset * 3);
      merged.normals.set(data.normals, vertexOffset * 3);
      merged.tangents.set(data.tangents, vertexOffset * 4);
      merged.uvs.set(data.uvs, vertexOffset * 2);
      for (let j = 0; j < data.indices.length; j++)
        merged.indices[indexOffset + j] = data.indices[j] + vertexOffset;

      merged.submeshes.push({ firstIndex: indexOffset, indexCount: data.indices.length, material: `mesh${i}` });
      for (let axis = 0; axis < 3; axis++) {
        merged.mins[axis] = Math.min(merged.mins[axis], data.mins[axis]);
        merged.maxs[axis] = Math.max(merged.maxs[axis], data.maxs[axis]);
      }

      const material = this.meshes[i].material;
      if (material)
        materials.set(`mesh${i}`, material);

      vertexOffset += data.positions.length / 3;
      indexOffset += data.indices.length;
    });

    if (parts.length === 0) {
      merged.mins = [0, 0, 0];
      merged.maxs = [0, 0, 0];
    }

    return Model.fromMeshData(`procedural/${name}.model`, merged, materials);
  }
}
