import { Angles, BBox, MathX, Ray, Rotation, Vector2, Vector3 } from "@radianengine/engine";

/** Minimum editor camera fly speed in world units per second. */
export const MIN_FLY_SPEED = 20;

/** Maximum editor camera fly speed in world units per second. */
export const MAX_FLY_SPEED = 100_000;

/** Default editor camera fly speed in world units per second. */
export const DEFAULT_FLY_SPEED = 800;

/** Format a camera fly speed into a compact human-readable label (e.g. "800", "2.5k", "10k"). */
export function formatCameraSpeed(speed: number): string {
  const clamped = MathX.clamp(speed, MIN_FLY_SPEED, MAX_FLY_SPEED);
  if (clamped < 1000)
    return String(Math.round(clamped));

  if (clamped < 10_000) {
    const k = (clamped / 1000).toFixed(1);
    return `${k.endsWith(".0") ? k.slice(0, -2) : k}k`;
  }

  return `${Math.round(clamped / 1000)}k`;
}

/**
 * The editor's free camera (not a scene component). Hold right mouse to fly with WASD/QE, middle
 * mouse to pan, Alt + left mouse to orbit the pivot, wheel to dolly, F to frame the selection.
 */
export class EditorCamera {
  /** Starts front three-quarter: ships face +X, so the camera sits ahead of and beside the origin. */
  position = new Vector3(520, 300, 300);
  angles = new Angles(25, -150, 0);
  fieldOfView = 75;
  zNear = 2;
  zFar = 1_000_000;
  /** Orbit / frame pivot. */
  pivot = Vector3.zero;
  /** Viewport size in CSS pixels. */
  size = new Vector2(1, 1);
  /** Optional listener invoked whenever {@link speed} changes (wheel scroll, framing, or UI slider). */
  onSpeedChange: ((speed: number) => void) | null = null;

  private _speed = DEFAULT_FLY_SPEED;
  private readonly keys = new Set<string>();
  private mode: "none" | "fly" | "pan" | "orbit" = "none";
  private last = new Vector2();

  /** Fly speed in world units per second; clamped to [{@link MIN_FLY_SPEED}, {@link MAX_FLY_SPEED}]. */
  get speed(): number {
    return this._speed;
  }

  set speed(value: number) {
    if (!Number.isFinite(value))
      return;

    const clamped = MathX.clamp(value, MIN_FLY_SPEED, MAX_FLY_SPEED);
    if (clamped === this._speed)
      return;

    this._speed = clamped;
    this.onSpeedChange?.(clamped);
  }

  get rotation(): Rotation {
    return Rotation.from(this.angles);
  }

  get isNavigating(): boolean {
    return this.mode !== "none";
  }

  /** Vertical FOV in degrees (fieldOfView is horizontal, like CameraComponent). */
  get verticalFov(): number {
    const aspect = this.size.x / Math.max(1, this.size.y);
    return (2 * Math.atan(Math.tan((this.fieldOfView * Math.PI) / 360) / aspect) * 180) / Math.PI;
  }

  /** Ray through a viewport pixel. */
  ray(pixel: Vector2): Ray {
    const rot = this.rotation;
    const aspect = this.size.x / Math.max(1, this.size.y);
    const tanY = Math.tan((this.verticalFov * Math.PI) / 360);
    const x = ((pixel.x / this.size.x) * 2 - 1) * tanY * aspect;
    const y = (1 - (pixel.y / this.size.y) * 2) * tanY;
    return new Ray(this.position, rot.forward.add(rot.right.mul(x)).add(rot.up.mul(y)));
  }

  /** Project a world point to viewport pixels; null when behind the camera. */
  toScreen(world: Vector3): Vector2 | null {
    const local = this.rotation.inverse.rotate(world.sub(this.position));
    if (local.x <= 0.01)
      return null;

    const aspect = this.size.x / Math.max(1, this.size.y);
    const tanY = Math.tan((this.verticalFov * Math.PI) / 360);
    const nx = -local.y / (local.x * tanY * aspect);
    const ny = local.z / (local.x * tanY);
    return new Vector2((nx * 0.5 + 0.5) * this.size.x, (0.5 - ny * 0.5) * this.size.y);
  }

  /** World units per screen pixel at `point` - keeps gizmos a constant on-screen size. */
  worldPerPixel(point: Vector3): number {
    const depth = Math.max(1, point.sub(this.position).dot(this.rotation.forward));
    return (2 * depth * Math.tan((this.verticalFov * Math.PI) / 360)) / Math.max(1, this.size.y);
  }

  /** Move so `bounds` fills the view. */
  frame(bounds: BBox): void {
    const radius = Math.max(16, bounds.size.length * 0.5);
    this.pivot = bounds.center;
    const distance = radius / Math.tan((Math.min(this.verticalFov, this.fieldOfView) * Math.PI) / 360) * 1.2;
    this.position = this.pivot.sub(this.rotation.forward.mul(distance));
    this.speed = MathX.clamp(radius * 4, 200, 20000);
  }

  /** Returns true when the event started a navigation drag (so the viewport skips picking). */
  pointerDown(e: PointerEvent): boolean {
    this.last = new Vector2(e.clientX, e.clientY);

    if (e.button === 2)
      this.mode = "fly";
    else if (e.button === 1)
      this.mode = "pan";
    else if (e.button === 0 && e.altKey)
      this.mode = "orbit";
    else
      return false;

    return true;
  }

  pointerMove(e: PointerEvent): void {
    if (this.mode === "none")
      return;

    const dx = e.clientX - this.last.x;
    const dy = e.clientY - this.last.y;
    this.last = new Vector2(e.clientX, e.clientY);

    if (this.mode === "fly") {
      this.angles = new Angles(MathX.clamp(this.angles.pitch + dy * 0.2, -89, 89), this.angles.yaw - dx * 0.2, 0);
    } else if (this.mode === "pan") {
      const scale = this.worldPerPixel(this.pivot);
      const rot = this.rotation;
      const offset = rot.right.mul(-dx * scale).add(rot.up.mul(dy * scale));
      this.position = this.position.add(offset);
      this.pivot = this.pivot.add(offset);
    } else if (this.mode === "orbit") {
      const distance = this.position.distance(this.pivot);
      this.angles = new Angles(MathX.clamp(this.angles.pitch + dy * 0.25, -89, 89), this.angles.yaw - dx * 0.25, 0);
      this.position = this.pivot.sub(this.rotation.forward.mul(distance));
    }
  }

  pointerUp(): void {
    this.mode = "none";
    this.keys.clear();
  }

  wheel(e: WheelEvent): void {
    if (this.mode === "fly") {
      this.speed = this._speed * (e.deltaY < 0 ? 1.2 : 1 / 1.2);
      return;
    }

    const distance = Math.max(10, this.position.distance(this.pivot));
    const step = distance * 0.15 * (e.deltaY < 0 ? 1 : -1);
    this.position = this.position.add(this.rotation.forward.mul(step));
  }

  keyDown(key: string): boolean {
    if (this.mode !== "fly")
      return false;

    this.keys.add(key.toLowerCase());
    return true;
  }

  keyUp(key: string): void {
    this.keys.delete(key.toLowerCase());
  }

  update(dt: number): void {
    if (this.mode !== "fly" || this.keys.size === 0)
      return;

    const rot = this.rotation;
    let move = Vector3.zero;
    if (this.keys.has("w")) move = move.add(rot.forward);
    if (this.keys.has("s")) move = move.sub(rot.forward);
    if (this.keys.has("d")) move = move.add(rot.right);
    if (this.keys.has("a")) move = move.sub(rot.right);
    if (this.keys.has("e")) move = move.add(Vector3.up);
    if (this.keys.has("q")) move = move.sub(Vector3.up);

    const boost = this.keys.has("shift") ? 4 : 1;
    this.position = this.position.add(move.normal.mul(this.speed * boost * dt));
    this.pivot = this.position.add(rot.forward.mul(Math.max(100, this.position.distance(this.pivot))));
  }
}
