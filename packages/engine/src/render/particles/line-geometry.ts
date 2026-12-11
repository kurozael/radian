import type { Curve } from "../../math/curve.ts";
import type { ColorOut, Gradient } from "../../math/gradient.ts";
import type { Vector3 } from "../../math/vector3.ts";
import { LineCapStyle, LineFaceMode, type LineRenderer } from "../../components/rendering.ts";
import { LINE_VERTEX_FLOATS } from "./particle-shaders.ts";

/** A line's gathered points (camera-relative positions, normals and colour/width positions), reused every line. */
export class PointScratch {
  /** Camera-relative positions, three per point. */
  positions = new Float64Array(3 * 64);
  /** Point normals (the up axis of each point), three per point. */
  normals = new Float64Array(3 * 64);
  /** Where each point samples the colour and width when {@link hasDeltas}. */
  deltas = new Float64Array(64);
  /** Whether {@link deltas} holds per-point positions (a trail) rather than distances along the line. */
  hasDeltas = false;
  /** Points gathered. */
  count = 0;

  /** Grow the arrays to hold `points` points, keeping their contents. */
  ensure(points: number): void {
    if (points * 3 <= this.positions.length)
      return;

    const size = Math.max(points * 3, this.positions.length * 2);
    const positions = new Float64Array(size);
    positions.set(this.positions);
    this.positions = positions;
    const normals = new Float64Array(size);
    normals.set(this.normals);
    this.normals = normals;
    const deltas = new Float64Array(size / 3);
    deltas.set(this.deltas);
    this.deltas = deltas;
  }

  /** Append one point. */
  push(x: number, y: number, z: number, nx: number, ny: number, nz: number, delta = 0): void {
    this.ensure(this.count + 1);
    const o = this.count * 3;
    this.positions[o] = x;
    this.positions[o + 1] = y;
    this.positions[o + 2] = z;
    this.normals[o] = nx;
    this.normals[o + 1] = ny;
    this.normals[o + 2] = nz;
    this.deltas[this.count] = delta;
    this.count++;
  }
}

/** Values per point in the edge scratch: left xyz, right xyz, rgba, v, width. */
const EDGE = 12;

/** Cached emitted geometry and input snapshot for one {@link LineRenderer}, replayed bit-exact when unchanged. */
interface CachedLine {
  camX: number;
  camY: number;
  camZ: number;
  count: number;
  hasDeltas: boolean;
  cameraFacing: boolean;
  interpolation: number;
  tension: number;
  continuity: number;
  bias: number;
  width: Curve;
  widthFrames: number;
  widthScale: number;
  color: Gradient;
  colorStops: number;
  alphaStops: number;
  worldSpace: boolean;
  unitsPerTexture: number;
  textureScale: number;
  uvOffset: number;
  feather: number;
  fog: number;
  lit: number;
  additive: number;
  startCap: LineCapStyle;
  endCap: LineCapStyle;
  ctrlPositions: Float64Array;
  ctrlNormals: Float64Array;
  ctrlDeltas: Float64Array;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  maxWidth: number;
  vertices: Float32Array;
  vertexCount: number;
  indices: Uint32Array;
  indexCount: number;
}

/**
 * Builds LineRenderer ribbons (engine `LineRenderer.OnPreRender` and `line_cs`) as camera-relative vertices of
 * {@link LINE_VERTEX_FLOATS} floats and a triangle-list index buffer, with optional culling against the view frustum:
 * a line whose ribbon lies wholly outside it writes nothing, which draws exactly the same image. A ribbon point's two
 * edge vertices are written once and shared by the quads on either side (they were written three times each as a
 * plain triangle list), and an end cap's triangles get their own vertices. The arithmetic is plain scalar code over
 * reused typed arrays, so building a frame of trails allocates nothing (no per-point arrays, closures or boxed
 * `Math.hypot` results), and the triangles match the particle pass's earlier ribbon code bit for bit.
 */
export class LineGeometry {
  /** Vertex data written this frame. */
  data = new Float32Array(LINE_VERTEX_FLOATS * 1024);
  /** Vertices in {@link data}. */
  vertexCount = 0;
  /** Triangle-list indices into {@link data} written this frame. */
  indices = new Uint32Array(6 * 1024);
  /** Indices in {@link indices}. */
  indexCount = 0;
  /**
   * Camera-relative frustum planes the ribbons are culled against: five planes (left, right, bottom, top, near) of
   * normalized xyz normal and w distance, inside where `dot(n, p) + w >= 0`. Null keeps every line.
   */
  frustum: Float64Array | null = null;
  /** Lines culled by {@link frustum} since the last {@link reset}. */
  culled = 0;
  /** Whether the last {@link write} returned false because the line was culled (rather than having no points). */
  lastCulled = false;

  /** The gathered points of the line being built. */
  private readonly points = new PointScratch();
  /** Spline source copies (positions, normals, deltas) of the gathered points. */
  private splineSource = new Float64Array(3 * 64);
  private splineNormals = new Float64Array(3 * 64);
  private splineDeltas = new Float64Array(64);
  /** Per-point edges: {@link EDGE} values each. */
  private edges = new Float64Array(EDGE * 64);
  /** Per-point facing normals and summed neighbour directions: six values each. */
  private dirs = new Float64Array(6 * 64);
  /** The current line's point bounds: min x, y, z then max x, y, z. */
  private readonly bounds = new Float64Array(6);
  /** Colour scratch for gradient evaluation. */
  private readonly color: ColorOut = { r: 0, g: 0, b: 0, a: 0 };
  /** The current line's constant vertex parameters. */
  private feather = 0;
  private fog = 0;
  private lit = 0;
  private additive = 0;
  /** Last computed maxWidth from `buildRibbon` (for caching exact frustum bounds). */
  private lastMaxWidth = 0;
  /** Per-LineRenderer cached geometry (WeakMap so destroyed lines are GC'd automatically). */
  private readonly lineCache = new WeakMap<LineRenderer, CachedLine>();
  /** Scratch copy of unsubdivided control points for cache storage on miss (reused across lines). */
  private ctrlSnapPositions = new Float64Array(3 * 64);
  private ctrlSnapNormals = new Float64Array(3 * 64);
  private ctrlSnapDeltas = new Float64Array(64);

  /** Start a new frame of lines. */
  reset(): void {
    this.vertexCount = 0;
    this.indexCount = 0;
    this.culled = 0;
    this.lastCulled = false;
  }

  /**
   * Gather `line`'s points relative to `cam` (through its spline when enabled) and append its ribbon. False when it
   * has fewer than two points or lies outside {@link frustum} ({@link lastCulled} tells which).
   */
  write(line: LineRenderer, cam: Vector3): boolean {
    this.lastCulled = false;
    const pts = this.points;
    pts.count = 0;
    const sourceDeltas = line._pointDeltas;
    const cx = cam.x, cy = cam.y, cz = cam.z;

    if (line.useVectorPoints) {
      const vecs = line.vectorPoints ?? [];
      const len = vecs.length;
      const useDeltas = sourceDeltas !== null && sourceDeltas.length === len;
      pts.hasDeltas = useDeltas;
      if (len < 2)
        return false;
      const up = line.worldRotation.up;
      const ux = up.x, uy = up.y, uz = up.z;
      pts.ensure(len);
      const outP = pts.positions;
      const outN = pts.normals;
      const outD = pts.deltas;
      let count = 0;
      for (let i = 0; i < len; i++) {
        const v = vecs[i];
        if (!v)
          continue;
        const o = count * 3;
        outP[o] = v.x - cx;
        outP[o + 1] = v.y - cy;
        outP[o + 2] = v.z - cz;
        outN[o] = ux;
        outN[o + 1] = uy;
        outN[o + 2] = uz;
        outD[count] = useDeltas ? sourceDeltas[i] : 0;
        count++;
      }
      pts.count = count;
    } else {
      pts.hasDeltas = false;
      const list = line.points;
      if (!list || list.length < 2)
        return false;
      pts.ensure(list.length);
      const outP = pts.positions;
      const outN = pts.normals;
      const outD = pts.deltas;
      let count = 0;
      for (let i = 0; i < list.length; i++) {
        const go = list[i];
        if (!go?.isValid || !go.active)
          continue;
        const p = go.worldPosition, n = go.worldRotation.up;
        const o = count * 3;
        outP[o] = p.x - cx;
        outP[o + 1] = p.y - cy;
        outP[o + 2] = p.z - cz;
        outN[o] = n.x;
        outN[o + 1] = n.y;
        outN[o + 2] = n.z;
        outD[count] = 0;
        count++;
      }
      pts.count = count;
    }

    const ctrlCount = pts.count;
    if (ctrlCount < 2)
      return false;

    const texturing = line.texturing ?? {};
    const worldSpace = texturing.WorldSpace !== false;
    const unitsPerTexture = Number(texturing.UnitsPerTexture ?? 10);
    const textureScale = Number(texturing.Scale ?? 1);
    const uvOffset = Number(texturing.Offset ?? 0) + line.scrollTime;
    const cameraFacing = line.face !== LineFaceMode.Normal;
    const interpolation = Math.min(Math.max(line.splineInterpolation, 1), 100);
    const tension = line.splineTension;
    const continuity = line.splineContinuity;
    const bias = line.splineBias;
    const widthCurve = line.width;
    const widthScale = line._widthScale;
    const colorGrad = line.color;
    const feather = line.depthFeather;
    const fog = Math.min(Math.max(line.fogStrength, 0), 1);
    const lit = line.lighting ? 1 : 0;
    const additive = line.additive && !line.opaque ? 1 : 0;
    const startCap = line.startCap;
    const endCap = line.endCap;

    // Bit-exact cached replay when camera position, control points, and line parameters are unchanged.
    const cached = this.lineCache.get(line);
    if (
      cached &&
      cached.camX === cx &&
      cached.camY === cy &&
      cached.camZ === cz &&
      cached.count === ctrlCount &&
      cached.hasDeltas === pts.hasDeltas &&
      cached.cameraFacing === cameraFacing &&
      cached.interpolation === interpolation &&
      cached.tension === tension &&
      cached.continuity === continuity &&
      cached.bias === bias &&
      cached.width === widthCurve &&
      cached.widthFrames === widthCurve.frames.length &&
      cached.widthScale === widthScale &&
      cached.color === colorGrad &&
      cached.colorStops === colorGrad.colors.length &&
      cached.alphaStops === colorGrad.alphas.length &&
      cached.worldSpace === worldSpace &&
      cached.unitsPerTexture === unitsPerTexture &&
      cached.textureScale === textureScale &&
      cached.uvOffset === uvOffset &&
      cached.feather === feather &&
      cached.fog === fog &&
      cached.lit === lit &&
      cached.additive === additive &&
      cached.startCap === startCap &&
      cached.endCap === endCap &&
      arraysEqual(pts.positions, cached.ctrlPositions, ctrlCount * 3) &&
      (cameraFacing || arraysEqual(pts.normals, cached.ctrlNormals, ctrlCount * 3)) &&
      (!pts.hasDeltas || arraysEqual(pts.deltas, cached.ctrlDeltas, ctrlCount))
    ) {
      if (this.frustum && outsideFrustum(this.frustum, cached.minX, cached.minY, cached.minZ, cached.maxX, cached.maxY, cached.maxZ, 2 * cached.maxWidth)) {
        this.culled++;
        this.lastCulled = true;
        return false;
      }
      this.reserve(cached.vertexCount, cached.indexCount);
      const base = this.vertexCount;
      this.data.set(cached.vertices.subarray(0, cached.vertexCount * LINE_VERTEX_FLOATS), base * LINE_VERTEX_FLOATS);
      this.vertexCount = base + cached.vertexCount;
      const dstIdx = this.indices;
      const srcIdx = cached.indices;
      const ic = cached.indexCount;
      const k = this.indexCount;
      for (let i = 0; i < ic; i++)
        dstIdx[k + i] = srcIdx[i] + base;
      this.indexCount = k + ic;
      return true;
    }

    const hasSpline = ctrlCount > 2 && interpolation > 1;
    if (this.frustum && this.outsideControlBounds(line, hasSpline)) {
      this.culled++;
      this.lastCulled = true;
      return false;
    }

    // Snapshot raw control points before `splinePoints` overwrites `this.points` so we can cache the result on success.
    if (this.ctrlSnapPositions.length < ctrlCount * 3) {
      const cap = Math.max(ctrlCount * 3, this.ctrlSnapPositions.length * 2);
      this.ctrlSnapPositions = new Float64Array(cap);
      this.ctrlSnapNormals = new Float64Array(cap);
      this.ctrlSnapDeltas = new Float64Array(cap / 3);
    }
    this.ctrlSnapPositions.set(pts.positions.subarray(0, ctrlCount * 3));
    if (!cameraFacing)
      this.ctrlSnapNormals.set(pts.normals.subarray(0, ctrlCount * 3));
    if (pts.hasDeltas)
      this.ctrlSnapDeltas.set(pts.deltas.subarray(0, ctrlCount));

    if (hasSpline)
      this.splinePoints(interpolation, tension, continuity, bias);

    const startVertex = this.vertexCount;
    const startIndex = this.indexCount;
    const wrote = this.buildRibbon(line);
    if (!wrote)
      return false;

    // Store emitted vertices/indices into the per-line cache (reusing typed arrays when possible).
    const vCount = this.vertexCount - startVertex;
    const iCount = this.indexCount - startIndex;
    const vFloats = vCount * LINE_VERTEX_FLOATS;
    const entry = cached ?? {
      camX: 0, camY: 0, camZ: 0, count: 0, hasDeltas: false, cameraFacing: true,
      interpolation: 1, tension: 0, continuity: 0, bias: 0,
      width: widthCurve, widthFrames: 0, widthScale: 1,
      color: colorGrad, colorStops: 0, alphaStops: 0,
      worldSpace: true, unitsPerTexture: 10, textureScale: 1, uvOffset: 0,
      feather: 0, fog: 0, lit: 0, additive: 0, startCap, endCap,
      ctrlPositions: new Float64Array(ctrlCount * 3),
      ctrlNormals: new Float64Array(cameraFacing ? 0 : ctrlCount * 3),
      ctrlDeltas: new Float64Array(pts.hasDeltas ? ctrlCount : 0),
      minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0, maxWidth: 0,
      vertices: new Float32Array(vFloats),
      vertexCount: 0,
      indices: new Uint32Array(iCount),
      indexCount: 0,
    };
    entry.camX = cx;
    entry.camY = cy;
    entry.camZ = cz;
    entry.count = ctrlCount;
    entry.hasDeltas = pts.hasDeltas;
    entry.cameraFacing = cameraFacing;
    entry.interpolation = interpolation;
    entry.tension = tension;
    entry.continuity = continuity;
    entry.bias = bias;
    entry.width = widthCurve;
    entry.widthFrames = widthCurve.frames.length;
    entry.widthScale = widthScale;
    entry.color = colorGrad;
    entry.colorStops = colorGrad.colors.length;
    entry.alphaStops = colorGrad.alphas.length;
    entry.worldSpace = worldSpace;
    entry.unitsPerTexture = unitsPerTexture;
    entry.textureScale = textureScale;
    entry.uvOffset = uvOffset;
    entry.feather = feather;
    entry.fog = fog;
    entry.lit = lit;
    entry.additive = additive;
    entry.startCap = startCap;
    entry.endCap = endCap;
    if (entry.ctrlPositions.length < ctrlCount * 3)
      entry.ctrlPositions = new Float64Array(ctrlCount * 3);
    entry.ctrlPositions.set(this.ctrlSnapPositions.subarray(0, ctrlCount * 3));
    if (!cameraFacing) {
      if (entry.ctrlNormals.length < ctrlCount * 3)
        entry.ctrlNormals = new Float64Array(ctrlCount * 3);
      entry.ctrlNormals.set(this.ctrlSnapNormals.subarray(0, ctrlCount * 3));
    }
    if (pts.hasDeltas) {
      if (entry.ctrlDeltas.length < ctrlCount)
        entry.ctrlDeltas = new Float64Array(ctrlCount);
      entry.ctrlDeltas.set(this.ctrlSnapDeltas.subarray(0, ctrlCount));
    }
    const b = this.bounds;
    entry.minX = b[0]; entry.minY = b[1]; entry.minZ = b[2];
    entry.maxX = b[3]; entry.maxY = b[4]; entry.maxZ = b[5];
    entry.maxWidth = this.lastMaxWidth;
    if (entry.vertices.length < vFloats)
      entry.vertices = new Float32Array(vFloats);
    entry.vertices.set(this.data.subarray(startVertex * LINE_VERTEX_FLOATS, this.vertexCount * LINE_VERTEX_FLOATS));
    entry.vertexCount = vCount;
    if (entry.indices.length < iCount)
      entry.indices = new Uint32Array(iCount);
    const dstC = entry.indices;
    const srcI = this.indices;
    for (let i = 0; i < iCount; i++)
      dstC[i] = srcI[startIndex + i] - startVertex;
    entry.indexCount = iCount;
    if (!cached)
      this.lineCache.set(line, entry);

    return true;
  }

  /**
   * Conservative frustum cull over the unsubdivided control points BEFORE running TCB spline evaluation,
   * segment lengths, and width curves. Padded by twice the curve's maximum width magnitude plus an exact
   * analytical TCB Hermite overshoot bound so visible ribbons are never falsely culled.
   */
  private outsideControlBounds(line: LineRenderer, hasSpline: boolean): boolean {
    const frustum = this.frustum;
    if (!frustum)
      return false;

    const maxWidth = curveMaxWidthBound(line.width, line._widthScale);
    if (!Number.isFinite(maxWidth))
      return false;

    const pts = this.points;
    const n = pts.count;
    const P = pts.positions;
    let minX = P[0], maxX = P[0];
    let minY = P[1], maxY = P[1];
    let minZ = P[2], maxZ = P[2];
    let maxSeg = 0;
    for (let i = 1; i < n; i++) {
      const o = i * 3;
      const x = P[o], y = P[o + 1], z = P[o + 2];
      if (x < minX) minX = x;
      else if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      else if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      else if (z > maxZ) maxZ = z;
      if (hasSpline) {
        const dx = Math.abs(x - P[o - 3]);
        const dy = Math.abs(y - P[o - 2]);
        const dz = Math.abs(z - P[o - 1]);
        if (dx > maxSeg) maxSeg = dx;
        if (dy > maxSeg) maxSeg = dy;
        if (dz > maxSeg) maxSeg = dz;
      }
    }

    let splinePad = 0;
    if (hasSpline && maxSeg > 0) {
      const t = line.splineTension;
      const c = line.splineContinuity;
      const b = line.splineBias;
      const k1 = (1 - t) * (1 + c) * (1 + b);
      const k2 = (1 - t) * (1 - c) * (1 - b);
      const k3 = (1 - t) * (1 - c) * (1 + b);
      const k4 = (1 - t) * (1 + c) * (1 - b);
      // Cubic Hermite basis |h10(u)|, |h11(u)| <= 4/27 < 0.15 on [0, 1], with |m1| + |m2| <= 0.5 * sum(|ki|) * maxSeg.
      splinePad = 0.075 * (Math.abs(k1) + Math.abs(k2) + Math.abs(k3) + Math.abs(k4)) * maxSeg;
    }

    return outsideFrustum(frustum, minX, minY, minZ, maxX, maxY, maxZ, 2 * maxWidth + splinePad);
  }

  /** Replace the gathered points with a Kochanek-Bartels spline through them (engine `TcbSpline`). */
  private splinePoints(interpolation: number, tension: number, continuity: number, bias: number): void {
    const pts = this.points;
    const n = pts.count;
    if (this.splineSource.length < n * 3) {
      this.splineSource = new Float64Array(Math.max(n * 3, this.splineSource.length * 2));
      this.splineNormals = new Float64Array(this.splineSource.length);
      this.splineDeltas = new Float64Array(this.splineSource.length / 3);
    }

    const src = this.splineSource;
    const normals = this.splineNormals;
    src.set(pts.positions.subarray(0, n * 3));
    normals.set(pts.normals.subarray(0, n * 3));

    const hasDeltas = pts.hasDeltas;
    const srcDeltas = this.splineDeltas;
    if (hasDeltas)
      srcDeltas.set(pts.deltas.subarray(0, n));

    const totalOut = (n - 1) * interpolation + 1;
    pts.count = 0;
    pts.ensure(totalOut);
    const outP = pts.positions;
    const outN = pts.normals;
    const outD = pts.deltas;

    // The tangent weights, multiplied in the same order as the per-component expressions they replace.
    const k1 = (1 - tension) * (1 + continuity) * (1 + bias);
    const k2 = (1 - tension) * (1 - continuity) * (1 - bias);
    const k3 = (1 - tension) * (1 - continuity) * (1 + bias);
    const k4 = (1 - tension) * (1 + continuity) * (1 - bias);
    const last = n - 1;
    let outIdx = 0;
    for (let seg = 0; seg < n - 1; seg++) {
      const isLast = seg === n - 2;
      const steps = isLast ? interpolation + 1 : interpolation;
      const d0 = hasDeltas ? srcDeltas[seg] : 0;
      const d1 = hasDeltas ? srcDeltas[seg + 1] : 0;
      const i0 = (seg === 0 ? 0 : seg - 1) * 3;
      const i1 = seg * 3;
      const i2 = (seg + 1) * 3;
      const i3 = Math.min(seg + 2, last) * 3;

      // Hoist per-segment cubic Hermite coefficients outside the inner subdivision loop (bit-exact with `tcb`).
      const p0x = src[i0], p1x = src[i1], p2x = src[i2], p3x = isLast ? p2x + (p2x - p1x) : src[i3];
      const m1x = (k1 * (p1x - p0x)) / 2 + (k2 * (p2x - p1x)) / 2;
      const m2x = (k3 * (p2x - p1x)) / 2 + (k4 * (p3x - p2x)) / 2;
      const ax = 2 * (p1x - p2x) + m1x + m2x;
      const bx = -3 * (p1x - p2x) - 2 * m1x - m2x;

      const p0y = src[i0 + 1], p1y = src[i1 + 1], p2y = src[i2 + 1], p3y = isLast ? p2y + (p2y - p1y) : src[i3 + 1];
      const m1y = (k1 * (p1y - p0y)) / 2 + (k2 * (p2y - p1y)) / 2;
      const m2y = (k3 * (p2y - p1y)) / 2 + (k4 * (p3y - p2y)) / 2;
      const ay = 2 * (p1y - p2y) + m1y + m2y;
      const by = -3 * (p1y - p2y) - 2 * m1y - m2y;

      const p0z = src[i0 + 2], p1z = src[i1 + 2], p2z = src[i2 + 2], p3z = isLast ? p2z + (p2z - p1z) : src[i3 + 2];
      const m1z = (k1 * (p1z - p0z)) / 2 + (k2 * (p2z - p1z)) / 2;
      const m2z = (k3 * (p2z - p1z)) / 2 + (k4 * (p3z - p2z)) / 2;
      const az = 2 * (p1z - p2z) + m1z + m2z;
      const bz = -3 * (p1z - p2z) - 2 * m1z - m2z;

      const n0x = normals[i1], n0y = normals[i1 + 1], n0z = normals[i1 + 2];
      const n1x = normals[i2], n1y = normals[i2 + 1], n1z = normals[i2 + 2];

      for (let s = 0; s < steps; s++) {
        const u = s / interpolation;
        const o = outIdx * 3;
        outP[o] = ax * u * u * u + bx * u * u + m1x * u + p1x;
        outP[o + 1] = ay * u * u * u + by * u * u + m1y * u + p1y;
        outP[o + 2] = az * u * u * u + bz * u * u + m1z * u + p1z;
        if (u < 0.5) {
          outN[o] = n0x;
          outN[o + 1] = n0y;
          outN[o + 2] = n0z;
        } else {
          outN[o] = n1x;
          outN[o + 1] = n1y;
          outN[o + 2] = n1z;
        }
        outD[outIdx] = hasDeltas ? d0 + (d1 - d0) * u : 0;
        outIdx++;
      }
    }
    pts.count = outIdx;
  }

  /** Triangles for a ribbon through the gathered points, with end caps. False when culled. */
  private buildRibbon(line: LineRenderer): boolean {
    const pts = this.points;
    const n = pts.count;
    const P = pts.positions, N = pts.normals;
    const texturing = line.texturing ?? {};
    const worldSpace = texturing.WorldSpace !== false;
    const unitsPerTexture = Number(texturing.UnitsPerTexture ?? 10);
    const textureScale = Number(texturing.Scale ?? 1);
    const uvOffset = Number(texturing.Offset ?? 0) + line.scrollTime;
    const cameraFacing = line.face !== LineFaceMode.Normal;
    const widthCurve = line.width;
    const widthScale = line._widthScale;

    if (this.edges.length < n * EDGE)
      this.edges = new Float64Array(Math.max(n * EDGE, this.edges.length * 2));
    const edges = this.edges;

    // Segment lengths (kept in the colour slot until the colours are written) and their total; texture v and width per
    // point and the points' bounds. Each phase is a small function of typed arrays, so the optimizer inlines its
    // calls (lengths, the width curve, the colour gradient) and no number is boxed.
    const total = segmentLengths(P, n, edges);
    const bounds = this.bounds;
    const maxWidth = pointWidths(P, n, pts.hasDeltas ? pts.deltas : null, total, worldSpace, unitsPerTexture, textureScale, uvOffset, widthCurve, widthScale, edges, bounds);
    this.lastMaxWidth = maxWidth;

    // Every ribbon vertex lies within its point's width, and every cap within twice its end's (an arrow head).
    if (this.frustum && outsideFrustum(this.frustum, bounds[0], bounds[1], bounds[2], bounds[3], bounds[4], bounds[5], 2 * maxWidth)) {
      this.culled++;
      this.lastCulled = true;
      return false;
    }

    // Left/right edge positions and colours per point, then quads between consecutive points. A trail gives each
    // point its own colour and width position (its points' ages), preserved through spline subdivision.
    if (this.dirs.length < n * 6)
      this.dirs = new Float64Array(Math.max(n * 6, this.dirs.length * 2));
    facingDirections(P, N, n, cameraFacing, this.dirs);
    ribbonEdges(P, n, this.dirs, edges);
    pointColors(line.color, n, edges, this.color);

    // Each point's left (u 0) and right (u 1) edge vertex, then two triangles per segment over them, in the order the
    // plain triangle list drew: (left a, right a, left b) and (right a, right b, left b).
    this.feather = line.depthFeather;
    this.fog = Math.min(Math.max(line.fogStrength, 0), 1);
    this.lit = line.lighting ? 1 : 0;
    this.additive = line.additive && !line.opaque ? 1 : 0;
    this.reserve(n * 2 + 2 * 18, (n - 1) * 6 + 2 * 18);
    const base = this.vertexCount;
    edgeVertices(this.data, base * LINE_VERTEX_FLOATS, edges, n, this.feather, this.fog, this.lit, this.additive);
    this.vertexCount = base + n * 2;
    this.indexCount = ribbonIndices(this.indices, this.indexCount, base, n);

    this.writeCap(line.startCap, 0, 1, true);
    this.writeCap(line.endCap, n - 1, n - 2, false);
    return true;
  }

  /** Make room for `vertices` more vertices and `indices` more indices. */
  private reserve(vertices: number, indices: number): void {
    const needed = (this.vertexCount + vertices) * LINE_VERTEX_FLOATS;
    if (needed > this.data.length) {
      const data = new Float32Array(Math.max(needed, this.data.length * 2));
      data.set(this.data.subarray(0, this.vertexCount * LINE_VERTEX_FLOATS));
      this.data = data;
    }

    if (this.indexCount + indices > this.indices.length) {
      const grown = new Uint32Array(Math.max(this.indexCount + indices, this.indices.length * 2));
      grown.set(this.indices.subarray(0, this.indexCount));
      this.indices = grown;
    }
  }

  /** A cap triangle: three new vertices (written by {@link vertex} just before) indexed in order. */
  private capTriangle(): void {
    const first = this.vertexCount - 3;
    const indices = this.indices;
    const k = this.indexCount;
    indices[k] = first;
    indices[k + 1] = first + 1;
    indices[k + 2] = first + 2;
    this.indexCount = k + 3;
  }

  /** One vertex at `x, y, z` with texture `u, v`, coloured by the point whose edges start at `e`. */
  private vertex(x: number, y: number, z: number, u: number, v: number, e: number): void {
    const edges = this.edges;
    const d = this.data;
    const o = this.vertexCount * LINE_VERTEX_FLOATS;
    d[o] = x;
    d[o + 1] = y;
    d[o + 2] = z;
    d[o + 3] = u;
    d[o + 4] = edges[e + 6];
    d[o + 5] = edges[e + 7];
    d[o + 6] = edges[e + 8];
    d[o + 7] = edges[e + 9];
    d[o + 8] = v;
    d[o + 9] = this.feather;
    d[o + 10] = this.fog;
    d[o + 11] = this.lit;
    d[o + 12] = this.additive;
    d[o + 13] = 0;
    d[o + 14] = 0;
    d[o + 15] = 0;
    this.vertexCount++;
  }

  /** An end cap at point `index`, pointing away from `inner` (engine `line_cs` AddCap). */
  private writeCap(style: LineCapStyle, index: number, inner: number, start: boolean): void {
    if (style === LineCapStyle.None)
      return;

    const edges = this.edges;
    const e = index * EDGE, ie = inner * EDGE;
    const lx = edges[e], ly = edges[e + 1], lz = edges[e + 2];
    const rx = edges[e + 3], ry = edges[e + 4], rz = edges[e + 5];
    const cx = (lx + rx) / 2, cy = (ly + ry) / 2, cz = (lz + rz) / 2;
    const icx = (edges[ie] + edges[ie + 3]) / 2, icy = (edges[ie + 1] + edges[ie + 4]) / 2, icz = (edges[ie + 2] + edges[ie + 5]) / 2;
    let dx = cx - icx, dy = cy - icy, dz = cz - icz;
    const dl = hypot3(dx, dy, dz) || 1;
    dx /= dl; dy /= dl; dz /= dl;

    let tx = (lx - rx) / 2, ty = (ly - ry) / 2, tz = (lz - rz) / 2;
    const half = hypot3(tx, ty, tz);
    if (half <= 0)
      return;

    tx /= half; ty /= half; tz /= half;
    const v = edges[e + 10];
    const vOut = v + (start ? -0.1 : 0.1);

    if (style === LineCapStyle.Triangle) {
      this.vertex(lx, ly, lz, 0, v, e);
      this.vertex(rx, ry, rz, 1, v, e);
      this.vertex(cx + dx * half, cy + dy * half, cz + dz * half, 0.5, vOut, e);
      this.capTriangle();
      return;
    }

    if (style === LineCapStyle.Arrow) {
      this.vertex(cx + tx * half * 2, cy + ty * half * 2, cz + tz * half * 2, 0, vOut, e);
      this.vertex(cx - tx * half * 2, cy - ty * half * 2, cz - tz * half * 2, 1, vOut, e);
      this.vertex(cx + dx * half * 2, cy + dy * half * 2, cz + dz * half * 2, 0.5, vOut, e);
      this.capTriangle();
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
        this.vertex(cx, cy, cz, 0.5, v, e);
        this.vertex(prevX, prevY, prevZ, prevU, prevV, e);
        this.vertex(x, y, z, u, vv, e);
        this.capTriangle();
      }

      prevX = x; prevY = y; prevZ = z; prevU = u; prevV = vv;
    }
  }
}

/** Each point's segment length (from the previous point) into its edge record's slot 6, and the total length. */
function segmentLengths(P: Float64Array, n: number, edges: Float64Array): number {
  let total = 0;
  for (let i = 1; i < n; i++) {
    const o = i * 3;
    const length = hypot3(P[o] - P[o - 3], P[o + 1] - P[o - 2], P[o + 2] - P[o - 1]);
    edges[i * EDGE + 6] = length;
    total += length;
  }

  return total;
}

/**
 * Each point's colour and width position (slot 6, replacing its segment length), texture v (slot 10) and width (slot
 * 11), and the points' bounds into `bounds`. Returns the largest width magnitude (NaN when a width is not a number).
 */
function pointWidths(P: Float64Array, n: number, deltas: Float64Array | null, total: number, worldSpace: boolean, unitsPerTexture: number, textureScale: number, uvOffset: number, widthCurve: Curve, widthScale: number, edges: Float64Array, bounds: Float64Array): number {
  let distance = 0;
  const constantWidth = widthCurve.frames.length <= 1;
  const fixedWidth = constantWidth ? widthCurve.evaluate(0) * widthScale : 0;
  let maxWidth = constantWidth ? (fixedWidth < 0 ? -fixedWidth : fixedWidth) : 0;
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const useTotal = n > 2 && total > 0;
  const invNMinus1 = n - 1;
  for (let i = 0; i < n; i++) {
    const o = i * 3, e = i * EDGE;
    if (i > 0)
      distance += edges[e + 6];

    const delta = deltas ? deltas[i] : useTotal ? distance / total : i / invNMinus1;
    let v = worldSpace ? (unitsPerTexture !== 0 ? distance / unitsPerTexture : 0) : delta * textureScale;
    v += uvOffset;
    const width = constantWidth ? fixedWidth : widthCurve.evaluate(delta) * widthScale;
    edges[e + 6] = delta;
    edges[e + 10] = v;
    edges[e + 11] = width;
    if (!constantWidth) {
      const w = width < 0 ? -width : width;
      if (w > maxWidth || w !== w)
        maxWidth = w;
    }

    const x = P[o], y = P[o + 1], z = P[o + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  bounds[0] = minX;
  bounds[1] = minY;
  bounds[2] = minZ;
  bounds[3] = maxX;
  bounds[4] = maxY;
  bounds[5] = maxZ;
  return maxWidth;
}

/**
 * Each point's facing normal (the camera direction, or the point's own normal) and the sum of the unit directions
 * from its neighbours, projected off that normal when camera facing, into `dirs` (six values per point). Split from
 * {@link ribbonEdges} so each holds few enough length calls for the optimizer to inline them all.
 */
function facingDirections(P: Float64Array, N: Float64Array, n: number, cameraFacing: boolean, dirs: Float64Array): void {
  if (cameraFacing)
    facingDirectionsCamera(P, n, dirs);
  else
    facingDirectionsNormal(P, N, n, dirs);
}

/** Camera-facing specialized loop (no per-point `cameraFacing` branches or interior endpoint checks). */
function facingDirectionsCamera(P: Float64Array, n: number, dirs: Float64Array): void {
  const last = n - 1;
  for (let i = 0; i < n; i++) {
    const o = i * 3;
    const x = P[o], y = P[o + 1], z = P[o + 2];
    let px: number, py: number, pz: number, nx: number, ny: number, nz: number;
    if (i > 0 && i < last) {
      px = P[o - 3]; py = P[o - 2]; pz = P[o - 1];
      nx = P[o + 3]; ny = P[o + 4]; nz = P[o + 5];
    } else {
      px = i > 0 ? P[o - 3] : 2 * x - P[o + 3];
      py = i > 0 ? P[o - 2] : 2 * y - P[o + 4];
      pz = i > 0 ? P[o - 1] : 2 * z - P[o + 5];
      nx = i < last ? P[o + 3] : 2 * x - P[o - 3];
      ny = i < last ? P[o + 4] : 2 * y - P[o - 2];
      nz = i < last ? P[o + 5] : 2 * z - P[o - 1];
    }

    const nl = hypot3(x, y, z) || 1;
    const normX = x / nl, normY = y / nl, normZ = z / nl;

    let cx = px - x, cy = py - y, cz = pz - z;
    let gx = x - nx, gy = y - ny, gz = z - nz;
    const cd = cx * normX + cy * normY + cz * normZ;
    cx -= normX * cd; cy -= normY * cd; cz -= normZ * cd;
    const gd = gx * normX + gy * normY + gz * normZ;
    gx -= normX * gd; gy -= normY * gd; gz -= normZ * gd;

    const cl = hypot3(cx, cy, cz) || 1, gl = hypot3(gx, gy, gz) || 1;
    const d = i * 6;
    dirs[d] = normX;
    dirs[d + 1] = normY;
    dirs[d + 2] = normZ;
    dirs[d + 3] = cx / cl + gx / gl;
    dirs[d + 4] = cy / cl + gy / gl;
    dirs[d + 5] = cz / cl + gz / gl;
  }
}

/** Normal-facing specialized loop (reuses consecutive segment directions/lengths to halve `hypot3` calls). */
function facingDirectionsNormal(P: Float64Array, N: Float64Array, n: number, dirs: Float64Array): void {
  const last = n - 1;
  for (let i = 0; i < n; i++) {
    const o = i * 3;
    const x = P[o], y = P[o + 1], z = P[o + 2];
    let px: number, py: number, pz: number, nx: number, ny: number, nz: number;
    if (i > 0 && i < last) {
      px = P[o - 3]; py = P[o - 2]; pz = P[o - 1];
      nx = P[o + 3]; ny = P[o + 4]; nz = P[o + 5];
    } else {
      px = i > 0 ? P[o - 3] : 2 * x - P[o + 3];
      py = i > 0 ? P[o - 2] : 2 * y - P[o + 4];
      pz = i > 0 ? P[o - 1] : 2 * z - P[o + 5];
      nx = i < last ? P[o + 3] : 2 * x - P[o - 3];
      ny = i < last ? P[o + 4] : 2 * y - P[o - 2];
      nz = i < last ? P[o + 5] : 2 * z - P[o - 1];
    }

    const rawNx = N[o], rawNy = N[o + 1], rawNz = N[o + 2];
    const nl = hypot3(rawNx, rawNy, rawNz) || 1;
    const cx = px - x, cy = py - y, cz = pz - z;
    const gx = x - nx, gy = y - ny, gz = z - nz;
    const cl = hypot3(cx, cy, cz) || 1, gl = hypot3(gx, gy, gz) || 1;
    const d = i * 6;
    dirs[d] = rawNx / nl;
    dirs[d + 1] = rawNy / nl;
    dirs[d + 2] = rawNz / nl;
    dirs[d + 3] = cx / cl + gx / gl;
    dirs[d + 4] = cy / cl + gy / gl;
    dirs[d + 5] = cz / cl + gz / gl;
  }
}

/**
 * Each point's left and right edge positions (slots 0-5): offset by its width (slot 11) along the tangent, the cross
 * of its averaged neighbour direction and facing normal from {@link facingDirections}.
 */
function ribbonEdges(P: Float64Array, n: number, dirs: Float64Array, edges: Float64Array): void {
  for (let i = 0; i < n; i++) {
    const o = i * 3, e = i * EDGE, d = i * 6;
    const width = edges[e + 11];
    const x = P[o], y = P[o + 1], z = P[o + 2];
    const normX = dirs[d], normY = dirs[d + 1], normZ = dirs[d + 2];
    let ax = dirs[d + 3], ay = dirs[d + 4], az = dirs[d + 5];
    const al = hypot3(ax, ay, az) || 1;
    ax /= al; ay /= al; az /= al;

    // tangent = normalize( cross( average, normal ) )
    let tx = ay * normZ - az * normY, ty = az * normX - ax * normZ, tz = ax * normY - ay * normX;
    const tl = hypot3(tx, ty, tz) || 1;
    tx /= tl; ty /= tl; tz /= tl;

    edges[e] = x + tx * width;
    edges[e + 1] = y + ty * width;
    edges[e + 2] = z + tz * width;
    edges[e + 3] = x - tx * width;
    edges[e + 4] = y - ty * width;
    edges[e + 5] = z - tz * width;
  }
}

/** Each point's colour (slots 6-9) from `gradient` at its colour position (slot 6). */
function pointColors(gradient: Gradient, n: number, edges: Float64Array, color: ColorOut): void {
  if (gradient.colors.length <= 1 && gradient.alphas.length <= 1) {
    gradient.evaluateInto(0, color);
    const r = color.r, g = color.g, b = color.b, a = color.a;
    for (let i = 0; i < n; i++) {
      const e = i * EDGE;
      edges[e + 6] = r;
      edges[e + 7] = g;
      edges[e + 8] = b;
      edges[e + 9] = a;
    }
    return;
  }

  for (let i = 0; i < n; i++) {
    const e = i * EDGE;
    gradient.evaluateInto(edges[e + 6], color);
    edges[e + 6] = color.r;
    edges[e + 7] = color.g;
    edges[e + 8] = color.b;
    edges[e + 9] = color.a;
  }
}

/** Each point's left (u 0) and right (u 1) edge vertex into `d` from float `o` on. */
function edgeVertices(d: Float32Array, o: number, edges: Float64Array, n: number, feather: number, fog: number, lit: number, additive: number): void {
  for (let i = 0; i < n; i++) {
    const e = i * EDGE;
    const r = edges[e + 6];
    const g = edges[e + 7];
    const b = edges[e + 8];
    const a = edges[e + 9];
    const v = edges[e + 10];

    // Left edge (u = 0)
    d[o] = edges[e];
    d[o + 1] = edges[e + 1];
    d[o + 2] = edges[e + 2];
    d[o + 3] = 0;
    d[o + 4] = r;
    d[o + 5] = g;
    d[o + 6] = b;
    d[o + 7] = a;
    d[o + 8] = v;
    d[o + 9] = feather;
    d[o + 10] = fog;
    d[o + 11] = lit;
    d[o + 12] = additive;
    d[o + 13] = 0;
    d[o + 14] = 0;
    d[o + 15] = 0;
    o += LINE_VERTEX_FLOATS;

    // Right edge (u = 1)
    d[o] = edges[e + 3];
    d[o + 1] = edges[e + 4];
    d[o + 2] = edges[e + 5];
    d[o + 3] = 1;
    d[o + 4] = r;
    d[o + 5] = g;
    d[o + 6] = b;
    d[o + 7] = a;
    d[o + 8] = v;
    d[o + 9] = feather;
    d[o + 10] = fog;
    d[o + 11] = lit;
    d[o + 12] = additive;
    d[o + 13] = 0;
    d[o + 14] = 0;
    d[o + 15] = 0;
    o += LINE_VERTEX_FLOATS;
  }
}

/** Two triangles per segment over the edge vertices from `base` on, appended at `k`; returns the new index count. */
function ribbonIndices(indices: Uint32Array, k: number, base: number, n: number): number {
  for (let i = 0; i < n - 1; i++) {
    const a = base + i * 2, b = a + 2;
    indices[k] = a;
    indices[k + 1] = a + 1;
    indices[k + 2] = b;
    indices[k + 3] = a + 1;
    indices[k + 4] = b + 1;
    indices[k + 5] = b;
    k += 6;
  }

  return k;
}

/**
 * `Math.hypot(x, y, z)` computed the way V8 computes it (scaled by the largest magnitude, Kahan-summed squares), so
 * ribbons come out bit for bit as they did with `Math.hypot`, without the builtin's boxed result: with trails in view,
 * those results were most of the client's garbage. A plain `sqrt(x*x + y*y + z*z)` differs in the last bit for about
 * 40% of inputs, which a ribbon's cusps (where neighbouring directions cancel) amplify into visible changes.
 */
export function hypot3(x: number, y: number, z: number): number {
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
  // NaN or infinite (never for real geometry): the builtin. Kept out of line so the common path stays small enough for
  // the optimizer to inline at every call site, where a call would box its arguments and result.
  if (!(ax < Infinity && ay < Infinity && az < Infinity))
    return Math.hypot(x, y, z);

  let max = ax > ay ? ax : ay;
  if (az > max)
    max = az;
  if (max === 0)
    return 0;

  const nx = ax / max, ny = ay / max, nz = az / max;
  const sum = nx * nx;
  const squareY = ny * ny;
  const preliminary = sum + squareY;
  const compensation = preliminary - sum - squareY;
  return Math.sqrt(preliminary + (nz * nz - compensation)) * max;
}

/** Exact element-wise comparison of the first `count` floats in two `Float64Array` buffers. */
function arraysEqual(a: Float64Array, b: Float64Array, count: number): boolean {
  if (b.length < count)
    return false;
  for (let i = 0; i < count; i++) {
    if (a[i] !== b[i])
      return false;
  }
  return true;
}

/**
 * Conservative upper bound on `Math.abs(curve.evaluate(t) * widthScale)` across all `t`, in O(frames.length)
 * with zero allocations. Accounts for Hermite tangent overshoot between adjacent keyframes.
 */
function curveMaxWidthBound(curve: Curve, widthScale: number): number {
  const frames = curve.frames;
  const count = frames.length;
  if (count === 0)
    return 0;

  let minV = frames[0].value;
  let maxV = minV;
  let maxOvershoot = 0;
  for (let i = 1; i < count; i++) {
    const prev = frames[i - 1];
    const curr = frames[i];
    if (curr.value < minV) minV = curr.value;
    if (curr.value > maxV) maxV = curr.value;
    const dx = Math.abs(curr.time - prev.time);
    const overshoot = 0.25 * (Math.abs(prev.out) + Math.abs(curr.in)) * dx;
    if (overshoot > maxOvershoot)
      maxOvershoot = overshoot;
  }

  const rx = curve.valueRange.x;
  const rSpan = curve.valueRange.y - rx;
  const lo = rx + rSpan * (minV - maxOvershoot);
  const hi = rx + rSpan * (maxV + maxOvershoot);
  return Math.max(Math.abs(lo), Math.abs(hi)) * Math.abs(widthScale);
}

/**
 * Whether the box `min..max` grown by `radius` on every side lies wholly behind one of `planes` (see
 * {@link LineGeometry.frustum}). Conservative: a small margin keeps geometry the GPU might still rasterize.
 */
export function outsideFrustum(planes: Float64Array, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number, radius: number): boolean {
  if (!(radius >= 0) || !(minX <= maxX) || !(minY <= maxY) || !(minZ <= maxZ))
    return false;

  // Float error at the box's distance from the camera, plus an inch.
  const extent = Math.max(-minX, maxX, -minY, maxY, -minZ, maxZ);
  const margin = radius + 1 + extent * 1e-4;
  for (let i = 0; i < 20; i += 4) {
    const nx = planes[i], ny = planes[i + 1], nz = planes[i + 2];
    const d = nx * (nx >= 0 ? maxX : minX) + ny * (ny >= 0 ? maxY : minY) + nz * (nz >= 0 ? maxZ : minZ) + planes[i + 3];
    if (d < -margin * (Math.abs(nx) + Math.abs(ny) + Math.abs(nz)))
      return true;
  }

  return false;
}
