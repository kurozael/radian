import { describe, expect, it } from "vitest";
import { Color, Curve, Gradient, LineCapStyle, LineFaceMode, LineRenderer, Scene, Vector3, type ColorOut } from "../../index.ts";
import { LineGeometry, PointScratch, hypot3, outsideFrustum } from "./line-geometry.ts";
import { LINE_VERTEX_FLOATS } from "./particle-shaders.ts";

/**
 * The particle pass's line ribbon code as it was before {@link LineGeometry} (verbatim apart from visibility), kept as
 * the reference the rewrite must reproduce.
 */
class ReferenceRibbons {
  /** Gathered points. */
  readonly points = new PointScratch();
  /** Vertex data. */
  lineData = new Float32Array(LINE_VERTEX_FLOATS * 1024);
  /** Vertices written. */
  lineVertexCount = 0;
  /** Colour scratch. */
  readonly color: ColorOut = { r: 0, g: 0, b: 0, a: 0 };

  /** The particle pass's `writeLine` before the rewrite. */
  writeLine(line: LineRenderer, cam: Vector3): boolean {
    const pts = this.points;
    pts.count = 0;
    const up = line.worldRotation.up;
    const sourceDeltas = line._pointDeltas;

    if (line.useVectorPoints) {
      const vecs = line.vectorPoints ?? [];
      const useDeltas = sourceDeltas !== null && sourceDeltas.length === vecs.length;
      pts.hasDeltas = useDeltas;
      for (let i = 0; i < vecs.length; i++) {
        const v = vecs[i];
        if (v)
          pts.push(v.x - cam.x, v.y - cam.y, v.z - cam.z, up.x, up.y, up.z, useDeltas ? sourceDeltas[i] : 0);
      }
    } else {
      pts.hasDeltas = false;
      for (const go of line.points ?? []) {
        if (!go?.isValid || !go.active)
          continue;

        const p = go.worldPosition, n = go.worldRotation.up;
        pts.push(p.x - cam.x, p.y - cam.y, p.z - cam.z, n.x, n.y, n.z);
      }
    }

    if (pts.count < 2)
      return false;

    const interpolation = Math.min(Math.max(line.splineInterpolation, 1), 100);
    if (pts.count > 2 && interpolation > 1)
      this.splinePoints(interpolation, line.splineTension, line.splineContinuity, line.splineBias);

    this.buildRibbon(line);
    return true;
  }

  /** Replace the gathered points with a Kochanek-Bartels spline through them (engine `TcbSpline`). */
  splinePoints(interpolation: number, tension: number, continuity: number, bias: number): void {
    const pts = this.points;
    const n = pts.count;
    const src = pts.positions.slice(0, n * 3);
    const normals = pts.normals.slice(0, n * 3);
    const hasDeltas = pts.hasDeltas;
    const srcDeltas = hasDeltas ? pts.deltas.slice(0, n) : null;
    pts.count = 0;

    const at = (i: number, c: number) => src[Math.min(Math.max(i, 0), n - 1) * 3 + c];
    for (let seg = 0; seg < n - 1; seg++) {
      const last = seg === n - 2;
      const steps = last ? interpolation + 1 : interpolation;
      const d0 = srcDeltas ? srcDeltas[seg] : 0;
      const d1 = srcDeltas ? srcDeltas[seg + 1] : 0;
      for (let s = 0; s < steps; s++) {
        const u = s / interpolation;
        const coords = [0, 0, 0];
        for (let c = 0; c < 3; c++) {
          const p0 = seg === 0 ? at(0, c) : at(seg - 1, c);
          const p1 = at(seg, c), p2 = at(seg + 1, c);
          const p3 = last ? p2 + (p2 - p1) : at(seg + 2, c);
          const m1 = ((1 - tension) * (1 + continuity) * (1 + bias) * (p1 - p0)) / 2 + ((1 - tension) * (1 - continuity) * (1 - bias) * (p2 - p1)) / 2;
          const m2 = ((1 - tension) * (1 - continuity) * (1 + bias) * (p2 - p1)) / 2 + ((1 - tension) * (1 + continuity) * (1 - bias) * (p3 - p2)) / 2;
          const a = 2 * (p1 - p2) + m1 + m2;
          const b = -3 * (p1 - p2) - 2 * m1 - m2;
          coords[c] = a * u * u * u + b * u * u + m1 * u + p1;
        }

        const ni = (u < 0.5 ? seg : seg + 1) * 3;
        const delta = srcDeltas ? d0 + (d1 - d0) * u : 0;
        pts.push(coords[0], coords[1], coords[2], normals[ni], normals[ni + 1], normals[ni + 2], delta);
      }
    }
  }

  /** Triangles for a ribbon through the gathered points, with end caps. */
  buildRibbon(line: LineRenderer): void {
    const pts = this.points;
    const n = pts.count;
    const P = pts.positions, N = pts.normals;
    const texturing = line.texturing ?? {};
    const worldSpace = texturing.WorldSpace !== false;
    const unitsPerTexture = Number(texturing.UnitsPerTexture ?? 10);
    const textureScale = Number(texturing.Scale ?? 1);
    const uvOffset = Number(texturing.Offset ?? 0) + line.scrollTime;
    const cameraFacing = line.face !== LineFaceMode.Normal;
    const params = { feather: line.depthFeather, fog: Math.min(Math.max(line.fogStrength, 0), 1), lit: line.lighting ? 1 : 0, additive: line.additive && !line.opaque ? 1 : 0 };

    let total = 0;
    for (let i = 1; i < n; i++)
      total += Math.hypot(P[i * 3] - P[i * 3 - 3], P[i * 3 + 1] - P[i * 3 - 2], P[i * 3 + 2] - P[i * 3 - 1]);

    // Left/right edge positions, colours and v per point, then quads between consecutive points. A trail gives each
    // point its own colour and width position (its points' ages), preserved through spline subdivision.
    const deltas = pts.hasDeltas ? pts.deltas : null;
    const edges = edgeScratch(n);
    let distance = 0;
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      if (i > 0)
        distance += Math.hypot(P[o] - P[o - 3], P[o + 1] - P[o - 2], P[o + 2] - P[o - 1]);

      const delta = deltas ? deltas[i] : n > 2 && total > 0 ? distance / total : i / (n - 1);
      let v = worldSpace ? (unitsPerTexture !== 0 ? distance / unitsPerTexture : 0) : delta * textureScale;
      v += uvOffset;

      const width = line.width.evaluate(delta) * line._widthScale;
      const color = line.color.evaluateInto(delta, this.color);

      // Neighbours, extrapolated past the ends.
      const prev = i > 0 ? o - 3 : -1, next = i < n - 1 ? o + 3 : -1;
      const px = prev >= 0 ? P[prev] : 2 * P[o] - P[o + 3], py = prev >= 0 ? P[prev + 1] : 2 * P[o + 1] - P[o + 4], pz = prev >= 0 ? P[prev + 2] : 2 * P[o + 2] - P[o + 5];
      const nx = next >= 0 ? P[next] : 2 * P[o] - P[o - 3], ny = next >= 0 ? P[next + 1] : 2 * P[o + 1] - P[o - 2], nz = next >= 0 ? P[next + 2] : 2 * P[o + 2] - P[o - 1];

      let normX: number, normY: number, normZ: number;
      if (cameraFacing) {
        normX = P[o];
        normY = P[o + 1];
        normZ = P[o + 2];
      } else {
        normX = N[o];
        normY = N[o + 1];
        normZ = N[o + 2];
      }

      const nl = Math.hypot(normX, normY, normZ) || 1;
      normX /= nl;
      normY /= nl;
      normZ /= nl;

      let cx = px - P[o], cy = py - P[o + 1], cz = pz - P[o + 2];
      let gx = P[o] - nx, gy = P[o + 1] - ny, gz = P[o + 2] - nz;
      if (cameraFacing) {
        const cd = cx * normX + cy * normY + cz * normZ;
        cx -= normX * cd; cy -= normY * cd; cz -= normZ * cd;
        const gd = gx * normX + gy * normY + gz * normZ;
        gx -= normX * gd; gy -= normY * gd; gz -= normZ * gd;
      }

      const cl = Math.hypot(cx, cy, cz) || 1, gl = Math.hypot(gx, gy, gz) || 1;
      let ax = cx / cl + gx / gl, ay = cy / cl + gy / gl, az = cz / cl + gz / gl;
      const al = Math.hypot(ax, ay, az) || 1;
      ax /= al; ay /= al; az /= al;

      // tangent = normalize( cross( average, normal ) )
      let tx = ay * normZ - az * normY, ty = az * normX - ax * normZ, tz = ax * normY - ay * normX;
      const tl = Math.hypot(tx, ty, tz) || 1;
      tx /= tl; ty /= tl; tz /= tl;

      const e = i * 12;
      edges[e] = P[o] + tx * width;
      edges[e + 1] = P[o + 1] + ty * width;
      edges[e + 2] = P[o + 2] + tz * width;
      edges[e + 3] = P[o] - tx * width;
      edges[e + 4] = P[o + 1] - ty * width;
      edges[e + 5] = P[o + 2] - tz * width;
      edges[e + 6] = color.r;
      edges[e + 7] = color.g;
      edges[e + 8] = color.b;
      edges[e + 9] = color.a;
      edges[e + 10] = v;
      edges[e + 11] = width;
    }

    for (let i = 0; i < n - 1; i++) {
      const a = i * 12, b = (i + 1) * 12;
      this.lineVertex(edges, a, 0, 0, params);
      this.lineVertex(edges, a, 3, 1, params);
      this.lineVertex(edges, b, 0, 0, params);
      this.lineVertex(edges, a, 3, 1, params);
      this.lineVertex(edges, b, 3, 1, params);
      this.lineVertex(edges, b, 0, 0, params);
    }

    this.writeCap(line.startCap, edges, 0, 1, true, params);
    this.writeCap(line.endCap, edges, n - 1, n - 2, false, params);
  }

  /** One ribbon edge vertex: `side` 0 is the left edge, 3 the right. */
  lineVertex(edges: Float64Array, e: number, side: number, u: number, params: { feather: number; fog: number; lit: number; additive: number }): void {
    this.lineVertexAt(edges[e + side], edges[e + side + 1], edges[e + side + 2], u, edges[e + 10], edges, e, params);
  }

  /** One vertex. */
  lineVertexAt(x: number, y: number, z: number, u: number, v: number, edges: Float64Array, e: number, params: { feather: number; fog: number; lit: number; additive: number }): void {
    const needed = (this.lineVertexCount + 1) * LINE_VERTEX_FLOATS;
    if (needed > this.lineData.length) {
      const data = new Float32Array(this.lineData.length * 2);
      data.set(this.lineData);
      this.lineData = data;
    }

    const d = this.lineData;
    const o = this.lineVertexCount * LINE_VERTEX_FLOATS;
    d[o] = x;
    d[o + 1] = y;
    d[o + 2] = z;
    d[o + 3] = u;
    d[o + 4] = edges[e + 6];
    d[o + 5] = edges[e + 7];
    d[o + 6] = edges[e + 8];
    d[o + 7] = edges[e + 9];
    d[o + 8] = v;
    d[o + 9] = params.feather;
    d[o + 10] = params.fog;
    d[o + 11] = params.lit;
    d[o + 12] = params.additive;
    d[o + 13] = 0;
    d[o + 14] = 0;
    d[o + 15] = 0;
    this.lineVertexCount++;
  }

  /** An end cap at point `index`, pointing away from `inner` (engine `line_cs` AddCap). */
  writeCap(style: LineCapStyle, edges: Float64Array, index: number, inner: number, start: boolean, params: { feather: number; fog: number; lit: number; additive: number }): void {
    if (style === LineCapStyle.None)
      return;

    const e = index * 12, ie = inner * 12;
    const lx = edges[e], ly = edges[e + 1], lz = edges[e + 2];
    const rx = edges[e + 3], ry = edges[e + 4], rz = edges[e + 5];
    const cx = (lx + rx) / 2, cy = (ly + ry) / 2, cz = (lz + rz) / 2;
    const icx = (edges[ie] + edges[ie + 3]) / 2, icy = (edges[ie + 1] + edges[ie + 4]) / 2, icz = (edges[ie + 2] + edges[ie + 5]) / 2;
    let dx = cx - icx, dy = cy - icy, dz = cz - icz;
    const dl = Math.hypot(dx, dy, dz) || 1;
    dx /= dl; dy /= dl; dz /= dl;

    let tx = (lx - rx) / 2, ty = (ly - ry) / 2, tz = (lz - rz) / 2;
    const half = Math.hypot(tx, ty, tz);
    if (half <= 0)
      return;

    tx /= half; ty /= half; tz /= half;
    const v = edges[e + 10];
    const vOut = v + (start ? -0.1 : 0.1);

    if (style === LineCapStyle.Triangle) {
      this.lineVertexAt(lx, ly, lz, 0, v, edges, e, params);
      this.lineVertexAt(rx, ry, rz, 1, v, edges, e, params);
      this.lineVertexAt(cx + dx * half, cy + dy * half, cz + dz * half, 0.5, vOut, edges, e, params);
      return;
    }

    if (style === LineCapStyle.Arrow) {
      this.lineVertexAt(cx + tx * half * 2, cy + ty * half * 2, cz + tz * half * 2, 0, vOut, edges, e, params);
      this.lineVertexAt(cx - tx * half * 2, cy - ty * half * 2, cz - tz * half * 2, 1, vOut, edges, e, params);
      this.lineVertexAt(cx + dx * half * 2, cy + dy * half * 2, cz + dz * half * 2, 0.5, vOut, edges, e, params);
      return;
    }

    // Rounded: a half-disc fan of six segments.
    const segments = 6;
    let prevX = 0, prevY = 0, prevZ = 0, prevU = 0, prevV = 0;
    for (let s = 0; s <= segments; s++) {
      const t = s / segments;
      const angle = -Math.PI / 2 + Math.PI * t;
      const sin = Math.sin(angle), cos = Math.cos(angle);
      const x = cx + tx * half * sin + dx * half * cos;
      const y = cy + ty * half * sin + dy * half * cos;
      const z = cz + tz * half * sin + dz * half * cos;
      const u = 0.5 - sin * 0.5;
      const vv = v + (start ? -0.1 : 0.1) * cos;
      if (s > 0) {
        this.lineVertexAt(cx, cy, cz, 0.5, v, edges, e, params);
        this.lineVertexAt(prevX, prevY, prevZ, prevU, prevV, edges, e, params);
        this.lineVertexAt(x, y, z, u, vv, edges, e, params);
      }

      prevX = x; prevY = y; prevZ = z; prevU = u; prevV = vv;
    }
  }
}

/** Ribbon edge scratch: 12 values per point. */
let edges = new Float64Array(12 * 64);

/** The edge scratch, grown to `points`. */
function edgeScratch(points: number): Float64Array {
  if (points * 12 > edges.length)
    edges = new Float64Array(Math.max(points * 12, edges.length * 2));

  return edges;
}

/** A small seeded generator, so failures reproduce. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** A random line in `scene`: points, spline, caps, face mode, texturing, colour gradient and width curve. */
function randomLine(scene: Scene, next: () => number, index: number): LineRenderer {
  const go = scene.createObject(true, `Line${index}`);
  go.worldPosition = new Vector3(next() * 200 - 100, next() * 200 - 100, next() * 50);
  const line = go.addComponent(LineRenderer);
  line.useVectorPoints = true;
  const count = 2 + Math.floor(next() * 30);
  const points: Vector3[] = [];
  let x = next() * 400 - 200, y = next() * 400 - 200, z = next() * 400 - 200;
  for (let i = 0; i < count; i++) {
    points.push(new Vector3(x, y, z));
    // Repeated points now and then, for zero-length segments.
    if (next() > 0.1) {
      x += next() * 60 - 30;
      y += next() * 60 - 30;
      z += next() * 20 - 10;
    }
  }

  line.vectorPoints = points;
  if (next() > 0.5)
    line._pointDeltas = points.map((_, i) => i / Math.max(1, count - 1) + next() * 0.01);
  line.splineInterpolation = Math.floor(next() * 5);
  line.splineTension = next() * 2 - 1;
  line.splineContinuity = next() * 2 - 1;
  line.splineBias = next() * 2 - 1;
  line.face = next() > 0.3 ? LineFaceMode.Camera : LineFaceMode.Normal;
  line.startCap = Math.floor(next() * 4) as LineCapStyle;
  line.endCap = Math.floor(next() * 4) as LineCapStyle;
  line.texturing = { WorldSpace: next() > 0.5, UnitsPerTexture: next() > 0.2 ? 5 + next() * 20 : 0, Scale: 0.5 + next(), Offset: next() };
  line.scrollTime = next() * 3;
  line.color = Gradient.fromColors(new Color(next(), next(), next(), next()), new Color(next(), next(), next(), 1), new Color(next(), next(), next(), next()));
  line.width = Curve.from([{ x: 0, y: next(), in: 0, out: next() * 2 - 1 }, { x: 0.4, y: next(), in: next(), out: 0, mode: "Linear" }, { x: 1, y: next(), in: 0, out: 0 }]);
  line._widthScale = next() > 0.5 ? 0.5 : 1;
  line.depthFeather = next() * 10;
  line.fogStrength = next() * 1.5;
  line.lighting = next() > 0.5;
  line.additive = next() > 0.5;
  line.opaque = next() > 0.7;
  return line;
}

/** The triangle-list vertices `geometry`'s indices draw, as one array in draw order (what a plain triangle list holds). */
function expand(geometry: LineGeometry): Float32Array {
  const out = new Float32Array(geometry.indexCount * LINE_VERTEX_FLOATS);
  for (let k = 0; k < geometry.indexCount; k++)
    out.set(geometry.data.subarray(geometry.indices[k] * LINE_VERTEX_FLOATS, (geometry.indices[k] + 1) * LINE_VERTEX_FLOATS), k * LINE_VERTEX_FLOATS);
  return out;
}

/** Frustum planes looking along +X from the origin with a 90 degree cone (left, right, bottom, top, near). */
function forwardFrustum(): Float64Array {
  const s = Math.SQRT1_2;
  return new Float64Array([s, -s, 0, 0, s, s, 0, 0, s, 0, -s, 0, s, 0, s, 0, 1, 0, 0, -4]);
}

describe("LineGeometry", () => {
  it("builds the same ribbons as the particle pass did before the rewrite", () => {
    const scene = new Scene({ activate: false });
    const next = random(7);
    const cam = new Vector3(13, -40, 25);
    for (let i = 0; i < 300; i++) {
      const line = randomLine(scene, next, i);
      const reference = new ReferenceRibbons();
      const geometry = new LineGeometry();
      geometry.reset();
      const wrote = reference.writeLine(line, cam);
      expect(geometry.write(line, cam)).toBe(wrote);
      const triangles = expand(geometry);
      expect(triangles.length).toBe(reference.lineVertexCount * LINE_VERTEX_FLOATS);
      for (let f = 0; f < triangles.length; f++) {
        if (!Object.is(triangles[f], reference.lineData[f]))
          expect.fail(`line ${i}: float ${f} is ${triangles[f]}, was ${reference.lineData[f]}`);
      }
    }

    scene.destroyImmediate();
  });

  it("builds lines from GameObject points the same way", () => {
    const scene = new Scene({ activate: false });
    const go = scene.createObject(true, "Line");
    const line = go.addComponent(LineRenderer);
    line.points = [0, 1, 2, 3].map((i) => {
      const point = scene.createObject(true, `P${i}`);
      point.worldPosition = new Vector3(i * 40, Math.sin(i) * 30, i * 5);
      return point;
    });
    line.splineInterpolation = 4;
    line.startCap = LineCapStyle.Rounded;
    line.endCap = LineCapStyle.Arrow;
    const cam = new Vector3(-100, 0, 50);
    const reference = new ReferenceRibbons();
    const geometry = new LineGeometry();
    expect(geometry.write(line, cam)).toBe(reference.writeLine(line, cam));
    expect(expand(geometry)).toEqual(reference.lineData.subarray(0, reference.lineVertexCount * LINE_VERTEX_FLOATS));
    // Each ribbon point's two vertices are written once: 4 points through a 4-step spline make 13, so 26 vertices,
    // plus the caps' (6 rounded triangles and an arrow head).
    expect(geometry.vertexCount).toBe(13 * 2 + 18 + 3);

    scene.destroyImmediate();
  });

  it("culls only lines whose every vertex lies behind one frustum plane", () => {
    const scene = new Scene({ activate: false });
    const next = random(11);
    const planes = forwardFrustum();
    let culled = 0, kept = 0;
    for (let i = 0; i < 400; i++) {
      const line = randomLine(scene, next, i);
      const cam = new Vector3(next() * 600 - 300, next() * 600 - 300, next() * 200 - 100);
      const reference = new ReferenceRibbons();
      const geometry = new LineGeometry();
      geometry.frustum = planes;
      const wrote = reference.writeLine(line, cam);
      const written = geometry.write(line, cam);
      if (!wrote) {
        expect(written).toBe(false);
        continue;
      }

      if (written) {
        kept++;
        expect(geometry.indexCount).toBe(reference.lineVertexCount);
        continue;
      }

      culled++;
      expect(geometry.lastCulled).toBe(true);
      // Behind one plane entirely: nothing of the ribbon could reach the screen.
      let separated = false;
      for (let p = 0; p < 20 && !separated; p += 4) {
        let behind = true;
        for (let v = 0; v < reference.lineVertexCount && behind; v++) {
          const o = v * LINE_VERTEX_FLOATS;
          behind = planes[p] * reference.lineData[o] + planes[p + 1] * reference.lineData[o + 1] + planes[p + 2] * reference.lineData[o + 2] + planes[p + 3] < 0;
        }

        separated = behind;
      }

      expect(separated).toBe(true);
    }

    expect(culled).toBeGreaterThan(20);
    expect(kept).toBeGreaterThan(20);
    scene.destroyImmediate();
  });

  it("computes lengths exactly as Math.hypot does", () => {
    const next = random(3);
    const value = () => (next() < 0.05 ? 0 : (next() - 0.5) * 10 ** (next() * 12 - 6));
    for (let i = 0; i < 200000; i++) {
      const x = value(), y = value(), z = value();
      if (!Object.is(hypot3(x, y, z), Math.hypot(x, y, z)))
        expect.fail(`hypot3(${x}, ${y}, ${z}) is ${hypot3(x, y, z)}, Math.hypot gives ${Math.hypot(x, y, z)}`);
    }

    for (const [x, y, z] of [[0, 0, 0], [-0, 0, -0], [Infinity, 1, 2], [NaN, 1, 2], [NaN, -Infinity, 0], [1e308, 1e308, 1e308], [3, 4, 0]])
      expect(hypot3(x, y, z)).toBe(Math.hypot(x, y, z));
  });

  it("tests boxes against the planes conservatively", () => {
    const planes = forwardFrustum();
    // In front of the camera, inside the cone.
    expect(outsideFrustum(planes, 100, -10, -10, 120, 10, 10, 0)).toBe(false);
    // Behind the camera.
    expect(outsideFrustum(planes, -120, -10, -10, -100, 10, 10, 0)).toBe(true);
    // Off to the side, but within the grown radius of the cone's edge.
    expect(outsideFrustum(planes, 100, 110, -1, 101, 111, 1, 10)).toBe(false);
    expect(outsideFrustum(planes, 100, 200, -1, 101, 201, 1, 10)).toBe(true);
    // Unknown widths never cull.
    expect(outsideFrustum(planes, -120, -10, -10, -100, 10, 10, Number.NaN)).toBe(false);
  });

  it("replays cached geometry bit-exact across frames and invalidates on point/camera/frustum changes", () => {
    const scene = new Scene({ activate: false });
    const next = random(19);
    const lineA = randomLine(scene, next, 0);
    const lineB = randomLine(scene, next, 1);
    const cam = new Vector3(13, -40, 25);
    const geometry = new LineGeometry();

    // Frame 1: populate cache for lineA and lineB (with non-zero vertex/index offset for lineB).
    geometry.reset();
    const wroteA1 = geometry.write(lineA, cam);
    const wroteB1 = geometry.write(lineB, cam);
    const frame1 = expand(geometry);

    // Frame 2: identical inputs -> cached replay must be bit-for-bit identical.
    geometry.reset();
    expect(geometry.write(lineA, cam)).toBe(wroteA1);
    expect(geometry.write(lineB, cam)).toBe(wroteB1);
    const frame2 = expand(geometry);
    expect(frame2.length).toBe(frame1.length);
    for (let f = 0; f < frame1.length; f++)
      expect(Object.is(frame2[f], frame1[f])).toBe(true);

    // Frame 3: mutate scrollTime on lineA -> cache invalidates and matches ReferenceRibbons bit-for-bit.
    lineA.scrollTime += 0.37;
    geometry.reset();
    geometry.write(lineA, cam);
    const refA = new ReferenceRibbons();
    refA.writeLine(lineA, cam);
    const frame3 = expand(geometry);
    expect(frame3.length).toBe(refA.lineVertexCount * LINE_VERTEX_FLOATS);
    for (let f = 0; f < frame3.length; f++)
      expect(Object.is(frame3[f], refA.lineData[f])).toBe(true);

    // Frame 4: cached line behind a frustum plane is still culled accurately.
    const behindLine = scene.createObject(true, "Behind").addComponent(LineRenderer);
    behindLine.useVectorPoints = true;
    behindLine.vectorPoints = [new Vector3(-120, 0, 0), new Vector3(-110, 5, 0), new Vector3(-100, 0, 0)];
    behindLine.width = new Curve([Curve.frame(0.5, 2)]);
    geometry.frustum = null;
    geometry.reset();
    expect(geometry.write(behindLine, Vector3.zero)).toBe(true);
    geometry.frustum = forwardFrustum();
    geometry.reset();
    expect(geometry.write(behindLine, Vector3.zero)).toBe(false);
    expect(geometry.lastCulled).toBe(true);

    scene.destroyImmediate();
  });
});
