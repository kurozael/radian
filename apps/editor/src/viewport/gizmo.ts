import { Color, MathX, Ray, Rotation, Vector2, Vector3, type GameObject, type Transform } from "@radianengine/engine";
import type { EditorCamera } from "./editor-camera.ts";
import type { TransformTool } from "../state/editor.ts";

/** Something gizmo lines can be drawn into (the renderer's debug draw). */
export interface LineSink {
  line(a: Vector3, b: Vector3, color: Color): void;
}

type Axis = 0 | 1 | 2;

/** A grabbable part of the gizmo. */
type Handle = { kind: "axis"; axis: Axis } | { kind: "plane"; axis: Axis } | { kind: "ring"; axis: Axis } | { kind: "center" };

const AXIS_COLORS = [new Color(0.9, 0.33, 0.29), new Color(0.34, 0.67, 0.35), new Color(0.33, 0.61, 0.96)];
const HOVER_COLOR = new Color(1, 0.85, 0.25);
const CENTER_COLOR = new Color(0.9, 0.9, 0.9);

/** Gizmo arm length in screen pixels. */
const SIZE_PX = 90;
const HIT_PX = 8;
const RING_SEGMENTS = 48;

const SNAP = { move: 16, rotate: 15, scale: 0.1 };

interface DragState {
  handle: Handle;
  origin: Vector3;
  axes: [Vector3, Vector3, Vector3];
  startParam: number;
  startPoint: Vector3 | null;
  startVector: Vector3 | null;
  startMouse: Vector2;
  starts: Array<{ go: GameObject; world: Transform }>;
}

function distanceToSegment(p: Vector2, a: Vector2, b: Vector2): number {
  const ab = b.sub(a);
  const t = MathX.clamp(p.sub(a).dot(ab) / Math.max(1e-6, ab.lengthSquared), 0, 1);
  return p.distance(a.add(ab.mul(t)));
}

/** Parameter along the line (origin, dir) closest to the ray. */
function closestOnLine(origin: Vector3, dir: Vector3, ray: Ray): number {
  const w0 = origin.sub(ray.position);
  const b = dir.dot(ray.forward);
  const d = dir.dot(w0);
  const e = ray.forward.dot(w0);
  const denom = 1 - b * b;
  if (Math.abs(denom) < 1e-6)
    return 0;

  return (b * e - d) / denom;
}

function rayPlane(ray: Ray, point: Vector3, normal: Vector3): Vector3 | null {
  const denom = ray.forward.dot(normal);
  if (Math.abs(denom) < 1e-6)
    return null;

  const t = point.sub(ray.position).dot(normal) / denom;
  return t < 0 ? null : ray.project(t);
}

/**
 * Move / rotate / scale gizmo for the selection. Hit testing happens in screen space against the
 * projected handles; dragging maps the mouse ray back onto the handle's axis, plane or ring.
 */
export class TransformGizmo {
  hover: Handle | null = null;
  private drag: DragState | null = null;

  get isDragging(): boolean {
    return this.drag !== null;
  }

  private axes(target: GameObject, local: boolean): [Vector3, Vector3, Vector3] {
    if (!local)
      return [Vector3.forward, Vector3.left, Vector3.up];

    const rot = target.worldRotation;
    return [rot.forward, rot.left, rot.up];
  }

  private size(camera: EditorCamera, origin: Vector3): number {
    return camera.worldPerPixel(origin) * SIZE_PX;
  }

  /** Which handle is under the mouse, if any. */
  hitTest(mouse: Vector2, camera: EditorCamera, target: GameObject, tool: TransformTool, local: boolean): Handle | null {
    const origin = target.worldPosition;
    const axes = this.axes(target, local || tool === "scale");
    const size = this.size(camera, origin);
    const o = camera.toScreen(origin);
    if (!o)
      return null;

    if (tool === "rotate") {
      let best: { handle: Handle; d: number } | null = null;
      for (const axis of [0, 1, 2] as Axis[]) {
        const points = this.ringPoints(origin, axes, axis, size);
        for (let i = 0; i < points.length - 1; i++) {
          const a = camera.toScreen(points[i]);
          const b = camera.toScreen(points[i + 1]);
          if (!a || !b)
            continue;

          const d = distanceToSegment(mouse, a, b);
          if (d < HIT_PX && (!best || d < best.d))
            best = { handle: { kind: "ring", axis }, d };
        }
      }

      return best?.handle ?? null;
    }

    if (mouse.distance(o) < HIT_PX * 1.5)
      return tool === "scale" ? { kind: "center" } : { kind: "plane", axis: this.facingAxis(camera, axes) };

    if (tool === "move") {
      for (const axis of [0, 1, 2] as Axis[]) {
        const quad = this.planeQuad(origin, axes, axis, size);
        const s = quad.map((p) => camera.toScreen(p));
        if (s.every((p) => p) && this.insideQuad(mouse, s as Vector2[]))
          return { kind: "plane", axis };
      }
    }

    let best: { handle: Handle; d: number } | null = null;
    for (const axis of [0, 1, 2] as Axis[]) {
      const end = camera.toScreen(origin.add(axes[axis].mul(size)));
      if (!end)
        continue;

      const d = distanceToSegment(mouse, o, end);
      if (d < HIT_PX && (!best || d < best.d))
        best = { handle: { kind: "axis", axis }, d };
    }

    return best?.handle ?? null;
  }

  /** Start dragging `handle` for every selected object. */
  begin(handle: Handle, mouse: Vector2, camera: EditorCamera, targets: GameObject[], local: boolean, tool: TransformTool): void {
    const primary = targets[0];
    const origin = primary.worldPosition;
    const axes = this.axes(primary, local || tool === "scale");
    const ray = camera.ray(mouse);
    const drag: DragState = {
      handle,
      origin,
      axes,
      startParam: 0,
      startPoint: null,
      startVector: null,
      startMouse: mouse,
      starts: targets.map((go) => ({ go, world: go.worldTransform })),
    };

    if (handle.kind === "axis")
      drag.startParam = closestOnLine(origin, axes[handle.axis], ray);
    else if (handle.kind === "plane")
      drag.startPoint = rayPlane(ray, origin, axes[handle.axis]);
    else if (handle.kind === "ring") {
      const hit = rayPlane(ray, origin, axes[handle.axis]);
      drag.startVector = hit ? hit.sub(origin).normal : null;
    }

    this.drag = drag;
  }

  /** Apply the drag for the current mouse position. */
  update(mouse: Vector2, camera: EditorCamera, tool: TransformTool, snap: boolean): void {
    const drag = this.drag;
    if (!drag)
      return;

    const ray = camera.ray(mouse);
    const { handle, origin, axes } = drag;
    const size = this.size(camera, origin);

    if (tool === "move") {
      let delta = Vector3.zero;
      if (handle.kind === "axis") {
        let t = closestOnLine(origin, axes[handle.axis], ray) - drag.startParam;
        if (snap)
          t = MathX.snapToGrid(t, SNAP.move);
        delta = axes[handle.axis].mul(t);
      } else if (handle.kind === "plane" && drag.startPoint) {
        const hit = rayPlane(ray, origin, axes[handle.axis]);
        if (hit)
          delta = snap ? hit.sub(drag.startPoint).snapToGrid(SNAP.move) : hit.sub(drag.startPoint);
      }

      for (const { go, world } of drag.starts)
        go.worldPosition = world.position.add(delta);
      return;
    }

    if (tool === "rotate" && handle.kind === "ring" && drag.startVector) {
      const axis = axes[handle.axis];
      const hit = rayPlane(ray, origin, axis);
      if (!hit)
        return;

      const current = hit.sub(origin).normal;
      let angle = Math.atan2(drag.startVector.cross(current).dot(axis), drag.startVector.dot(current)) * MathX.RadToDeg;
      if (snap)
        angle = MathX.snapToGrid(angle, SNAP.rotate);

      const spin = Rotation.fromAxis(axis, angle);
      for (const { go, world } of drag.starts) {
        go.worldRotation = spin.mul(world.rotation);
        go.worldPosition = origin.add(spin.rotate(world.position.sub(origin)));
      }
      return;
    }

    if (tool === "scale") {
      let factor = Vector3.one;
      if (handle.kind === "axis") {
        let f = 1 + (closestOnLine(origin, axes[handle.axis], ray) - drag.startParam) / size;
        if (snap)
          f = MathX.snapToGrid(f, SNAP.scale);
        factor = new Vector3(handle.axis === 0 ? f : 1, handle.axis === 1 ? f : 1, handle.axis === 2 ? f : 1);
      } else if (handle.kind === "center") {
        let f = Math.max(0.01, 1 + (mouse.x - drag.startMouse.x) / 150);
        if (snap)
          f = MathX.snapToGrid(f, SNAP.scale);
        factor = Vector3.all(f);
      }

      for (const { go, world } of drag.starts)
        go.worldScale = world.scale.mul(factor);
    }
  }

  end(): void {
    this.drag = null;
  }

  /** Draw the gizmo for `target`. */
  draw(sink: LineSink, camera: EditorCamera, target: GameObject, tool: TransformTool, local: boolean): void {
    const origin = target.worldPosition;
    const axes = this.axes(target, local || tool === "scale");
    const size = this.size(camera, origin);
    const active = this.drag?.handle ?? this.hover;
    const colorFor = (h: Handle) => (active && active.kind === h.kind && ("axis" in h ? (active as { axis?: Axis }).axis === h.axis : true) ? HOVER_COLOR : "axis" in h ? AXIS_COLORS[h.axis] : CENTER_COLOR);

    if (tool === "rotate") {
      for (const axis of [0, 1, 2] as Axis[]) {
        const points = this.ringPoints(origin, axes, axis, size);
        const color = colorFor({ kind: "ring", axis });
        for (let i = 0; i < points.length - 1; i++)
          sink.line(points[i], points[i + 1], color);
      }
      return;
    }

    for (const axis of [0, 1, 2] as Axis[]) {
      const color = colorFor({ kind: "axis", axis });
      const end = origin.add(axes[axis].mul(size));
      sink.line(origin, end, color);

      // Arrow heads for move, boxes for scale.
      const side = axes[(axis + 1) % 3].mul(size * 0.06);
      const up = axes[(axis + 2) % 3].mul(size * 0.06);
      const back = end.sub(axes[axis].mul(size * 0.15));
      if (tool === "move") {
        for (const offset of [side, side.neg(), up, up.neg()])
          sink.line(end, back.add(offset), color);
      } else {
        const c = [side.add(up), side.sub(up), side.neg().sub(up), side.neg().add(up)];
        for (let i = 0; i < 4; i++)
          sink.line(end.add(c[i]), end.add(c[(i + 1) % 4]), color);
      }

      if (tool === "move") {
        const quad = this.planeQuad(origin, axes, axis, size);
        const planeColor = colorFor({ kind: "plane", axis });
        for (let i = 0; i < 4; i++)
          sink.line(quad[i], quad[(i + 1) % 4], planeColor);
      }
    }
  }

  private ringPoints(origin: Vector3, axes: [Vector3, Vector3, Vector3], axis: Axis, size: number): Vector3[] {
    const u = axes[(axis + 1) % 3];
    const v = axes[(axis + 2) % 3];
    const points: Vector3[] = [];
    for (let i = 0; i <= RING_SEGMENTS; i++) {
      const a = (i / RING_SEGMENTS) * Math.PI * 2;
      points.push(origin.add(u.mul(Math.cos(a) * size)).add(v.mul(Math.sin(a) * size)));
    }

    return points;
  }

  /** The small square for dragging in the plane perpendicular to `axis`. */
  private planeQuad(origin: Vector3, axes: [Vector3, Vector3, Vector3], axis: Axis, size: number): Vector3[] {
    const u = axes[(axis + 1) % 3].mul(size * 0.25);
    const v = axes[(axis + 2) % 3].mul(size * 0.25);
    const base = origin.add(u.mul(0.4)).add(v.mul(0.4));
    return [base, base.add(u), base.add(u).add(v), base.add(v)];
  }

  private insideQuad(p: Vector2, quad: Vector2[]): boolean {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = quad[i], b = quad[(i + 1) % 4];
      const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
      if (cross !== 0) {
        if (sign === 0)
          sign = Math.sign(cross);
        else if (Math.sign(cross) !== sign)
          return false;
      }
    }

    return true;
  }

  /** The axis most aligned with the view direction - the plane a center-drag moves in. */
  private facingAxis(camera: EditorCamera, axes: [Vector3, Vector3, Vector3]): Axis {
    const f = camera.rotation.forward;
    const dots = axes.map((a) => Math.abs(a.dot(f)));
    return dots.indexOf(Math.max(...dots)) as Axis;
  }
}
