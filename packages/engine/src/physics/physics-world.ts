import { Log } from "../core/log.ts";
import { Time } from "../core/time.ts";
import type { Component } from "../core/component.ts";
import type { GameObject, TransformObserver } from "../core/gameobject.ts";
import type { Scene } from "../core/scene.ts";
import { Rotation } from "../math/rotation.ts";
import { Transform } from "../math/transform.ts";
import { Vector3 } from "../math/vector3.ts";
import { CONTACT_STRIDE, MOVE_STRIDE, type BackendWorld, type PhysicsBackend, type QueryFilter, type QueryHit, type QueryShape, type ShapeDef } from "./backend.ts";
import { CollisionRules } from "./collision-rules.ts";
import { BodySync, PhysicsBody, PhysicsBodyType } from "./physics-body.ts";
import type { PhysicsShape } from "./physics-shape.ts";
import { PhysicsTraceBuilder, PhysicsTraceResult, TraceShapeType, type PhysicsTraceRequest } from "./physics-trace.ts";
import { Physics } from "./runtime.ts";
import type { Collider } from "../components/physics/collider.ts";

/** Most distinct collider tag sets a world tells apart; later ones share the untagged class's rules. */
export const MAX_COLLISION_CLASSES = 96;

/** Where a contact happened (engine `PhysicsContact`). */
export interface PhysicsContact {
  /** World contact point. */
  point: Vector3;
  /** Contact normal, from this side towards the other. */
  normal: Vector3;
  /** Relative speed of the two bodies at contact, inches per second. */
  speed: number;
  /** Relative speed along the normal (the impact speed). */
  normalSpeed: number;
}

/** One side of a collision (engine `CollisionSource`). */
export interface CollisionSource {
  /** The body. */
  body: PhysicsBody;
  /** The shape that touched. */
  shape: PhysicsShape;
  /** The shape's collider, if any. */
  collider: Collider | null;
  /** The collider's GameObject, or the body's. */
  gameObject: GameObject | null;
  /** The shape is a trigger. */
  isTrigger: boolean;
}

/** A collision start or update (engine `Collision`). */
export interface Collision {
  /** This side. */
  self: CollisionSource;
  /** What it hit. */
  other: CollisionSource;
  /** Contact details. */
  contact: PhysicsContact;
}

/** A collision ending (engine `CollisionStop`). */
export interface CollisionStop {
  /** This side. */
  self: CollisionSource;
  /** What it stopped touching. */
  other: CollisionSource;
}

/** A shape pair whose begin event has been dispatched and whose end has not. */
interface TouchPair {
  /** {@link pairKey} of the shape ids. */
  key: string;
  /** First shape (the sensor, for sensor pairs). */
  a: PhysicsShape;
  /** Second shape. */
  b: PhysicsShape;
  /** A trigger overlap rather than a contact. */
  sensor: boolean;
}

/** Order-independent key for two shape ids (a string, since ids only grow and their product outgrows a double). */
function pairKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/** Whether a component has any ICollisionListener method. */
function isCollisionListener(c: Component): boolean {
  const l = c as unknown as Record<string, unknown>;
  return typeof l.onCollisionStart === "function" || typeof l.onCollisionUpdate === "function" || typeof l.onCollisionStop === "function";
}

/** Options for {@link PhysicsWorld}. */
export interface PhysicsWorldOptions {
  /** The scene this world simulates, if any. */
  scene?: Scene | null;
  /** Expected bodies, so the backend can size its tables. Default 65536. */
  maxBodies?: number;
  /** Gravity in inches per second squared. Default the engine's (0, 0, -850). */
  gravity?: Vector3;
  /** Collision rules. Default {@link CollisionRules.current}. */
  collisionRules?: CollisionRules;
  /** Backend. Default the one {@link Physics.init} loaded. */
  backend?: PhysicsBackend;
}

/** Per GameObject: the bodies that follow or drive it, told when gameplay moves it. */
export class PhysicsLink implements TransformObserver {
  /** Bodies whose GameObject this is (a Rigidbody's body, or colliders' own bodies). */
  readonly bodies: PhysicsBody[] = [];

  /** Bodies of an ancestor Rigidbody that hold shapes from colliders on this object. */
  readonly compoundBodies: PhysicsBody[] = [];

  /** This link installed the object's tag-change callback. */
  ownsTagHook = false;

  /** Link `gameObject`'s transform to bodies in `world`. */
  constructor(readonly world: PhysicsWorld, readonly gameObject: GameObject) {}

  /** Mark bodies dirty unless the world itself is writing this object's transform. */
  transformChanged(go: GameObject): void {
    const world = this.world;
    if (world._writing === go)
      return;

    for (const body of this.bodies) {
      body._transformDirty = true;
      world._dirty.add(body);
    }

    for (const body of this.compoundBodies) {
      // The whole body moving (its own object written by the world) leaves child offsets unchanged.
      if (world._writing !== null && world._writing === body.gameObject)
        continue;

      world._compoundChecks.add(body);
    }
  }

  /** Nothing follows this object any more. */
  get isEmpty(): boolean {
    return this.bodies.length === 0 && this.compoundBodies.length === 0;
  }
}

/**
 * A physics simulation (engine `PhysicsWorld`, engine/Sandbox.Engine/Systems/Physics/PhysicsWorld.cs), one per scene,
 * created on first use. Backend-agnostic: it owns the engine semantics (GameObject links, tag classes and collision
 * rules, trigger and collision dispatch, fixed-step interpolation, trace filters) and drives a {@link BackendWorld}
 * (Box3D) in batches - bodies and shapes are created on {@link flush} (before each step and
 * each trace), and each {@link step} reads every moved body from one array and every contact from a few event arrays.
 */
export class PhysicsWorld {
  /** The scene this world belongs to, if any. */
  readonly scene: Scene | null;

  /** Collision rules between tags. Changing them only affects tag sets first seen afterwards. */
  readonly collisionRules: CollisionRules;

  /** Multiplier on the collision steps per tick (engine `SubSteps`). */
  subSteps = 1;

  /** Write interpolated poses for rendering between fixed ticks. Off on dedicated servers. */
  interpolate = true;

  /** Steps taken. */
  stepCount = 0;

  /** Milliseconds the last {@link step} spent inside the backend. */
  lastStepMs = 0;

  /** Milliseconds the last {@link step} spent writing transforms and dispatching events. */
  lastSyncMs = 0;

  /** @internal The backend world. */
  readonly _backend: BackendWorld;

  /** @internal Bodies whose GameObject moved since the last flush. */
  readonly _dirty = new Set<PhysicsBody>();

  /** @internal Bodies whose child colliders may have moved relative to them. */
  readonly _compoundChecks = new Set<PhysicsBody>();

  /** @internal The GameObject the world is writing a transform to, so its own write is not seen as a teleport. */
  _writing: GameObject | null = null;

  /** Gravity in inches per second squared. */
  private gravityValue: Vector3;
  /** Set once {@link destroy} has run. */
  private destroyed = false;
  /** Bodies by slot; null for free slots. */
  private readonly slots: Array<PhysicsBody | null> = [];
  /** Slots to reuse. */
  private readonly freeSlots: number[] = [];
  /** Each slot's pose after the last step: position (inches) and rotation (xyzw). */
  private pose = new Float64Array(0);
  /** Each slot's pose before the last step, for interpolation. */
  private prevPose = new Float64Array(0);
  /** Slots written back by the last step, interpolated until the next. */
  private syncedSlots = new Int32Array(0);
  /** Entries used in {@link syncedSlots}. */
  private syncedCount = 0;
  /** Objects currently hold interpolated poses. */
  private interpolated = false;
  /** Bodies waiting for the next flush. */
  private readonly pendingBuild = new Set<PhysicsBody>();
  /** Keyframed bodies moved recently, whose velocity is cleared once they stop. */
  private readonly movedKinematic = new Set<PhysicsBody>();
  /** Transform observers by GameObject. */
  private readonly links = new Map<GameObject, PhysicsLink>();
  /** Every live shape by id, to resolve backend events and hits. */
  private readonly shapesById = new Map<number, PhysicsShape>();
  /** Tag class index by sorted tag key. */
  private readonly classKeys = new Map<string, number>();
  /** Each class's tags. */
  private readonly classTags: string[][] = [];
  /** Class masks of trace filters, by filter key (rebuilt when classes are added). */
  private readonly classMasks = new Map<string, Uint32Array>();
  /** Pairs touching now, by pair key. */
  private readonly touching = new Map<string, TouchPair>();
  /** Pair keys each shape takes part in. */
  private readonly shapePairs = new Map<number, Set<string>>();
  /** Reused hit list for traces. */
  private readonly hits: QueryHit[] = [];
  /** Warnings already logged. */
  private readonly warned = new Set<string>();

  /** Create a world on the given backend, or the one {@link Physics.init} loaded. */
  constructor(options: PhysicsWorldOptions = {}) {
    this.scene = options.scene ?? null;
    this.collisionRules = options.collisionRules ?? CollisionRules.current;
    this.gravityValue = options.gravity ?? new Vector3(0, 0, -850);
    const backend = options.backend ?? Physics.backend;
    this._backend = backend.createWorld({ gravity: this.gravityValue, maxBodies: options.maxBodies ?? 65536 });
    this.classFor([]);
  }

  /** Gravity in inches per second squared (engine default (0, 0, -850)). */
  get gravity(): Vector3 {
    return this.gravityValue;
  }

  set gravity(value: Vector3) {
    this.gravityValue = value;
    this._backend.setGravity(value);
  }

  /** Bodies in the world, built or pending. */
  get bodyCount(): number {
    return this.slots.length - this.freeSlots.length;
  }

  /** Bodies the backend is simulating (awake, non-static). */
  get activeBodyCount(): number {
    return this._backend.awakeBodyCount;
  }

  /** A new trace against this world (engine `PhysicsWorld.Trace`). */
  get trace(): PhysicsTraceBuilder {
    return new PhysicsTraceBuilder(this);
  }

  /** Create a body. Add shapes, then it is built on the next flush (engine `PhysicsWorld.CreateBody`). */
  createBody(type: PhysicsBodyType = PhysicsBodyType.Dynamic, gameObject: GameObject | null = null, component: Component | null = null): PhysicsBody {
    const slot = this.freeSlots.pop() ?? this.slots.length;
    if (slot * 7 >= this.pose.length)
      this.growSlots(Math.max(256, slot * 2 + 1));

    const body = new PhysicsBody(this, slot, type);
    body.gameObject = gameObject;
    body.component = component;
    this.slots[slot] = body;
    if (gameObject)
      this.linkFor(gameObject).bodies.push(body);

    this._updateSyncState(body);
    this.pendingBuild.add(body);
    return body;
  }

  /** Register `body` as holding shapes from colliders on `gameObject`, which is not the body's own object. */
  addCompoundMember(body: PhysicsBody, gameObject: GameObject): void {
    const link = this.linkFor(gameObject);
    if (!link.compoundBodies.includes(body))
      link.compoundBodies.push(body);
  }

  /** Undo {@link addCompoundMember}. */
  removeCompoundMember(body: PhysicsBody, gameObject: GameObject): void {
    const link = this.links.get(gameObject);
    if (!link)
      return;

    const index = link.compoundBodies.indexOf(body);
    if (index >= 0)
      link.compoundBodies.splice(index, 1);

    this.releaseLink(link);
  }

  /**
   * Push pending changes to the backend in one batch: colliders that moved relative to their body, new and changed
   * bodies and shapes, {@link BackendWorld.commit}, then teleports. Runs before every step and trace. `forStep` also
   * drives keyframed bodies toward their objects over the coming step and stops ones that did not move.
   */
  flush(forStep = false): void {
    if (this.destroyed)
      return;

    if (this._compoundChecks.size > 0) {
      for (const body of this._compoundChecks)
        if (body.isValid)
          this.refreshOwnerShapes(body);

      this._compoundChecks.clear();
    }

    if (this.pendingBuild.size > 0) {
      for (const body of this.pendingBuild)
        if (body.isValid)
          this.build(body);

      this.pendingBuild.clear();
    }

    this._backend.commit();

    if (this._dirty.size > 0) {
      for (const body of this._dirty) {
        if (!body.isValid || !body.gameObject) {
          this._dirty.delete(body);
          continue;
        }

        if (body.bodyType === PhysicsBodyType.Keyframed && !forStep)
          continue;

        this._dirty.delete(body);
        body._transformDirty = false;
        this.followObject(body, forStep);
      }

      // A rescale rebuilt shapes.
      if (this.pendingBuild.size > 0)
        this.flush(forStep);
    }

    if (forStep && this.movedKinematic.size > 0) {
      for (const body of this.movedKinematic) {
        if (!body._movedLastStep && body.isValid) {
          this._backend.setVelocity(body._slot, Vector3.zero, Vector3.zero);
          this.movedKinematic.delete(body);
        }

        body._movedLastStep = false;
      }
    }
  }

  /**
   * Advance the simulation by `delta` seconds: flush, step the backend, write every moved body back to its GameObject
   * and dispatch trigger and collision events.
   */
  step(delta: number): void {
    if (this.destroyed || delta <= 0)
      return;

    this.restoreInterpolated();
    this.flush(true);
    const steps = Math.max(1, Math.round(delta * 60)) * Math.max(1, this.subSteps);
    const started = performance.now();
    this._backend.step(delta, steps);
    const stepped = performance.now();
    this.stepCount++;
    this.readMoves();
    this.dispatchEvents();
    this.lastStepMs = stepped - started;
    this.lastSyncMs = performance.now() - stepped;
  }

  /**
   * Write each recently moved body's pose blended between its last two steps by `alpha` (0-1) to its GameObject, for
   * rendering. The exact pose is restored before the next frame and fixed tick.
   */
  interpolateTransforms(alpha: number): void {
    if (!this.interpolate || this.syncedCount === 0)
      return;

    const pose = this.pose;
    const prev = this.prevPose;
    const t = Math.min(1, Math.max(0, alpha));
    for (let i = 0; i < this.syncedCount; i++) {
      const slot = this.syncedSlots[i];
      const body = this.slots[slot];
      if (!body || body._transformDirty || body._sync !== BodySync.WriteObject)
        continue;

      const o = slot * 7;
      let qx = pose[o + 3], qy = pose[o + 4], qz = pose[o + 5], qw = pose[o + 6];
      const px = prev[o + 3], py = prev[o + 4], pz = prev[o + 5], pw = prev[o + 6];
      const sign = px * qx + py * qy + pz * qz + pw * qw < 0 ? -1 : 1;
      qx = px + (qx * sign - px) * t;
      qy = py + (qy * sign - py) * t;
      qz = pz + (qz * sign - pz) * t;
      qw = pw + (qw * sign - pw) * t;
      const length = Math.hypot(qx, qy, qz, qw) || 1;
      this.writeObject(body,
        prev[o] + (pose[o] - prev[o]) * t,
        prev[o + 1] + (pose[o + 1] - prev[o + 1]) * t,
        prev[o + 2] + (pose[o + 2] - prev[o + 2]) * t,
        qx / length, qy / length, qz / length, qw / length);
    }

    this.interpolated = true;
  }

  /** Put interpolated objects back on their exact simulated pose (before gameplay reads them). */
  restoreInterpolated(): void {
    if (!this.interpolated)
      return;

    this.interpolated = false;
    const pose = this.pose;
    for (let i = 0; i < this.syncedCount; i++) {
      const slot = this.syncedSlots[i];
      const body = this.slots[slot];
      if (!body || body._transformDirty || body._sync !== BodySync.WriteObject)
        continue;

      const o = slot * 7;
      this.writeObject(body, pose[o], pose[o + 1], pose[o + 2], pose[o + 3], pose[o + 4], pose[o + 5], pose[o + 6]);
    }
  }

  /** Free the backend world. The world is unusable afterwards. */
  destroy(): void {
    if (this.destroyed)
      return;

    for (const body of this.slots)
      body?.remove();

    for (const link of this.links.values()) {
      if (link.gameObject._transformObserver === link)
        link.gameObject._transformObserver = null;
      if (link.ownsTagHook)
        link.gameObject.tags.onChanged = undefined;
    }

    this.links.clear();
    this._backend.destroy();
    this.destroyed = true;
  }

  /** @internal Queue a body for the next flush. */
  _queueBuild(body: PhysicsBody): void {
    this.pendingBuild.add(body);
  }

  /** @internal A shape was added to a body. */
  _shapeAdded(shape: PhysicsShape): void {
    this.shapesById.set(shape.id, shape);
    this.pendingBuild.add(shape.body);
  }

  /** @internal A shape is being removed: end its contacts (firing exits) and drop it from the backend. */
  _shapeRemoved(shape: PhysicsShape): void {
    this.purgeShape(shape);
    if (shape._created && shape.body._created)
      this._backend.destroyShape(shape.id);

    shape._created = false;
    this.shapesById.delete(shape.id);
  }

  /** @internal A keyframed body was moved explicitly; clear its velocity once it stops. */
  _kinematicMoved(body: PhysicsBody): void {
    body._movedLastStep = true;
    this.movedKinematic.add(body);
  }

  /** @internal Re-evaluate whether stepping writes `body` back to its object. */
  _updateSyncState(body: PhysicsBody): void {
    const owner = body.component as { _syncsFromPhysics?: boolean } | null;
    body._sync = body.bodyType === PhysicsBodyType.Dynamic && owner?._syncsFromPhysics === true ? BodySync.WriteObject : BodySync.None;
  }

  /** @internal A component was added to the scene; a collision listener turns on contact events for its body. */
  _componentAdded(component: Component): void {
    if (!isCollisionListener(component))
      return;

    for (let go: GameObject | null = component.gameObject; go; go = go.parent) {
      const link = this.links.get(go);
      const body = link?.bodies[0] ?? link?.compoundBodies[0];
      if (!body)
        continue;

      this.setEvents(body, true);
      return;
    }
  }

  /** @internal Remove a body: end its contacts (firing exits), destroy the backend body, free its slot. */
  _removeBody(body: PhysicsBody): void {
    for (const shape of body.shapes) {
      this.purgeShape(shape);
      this.shapesById.delete(shape.id);
      shape._created = false;
    }

    if (body._created)
      this._backend.destroyBody(body._slot);

    body._created = false;
    this.pendingBuild.delete(body);
    this._dirty.delete(body);
    this._compoundChecks.delete(body);
    this.movedKinematic.delete(body);
    if (body.gameObject) {
      const link = this.links.get(body.gameObject);
      if (link) {
        const index = link.bodies.indexOf(body);
        if (index >= 0)
          link.bodies.splice(index, 1);

        this.releaseLink(link);
      }
    }

    for (const link of [...this.links.values()]) {
      const index = link.compoundBodies.indexOf(body);
      if (index >= 0) {
        link.compoundBodies.splice(index, 1);
        this.releaseLink(link);
      }
    }

    this.slots[body._slot] = null;
    this.freeSlots.push(body._slot);
  }

  /** @internal Reset a body's interpolation history to `transform` (after a teleport). */
  _resetInterpolation(body: PhysicsBody, transform: Transform): void {
    this.storePose(body._slot, transform.position, transform.rotation);
  }

  /** @internal Run a trace request against the backend and resolve hits to bodies and shapes. */
  _runTrace(request: PhysicsTraceRequest, all: boolean): PhysicsTraceResult[] {
    if (this.destroyed)
      return all ? [] : [PhysicsTraceResult.miss(request)];

    this.flush(false);
    const filter = this.queryFilter(request);
    const hits = this.hits;
    hits.length = 0;
    const s = request.start;
    const translation = request.end.sub(s);
    if (request.shape === TraceShapeType.Ray)
      this._backend.castRay(s, translation, filter, all, hits);
    else
      this._backend.castShape(s, request.rotation, this.queryShape(request), translation, filter, all, hits);

    const results: PhysicsTraceResult[] = [];
    for (const hit of hits) {
      const body = this.slots[hit.slot];
      if (!body)
        continue;

      const f = hit.fraction;
      const end = request.shape === TraceShapeType.Ray ? hit.point : new Vector3(s.x + translation.x * f, s.y + translation.y * f, s.z + translation.z * f);
      results.push(PhysicsTraceResult.hit(request, f, end, hit.point, hit.normal, body, this.shapesById.get(hit.shapeId) ?? null, hit.startedSolid));
    }

    if (all)
      return results;

    return [results[0] ?? PhysicsTraceResult.miss(request)];
  }

  /** The {@link PhysicsLink} for an object, installing it as the object's transform observer. */
  private linkFor(go: GameObject): PhysicsLink {
    let link = this.links.get(go);
    if (!link) {
      link = new PhysicsLink(this, go);
      this.links.set(go, link);
      go._transformObserver = link;
      if (!go.tags.onChanged) {
        const target = link;
        go.tags.onChanged = () => this.tagsChanged(target);
        link.ownsTagHook = true;
      }

      // Cache the world transform so later changes, including an ancestor's, reach the observer.
      void go.worldTransform;
    }

    return link;
  }

  /** Drop an empty link. */
  private releaseLink(link: PhysicsLink): void {
    if (!link.isEmpty)
      return;

    this.links.delete(link.gameObject);
    if (link.gameObject._transformObserver === link)
      link.gameObject._transformObserver = null;

    if (link.ownsTagHook)
      link.gameObject.tags.onChanged = undefined;
  }

  /** An object's tags changed: re-tag the shapes of every collider on its bodies (tags are inherited downwards). */
  private tagsChanged(link: PhysicsLink): void {
    const colliders = new Set<Collider>();
    for (const body of [...link.bodies, ...link.compoundBodies])
      for (const shape of body.shapes)
        if (shape.collider)
          colliders.add(shape.collider);

    for (const collider of colliders)
      collider._refreshTags();
  }

  /** Make a body follow its object after gameplay moved it. */
  private followObject(body: PhysicsBody, forStep: boolean): void {
    const world = body.gameObject!.worldTransform;
    if (body._builtScale && !body._builtScale.almostEqual(world.scale, 1e-5)) {
      body._builtScale = world.scale;
      this.refreshOwnerShapes(body);
    }

    if (!body._created)
      return;

    switch (body.bodyType) {
      case PhysicsBodyType.Static:
        this._backend.setTransform(body._slot, world.position, world.rotation, false);
        break;

      case PhysicsBodyType.Dynamic:
        this._backend.setTransform(body._slot, world.position, world.rotation, true);
        this.storePose(body._slot, world.position, world.rotation);
        break;

      case PhysicsBodyType.Keyframed:
        if (forStep) {
          this._backend.moveKinematic(body._slot, world.position, world.rotation, Math.max(Time.delta, 1e-4));
          this._kinematicMoved(body);
        }
        break;
    }
  }

  /** Ask the colliders that own shapes on `body` to recompute them (their objects moved or rescaled). */
  private refreshOwnerShapes(body: PhysicsBody): void {
    const owners = new Set<Collider>();
    for (const shape of body.shapes)
      if (shape.collider)
        owners.add(shape.collider);

    for (const collider of owners)
      collider._updateShape();
  }

  /** Create a pending body in the backend and push its new and changed shapes. */
  private build(body: PhysicsBody): void {
    if (!body._created) {
      const world = body.gameObject?.worldTransform ?? Transform.identity;
      body._builtScale = world.scale;
      body._transformDirty = false;
      this._dirty.delete(body);
      body._events = !!body.gameObject && this.hasListener(body.gameObject);
      this._backend.createBody(body._slot, body._bodyDef(world.position, world.rotation));
      body._created = true;
      this.storePose(body._slot, world.position, world.rotation);
    }

    for (const shape of body.shapes) {
      if (!shape._created) {
        this._backend.createShape(body._slot, shape.id, this.shapeDef(shape));
        shape._created = true;
        shape._dirty = false;
      } else if (shape._dirty) {
        this._backend.updateShape(shape.id, this.shapeDef(shape));
        shape._dirty = false;
      }
    }
  }

  /** A shape's backend settings. */
  private shapeDef(shape: PhysicsShape): ShapeDef {
    return {
      geometry: shape.geometry,
      density: shape.hasNoMass ? 1e-6 : 2000,
      friction: shape.friction >= 0 ? shape.friction : 0.8,
      restitution: shape.elasticity >= 0 ? shape.elasticity : 0.05,
      isSensor: shape.isTrigger,
      enableContactEvents: shape.body._events && shape.enableTouch,
      collisionClass: this.classFor([...shape.tags]),
      ignoreTraces: shape.ignoreTraces,
    };
  }

  /** Turn contact events on for a body's shapes. */
  private setEvents(body: PhysicsBody, events: boolean): void {
    if (body._events === events)
      return;

    body._events = events;
    for (const shape of body.shapes)
      body._shapeChanged(shape);
  }

  /** The tag class for a tag set, registering it and its collision rules against every other class on first use. */
  private classFor(tags: string[]): number {
    tags.sort();
    const key = tags.join(",");
    const existing = this.classKeys.get(key);
    if (existing !== undefined)
      return existing;

    const index = this.classTags.length;
    if (index >= MAX_COLLISION_CLASSES) {
      this.warnOnce("classes", `More than ${MAX_COLLISION_CLASSES} distinct collider tag sets; extra ones use the untagged rules`);
      return 0;
    }

    this.classKeys.set(key, index);
    this.classTags.push(tags);
    for (let other = 0; other <= index; other++)
      this._backend.setClassRule(index, other, this.collisionRules.getCollisionRuleForSets(tags, this.classTags[other]));

    this.classMasks.clear();
    return index;
  }

  /** The backend filter for a trace: tag filters as a class mask, object sets, triggers and ignored objects. */
  private queryFilter(request: PhysicsTraceRequest): QueryFilter {
    const key = `${request.tagRequire.join(",")}|${request.tagAny.join(",")}|${request.tagExclude.join(",")}`;
    let mask = this.classMasks.get(key);
    if (!mask) {
      mask = new Uint32Array(Math.ceil(MAX_COLLISION_CLASSES / 32));
      for (let c = 0; c < this.classTags.length; c++)
        if (tagsPass(this.classTags[c], request))
          mask[c >> 5] |= 1 << (c & 31);

      this.classMasks.set(key, mask);
    }

    const m = request.objectSetMask;
    const ignoreBodies: number[] = [];
    const ignoreShapes: number[] = [];
    if (request.body)
      ignoreBodies.push(request.body._slot);

    if (request.ignoreObjects.length > 0 || request.ignoreHierarchies.length > 0) {
      const visit = (go: GameObject): void => {
        const link = this.links.get(go);
        if (!link)
          return;

        for (const body of link.bodies)
          ignoreBodies.push(body._slot);

        for (const body of link.compoundBodies)
          for (const shape of body.shapes)
            if (shape.collider?.gameObject === go)
              ignoreShapes.push(shape.id);
      };

      for (const go of request.ignoreObjects)
        visit(go);

      for (const root of request.ignoreHierarchies)
        root.traverse((go) => {
          visit(go);
        });
    }

    return {
      classMask: mask,
      motions: ((m & 1) ? 0 : 1) | ((m & 4) ? 0 : 2) | ((m & 2) ? 0 : 4),
      sensors: request.triggerFilter as 0 | 1 | 2,
      ignoreBodies,
      ignoreShapes,
    };
  }

  /** The backend sweep shape for a trace. */
  private queryShape(request: PhysicsTraceRequest): QueryShape {
    const s = request.shape;
    const type = s === TraceShapeType.Sphere ? "sphere" : s === TraceShapeType.Box ? "box" : s === TraceShapeType.Capsule ? "capsule" : s === TraceShapeType.Cylinder ? "cylinder" : "body";
    return { type, radius: request.radius, topRadius: request.topRadius, a: request.mins, b: request.maxs, bodySlot: request.body?._slot ?? -1 };
  }

  /** After a step: copy every moved body from the backend's move array and write it to its GameObject. */
  private readMoves(): void {
    const out = this._backend.output;
    const moves = out.moves;
    const pose = this.pose;
    const prev = this.prevPose;
    if (this.syncedSlots.length < out.moveCount)
      this.syncedSlots = new Int32Array(Math.max(out.moveCount, this.syncedSlots.length * 2));

    let count = 0;
    for (let i = 0; i < out.moveCount; i++) {
      const m = i * MOVE_STRIDE;
      const slot = moves[m];
      const body = this.slots[slot];
      if (!body || body._sync !== BodySync.WriteObject)
        continue;

      const o = slot * 7;
      for (let k = 0; k < 7; k++) {
        prev[o + k] = pose[o + k];
        pose[o + k] = moves[m + 1 + k];
      }

      this.syncedSlots[count++] = slot;
      if (!body._transformDirty)
        this.writeObject(body, pose[o], pose[o + 1], pose[o + 2], pose[o + 3], pose[o + 4], pose[o + 5], pose[o + 6]);
    }

    this.syncedCount = count;
  }

  /** After a step: turn the backend's sensor and contact event arrays into trigger and collision callbacks. */
  private dispatchEvents(): void {
    const out = this._backend.output;
    for (let i = 0; i < out.sensorBeginCount; i++) {
      const sensor = this.shapesById.get(out.sensorBegin[i * 2]);
      const visitor = this.shapesById.get(out.sensorBegin[i * 2 + 1]);
      if (sensor && visitor && this.addPair(sensor, visitor, true))
        sensor.collider?._triggerBegin(visitor);
    }

    for (let i = 0; i < out.sensorEndCount; i++) {
      const pair = this.touching.get(pairKey(out.sensorEnd[i * 2], out.sensorEnd[i * 2 + 1]));
      if (pair)
        this.endPair(pair);
    }

    const c = out.contactBegin;
    for (let i = 0; i < out.contactBeginCount; i++) {
      const o = i * CONTACT_STRIDE;
      const a = this.shapesById.get(c[o]);
      const b = this.shapesById.get(c[o + 1]);
      if (!a || !b || !this.addPair(a, b, false))
        continue;

      const point = new Vector3(c[o + 2], c[o + 3], c[o + 4]);
      const normal = new Vector3(c[o + 5], c[o + 6], c[o + 7]);
      for (const [self, other, n] of [[a, b, normal], [b, a, normal.neg()]] as const) {
        const owner = self.body.gameObject;
        if (self.body._events && self.enableTouch && owner?.isValid)
          dispatchToListeners(owner, "onCollisionStart", { self: source(self), other: source(other), contact: { point, normal: n, speed: c[o + 9], normalSpeed: c[o + 8] } });
      }
    }

    for (let i = 0; i < out.contactEndCount; i++) {
      const pair = this.touching.get(pairKey(out.contactEnd[i * 2], out.contactEnd[i * 2 + 1]));
      if (pair)
        this.endPair(pair);
    }
  }

  /** Track a new pair; false when it was already touching. */
  private addPair(a: PhysicsShape, b: PhysicsShape, sensor: boolean): boolean {
    const key = pairKey(a.id, b.id);
    if (this.touching.has(key))
      return false;

    this.touching.set(key, { key, a, b, sensor });
    for (const id of [a.id, b.id]) {
      let keys = this.shapePairs.get(id);
      if (!keys) {
        keys = new Set();
        this.shapePairs.set(id, keys);
      }

      keys.add(key);
    }

    return true;
  }

  /** Stop tracking a pair and fire its trigger exit or collision stop. */
  private endPair(pair: TouchPair): void {
    this.touching.delete(pair.key);
    this.shapePairs.get(pair.a.id)?.delete(pair.key);
    this.shapePairs.get(pair.b.id)?.delete(pair.key);
    if (pair.sensor) {
      pair.a.collider?._triggerEnd(pair.b);
      return;
    }

    for (const [self, other] of [[pair.a, pair.b], [pair.b, pair.a]] as const) {
      const owner = self.body.gameObject;
      if (self.body._events && self.enableTouch && owner?.isValid)
        dispatchToListeners(owner, "onCollisionStop", { self: source(self), other: source(other) });
    }
  }

  /** A shape is going away: end every pair it is in. */
  private purgeShape(shape: PhysicsShape): void {
    const keys = this.shapePairs.get(shape.id);
    if (!keys)
      return;

    this.shapePairs.delete(shape.id);
    for (const key of [...keys]) {
      const pair = this.touching.get(key);
      if (pair)
        this.endPair(pair);
    }
  }

  /** Whether `go` or a descendant has a collision listener component. */
  private hasListener(go: GameObject): boolean {
    let found = false;
    go.traverse((child) => {
      if (found)
        return false;

      for (const c of child.components)
        if (isCollisionListener(c)) {
          found = true;
          return false;
        }

      return undefined;
    });

    return found;
  }

  /** Record a pose as both current and previous (no interpolation across it). */
  private storePose(slot: number, position: Vector3, rotation: Rotation): void {
    const o = slot * 7;
    const pose = this.pose, prev = this.prevPose;
    prev[o] = pose[o] = position.x;
    prev[o + 1] = pose[o + 1] = position.y;
    prev[o + 2] = pose[o + 2] = position.z;
    prev[o + 3] = pose[o + 3] = rotation.x;
    prev[o + 4] = pose[o + 4] = rotation.y;
    prev[o + 5] = pose[o + 5] = rotation.z;
    prev[o + 6] = pose[o + 6] = rotation.w;
  }

  /** Set a body's GameObject world pose (keeping its scale) without it reading as a teleport. */
  private writeObject(body: PhysicsBody, x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number): void {
    const go = body.gameObject;
    if (!go)
      return;

    this._writing = go;
    try {
      const parent = go.parent;
      const position = new Vector3(x, y, z);
      const rotation = new Rotation(qx, qy, qz, qw);
      if (!parent || parent.isScene)
        go.localTransform = new Transform(position, rotation, go.localScale);
      else
        go.worldTransform = new Transform(position, rotation, go.worldScale);

      void go.worldTransform;
    } finally {
      this._writing = null;
    }
  }

  /** Grow the per-slot pose arrays. */
  private growSlots(capacity: number): void {
    const pose = new Float64Array(capacity * 7);
    pose.set(this.pose);
    this.pose = pose;
    const prev = new Float64Array(capacity * 7);
    prev.set(this.prevPose);
    this.prevPose = prev;
  }

  /** Log once per world. */
  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key))
      return;

    this.warned.add(key);
    Log.warning(message);
  }
}

/** Engine trace tag semantics: every required tag, at least one of the any-tags, none of the excluded. */
function tagsPass(tags: readonly string[], request: PhysicsTraceRequest): boolean {
  for (const tag of request.tagRequire)
    if (!tags.includes(tag))
      return false;

  if (request.tagAny.length > 0 && !request.tagAny.some((t) => tags.includes(t)))
    return false;

  for (const tag of request.tagExclude)
    if (tags.includes(tag))
      return false;

  return true;
}

/** A shape as one side of a collision. */
function source(shape: PhysicsShape): CollisionSource {
  const collider = shape.collider;
  return {
    body: shape.body,
    shape,
    collider,
    gameObject: collider?.isValid ? collider.gameObject : shape.body.gameObject,
    isTrigger: shape.isTrigger,
  };
}

/** Call `method` on every active component in `root` and its descendants that implements it (engine `ExecuteEnabledInSelfAndDescendants`). */
export function dispatchToListeners(root: GameObject, method: string, arg: unknown, self?: unknown): void {
  const targets: Array<Record<string, unknown>> = [];
  root.traverse((go) => {
    if (!go.active)
      return false;

    for (const c of go.components) {
      const listener = c as unknown as Record<string, unknown>;
      if (c.active && typeof listener[method] === "function" && !(listener as { _isCollider?: boolean })._isCollider)
        targets.push(listener);
    }

    return undefined;
  });

  for (const target of targets) {
    try {
      (target[method] as (a: unknown, b?: unknown) => void)(arg, self);
    } catch (error) {
      Log.error(`${target.constructor.name}.${method} threw`, error);
    }
  }
}
