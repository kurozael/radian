import { BBox } from "../math/bbox.ts";
import { Rotation } from "../math/rotation.ts";
import { Transform } from "../math/transform.ts";
import { Vector2 } from "../math/vector2.ts";
import { Vector3 } from "../math/vector3.ts";
import type { Component } from "../core/component.ts";
import type { GameObject } from "../core/gameobject.ts";
import { BodyMotion, type BodyDef } from "./backend.ts";
import { PhysicsShape, PhysicsShapeType, capsuleGeometry, packPoints, type ShapeGeometry } from "./physics-shape.ts";
import type { PhysicsWorld } from "./physics-world.ts";

/** How a body moves (engine `PhysicsBodyType`). Numbered like Box3D's b3BodyType. */
export enum PhysicsBodyType {
  /** Never moves on its own; can be teleported. */
  Static,
  /** Moved by code (engine keyframed, Box3D kinematic); pushes dynamic bodies, ignores forces. */
  Keyframed,
  /** Simulated: gravity, forces and contacts move it. */
  Dynamic,
}

/** Axes a dynamic body may not move or rotate along (engine `PhysicsLock`). Serialized as `{ X, Y, Z, Pitch, Yaw, Roll }`. */
export interface PhysicsLock {
  /** Lock movement along world X. */
  X?: boolean;
  /** Lock movement along world Y. */
  Y?: boolean;
  /** Lock movement along world Z. */
  Z?: boolean;
  /** Lock rotation about Y. */
  Pitch?: boolean;
  /** Lock rotation about Z. */
  Yaw?: boolean;
  /** Lock rotation about X. */
  Roll?: boolean;
}

/** What the body does with its GameObject each step. */
export const enum BodySync {
  /** Nothing: static and code-moved bodies follow their object. */
  None,
  /** Simulated bodies write their transform back to the object after every step (engine Rigidbody). */
  WriteObject,
}

/** Scratch for backend reads. */
const scratch = new Float64Array(7);

/**
 * A rigid body in a {@link PhysicsWorld} (engine `PhysicsBody`, engine/Sandbox.Engine/Systems/Physics/PhysicsBody.cs).
 * Lengths are inches, velocities inches per second, angular velocities radians per second, mass kilograms. The backend
 * body is created on the world's next flush (before each step and before traces), so a hierarchy of colliders adds its
 * shapes in one batch; settings made earlier are kept and applied then.
 */
export class PhysicsBody {
  /** The world this body lives in. */
  readonly world: PhysicsWorld;

  /** @internal Index into the world's per-body arrays and the backend's body table; stable for the body's lifetime. */
  readonly _slot: number;

  /** The component that owns this body: a Rigidbody, or a Collider's own static/keyframed body. */
  component: Component | null = null;

  /** The object whose transform this body follows or drives. */
  gameObject: GameObject | null = null;

  /** Every shape on the body. */
  readonly shapes: PhysicsShape[] = [];

  /** @internal The backend has this body. */
  _created = false;

  /** @internal Whether stepping writes this body's transform back to {@link gameObject}. */
  _sync = BodySync.None;

  /** @internal The GameObject moved since the body last followed it. */
  _transformDirty = false;

  /** @internal Kinematic body moved last step and needs its velocity cleared when it stops. */
  _movedLastStep = false;

  /** @internal World scale of the GameObject when the shapes were last built; a change rebuilds them. */
  _builtScale: Vector3 | null = null;

  /** @internal Something in the owner's hierarchy listens for collisions, so shapes ask for contact events. */
  _events = false;

  /** Static, keyframed or dynamic. */
  private _type: PhysicsBodyType;
  /** Gravity applies. */
  private _gravityEnabled = true;
  /** Gravity multiplier. */
  private _gravityScale = 1;
  /** Linear damping. */
  private _linearDamping = 0;
  /** Angular damping. */
  private _angularDamping = 0;
  /** Mass override in kilograms, or 0. */
  private _massOverride = 0;
  /** Inertia multiplier. */
  private _inertiaScale = 1;
  /** Use {@link _massCenterOverride}. */
  private _overrideMassCenter = false;
  /** Local centre of mass when overridden. */
  private _massCenterOverride = Vector3.zero;
  /** Locked axes. */
  private _locking: PhysicsLock = {};
  /** Bullet CCD. */
  private _enhancedCcd = false;
  /** Sleep speed, inches per second. */
  private _sleepThreshold = 2;
  /** Create asleep. */
  private _startAsleep = false;
  /** Velocity set before the backend body existed. */
  private _pendingVelocity = Vector3.zero;
  /** Angular velocity set before the backend body existed. */
  private _pendingAngularVelocity = Vector3.zero;
  /** Removed from the world. */
  private _removed = false;

  /** @internal Use {@link PhysicsWorld.createBody}. */
  constructor(world: PhysicsWorld, slot: number, type: PhysicsBodyType) {
    this.world = world;
    this._slot = slot;
    this._type = type;
  }

  /** False once removed (engine `IsValid`). */
  get isValid(): boolean {
    return !this._removed;
  }

  /** Static, keyframed or dynamic. */
  get bodyType(): PhysicsBodyType {
    return this._type;
  }

  set bodyType(value: PhysicsBodyType) {
    if (this._type === value)
      return;

    this._type = value;
    if (this._created)
      this.world._backend.setBodyMotion(this._slot, value as number as BodyMotion);

    this.world._updateSyncState(this);
  }

  /** Dynamic rather than keyframed (engine `MotionEnabled`). */
  get motionEnabled(): boolean {
    return this._type === PhysicsBodyType.Dynamic;
  }

  set motionEnabled(value: boolean) {
    if (this._type !== PhysicsBodyType.Static)
      this.bodyType = value ? PhysicsBodyType.Dynamic : PhysicsBodyType.Keyframed;
  }

  /** World position of the body origin. Setting teleports. */
  get position(): Vector3 {
    this.read();
    return new Vector3(scratch[0], scratch[1], scratch[2]);
  }

  set position(value: Vector3) {
    this.transform = new Transform(value, this.rotation);
  }

  /** World rotation. Setting teleports. */
  get rotation(): Rotation {
    this.read();
    return new Rotation(scratch[3], scratch[4], scratch[5], scratch[6]);
  }

  set rotation(value: Rotation) {
    this.transform = new Transform(this.position, value);
  }

  /** World transform (unit scale). Setting teleports without changing velocity. */
  get transform(): Transform {
    this.read();
    return new Transform(new Vector3(scratch[0], scratch[1], scratch[2]), new Rotation(scratch[3], scratch[4], scratch[5], scratch[6]));
  }

  set transform(value: Transform) {
    if (!this.ensureCreated())
      return;

    this.world._backend.setTransform(this._slot, value.position, value.rotation, this._type !== PhysicsBodyType.Static);
    this.world._resetInterpolation(this, value);
  }

  /** Linear velocity in inches per second. */
  get velocity(): Vector3 {
    if (!this._created)
      return this._pendingVelocity;

    this.world._backend.getVelocity(this._slot, scratch);
    return new Vector3(scratch[0], scratch[1], scratch[2]);
  }

  set velocity(value: Vector3) {
    if (!this._created)
      this._pendingVelocity = value;
    else
      this.world._backend.setVelocity(this._slot, value, null);
  }

  /** Angular velocity in radians per second, world space. */
  get angularVelocity(): Vector3 {
    if (!this._created)
      return this._pendingAngularVelocity;

    this.world._backend.getVelocity(this._slot, scratch);
    return new Vector3(scratch[3], scratch[4], scratch[5]);
  }

  set angularVelocity(value: Vector3) {
    if (!this._created)
      this._pendingAngularVelocity = value;
    else
      this.world._backend.setVelocity(this._slot, null, value);
  }

  /** Mass in kilograms: the override when set, otherwise computed from the shapes' volume and density. */
  get mass(): number {
    if (!this.ensureCreated() || this._type !== PhysicsBodyType.Dynamic)
      return this._massOverride;

    return this.world._backend.massData(this._slot).mass;
  }

  /** Override the mass (kilograms); zero or less restores the computed mass (engine `Rigidbody.MassOverride`). */
  set mass(value: number) {
    if (this._massOverride === value)
      return;

    this._massOverride = value;
    this.push({ mass: value });
  }

  /** The mass override, or 0 when the mass is computed. */
  get massOverride(): number {
    return this._massOverride;
  }

  /** Multiplier on the computed inertia. */
  get inertiaScale(): number {
    return this._inertiaScale;
  }

  set inertiaScale(value: number) {
    if (this._inertiaScale === value)
      return;

    this._inertiaScale = value;
    this.push({ inertiaScale: value });
  }

  /** Use {@link localMassCenter} instead of the shapes' centre of mass. */
  get overrideMassCenter(): boolean {
    return this._overrideMassCenter;
  }

  set overrideMassCenter(value: boolean) {
    if (this._overrideMassCenter === value)
      return;

    this._overrideMassCenter = value;
    this.push({ massCenter: value ? this._massCenterOverride : null });
  }

  /** Centre of mass in the body's local space (engine `LocalMassCenter`). Setting it turns on {@link overrideMassCenter}. */
  get localMassCenter(): Vector3 {
    if (this._overrideMassCenter || !this.ensureCreated())
      return this._massCenterOverride;

    return this.world._backend.massData(this._slot).center;
  }

  set localMassCenter(value: Vector3) {
    this._massCenterOverride = value;
    this._overrideMassCenter = true;
    this.push({ massCenter: value });
  }

  /** Centre of mass in world space (engine `MassCenter`). */
  get massCenter(): Vector3 {
    return this.transform.pointToWorld(this.localMassCenter);
  }

  /** Gravity applies to this body. */
  get gravityEnabled(): boolean {
    return this._gravityEnabled;
  }

  set gravityEnabled(value: boolean) {
    if (this._gravityEnabled === value)
      return;

    this._gravityEnabled = value;
    this.push({ gravityScale: this.gravityFactor() });
  }

  /** Multiplier on the world's gravity. */
  get gravityScale(): number {
    return this._gravityScale;
  }

  set gravityScale(value: number) {
    if (this._gravityScale === value)
      return;

    this._gravityScale = value;
    this.push({ gravityScale: this.gravityFactor() });
  }

  /** Linear damping (fraction of velocity lost per second). */
  get linearDamping(): number {
    return this._linearDamping;
  }

  set linearDamping(value: number) {
    if (this._linearDamping === value)
      return;

    this._linearDamping = value;
    this.push({ linearDamping: value });
  }

  /** Angular damping. */
  get angularDamping(): number {
    return this._angularDamping;
  }

  set angularDamping(value: number) {
    if (this._angularDamping === value)
      return;

    this._angularDamping = value;
    this.push({ angularDamping: value });
  }

  /** Axes the body may not move or rotate along. */
  get locking(): PhysicsLock {
    return this._locking;
  }

  set locking(value: PhysicsLock) {
    this._locking = { ...value };
    this.push({ locks: this.lockBits() });
  }

  /** Continuous collision against other dynamic bodies too (engine EnhancedCcd, Box3D bullet). */
  get enhancedCcd(): boolean {
    return this._enhancedCcd;
  }

  set enhancedCcd(value: boolean) {
    if (this._enhancedCcd === value)
      return;

    this._enhancedCcd = value;
    this.push({ isBullet: value });
  }

  /** Speed below which the body may sleep, inches per second. */
  get sleepThreshold(): number {
    return this._sleepThreshold;
  }

  set sleepThreshold(value: number) {
    if (this._sleepThreshold === value)
      return;

    this._sleepThreshold = value;
    this.push({ sleepThreshold: value });
  }

  /** Create the body asleep. */
  get startAsleep(): boolean {
    return this._startAsleep;
  }

  set startAsleep(value: boolean) {
    this._startAsleep = value;
  }

  /** Whether the body is asleep. Setting true puts it to sleep, false wakes it. */
  get sleeping(): boolean {
    if (!this._created || this._type === PhysicsBodyType.Static)
      return this._startAsleep;

    return !this.world._backend.isAwake(this._slot);
  }

  set sleeping(value: boolean) {
    if (!this._created)
      this._startAsleep = value;
    else if (this._type !== PhysicsBodyType.Static)
      this.world._backend.setAwake(this._slot, !value);
  }

  /** Push the body with a force for this step (kg-in/s²). Wakes it. */
  applyForce(force: Vector3): void {
    if (this.dynamic())
      this.world._backend.applyForce(this._slot, force, null);
  }

  /** Push the body with a force at a world position for this step. */
  applyForceAt(position: Vector3, force: Vector3): void {
    if (this.dynamic())
      this.world._backend.applyForce(this._slot, force, position);
  }

  /** Change the velocity instantly with an impulse (kg-in/s). */
  applyImpulse(impulse: Vector3): void {
    if (this.dynamic())
      this.world._backend.applyImpulse(this._slot, impulse, null);
  }

  /** Apply an impulse at a world position. */
  applyImpulseAt(position: Vector3, impulse: Vector3): void {
    if (this.dynamic())
      this.world._backend.applyImpulse(this._slot, impulse, position);
  }

  /** Apply a torque for this step (kg-in²/s²). */
  applyTorque(torque: Vector3): void {
    if (this.dynamic())
      this.world._backend.applyTorque(this._slot, torque);
  }

  /** Change the angular velocity instantly (kg-in²/s). */
  applyAngularImpulse(impulse: Vector3): void {
    if (this.dynamic())
      this.world._backend.applyAngularImpulse(this._slot, impulse);
  }

  /** Drop forces and torques accumulated this step. */
  clearForces(): void {
    if (this.dynamic())
      this.world._backend.clearForces(this._slot);
  }

  /** Velocity of a world-space point on the body (inches per second). */
  getVelocityAtPoint(point: Vector3): Vector3 {
    if (!this.ensureCreated() || this._type === PhysicsBodyType.Static)
      return Vector3.zero;

    return this.world._backend.pointVelocity(this._slot, point);
  }

  /**
   * Move toward `target` so the body arrives in `timeToArrive` seconds (engine `PhysicsBody.Move`): keyframed bodies
   * use the backend's kinematic move (b3Body_SetTargetTransform), dynamic bodies get the velocity that reaches it.
   */
  move(target: Transform, timeToArrive: number): void {
    if (!this.ensureCreated() || this._type === PhysicsBodyType.Static)
      return;

    const dt = Math.max(timeToArrive, 1e-4);
    if (this._type === PhysicsBodyType.Keyframed) {
      this.world._backend.moveKinematic(this._slot, target.position, target.rotation, dt);
      this.world._kinematicMoved(this);
      return;
    }

    this.smoothMove(target.position, timeToArrive, dt);
    this.smoothRotate(target.rotation, timeToArrive, dt);
  }

  /** Set the velocity that brings the body to `position` in `timeToArrive` seconds (engine `SmoothMove`). */
  smoothMove(position: Vector3 | Transform, timeToArrive: number, timeDelta: number): void {
    if (position instanceof Transform) {
      this.smoothRotate(position.rotation, timeToArrive, timeDelta);
      position = position.position;
    }

    const time = Math.max(timeToArrive, timeDelta, 1e-4);
    this.velocity = position.sub(this.position).div(time);
  }

  /** Set the angular velocity that brings the body to `rotation` in `timeToArrive` seconds (engine `SmoothRotate`). */
  smoothRotate(rotation: Rotation, timeToArrive: number, timeDelta: number): void {
    const time = Math.max(timeToArrive, timeDelta, 1e-4);
    const delta = rotation.mul(this.rotation.inverse).normal;
    const sign = delta.w < 0 ? -1 : 1;
    const w = Math.min(1, Math.abs(delta.w));
    const angle = 2 * Math.acos(w);
    const s = Math.sqrt(Math.max(0, 1 - w * w));
    if (s < 1e-6 || angle < 1e-6) {
      this.angularVelocity = Vector3.zero;
      return;
    }

    this.angularVelocity = new Vector3((delta.x * sign) / s, (delta.y * sign) / s, (delta.z * sign) / s).mul(angle / time);
  }

  /** World-space bounds of every shape. */
  getBounds(): BBox {
    if (!this.ensureCreated() || this.shapes.length === 0)
      return BBox.fromPositionAndSize(this.gameObject?.worldPosition ?? Vector3.zero, 0);

    const b = new Float64Array(6);
    this.world._backend.bounds(this._slot, b);
    return new BBox(new Vector3(b[0], b[1], b[2]), new Vector3(b[3], b[4], b[5]));
  }

  /** Add a sphere in the body's space (engine `AddSphereShape`). */
  addSphereShape(center: Vector3, radius: number): PhysicsShape {
    return this.addShape({ type: PhysicsShapeType.Sphere, position: center, rotation: Rotation.identity, radius });
  }

  /** Add a capsule between two sphere centres (engine `AddCapsuleShape`). */
  addCapsuleShape(a: Vector3, b: Vector3, radius: number): PhysicsShape {
    return this.addShape(capsuleGeometry(a, b, radius));
  }

  /** Add a box: `box` in the body's space, rotated about its centre (engine `AddBoxShape( BBox, Rotation )`). */
  addBoxShape(box: BBox, rotation: Rotation = Rotation.identity): PhysicsShape {
    return this.addShape({ type: PhysicsShapeType.Box, position: box.center, rotation, halfExtents: box.size.mul(0.5) });
  }

  /** Add a convex hull of `points`, placed by `position` and `rotation` (engine `AddHullShape`). */
  addHullShape(position: Vector3, rotation: Rotation, points: readonly Vector3[] | ArrayLike<number>, cacheKey?: string): PhysicsShape {
    const packed = Array.isArray(points) && points[0] instanceof Vector3 ? packPoints(points as Vector3[]) : (points as ArrayLike<number>);
    return this.addShape({ type: PhysicsShapeType.Hull, position, rotation, points: packed, cacheKey });
  }

  /** Add a triangle mesh (static bodies only, engine `AddMeshShape`). */
  addMeshShape(vertices: readonly Vector3[] | ArrayLike<number>, indices: ArrayLike<number>, position = Vector3.zero, rotation = Rotation.identity): PhysicsShape {
    const packed = Array.isArray(vertices) && vertices[0] instanceof Vector3 ? packPoints(vertices as Vector3[]) : (vertices as ArrayLike<number>);
    return this.addShape({ type: PhysicsShapeType.Mesh, position, rotation, points: packed, indices });
  }

  /** Add a finite plane facing `rotation`'s forward axis, `size` across (engine `AddPlaneShape`); a two-triangle mesh. */
  addPlaneShape(center: Vector3, rotation: Rotation, size: Vector2): PhysicsShape {
    return this.addShape(planeGeometry(center, rotation, size));
  }

  /** Add a shape from a geometry description. */
  addShape(geometry: ShapeGeometry): PhysicsShape {
    const shape = new PhysicsShape(this, geometry);
    this.shapes.push(shape);
    this.world._shapeAdded(shape);
    return shape;
  }

  /** Remove every shape. */
  clearShapes(): void {
    for (const shape of [...this.shapes])
      this._removeShape(shape);
  }

  /** Remove from the world, destroying the backend body (engine `PhysicsBody.Remove`). */
  remove(): void {
    if (this._removed)
      return;

    this._removed = true;
    this.world._removeBody(this);
    for (const shape of this.shapes.splice(0))
      shape._detach();
  }

  /** @internal Remove one shape. */
  _removeShape(shape: PhysicsShape): void {
    const index = this.shapes.indexOf(shape);
    if (index >= 0)
      this.shapes.splice(index, 1);

    this.world._shapeRemoved(shape);
    shape._detach();
  }

  /** @internal A shape's settings changed; the backend gets them on the next flush. */
  _shapeChanged(shape: PhysicsShape): void {
    if (this._removed)
      return;

    shape._dirty = true;
    this.world._queueBuild(this);
  }

  /** @internal Creation settings for the backend: current properties, the object's pose, pending velocities. */
  _bodyDef(position: Vector3, rotation: Rotation): BodyDef {
    const dynamic = this._type === PhysicsBodyType.Dynamic;
    return {
      motion: this._type as number as BodyMotion,
      position,
      rotation,
      linearVelocity: dynamic && !this._startAsleep ? this._pendingVelocity : Vector3.zero,
      angularVelocity: dynamic && !this._startAsleep ? this._pendingAngularVelocity : Vector3.zero,
      linearDamping: this._linearDamping,
      angularDamping: this._angularDamping,
      gravityScale: this.gravityFactor(),
      sleepThreshold: this._sleepThreshold,
      isAwake: !this._startAsleep,
      isBullet: this._enhancedCcd,
      locks: this.lockBits(),
      mass: this._massOverride,
      inertiaScale: this._inertiaScale,
      massCenter: this._overrideMassCenter ? this._massCenterOverride : null,
    };
  }

  /** Read the current transform into the scratch buffer: the backend's once created, else the object's. */
  private read(): void {
    if (this.ensureCreated()) {
      this.world._backend.getTransform(this._slot, scratch);
      return;
    }

    const t = this.gameObject?.worldTransform;
    scratch[0] = t?.position.x ?? 0; scratch[1] = t?.position.y ?? 0; scratch[2] = t?.position.z ?? 0;
    scratch[3] = t?.rotation.x ?? 0; scratch[4] = t?.rotation.y ?? 0; scratch[5] = t?.rotation.z ?? 0; scratch[6] = t?.rotation.w ?? 1;
  }

  /** Flush the world when this body is still pending, so reads see the backend body. */
  private ensureCreated(): boolean {
    if (!this._created && !this._removed)
      this.world.flush();

    return this._created;
  }

  /** A created dynamic body. */
  private dynamic(): boolean {
    return this.ensureCreated() && this._type === PhysicsBodyType.Dynamic;
  }

  /** Send changed settings to the backend once the body exists (they are part of the creation def before that). */
  private push(def: Partial<BodyDef>): void {
    if (this._created)
      this.world._backend.setBodyProperties(this._slot, def);
  }

  /** Gravity multiplier including the enabled flag. */
  private gravityFactor(): number {
    return this._gravityEnabled ? this._gravityScale : 0;
  }

  /** {@link locking} as BodyLock bits. */
  private lockBits(): number {
    const l = this._locking;
    return (l.X ? 1 : 0) | (l.Y ? 2 : 0) | (l.Z ? 4 : 0) | (l.Roll ? 8 : 0) | (l.Pitch ? 16 : 0) | (l.Yaw ? 32 : 0);
  }
}

/** A two-triangle quad facing `rotation`'s forward, `size` across (engine `PlaneCollider`'s vertex layout). */
export function planeGeometry(center: Vector3, rotation: Rotation, size: Vector2): ShapeGeometry {
  const tangent = rotation.right;
  const bitangent = rotation.down;
  const hx = size.x * 0.5;
  const hy = size.y * 0.5;
  const corners = [
    center.sub(tangent.mul(hx)).sub(bitangent.mul(hy)),
    center.add(tangent.mul(hx)).sub(bitangent.mul(hy)),
    center.add(tangent.mul(hx)).add(bitangent.mul(hy)),
    center.sub(tangent.mul(hx)).add(bitangent.mul(hy)),
  ];

  return { type: PhysicsShapeType.Mesh, position: Vector3.zero, rotation: Rotation.identity, points: packPoints(corners), indices: [0, 1, 2, 0, 2, 3] };
}
