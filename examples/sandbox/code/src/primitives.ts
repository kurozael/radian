import { Material, Mesh, Model, SimpleVertex, Vector2, Vector3 } from "@radianengine/engine";

export type PrimitiveShape = "box" | "sphere" | "torus" | "octahedron" | "cylinder" | "plane";

/** Build a procedural PBR Model for the given primitive shape and material. */
export function buildPrimitiveModel(shape: PrimitiveShape, size: number, material: Material): Model {
  const s = Math.max(0.05, size);
  const { vertices, indices } = buildGeometry(shape, s);
  const mesh = new Mesh(material);
  mesh.createVertexBuffer(vertices.length, SimpleVertex.layout, vertices);
  mesh.createIndexBuffer(indices.length, indices);
  return Model.builder.withName(`radian_${shape}`).addMesh(mesh).create();
}

function tangentFor(n: Vector3): Vector3 {
  const up = Math.abs(n.z) < 0.9 ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0);
  return up.cross(n).normal;
}

function buildGeometry(shape: PrimitiveShape, size: number): { vertices: SimpleVertex[]; indices: number[] } {
  switch (shape) {
    case "sphere":
      return buildSphere(size * 0.5, 28, 20);
    case "torus":
      return buildTorus(size * 0.5, size * 0.14, 40, 20);
    case "octahedron":
      return buildOctahedron(size * 0.62);
    case "cylinder":
      return buildCylinder(size * 0.42, size, 28);
    case "plane":
      return buildPlane(size);
    case "box":
    default:
      return buildBox(size * 0.5);
  }
}

function buildPlane(size: number): { vertices: SimpleVertex[]; indices: number[] } {
  const h = size * 0.5;
  const n = new Vector3(0, 0, 1);
  const t = new Vector3(1, 0, 0);
  const vertices = [
    new SimpleVertex(new Vector3(-h, -h, 0), n, t, new Vector2(0, 0)),
    new SimpleVertex(new Vector3(h, -h, 0), n, t, new Vector2(1, 0)),
    new SimpleVertex(new Vector3(h, h, 0), n, t, new Vector2(1, 1)),
    new SimpleVertex(new Vector3(-h, h, 0), n, t, new Vector2(0, 1)),
  ];
  return { vertices, indices: [0, 1, 2, 0, 2, 3] };
}

function buildBox(h: number): { vertices: SimpleVertex[]; indices: number[] } {
  const vertices: SimpleVertex[] = [];
  const indices: number[] = [];
  const faces: Array<[Vector3, Vector3, Vector3]> = [
    [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)],
    [new Vector3(-1, 0, 0), new Vector3(0, -1, 0), new Vector3(0, 0, 1)],
    [new Vector3(0, 1, 0), new Vector3(-1, 0, 0), new Vector3(0, 0, 1)],
    [new Vector3(0, -1, 0), new Vector3(1, 0, 0), new Vector3(0, 0, 1)],
    [new Vector3(0, 0, 1), new Vector3(1, 0, 0), new Vector3(0, 1, 0)],
    [new Vector3(0, 0, -1), new Vector3(1, 0, 0), new Vector3(0, -1, 0)],
  ];
  for (const [n, u, v] of faces) {
    const base = vertices.length;
    const c = n.mul(h);
    const uh = u.mul(h);
    const vh = v.mul(h);
    vertices.push(
      new SimpleVertex(c.sub(uh).sub(vh), n, u, new Vector2(0, 0)),
      new SimpleVertex(c.add(uh).sub(vh), n, u, new Vector2(1, 0)),
      new SimpleVertex(c.add(uh).add(vh), n, u, new Vector2(1, 1)),
      new SimpleVertex(c.sub(uh).add(vh), n, u, new Vector2(0, 1)),
    );
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { vertices, indices };
}

function buildSphere(r: number, segU: number, segV: number): { vertices: SimpleVertex[]; indices: number[] } {
  const vertices: SimpleVertex[] = [];
  const indices: number[] = [];
  for (let iv = 0; iv <= segV; iv++) {
    const v = iv / segV;
    const phi = v * Math.PI;
    const sinP = Math.sin(phi);
    const cosP = Math.cos(phi);
    for (let iu = 0; iu <= segU; iu++) {
      const u = iu / segU;
      const theta = u * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);
      const n = new Vector3(sinP * cosT, sinP * sinT, cosP);
      const t = new Vector3(-sinT, cosT, 0);
      vertices.push(new SimpleVertex(n.mul(r), n, t, new Vector2(u, v)));
    }
  }
  const stride = segU + 1;
  for (let iv = 0; iv < segV; iv++) {
    for (let iu = 0; iu < segU; iu++) {
      const a = iv * stride + iu;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }
  return { vertices, indices };
}

function buildTorus(major: number, minor: number, segU: number, segV: number): { vertices: SimpleVertex[]; indices: number[] } {
  const vertices: SimpleVertex[] = [];
  const indices: number[] = [];
  for (let iu = 0; iu <= segU; iu++) {
    const u = iu / segU;
    const theta = u * Math.PI * 2;
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);
    const t = new Vector3(-sinT, cosT, 0);
    for (let iv = 0; iv <= segV; iv++) {
      const v = iv / segV;
      const phi = v * Math.PI * 2;
      const cosP = Math.cos(phi);
      const sinP = Math.sin(phi);
      const ring = major + minor * cosP;
      const pos = new Vector3(ring * cosT, ring * sinT, minor * sinP);
      const n = new Vector3(cosP * cosT, cosP * sinT, sinP).normal;
      vertices.push(new SimpleVertex(pos, n, t, new Vector2(u * 4, v)));
    }
  }
  const stride = segV + 1;
  for (let iu = 0; iu < segU; iu++) {
    for (let iv = 0; iv < segV; iv++) {
      const a = iu * stride + iv;
      const b = a + stride;
      const c = a + 1;
      const d = b + 1;
      indices.push(a, b, c, c, b, d);
    }
  }
  return { vertices, indices };
}

function buildCylinder(r: number, h: number, segs: number): { vertices: SimpleVertex[]; indices: number[] } {
  const vertices: SimpleVertex[] = [];
  const indices: number[] = [];
  const half = h * 0.5;
  for (let i = 0; i <= segs; i++) {
    const u = i / segs;
    const a = u * Math.PI * 2;
    const c = Math.cos(a);
    const s = Math.sin(a);
    const n = new Vector3(c, s, 0);
    const t = new Vector3(-s, c, 0);
    vertices.push(
      new SimpleVertex(new Vector3(c * r, s * r, -half), n, t, new Vector2(u, 0)),
      new SimpleVertex(new Vector3(c * r, s * r, half), n, t, new Vector2(u, 1)),
    );
  }
  for (let i = 0; i < segs; i++) {
    const k = i * 2;
    indices.push(k, k + 2, k + 1, k + 1, k + 2, k + 3);
  }
  // Top and bottom caps
  for (const dir of [1, -1] as const) {
    const n = new Vector3(0, 0, dir);
    const t = new Vector3(1, 0, 0);
    const center = vertices.length;
    vertices.push(new SimpleVertex(new Vector3(0, 0, dir * half), n, t, new Vector2(0.5, 0.5)));
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      vertices.push(new SimpleVertex(new Vector3(Math.cos(a) * r, Math.sin(a) * r, dir * half), n, t, new Vector2(0.5 + Math.cos(a) * 0.5, 0.5 + Math.sin(a) * 0.5)));
    }
    for (let i = 0; i < segs; i++) {
      if (dir > 0)
        indices.push(center, center + 1 + i, center + 2 + i);
      else
        indices.push(center, center + 2 + i, center + 1 + i);
    }
  }
  return { vertices, indices };
}

function buildOctahedron(r: number): { vertices: SimpleVertex[]; indices: number[] } {
  const pts = [
    new Vector3(0, 0, r * 1.25),
    new Vector3(r, 0, 0),
    new Vector3(0, r, 0),
    new Vector3(-r, 0, 0),
    new Vector3(0, -r, 0),
    new Vector3(0, 0, -r * 1.25),
  ];
  const tris: Array<[number, number, number]> = [
    [0, 1, 2], [0, 2, 3], [0, 3, 4], [0, 4, 1],
    [5, 2, 1], [5, 3, 2], [5, 4, 3], [5, 1, 4],
  ];
  const vertices: SimpleVertex[] = [];
  const indices: number[] = [];
  for (const [ia, ib, ic] of tris) {
    const a = pts[ia];
    const b = pts[ib];
    const c = pts[ic];
    const n = b.sub(a).cross(c.sub(a)).normal;
    const t = tangentFor(n);
    const base = vertices.length;
    vertices.push(
      new SimpleVertex(a, n, t, new Vector2(0.5, 0)),
      new SimpleVertex(b, n, t, new Vector2(1, 1)),
      new SimpleVertex(c, n, t, new Vector2(0, 1)),
    );
    indices.push(base, base + 1, base + 2);
  }
  return { vertices, indices };
}
