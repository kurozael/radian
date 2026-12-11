import { Color } from "../math/color.ts";
import { Vector3 } from "../math/vector3.ts";
import { Rotation } from "../math/rotation.ts";
import { Transform } from "../math/transform.ts";
import type { BBox } from "../math/bbox.ts";
import { Model } from "../resources/assets.ts";

/** One batch of buffered line vertices: world positions (doubles) and colors. */
export class LineBuffer {
  /** xyz world positions, two per segment. */
  positions = new Float64Array(6 * 1024);
  /** rgba per vertex. */
  colors = new Float32Array(8 * 1024);
  /** Vertex count (two per segment). */
  count = 0;

  push(a: Vector3, b: Vector3, color: Color): void {
    if ((this.count + 2) * 3 > this.positions.length) {
      const positions = new Float64Array(this.positions.length * 2);
      positions.set(this.positions);
      this.positions = positions;

      const colors = new Float32Array(this.colors.length * 2);
      colors.set(this.colors);
      this.colors = colors;
    }

    const p = this.count * 3;
    this.positions[p] = a.x;
    this.positions[p + 1] = a.y;
    this.positions[p + 2] = a.z;
    this.positions[p + 3] = b.x;
    this.positions[p + 4] = b.y;
    this.positions[p + 5] = b.z;

    const c = this.count * 4;
    for (let i = 0; i < 2; i++) {
      this.colors[c + i * 4] = color.r;
      this.colors[c + i * 4 + 1] = color.g;
      this.colors[c + i * 4 + 2] = color.b;
      this.colors[c + i * 4 + 3] = color.a;
    }

    this.count += 2;
  }

  clear(): void {
    this.count = 0;
  }
}

/** Line buffers the renderer drains every frame: depth-tested and always-on-top. */
export const gizmoLines = {
  depthTested: new LineBuffer(),
  overlay: new LineBuffer(),
};

/**
 * A model drawn by {@link GizmoDraw.model} for one frame: the engine's gizmo `SceneModel`. The draw returns it so the
 * caller can adjust it further (tint, transform) before the frame renders, as with the engine object.
 */
export class GizmoModel {
  /** The model drawn. */
  model: Model | null = null;

  /** World transform (engine `SceneModel.Transform`). */
  transform: Transform = Transform.identity;

  /** Tint multiplied into the model's color, alpha included (engine `SceneModel.ColorTint`). */
  colorTint: Color = Color.white;

  /** Shadow casting (the engine's gizmo models set `Flags.CastShadows = false`). */
  castShadows = false;

  /**
   * Advance the model's animation by `delta` seconds (engine `SceneModel.Update`). The engine's models are not
   * animated yet, so this does nothing; it is kept so ported gizmo code reads the same.
   */
  update(delta: number): void {
    void delta;
  }
}

/**
 * Models drawn this frame through {@link GizmoDraw.model}, which the renderer draws with the scene and then discards.
 * Entries are pooled: only the first {@link count} of {@link items} are live.
 */
export const gizmoModels = {
  /** Pooled entries; the first {@link count} are this frame's draws. */
  items: [] as GizmoModel[],
  /** Live entry count. */
  count: 0,

  /** The next pooled entry, counted as drawn. */
  next(): GizmoModel {
    let item = this.items[this.count];
    if (!item) {
      item = new GizmoModel();
      this.items.push(item);
    }

    this.count++;
    return item;
  },

  /** Drop this frame's draws, releasing their models. */
  clear(): void {
    for (let i = 0; i < this.count; i++)
      this.items[i].model = null;

    this.count = 0;
  },
};

/** The model engine draws when a gizmo model is missing. */
const ERROR_MODEL = "models/dev/error.vmdl";

/** Returned by {@link GizmoDraw.model} while gizmos are disabled: callers may still adjust it, nothing draws it. */
const inertModel = new GizmoModel();

/**
 * Immediate-mode drawing API mirroring engine `Gizmo.Draw`. Calls made during a frame are drawn by the
 * client renderer at the end of that frame and then discarded; on the server they are cheap no-ops
 * that simply accumulate until cleared.
 */
class GizmoDraw {
  /** Color for subsequent draws. */
  color: Color = Color.white;

  /** Draw on top of geometry instead of depth testing. */
  ignoreDepth = false;

  /** The buffer draws go to. */
  private buffer(): LineBuffer {
    return this.ignoreDepth ? gizmoLines.overlay : gizmoLines.depthTested;
  }

  private world(local: Vector3): Vector3 {
    return Gizmo.transform === Transform.identity ? local : Gizmo.transform.pointToWorld(local);
  }

  /** One segment. A no-op until a renderer enables gizmos (never on the dedicated server). */
  line(a: Vector3, b: Vector3): void {
    if (!Gizmo.enabled)
      return;

    this.buffer().push(this.world(a), this.world(b), this.color);
  }

  /**
   * Draw a model at `localTransform` within {@link Gizmo.transform}, tinted with {@link color} (engine
   * `Gizmo.Draw.Model`). A path loads through the resource system (engine paths normalize, so `.vmdl` works) and a
   * model that failed to load draws the engine's error model instead. It renders with the scene for this frame only,
   * depth tested and casting no shadows. A no-op until a renderer enables gizmos (never on the dedicated server).
   * Ported from the engine `Gizmo.GizmoDraw.Model` (engine/Sandbox.Engine/Editor/Gizmos/Draw/Draw.cs, MIT).
   */
  model(model: Model | string, localTransform: Transform = Transform.identity): GizmoModel {
    if (!Gizmo.enabled)
      return inertModel;

    let resolved = typeof model === "string" ? Model.load(model) : model;
    if (resolved.state === "error")
      resolved = Model.load(ERROR_MODEL);

    const so = gizmoModels.next();
    so.model = resolved;
    so.transform = Gizmo.transform === Transform.identity ? localTransform : Gizmo.transform.toWorld(localTransform);
    so.colorTint = this.color;
    so.castShadows = false;
    return so;
  }

  /** Connected segments through every point. */
  lineStrip(points: readonly Vector3[], closed = false): void {
    for (let i = 1; i < points.length; i++)
      this.line(points[i - 1], points[i]);

    if (closed && points.length > 2)
      this.line(points[points.length - 1], points[0]);
  }

  /** Wireframe box. */
  lineBBox(box: BBox): void {
    if (!Gizmo.enabled)
      return;

    const a = box.mins, b = box.maxs;
    const c = [
      new Vector3(a.x, a.y, a.z), new Vector3(b.x, a.y, a.z), new Vector3(b.x, b.y, a.z), new Vector3(a.x, b.y, a.z),
      new Vector3(a.x, a.y, b.z), new Vector3(b.x, a.y, b.z), new Vector3(b.x, b.y, b.z), new Vector3(a.x, b.y, b.z),
    ];

    for (let i = 0; i < 4; i++) {
      this.line(c[i], c[(i + 1) % 4]);
      this.line(c[i + 4], c[((i + 1) % 4) + 4]);
      this.line(c[i], c[i + 4]);
    }
  }

  /** Circle around `normal`. */
  lineCircle(center: Vector3, normal: Vector3, radius: number, segments = 32): void {
    if (!Gizmo.enabled || !Number.isFinite(radius) || radius <= 0)
      return;

    const count = Math.max(3, Math.trunc(segments));
    const rot = Rotation.lookAt(normal);
    let previous = center.add(rot.left.mul(radius));
    for (let i = 1; i <= count; i++) {
      const angle = (i / count) * Math.PI * 2;
      const next = center.add(rot.left.mul(Math.cos(angle) * radius)).add(rot.up.mul(Math.sin(angle) * radius));
      this.line(previous, next);
      previous = next;
    }
  }

  /** Three great circles. */
  lineSphere(center: Vector3, radius: number, segments = 24): void {
    if (!Gizmo.enabled || !Number.isFinite(radius) || radius <= 0)
      return;

    this.lineCircle(center, Vector3.up, radius, segments);
    this.lineCircle(center, Vector3.forward, radius, segments);
    this.lineCircle(center, Vector3.left, radius, segments);
  }

  /** Wireframe cone from `origin` along `direction` with half-angle `angleDegrees` (base circle and rim ribs). */
  lineCone(origin: Vector3, direction: Vector3, length: number, angleDegrees: number, segments = 24): void {
    if (!Gizmo.enabled || !Number.isFinite(length) || length <= 0 || !Number.isFinite(angleDegrees) || angleDegrees <= 0)
      return;

    const dir = direction.normal;
    if (dir.isNearZeroLength)
      return;

    const clampedAngle = Math.min(angleDegrees, 89.5);
    const radius = Math.tan((clampedAngle * Math.PI) / 180) * length;
    if (!Number.isFinite(radius) || radius <= 0)
      return;

    const count = Math.max(4, Math.trunc(segments));
    const baseCenter = origin.add(dir.mul(length));
    const rot = Rotation.lookAt(dir);
    this.lineCircle(baseCenter, dir, radius, count);

    const ribs = count >= 8 ? 8 : 4;
    for (let i = 0; i < ribs; i++) {
      const angle = (i / ribs) * Math.PI * 2;
      const rim = baseCenter.add(rot.left.mul(Math.cos(angle) * radius)).add(rot.up.mul(Math.sin(angle) * radius));
      this.line(origin, rim);
    }
  }

  /**
   * Wireframe viewing frustum along local `+X` forward (`+Y` left, `+Z` up): near rectangle, far rectangle,
   * four connecting edges and a small up-indicator triangle above the near top edge.
   */
  lineFrustum(
    nearDist: number,
    farDist: number,
    halfNearW: number,
    halfNearH: number,
    halfFarW: number,
    halfFarH: number,
  ): void {
    if (
      !Gizmo.enabled
      || !Number.isFinite(nearDist)
      || !Number.isFinite(farDist)
      || !Number.isFinite(halfNearW)
      || !Number.isFinite(halfNearH)
      || !Number.isFinite(halfFarW)
      || !Number.isFinite(halfFarH)
      || farDist <= nearDist
      || halfNearW < 0
      || halfNearH < 0
      || halfFarW < 0
      || halfFarH < 0
    ) {
      return;
    }

    const ntl = new Vector3(nearDist, halfNearW, halfNearH);
    const ntr = new Vector3(nearDist, -halfNearW, halfNearH);
    const nbr = new Vector3(nearDist, -halfNearW, -halfNearH);
    const nbl = new Vector3(nearDist, halfNearW, -halfNearH);

    const ftl = new Vector3(farDist, halfFarW, halfFarH);
    const ftr = new Vector3(farDist, -halfFarW, halfFarH);
    const fbr = new Vector3(farDist, -halfFarW, -halfFarH);
    const fbl = new Vector3(farDist, halfFarW, -halfFarH);

    this.lineStrip([ntl, ntr, nbr, nbl], true);
    this.lineStrip([ftl, ftr, fbr, fbl], true);
    this.line(ntl, ftl);
    this.line(ntr, ftr);
    this.line(nbr, fbr);
    this.line(nbl, fbl);

    // Up-indicator triangle sitting on the near plane's top edge.
    const triHalfW = Math.max(2, halfNearW * 0.32);
    const triHeight = Math.max(3, halfNearH * 0.45);
    this.lineStrip([
      new Vector3(nearDist, triHalfW, halfNearH),
      new Vector3(nearDist, -triHalfW, halfNearH),
      new Vector3(nearDist, 0, halfNearH + triHeight),
    ], true);
  }

  /** Wireframe capsule between hemisphere centers `a` and `b`: two end rings, four side rails and cap meridian arcs. */
  lineCapsule(a: Vector3, b: Vector3, radius: number, segments = 24): void {
    if (!Gizmo.enabled || !Number.isFinite(radius) || radius <= 0)
      return;

    const axis = b.sub(a);
    if (axis.isNearZeroLength) {
      this.lineSphere(a, radius, segments);
      return;
    }

    const dir = axis.normal;
    const rot = Rotation.lookAt(dir);
    const count = Math.max(8, Math.trunc(segments));
    const halfCount = Math.max(4, Math.ceil(count / 2));

    this.lineCircle(a, dir, radius, count);
    this.lineCircle(b, dir, radius, count);

    for (const side of [rot.left, rot.right, rot.up, rot.down]) {
      const offset = side.mul(radius);
      this.line(a.add(offset), b.add(offset));
    }

    for (const tangent of [rot.left, rot.up]) {
      let prevB = b.add(tangent.mul(radius));
      let prevA = a.add(tangent.mul(radius));
      for (let i = 1; i <= halfCount; i++) {
        const theta = (i / halfCount) * Math.PI;
        const cos = Math.cos(theta) * radius;
        const sin = Math.sin(theta) * radius;
        const nextB = b.add(tangent.mul(cos)).add(dir.mul(sin));
        const nextA = a.add(tangent.mul(cos)).sub(dir.mul(sin));
        this.line(prevB, nextB);
        this.line(prevA, nextA);
        prevB = nextB;
        prevA = nextA;
      }
    }
  }

  /** Line with an arrow head at `to`. */
  arrow(from: Vector3, to: Vector3, headLength = 8, headWidth = 4): void {
    this.line(from, to);
    const dir = to.sub(from).normal;
    if (dir.isNearZeroLength)
      return;

    const rot = Rotation.lookAt(dir);
    const back = to.sub(dir.mul(headLength));
    for (const side of [rot.left, rot.right, rot.up, rot.down])
      this.line(to, back.add(side.mul(headWidth)));
  }

  /** RGB axes for a transform (X red, Y green, Z blue). */
  axes(transform: Transform, size = 16): void {
    const saved = this.color;
    const p = transform.position;
    this.color = Color.red;
    this.line(p, p.add(transform.forward.mul(size)));
    this.color = Color.green;
    this.line(p, p.add(transform.left.mul(size)));
    this.color = Color.blue;
    this.line(p, p.add(transform.up.mul(size)));
    this.color = saved;
  }
}

/**
 * Engine `Gizmo`: `Gizmo.draw.line(a, b)`, `Gizmo.draw.color = Color.red`, `Gizmo.transform = ...`. Isomorphic: draws
 * are dropped until a renderer sets {@link Gizmo.enabled}, so shared code may draw on the dedicated server for free.
 */
export const Gizmo = {
  /** Immediate-mode drawing (engine `Gizmo.Draw`). */
  draw: new GizmoDraw(),

  /** Whether draws are kept; the client renderer turns this on. */
  enabled: false,

  /** Whether the object being drawn is selected in the editor (engine `Gizmo.IsSelected`); false in game. */
  isSelected: false,

  /** Local-to-world transform applied to draws (engine `Gizmo.Transform`). */
  transform: Transform.identity,

  /** Run `fn` with a temporary transform and color, restoring both afterwards. */
  scope(transform: Transform, fn: () => void): void {
    const savedTransform = Gizmo.transform;
    const savedColor = Gizmo.draw.color;
    const savedDepth = Gizmo.draw.ignoreDepth;
    Gizmo.transform = transform;
    try {
      fn();
    } finally {
      Gizmo.transform = savedTransform;
      Gizmo.draw.color = savedColor;
      Gizmo.draw.ignoreDepth = savedDepth;
    }
  },

  /** Discard everything drawn so far. The renderer calls this after each frame. */
  clear(): void {
    gizmoLines.depthTested.clear();
    gizmoLines.overlay.clear();
    gizmoModels.clear();
  },
};
