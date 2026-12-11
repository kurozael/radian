import { Component } from "../../core/component.ts";
import { property, register } from "../../core/type-library.ts";
import { BBox } from "../../math/bbox.ts";
import type { Rotation } from "../../math/rotation.ts";
import type { Transform } from "../../math/transform.ts";
import { Vector3 } from "../../math/vector3.ts";
import { Physics } from "../../physics/runtime.ts";
import { PhysicsBodyType, type PhysicsBody, type PhysicsLock } from "../../physics/physics-body.ts";
import { Collider, setRigidbodyType } from "./collider.ts";

/** Rigidbody behaviour flags (engine `RigidbodyFlags`). */
export enum RigidbodyFlags {
  /** Don't play collision sounds. */
  DisableCollisionSounds = 1,
}

/**
 * Simulates its GameObject and the colliders under it (engine `Rigidbody`, engine/Sandbox.Engine/Scene/Components/
 * Collider/Rigidbody.cs). Colliders on this object and its descendants become one physics body; each physics step writes
 * the body's pose back to the GameObject (interpolated for rendering between fixed ticks), and setting the
 * GameObject's transform teleports the body. With motion disabled the body is keyframed: it follows the GameObject,
 * pushing dynamic bodies out of the way.
 */
@register("Sandbox.Rigidbody", { title: "Rigid Body", icon: "panorama_fish_eye", category: "Physics", aliases: ["PhysicsComponent"] })
export class Rigidbody extends Component {
  /** @internal The world writes this body's pose back to the GameObject after each step. */
  readonly _syncsFromPhysics = true;

  /** The physics body while enabled. */
  private _body: PhysicsBody | null = null;

  /** Gravity applies. */
  private _gravity = true;

  /** Gravity multiplier. */
  private _gravityScale = 1;

  /** Linear damping. */
  private _linearDamping = 0;

  /** Angular damping. */
  private _angularDamping = 0;

  /** Inertia multiplier. */
  private _inertiaScale = 1;

  /** Mass override. */
  private _massOverride = 0;

  /** Use the mass centre override. */
  private _overrideMassCenter = false;

  /** Mass centre override. */
  private _massCenterOverride = Vector3.zero;

  /** Locked axes. */
  private _locking: PhysicsLock = {};

  /** Start asleep. */
  private _startAsleep = false;

  /** RigidbodyFlags bits. */
  private _rigidbodyFlags = 0;

  /** Dynamic rather than keyframed. */
  private _motionEnabled = true;

  /** Bullet CCD flag. */
  private _enhancedCcd = false;

  /** Sleep speed. */
  private _sleepThreshold = 2;

  /** Collision start/stop events. */
  private _collisionEventsEnabled = true;

  /** Collision update events. */
  private _collisionUpdateEventsEnabled = false;

  /** Velocity to apply when the body is created. */
  private _pendingVelocity = Vector3.zero;

  /** Angular velocity to apply when the body is created. */
  private _pendingAngularVelocity = Vector3.zero;

  /** Waiting for {@link Physics.init}. */
  private _waitingForPhysics = false;

  /** Whether damage-on-impact applies (engine `EnableImpactDamage`). Stored; damage is gameplay's to apply. */
  @property({ group: "Impact Damage", optional: true }) enableImpactDamage = true;

  /** Minimum speed for impact damage (engine `MinImpactDamageSpeed`). */
  @property({ title: "Minimum Speed", group: "Impact Damage", optional: true }) minImpactDamageSpeed = 500;

  /** Impact damage; 0 derives it from mass (engine `ImpactDamage`). */
  @property({ group: "Impact Damage", optional: true }) impactDamage = 0;

  /** Gravity applies (engine `Gravity`). */
  @property()
  get gravity(): boolean {
    return this._gravity;
  }

  set gravity(value: boolean) {
    this._gravity = value;
    if (this._body)
      this._body.gravityEnabled = value;
  }

  /** Multiplier on the world's gravity (engine `GravityScale`). */
  @property({ optional: true })
  get gravityScale(): number {
    return this._gravityScale;
  }

  set gravityScale(value: number) {
    this._gravityScale = value;
    if (this._body)
      this._body.gravityScale = value;
  }

  /** Linear damping (engine `LinearDamping`). */
  @property()
  get linearDamping(): number {
    return this._linearDamping;
  }

  set linearDamping(value: number) {
    this._linearDamping = value;
    if (this._body)
      this._body.linearDamping = value;
  }

  /** Angular damping (engine `AngularDamping`). */
  @property()
  get angularDamping(): number {
    return this._angularDamping;
  }

  set angularDamping(value: number) {
    this._angularDamping = value;
    if (this._body)
      this._body.angularDamping = value;
  }

  /** Multiplier on the computed rotational inertia (engine `InertiaScale`). */
  @property({ group: "Mass", optional: true })
  get inertiaScale(): number {
    return this._inertiaScale;
  }

  set inertiaScale(value: number) {
    if (!Number.isFinite(value) || value <= 0)
      throw new RangeError("inertiaScale must be a positive number");

    this._inertiaScale = value;
    if (this._body)
      this._body.inertiaScale = value;
  }

  /** Mass in kilograms when above zero; otherwise computed from the colliders (engine `MassOverride`). */
  @property({ title: "Mass Override", group: "Mass" })
  get massOverride(): number {
    return this._massOverride;
  }

  set massOverride(value: number) {
    this._massOverride = value;
    if (this._body)
      this._body.mass = value;
  }

  /** Use {@link massCenterOverride} (engine `OverrideMassCenter`). */
  @property({ group: "Mass" })
  get overrideMassCenter(): boolean {
    return this._overrideMassCenter;
  }

  set overrideMassCenter(value: boolean) {
    this._overrideMassCenter = value;
    this.applyMassCenter();
  }

  /** Local centre of mass when overridden (engine `MassCenterOverride`). */
  @property({ title: "Mass Center Override", group: "Mass" })
  get massCenterOverride(): Vector3 {
    return this._massCenterOverride;
  }

  set massCenterOverride(value: Vector3) {
    this._massCenterOverride = value;
    this.applyMassCenter();
  }

  /** Axes the body cannot move or rotate along (engine `Locking`), serialized as `{ X, Y, Z, Pitch, Yaw, Roll }`. */
  @property({ kind: "json" })
  get locking(): PhysicsLock {
    return this._locking;
  }

  set locking(value: PhysicsLock) {
    this._locking = value ?? {};
    if (this._body)
      this._body.locking = this._locking;
  }

  /** Start asleep (engine `StartAsleep`). */
  @property()
  get startAsleep(): boolean {
    return this._startAsleep;
  }

  set startAsleep(value: boolean) {
    this._startAsleep = value;
  }

  /** Behaviour flags (engine `RigidbodyFlags`). */
  @property({ enum: RigidbodyFlags, kind: "flags" })
  get rigidbodyFlags(): number {
    return this._rigidbodyFlags;
  }

  set rigidbodyFlags(value: number) {
    this._rigidbodyFlags = value;
  }

  /** Simulated when true; keyframed (driven by the GameObject) when false (engine `MotionEnabled`). */
  @property()
  get motionEnabled(): boolean {
    return this._motionEnabled;
  }

  set motionEnabled(value: boolean) {
    if (this._motionEnabled === value)
      return;

    this._motionEnabled = value;
    if (this._body) {
      this._body.motionEnabled = value;
      this._body.world._updateSyncState(this._body);
    }
  }

  /** Continuous collision detection for fast movers (engine `EnhancedCcd`). */
  @property({ optional: true })
  get enhancedCcd(): boolean {
    return this._enhancedCcd;
  }

  set enhancedCcd(value: boolean) {
    this._enhancedCcd = value;
    if (this._body)
      this._body.enhancedCcd = value;
  }

  /** Speed below which the body may sleep, inches per second (engine `SleepThreshold`). */
  @property({ optional: true })
  get sleepThreshold(): number {
    return this._sleepThreshold;
  }

  set sleepThreshold(value: number) {
    this._sleepThreshold = value;
    if (this._body)
      this._body.sleepThreshold = value;
  }

  /** Collision start/stop events for ICollisionListener (engine `CollisionEventsEnabled`). */
  get collisionEventsEnabled(): boolean {
    return this._collisionEventsEnabled;
  }

  set collisionEventsEnabled(value: boolean) {
    this._collisionEventsEnabled = value;
    for (const shape of this._body?.shapes ?? [])
      shape.enableTouch = value;
  }

  /** Collision update events while contacts persist (engine `CollisionUpdateEventsEnabled`). */
  get collisionUpdateEventsEnabled(): boolean {
    return this._collisionUpdateEventsEnabled;
  }

  set collisionUpdateEventsEnabled(value: boolean) {
    this._collisionUpdateEventsEnabled = value;
    for (const shape of this._body?.shapes ?? [])
      shape.enableTouchPersists = value;
  }

  /** The physics body. Null while disabled or before physics has initialised (engine `PhysicsBody`). */
  get physicsBody(): PhysicsBody | null {
    return this._body;
  }

  /** Mass in kilograms (engine `Mass`). */
  get mass(): number {
    return this._body?.mass ?? 0;
  }

  /** Local centre of mass (engine `MassCenter`). */
  get massCenter(): Vector3 {
    return this._body?.localMassCenter ?? Vector3.zero;
  }

  /** Linear velocity, inches per second (engine `Velocity`). Settable before the body exists. */
  get velocity(): Vector3 {
    return this._body?.velocity ?? this._pendingVelocity;
  }

  set velocity(value: Vector3) {
    if (this._body)
      this._body.velocity = value;
    else
      this._pendingVelocity = value;
  }

  /** Angular velocity, radians per second (engine `AngularVelocity`). */
  get angularVelocity(): Vector3 {
    return this._body?.angularVelocity ?? this._pendingAngularVelocity;
  }

  set angularVelocity(value: Vector3) {
    if (this._body)
      this._body.angularVelocity = value;
    else
      this._pendingAngularVelocity = value;
  }

  /** Asleep (engine `Sleeping`). */
  get sleeping(): boolean {
    return this._body?.sleeping ?? false;
  }

  set sleeping(value: boolean) {
    if (this._body)
      this._body.sleeping = value;
  }

  /** Triggers this body's colliders are inside (engine `Touching`). */
  get touching(): Collider[] {
    const result = new Set<Collider>();
    for (const shape of this._body?.shapes ?? [])
      for (const collider of shape.collider?.touching ?? [])
        result.add(collider);

    return [...result];
  }

  /** Push with a force this step (engine `ApplyForce`). */
  applyForce(force: Vector3): void {
    this._body?.applyForce(force);
  }

  /** Push with a force at a world position (engine `ApplyForceAt`). */
  applyForceAt(position: Vector3, force: Vector3): void {
    this._body?.applyForceAt(position, force);
  }

  /** Apply a torque this step (engine `ApplyTorque`). */
  applyTorque(torque: Vector3): void {
    this._body?.applyTorque(torque);
  }

  /** Instant impulse (engine `ApplyImpulse`). */
  applyImpulse(impulse: Vector3): void {
    this._body?.applyImpulse(impulse);
  }

  /** Instant impulse at a world position (engine `ApplyImpulseAt`). */
  applyImpulseAt(position: Vector3, impulse: Vector3): void {
    this._body?.applyImpulseAt(position, impulse);
  }

  /** Clear accumulated forces (engine `ClearForces`). */
  clearForces(): void {
    this._body?.clearForces();
  }

  /** Velocity of a world point on the body (engine `GetVelocityAtPoint`). */
  getVelocityAtPoint(position: Vector3): Vector3 {
    return this._body?.getVelocityAtPoint(position) ?? Vector3.zero;
  }

  /** Move toward a transform or position cooperatively with the simulation (engine `SmoothMove`). */
  smoothMove(target: Transform | Vector3, timeToArrive: number, timeDelta: number): void {
    this._body?.smoothMove(target, timeToArrive, timeDelta);
  }

  /** Rotate toward `rotation` cooperatively with the simulation (engine `SmoothRotate`). */
  smoothRotate(rotation: Rotation, timeToArrive: number, timeDelta: number): void {
    this._body?.smoothRotate(rotation, timeToArrive, timeDelta);
  }

  /** World bounds of the body (engine `GetWorldBounds`). */
  getWorldBounds(): BBox {
    return this._body?.getBounds() ?? BBox.fromPositionAndSize(this.worldPosition, 0.1);
  }

  /** Create the body and pull every collider below into it. */
  protected override onEnabled(): void {
    this.createBody();
  }

  /** Remove the body; colliders below fall back to their own bodies. */
  protected override onDisabled(): void {
    const body = this._body;
    if (!body)
      return;

    this._pendingVelocity = body.velocity;
    this._pendingAngularVelocity = body.angularVelocity;
    this._body = null;
    body.remove();
    this.broadcastToColliders();
  }

  /** Create the body (once physics is ready) and tell colliders below about it (engine `EnsureBodyCreated`). */
  private createBody(): void {
    if (this._body || !this.active)
      return;

    const world = this.scene?.physicsWorld ?? null;
    if (!world) {
      if (!Physics.isReady && !this._waitingForPhysics) {
        this._waitingForPhysics = true;
        Physics.whenReady(() => {
          this._waitingForPhysics = false;
          this.createBody();
        });
      }

      return;
    }

    const body = world.createBody(this._motionEnabled ? PhysicsBodyType.Dynamic : PhysicsBodyType.Keyframed, this.gameObject, this);
    body.gravityEnabled = this._gravity;
    body.gravityScale = this._gravityScale;
    body.linearDamping = this._linearDamping;
    body.angularDamping = this._angularDamping;
    body.inertiaScale = this._inertiaScale;
    body.mass = this._massOverride;
    body.locking = this._locking;
    body.enhancedCcd = this._enhancedCcd;
    body.sleepThreshold = this._sleepThreshold;
    body.startAsleep = this._startAsleep;
    if (!this._startAsleep) {
      body.velocity = this._pendingVelocity;
      body.angularVelocity = this._pendingAngularVelocity;
    }

    this._pendingVelocity = Vector3.zero;
    this._pendingAngularVelocity = Vector3.zero;
    this._body = body;
    this.applyMassCenter();
    this.broadcastToColliders();
  }

  /** Every collider below re-evaluates which body it belongs to (engine `BroadcastToColliders`). */
  private broadcastToColliders(): void {
    for (const collider of this.getComponentsInChildren(Collider, false, true))
      collider._changeBody();
  }

  /** Push the mass-centre override onto the body. */
  private applyMassCenter(): void {
    const body = this._body;
    if (!body)
      return;

    if (this._overrideMassCenter)
      body.localMassCenter = this._massCenterOverride;
    else
      body.overrideMassCenter = false;
  }
}

setRigidbodyType(Rigidbody);
