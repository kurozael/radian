import { Component } from "../../core/component.ts";
import { Log } from "../../core/log.ts";
import type { GameObject } from "../../core/gameobject.ts";
import { property } from "../../core/type-library.ts";
import { BBox } from "../../math/bbox.ts";
import { Rotation } from "../../math/rotation.ts";
import { Transform } from "../../math/transform.ts";
import { Vector3 } from "../../math/vector3.ts";
import { Physics } from "../../physics/runtime.ts";
import { PhysicsBodyType, type PhysicsBody } from "../../physics/physics-body.ts";
import type { PhysicsShape, ShapeGeometry } from "../../physics/physics-shape.ts";
import { dispatchToListeners, type Collision, type CollisionStop } from "../../physics/physics-world.ts";
import type { Rigidbody } from "./rigidbody.ts";

/** Flags that change how a collider behaves (engine `ColliderFlags`). */
export enum ColliderFlags {
  /** Traces never see this collider. */
  IgnoreTraces = 1,
  /** The collider adds no mass to its body. */
  IgnoreMass = 2,
}

/**
 * A component that reacts to triggers (engine `Component.ITriggerListener`). Every method is optional and receives the
 * trigger collider as its last argument. the engine's `OnTriggerEnter( GameObject )` overload is `onObjectTriggerEnter` here,
 * since TypeScript cannot overload on parameter type.
 */
export interface ITriggerListener {
  /** A collider entered a trigger on this object or a descendant. */
  onTriggerEnter?(other: Collider, self: Collider): void;
  /** A collider left the trigger. */
  onTriggerExit?(other: Collider, self: Collider): void;
  /** A GameObject (its first collider) entered the trigger. */
  onObjectTriggerEnter?(other: GameObject, self: Collider): void;
  /** A GameObject's last collider left the trigger. */
  onObjectTriggerExit?(other: GameObject, self: Collider): void;
}

/** A component that reacts to its body's collisions (engine `Component.ICollisionListener`). */
export interface ICollisionListener {
  /** This body started touching another collider. */
  onCollisionStart?(collision: Collision): void;
  /** Called each step while the contact persists and is awake (needs `Rigidbody.collisionUpdateEventsEnabled`). */
  onCollisionUpdate?(collision: Collision): void;
  /** This body stopped touching another collider. */
  onCollisionStop?(collision: CollisionStop): void;
}

/** The Rigidbody class, set by rigidbody.ts so colliders can find their body without an import cycle. */
let rigidbodyType: (abstract new () => Rigidbody) | null = null;

/** @internal Called by rigidbody.ts. */
export function setRigidbodyType(type: abstract new () => Rigidbody): void {
  rigidbodyType = type;
}

/**
 * Base class for colliders (engine `Collider`, engine/Sandbox.Engine/Scene/Components/Collider/Collider.cs and its
 * partials). A collider adds shapes to the nearest enabled {@link Rigidbody} on itself or an ancestor; without one it
 * owns a body of its own, static or keyframed (moved by its GameObject, pushing dynamic bodies). Trigger colliders always
 * own a sensor body, which follows their object when a parent Rigidbody moves it.
 */
export abstract class Collider extends Component {
  /** @internal Marks colliders so listener dispatch skips their trigger callback fields. */
  readonly _isCollider = true;

  /** Called when a collider enters this trigger (engine `OnTriggerEnter`; runtime only, not serialized). */
  onTriggerEnter: ((other: Collider) => void) | null = null;

  /** Called when a collider leaves this trigger (engine `OnTriggerExit`). */
  onTriggerExit: ((other: Collider) => void) | null = null;

  /** Called when a GameObject enters this trigger (engine `OnObjectTriggerEnter`). */
  onObjectTriggerEnter: ((other: GameObject) => void) | null = null;

  /** Called when a GameObject leaves this trigger (engine `OnObjectTriggerExit`). */
  onObjectTriggerExit: ((other: GameObject) => void) | null = null;

  /** @internal The shapes this collider added to its body. */
  _shapes: PhysicsShape[] = [];

  /** Static instead of keyframed. */
  private _static = false;

  /** Trigger collider. */
  private _isTrigger = false;

  /** Friction override. */
  private _friction: number | null = null;

  /** Elasticity override. */
  private _elasticity: number | null = null;

  /** Rolling resistance override. */
  private _rollingResistance: number | null = null;

  /** Surface path. */
  private _surface: string | null = null;

  /** Conveyor velocity. */
  private _surfaceVelocity = Vector3.zero;

  /** ColliderFlags bits. */
  private _colliderFlags = 0;

  /** The Rigidbody whose body holds this collider's shapes. */
  private _rigidbody: Rigidbody | null = null;

  /** This collider's own static or keyframed body. */
  private _ownBody: PhysicsBody | null = null;

  /** The Rigidbody body this collider's shapes are part of. */
  private _memberOf: PhysicsBody | null = null;

  /** Transform relative to the body when the shapes were built. */
  private _builtLocal: Transform | null = null;

  /** Waiting for {@link Physics.init}. */
  private _waitingForPhysics = false;

  /** Shape-pair counts of colliders touching this one (triggers both ways). */
  private readonly _touchingColliders = new Map<Collider, number>();

  /** Collider counts of GameObjects inside this trigger. */
  private readonly _touchingObjects = new Map<GameObject, number>();

  /** Never moves (engine `Static`): a static body instead of a keyframed one. Concave colliders are always static. */
  @property({ serializedName: "Static" })
  get static(): boolean {
    return this._static || this.isConcave;
  }

  set static(value: boolean) {
    if (this.isConcave || this._static === value)
      return;

    this._static = value;
    if (this._ownBody)
      this._ownBody.bodyType = value ? PhysicsBodyType.Static : PhysicsBodyType.Keyframed;
  }

  /** Overlap events only, no contact response (engine `IsTrigger`). */
  @property()
  get isTrigger(): boolean {
    return this._isTrigger;
  }

  set isTrigger(value: boolean) {
    if (this._isTrigger === value)
      return;

    this._isTrigger = value;
    this._reconnect();
  }

  /** Friction override, or null for the surface's (engine `Friction`). */
  @property({ kind: "number", range: { min: 0, max: 1 }, group: "Surface Properties" })
  get friction(): number | null {
    return this._friction;
  }

  set friction(value: number | null) {
    this._friction = value;
    for (const shape of this._shapes)
      shape.friction = value ?? -1;
  }

  /** Bounciness override, or null for the surface's (engine `Elasticity`). */
  @property({ kind: "number", range: { min: 0, max: 1 }, group: "Surface Properties", optional: true })
  get elasticity(): number | null {
    return this._elasticity;
  }

  set elasticity(value: number | null) {
    this._elasticity = value;
    for (const shape of this._shapes)
      shape.elasticity = value ?? -1;
  }

  /** Rolling resistance override, or null (engine `RollingResistance`). */
  @property({ kind: "number", range: { min: 0, max: 1 }, group: "Surface Properties", optional: true })
  get rollingResistance(): number | null {
    return this._rollingResistance;
  }

  set rollingResistance(value: number | null) {
    this._rollingResistance = value;
    for (const shape of this._shapes)
      shape.rollingResistance = value ?? -1;
  }

  /** Surface resource path (engine `Surface`); surfaces are not simulated yet beyond the defaults. */
  @property({ kind: "string" })
  get surface(): string | null {
    return this._surface;
  }

  set surface(value: string | null) {
    this._surface = value;
  }

  /** Conveyor velocity of the surface (engine `SurfaceVelocity`). */
  @property({ title: "Velocity", group: "Surface Properties" })
  get surfaceVelocity(): Vector3 {
    return this._surfaceVelocity;
  }

  set surfaceVelocity(value: Vector3) {
    this._surfaceVelocity = value;
    for (const shape of this._shapes)
      shape.surfaceVelocity = value;
  }

  /** Behaviour flags (engine `ColliderFlags`). */
  @property({ enum: ColliderFlags, kind: "flags", optional: true })
  get colliderFlags(): number {
    return this._colliderFlags;
  }

  set colliderFlags(value: number) {
    if (this._colliderFlags === value)
      return;

    this._colliderFlags = value;
    this._applyFlags();
  }

  /** Concave colliders (planes, meshes) can only be static. */
  get isConcave(): boolean {
    return false;
  }

  /** Simulated by a dynamic Rigidbody (engine `IsDynamic`). */
  get isDynamic(): boolean {
    return !this.static && !this._ownBody && this._rigidbody?.motionEnabled === true;
  }

  /** The Rigidbody this collider's shapes belong to, if any (engine `Rigidbody`). */
  get rigidbody(): Rigidbody | null {
    return this._rigidbody;
  }

  /** The body holding this collider's shapes: its Rigidbody's, or its own static/keyframed body. */
  get physicsBody(): PhysicsBody | null {
    return this._ownBody ?? this._memberOf;
  }

  /** The collider's own static or keyframed body, when it has no Rigidbody (engine `KeyBody`). */
  get keyBody(): PhysicsBody | null {
    return this._ownBody;
  }

  /** The shapes this collider created. */
  get shapes(): readonly PhysicsShape[] {
    return this._shapes;
  }

  /**
   * If this is a trigger, the colliders inside it; otherwise the triggers it is inside (engine `Touching`).
   */
  get touching(): Collider[] {
    return [...this._touchingColliders.keys()];
  }

  /** Bounds of every shape in the collider's local space (engine `LocalBounds`). */
  get localBounds(): BBox {
    let bounds: BBox | null = null;
    const body = this.physicsBody;
    if (!body?.gameObject)
      return BBox.zero;

    const toLocal = this.worldTransform.withScale(1).toLocal(body.gameObject.worldTransform.withScale(1));
    for (const shape of this._shapes) {
      const local = shape.localBounds.transform(toLocal);
      bounds = bounds ? bounds.addBBox(local) : local;
    }

    return bounds ?? BBox.zero;
  }

  /** World-space bounds of every shape (engine `GetWorldBounds`). */
  getWorldBounds(): BBox {
    if (this._shapes.length === 0)
      return BBox.fromPositionAndSize(this.worldPosition, 0.1);

    let bounds: BBox | null = null;
    for (const shape of this._shapes) {
      const box = shape.buildBounds();
      bounds = bounds ? bounds.addBBox(box) : box;
    }

    return bounds!;
  }

  /** Velocity of a world point on this collider (engine `GetVelocityAtPoint`). */
  getVelocityAtPoint(point: Vector3): Vector3 {
    return this.physicsBody?.getVelocityAtPoint(point) ?? Vector3.zero;
  }

  /**
   * The collider's geometry in the body's space. `local` is this collider's transform relative to the body (its
   * scale is the collider's world scale). Subclasses return one geometry per shape (engine `CreatePhysicsShapes`).
   */
  protected abstract buildGeometry(local: Transform): ShapeGeometry[];

  /** Join the nearest Rigidbody or create an own body. */
  protected override onEnabled(): void {
    this._changeBody();
  }

  /** Leave the body; triggers report exits. */
  protected override onDisabled(): void {
    this._disconnect();
  }

  /** Rebuild shapes after the geometry properties changed (engine `UpdateShape`). */
  protected rebuild(): void {
    if (this.active)
      this._updateShape(true);
  }

  /**
   * @internal Recompute geometry; shapes are updated in place when their count is unchanged so contacts persist.
   * Unless `force`, nothing happens when the collider has not moved relative to its body.
   */
  _updateShape(force = false): void {
    const body = this.physicsBody;
    if (!body || !this.active)
      return;

    const local = this.localToBody(body);
    if (!force && this._builtLocal && transformsMatch(this._builtLocal, local))
      return;

    this._builtLocal = local;
    const geometry = this.buildGeometry(local);
    if (geometry.length !== this._shapes.length) {
      this.destroyShapes();
      this.createShapes(body, geometry);
      return;
    }

    for (let i = 0; i < geometry.length; i++)
      this._shapes[i].setGeometry(geometry[i]);
  }

  /** @internal Find the right body again: called when a Rigidbody above enables or disables (engine `ChangeBody`). */
  _changeBody(): void {
    if (!this.active)
      return;

    const scene = this.scene;
    const world = scene?.physicsWorld ?? null;
    if (!world) {
      if (!Physics.isReady && !this._waitingForPhysics) {
        this._waitingForPhysics = true;
        Physics.whenReady(() => {
          this._waitingForPhysics = false;
          this._changeBody();
        });
      }

      return;
    }

    const rigidbody = this._isTrigger ? null : this.findRigidbody();
    const target = rigidbody?.physicsBody ?? null;
    if (target && target === this._memberOf)
      return;

    if (!target && this._ownBody)
      return;

    this._disconnect();
    if (target) {
      this._rigidbody = rigidbody;
      this._memberOf = target;
      if (target.gameObject !== this.gameObject)
        world.addCompoundMember(target, this.gameObject);
    } else {
      this._rigidbody = null;
      const type = this.static ? PhysicsBodyType.Static : PhysicsBodyType.Keyframed;
      this._ownBody = world.createBody(type, this.gameObject, this);
    }

    const body = this.physicsBody!;
    const local = this.localToBody(body);
    this._builtLocal = local;
    this.createShapes(body, this.buildGeometry(local));
  }

  /** @internal Tags changed on this object or its body's: re-tag the shapes. */
  _refreshTags(): void {
    const tags = this.effectiveTags();
    for (const shape of this._shapes)
      shape.setTagsFrom(tags);
  }

  /** @internal A shape of `other` started touching this collider's sensor body. */
  _triggerBegin(other: PhysicsShape): void {
    const collider = other.collider;
    const go = other.body.gameObject;
    if (collider) {
      const count = (this._touchingColliders.get(collider) ?? 0) + 1;
      this._touchingColliders.set(collider, count);
      collider._touchingColliders.set(this, (collider._touchingColliders.get(this) ?? 0) + 1);
      if (count === 1 && this._isTrigger && collider.isValid) {
        this.invoke(this.onTriggerEnter, collider);
        dispatchToListeners(this.gameObject, "onTriggerEnter", collider, this);
      }
    }

    if (go) {
      const count = (this._touchingObjects.get(go) ?? 0) + 1;
      this._touchingObjects.set(go, count);
      if (count === 1 && this._isTrigger && go.isValid) {
        this.invoke(this.onObjectTriggerEnter, go);
        dispatchToListeners(this.gameObject, "onObjectTriggerEnter", go, this);
      }
    }
  }

  /** @internal A shape of `other` stopped touching this collider's sensor body. */
  _triggerEnd(other: PhysicsShape): void {
    const collider = other.collider;
    const go = other.body.gameObject;
    if (collider) {
      const count = (this._touchingColliders.get(collider) ?? 0) - 1;
      const theirs = (collider._touchingColliders.get(this) ?? 0) - 1;
      if (theirs <= 0)
        collider._touchingColliders.delete(this);
      else
        collider._touchingColliders.set(this, theirs);

      if (count <= 0) {
        this._touchingColliders.delete(collider);
        if (this._isTrigger && this.gameObject?.isValid) {
          this.invoke(this.onTriggerExit, collider);
          dispatchToListeners(this.gameObject, "onTriggerExit", collider, this);
        }
      } else {
        this._touchingColliders.set(collider, count);
      }
    }

    if (go) {
      const count = (this._touchingObjects.get(go) ?? 0) - 1;
      if (count <= 0) {
        this._touchingObjects.delete(go);
        if (this._isTrigger && this.gameObject?.isValid) {
          this.invoke(this.onObjectTriggerExit, go);
          dispatchToListeners(this.gameObject, "onObjectTriggerExit", go, this);
        }
      } else {
        this._touchingObjects.set(go, count);
      }
    }
  }

  /** @internal Leave the current body, removing this collider's shapes (engine `DisconnectBody`). */
  _disconnect(): void {
    const body = this.physicsBody;
    this.destroyShapes();
    if (this._ownBody) {
      this._ownBody.remove();
      this._ownBody = null;
    }

    if (this._memberOf && body?.gameObject !== this.gameObject && body)
      body.world.removeCompoundMember(body, this.gameObject);

    this._memberOf = null;
    this._rigidbody = null;
    this._builtLocal = null;
  }

  /** Drop the current body and find one again (trigger state changed). */
  private _reconnect(): void {
    if (!this.active)
      return;

    this._disconnect();
    this._changeBody();
  }

  /** The nearest enabled Rigidbody on this object or an ancestor that has a body. */
  private findRigidbody(): Rigidbody | null {
    if (!rigidbodyType)
      return null;

    const rb = this.getComponentInParent(rigidbodyType, false, true);
    return rb?.physicsBody ? rb : null;
  }

  /** This collider's world transform relative to the body (unit body scale), keeping its own world scale. */
  private localToBody(body: PhysicsBody): Transform {
    const world = this.worldTransform;
    const bodyObject = body.gameObject;
    if (!bodyObject || bodyObject === this.gameObject)
      return new Transform(Vector3.zero, Rotation.identity, world.scale);

    const local = bodyObject.worldTransform.withScale(1).toLocal(world.withScale(1));
    return new Transform(local.position, local.rotation, world.scale);
  }

  /** Add shapes for `geometry` to `body` and configure them (engine `ConfigureShapes`). */
  private createShapes(body: PhysicsBody, geometry: ShapeGeometry[]): void {
    const tags = this.effectiveTags();
    for (const g of geometry) {
      const shape = body.addShape(g);
      shape.collider = this;
      shape.isTrigger = this._isTrigger;
      shape.friction = this._friction ?? -1;
      shape.elasticity = this._elasticity ?? -1;
      shape.rollingResistance = this._rollingResistance ?? -1;
      shape.surfaceVelocity = this._surfaceVelocity;
      shape.setTagsFrom(tags);
      const rb = this._rigidbody;
      if (rb) {
        shape.enableTouch = rb.collisionEventsEnabled;
        shape.enableTouchPersists = rb.collisionUpdateEventsEnabled;
      }

      this._shapes.push(shape);
    }

    this._applyFlags();
  }

  /** Remove this collider's shapes from its body. */
  private destroyShapes(): void {
    for (const shape of this._shapes)
      shape.remove();

    this._shapes = [];
  }

  /** Push {@link colliderFlags} onto the shapes. */
  private _applyFlags(): void {
    const ignoreTraces = (this._colliderFlags & ColliderFlags.IgnoreTraces) !== 0;
    const ignoreMass = (this._colliderFlags & ColliderFlags.IgnoreMass) !== 0;
    for (const shape of this._shapes) {
      shape.ignoreTraces = ignoreTraces;
      shape.hasNoMass = ignoreMass;
    }
  }

  /** This object's tags and every ancestor's (engine tags are inherited). */
  private effectiveTags(): string[] {
    const tags = new Set<string>();
    for (let go: GameObject | null = this.gameObject; go && !go.isScene; go = go.parent)
      for (const tag of go.tags)
        tags.add(tag);

    return [...tags];
  }

  /** Call a trigger callback field, logging instead of throwing. */
  private invoke<T>(callback: ((arg: T) => void) | null, arg: T): void {
    if (!callback)
      return;

    try {
      callback(arg);
    } catch (error) {
      Log.error(`${this.constructor.name} trigger callback threw`, error);
    }
  }
}

/** Whether two transforms are the same within float noise. */
function transformsMatch(a: Transform, b: Transform): boolean {
  return a.position.almostEqual(b.position, 1e-4) && a.rotation.almostEqual(b.rotation, 1e-6) && a.scale.almostEqual(b.scale, 1e-6);
}
