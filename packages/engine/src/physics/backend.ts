import type { Rotation } from "../math/rotation.ts";
import type { Vector3 } from "../math/vector3.ts";
import type { CollisionRulesResult } from "./collision-rules.ts";
import type { ShapeGeometry } from "./physics-shape.ts";

/**
 * The seam between the engine-facing physics layer (components, PhysicsWorld, Scene.Trace, trigger and collision events,
 * fixed-step interpolation) and the library that simulates. Shaped after Box3D's C API, which `box3d/box3d-backend.ts`
 * implements over a thin C batch wrapper (native/box3d). Register another backend in `runtime.ts`; `Physics.init("box3d")` or `VAST_PHYSICS_BACKEND=box3d` selects it, and the physics tests and
 * `tools/bench/physics-bench.ts --backend` run against whichever is selected.
 *
 * Units. Everything crossing this interface is engine units: inches, inches per second, radians, radians per second,
 * kilograms, kg/m³ for density. Box3D is tuned for metres, so backends convert (x 0.0254) at the boundary -
 * ideally inside the native wrapper, so bulk arrays are filled already converted.
 *
 * Identity and lifetime. The caller owns the ids. A body is its integer `slot` (dense, reused after
 * {@link BackendWorld.destroyBody}); a shape is its integer `shapeId` (process-unique, only grows, fits in int32 and
 * in a wasm32 `void*`). Backends keep their own tables (slot -> b3BodyId, shapeId -> b3ShapeId; Box3D stores the slot
 * as body user data and the shape id as shape user data) so JS never holds native handles. Order of calls: createBody,
 * then createShape for each shape (several bodies and shapes are created back to back during a flush), then
 * {@link BackendWorld.commit}; mutations may be queued until commit or step. Destroying a body destroys its shapes;
 * the caller already treats their contacts as ended, so end events for destroyed shapes may be reported or dropped.
 * Static and kinematic bodies are moved by the caller (setTransform / moveKinematic); dynamic ones report every move.
 *
 * Per-step data ({@link StepOutput}). After `step` the caller reads, in one pass each: `moves` (stride
 * {@link MOVE_STRIDE}: slot, px, py, pz, qx, qy, qz, qw, fellAsleep - Box3D's b3BodyMoveEvent array, dynamic bodies
 * that moved this step plus the step they fell asleep), `sensorBegin`/`sensorEnd` (int pairs: sensor shape id, visitor
 * shape id - b3SensorEvents), `contactBegin` (stride {@link CONTACT_STRIDE}: shape A, shape B, point xyz, normal xyz
 * from A to B, approach speed, relative speed - b3ContactBeginTouchEvent plus its manifold) and `contactEnd` (int pairs).
 * Arrays are fixed-stride typed arrays so a WASM backend can hand out views over its own memory; they stay valid
 * until the next step or mutation. Event semantics follow Box3D: no end events while bodies sleep, an end event when a
 * pair separates (or when changing a body's type or filter drops the contact), contact events only for pairs where a
 * shape has `enableContactEvents`, sensor events for every shape overlapping a sensor shape (visitors need
 * b3ShapeDef.enableSensorEvents on, so a Box3D wrapper turns it on for all shapes).
 *
 * Collision rules. Shapes carry a `collisionClass` (the caller's index for a tag set, below MAX_COLLISION_CLASSES).
 * `setClassRule(a, b, rule)` fills a symmetric class x class table: Ignore drops the pair, Trigger makes it a sensor
 * contact (no response), Collide is normal. Box3D: keep the table in the wrapper and apply it in the custom filter
 * callback (b3World_SetCustomFilterCallback; shapes enable custom filtering) and, for Trigger, the pre-solve callback -
 * both run in C, never in JS.
 *
 * Queries. One call per trace: `castRay` / `castShape` with a {@link QueryFilter} (class bitmask, body motions, sensor
 * mode, ignored body slots and shape ids) returning hits nearest first, closest only unless `all`. Filtering happens
 * natively (Box3D: the b3CastResultFcn checks the shape's class bit, body type, sensor flag and ignore lists in the
 * wrapper and returns the clip fraction), so the boundary is crossed once per trace, not once per candidate.
 * Swept shapes are point clouds plus radius, which is exactly b3ShapeProxy: sphere = 1 point + r, capsule = 2 points
 * + r, box = 8 corners (rotated), cylinder/cone = two rings; "body" sweeps each of a body's convex shapes.
 */
export interface PhysicsBackend {
  /** Name for logs ("box3d"). */
  readonly name: string;

  /** Load the native module (WASM compile). Called once by `Physics.init`. */
  load(): Promise<void>;

  /** Create a world (b3CreateWorld). Only valid after {@link load}. */
  createWorld(def: WorldDef): BackendWorld;
}

/** World creation settings (b3WorldDef). */
export interface WorldDef {
  /** Gravity, inches per second squared. */
  gravity: Vector3;
  /** Expected body count, so the backend can size its tables (b3Capacity). */
  maxBodies: number;
}

/** How a body moves; numbered like the engine's PhysicsBodyType and Box3D's b3BodyType. */
export const enum BodyMotion {
  /** b3_staticBody. */
  Static = 0,
  /** b3_kinematicBody (engine keyframed). */
  Kinematic = 1,
  /** b3_dynamicBody. */
  Dynamic = 2,
}

/** Bits of {@link BodyDef.locks} (engine PhysicsLock; Box3D motion-lock joint or fixed rotation). */
export const enum BodyLock {
  /** No movement along world X. */
  X = 1,
  /** No movement along world Y. */
  Y = 2,
  /** No movement along world Z. */
  Z = 4,
  /** No rotation about X (roll). */
  Roll = 8,
  /** No rotation about Y (pitch). */
  Pitch = 16,
  /** No rotation about Z (yaw). */
  Yaw = 32,
}

/** Body creation settings (b3BodyDef plus the engine's mass overrides). */
export interface BodyDef {
  /** Static, kinematic or dynamic. */
  motion: BodyMotion;
  /** Initial world position of the body origin. */
  position: Vector3;
  /** Initial world rotation. */
  rotation: Rotation;
  /** Initial linear velocity. */
  linearVelocity: Vector3;
  /** Initial angular velocity. */
  angularVelocity: Vector3;
  /** Linear damping. */
  linearDamping: number;
  /** Angular damping. */
  angularDamping: number;
  /** Gravity multiplier (0 disables gravity). */
  gravityScale: number;
  /** Sleep speed threshold, inches per second (b3BodyDef.sleepThreshold). */
  sleepThreshold: number;
  /** Start awake. */
  isAwake: boolean;
  /** Continuous collision against dynamic bodies too (b3BodyDef.isBullet, engine EnhancedCcd). */
  isBullet: boolean;
  /** {@link BodyLock} bits. */
  locks: number;
  /** Mass in kilograms, or 0 to compute it from the shapes. */
  mass: number;
  /** Multiplier on the computed rotational inertia. */
  inertiaScale: number;
  /** Centre of mass in body space, or null to compute it from the shapes. */
  massCenter: Vector3 | null;
}

/** Shape creation settings (b3ShapeDef). */
export interface ShapeDef {
  /** Geometry in the body's space. */
  geometry: ShapeGeometry;
  /** Density, kg/m³ (engine surfaces use 2000 by default). */
  density: number;
  /** Friction coefficient. */
  friction: number;
  /** Restitution. */
  restitution: number;
  /** Overlap events only, no response (b3ShapeDef.isSensor). */
  isSensor: boolean;
  /** Report contact begin/end for this shape (b3ShapeDef.enableContactEvents). */
  enableContactEvents: boolean;
  /** Tag class, an index into the collision rule table set with {@link BackendWorld.setClassRule}. */
  collisionClass: number;
  /** Never returned by queries (engine ColliderFlags.IgnoreTraces). */
  ignoreTraces: boolean;
}

/**
 * Per-step results the backend fills after {@link BackendWorld.step}, read by the caller in one pass. Array layouts are
 * fixed strides so a WASM backend can expose views over its own memory instead of copying.
 */
export interface StepOutput {
  /**
   * Moved bodies (b3World_GetBodyEvents): stride {@link MOVE_STRIDE} - slot, position xyz (inches), rotation xyzw,
   * fell-asleep flag (0/1). Only simulated (dynamic) bodies are reported.
   */
  moves: Float64Array;
  /** Entries in {@link moves}. */
  moveCount: number;
  /** Sensor begin events (b3World_GetSensorEvents): pairs of sensor shape id, visitor shape id. */
  sensorBegin: Int32Array;
  /** Pairs in {@link sensorBegin}. */
  sensorBeginCount: number;
  /** Sensor end events: pairs of sensor shape id, visitor shape id. */
  sensorEnd: Int32Array;
  /** Pairs in {@link sensorEnd}. */
  sensorEndCount: number;
  /**
   * Contact begin events (b3World_GetContactEvents plus each contact's manifold): stride {@link CONTACT_STRIDE} -
   * shape A id, shape B id, point xyz (inches), normal xyz (A towards B), approach speed, relative speed.
   */
  contactBegin: Float64Array;
  /** Entries in {@link contactBegin}. */
  contactBeginCount: number;
  /** Contact end events: pairs of shape A id, shape B id. */
  contactEnd: Int32Array;
  /** Pairs in {@link contactEnd}. */
  contactEndCount: number;
}

/** Floats per move event. */
export const MOVE_STRIDE = 9;

/** Floats per contact begin event. */
export const CONTACT_STRIDE = 10;

/** Which shapes a query may return (b3QueryFilter plus the engine's tag, trigger and object-set filters). */
export interface QueryFilter {
  /** Bit per tag class: shapes whose class bit is clear are skipped. */
  classMask: Uint32Array;
  /** Body motions to include: bit 0 static, bit 1 kinematic, bit 2 dynamic. */
  motions: number;
  /** 0 skips sensors, 1 includes them, 2 returns only sensors. */
  sensors: 0 | 1 | 2;
  /** Slots of bodies to skip. */
  ignoreBodies: readonly number[];
  /** Ids of shapes to skip. */
  ignoreShapes: readonly number[];
}

/** What a shape query sweeps (Box3D b3ShapeProxy: a point cloud plus radius). */
export interface QueryShape {
  /** Sphere, box, capsule, cylinder or an existing body's shapes. */
  type: "sphere" | "box" | "capsule" | "cylinder" | "body";
  /** Sphere, capsule and cylinder radius (cylinder bottom radius). */
  radius: number;
  /** Cone top radius; negative for a cylinder. */
  topRadius: number;
  /** Box mins, capsule centre A, cylinder bottom centre (relative to the origin, before rotation). */
  a: Vector3;
  /** Box maxs, capsule centre B, cylinder top centre. */
  b: Vector3;
  /** For "body": the swept body's slot. */
  bodySlot: number;
}

/** One query hit (b3RayResult / b3CastResultFcn arguments). */
export interface QueryHit {
  /** Hit shape's id. */
  shapeId: number;
  /** Hit body's slot. */
  slot: number;
  /** 0-1 along the translation. */
  fraction: number;
  /** World contact point, inches. */
  point: Vector3;
  /** Surface normal, facing the query. */
  normal: Vector3;
  /** The query began overlapping this shape. */
  startedSolid: boolean;
  /** Mesh triangle index, or -1. */
  triangle: number;
}

/**
 * One simulation world (b3WorldId). Mutations made between steps apply before the next step; {@link commit} is called
 * after a batch of body and shape changes so backends that build per-body data (compound shapes) do it once.
 */
export interface BackendWorld {
  /** Set gravity (b3World_SetGravity), inches per second squared. */
  setGravity(gravity: Vector3): void;

  /** Set the rule between two tag classes (symmetric). Box3D: the wrapper's custom filter table. */
  setClassRule(a: number, b: number, rule: CollisionRulesResult): void;

  /** Create a body for `slot` (b3CreateBody). Shapes follow with {@link createShape}. */
  createBody(slot: number, def: BodyDef): void;

  /** Destroy a body and its shapes (b3DestroyBody). */
  destroyBody(slot: number): void;

  /** Change how a body moves (b3Body_SetType). */
  setBodyMotion(slot: number, motion: BodyMotion): void;

  /** Update damping, gravity scale, sleep threshold, bullet, locks or mass settings (b3Body_Set*). */
  setBodyProperties(slot: number, def: Partial<BodyDef>): void;

  /** Add a shape with the caller's id (b3Create*Shape). */
  createShape(slot: number, shapeId: number, def: ShapeDef): void;

  /** Remove a shape (b3DestroyShape). */
  destroyShape(shapeId: number): void;

  /** Replace a shape's geometry and settings, keeping its id (b3Shape_Set* / b3Shape_SetFilter). */
  updateShape(shapeId: number, def: ShapeDef): void;

  /** Apply pending shape and body changes (Box3D has nothing to do; backends that build compounds do it here). */
  commit(): void;

  /** Teleport (b3Body_SetTransform), waking the body when asked. */
  setTransform(slot: number, position: Vector3, rotation: Rotation, wake: boolean): void;

  /** Drive a kinematic body to a target over `dt` seconds (b3Body_SetTargetTransform). */
  moveKinematic(slot: number, position: Vector3, rotation: Rotation, dt: number): void;

  /** Read a body's origin transform into `out` (position xyz, rotation xyzw) (b3Body_GetTransform). */
  getTransform(slot: number, out: Float64Array): void;

  /** Read linear (0-2) and angular (3-5) velocity into `out` (b3Body_GetLinearVelocity / GetAngularVelocity). */
  getVelocity(slot: number, out: Float64Array): void;

  /** Set linear and angular velocity, waking the body (b3Body_SetLinearVelocity / SetAngularVelocity). */
  setVelocity(slot: number, linear: Vector3 | null, angular: Vector3 | null): void;

  /** Add a force, at a world point when given (b3Body_ApplyForce / ApplyForceToCenter). */
  applyForce(slot: number, force: Vector3, point: Vector3 | null): void;

  /** Add a torque (b3Body_ApplyTorque). */
  applyTorque(slot: number, torque: Vector3): void;

  /** Add a linear impulse, at a world point when given (b3Body_ApplyLinearImpulse). */
  applyImpulse(slot: number, impulse: Vector3, point: Vector3 | null): void;

  /** Add an angular impulse (b3Body_ApplyAngularImpulse). */
  applyAngularImpulse(slot: number, impulse: Vector3): void;

  /** Clear accumulated forces and torques. */
  clearForces(slot: number): void;

  /** Velocity of a world point on the body (b3Body_GetWorldPointVelocity). */
  pointVelocity(slot: number, point: Vector3): Vector3;

  /** Mass in kilograms and local centre of mass (b3Body_GetMassData). */
  massData(slot: number): { mass: number; center: Vector3 };

  /** Whether the body is awake (b3Body_IsAwake). */
  isAwake(slot: number): boolean;

  /** Wake or sleep a body (b3Body_SetAwake). */
  setAwake(slot: number, awake: boolean): void;

  /** World bounds of a body's shapes (b3Body_ComputeAABB): mins xyz then maxs xyz. */
  bounds(slot: number, out: Float64Array): void;

  /** Advance the simulation (b3World_Step); afterwards {@link output} holds the step's moves and events. */
  step(dt: number, subSteps: number): void;

  /** The last step's moves and events. Valid until the next step or world mutation. */
  readonly output: StepOutput;

  /** Cast a ray (b3World_CastRay / CastRayClosest). Hits are appended to `out` nearest first; one when not `all`. */
  castRay(origin: Vector3, translation: Vector3, filter: QueryFilter, all: boolean, out: QueryHit[]): void;

  /** Sweep a shape (b3World_CastShape). Same result rules as {@link castRay}. */
  castShape(origin: Vector3, rotation: Rotation, shape: QueryShape, translation: Vector3, filter: QueryFilter, all: boolean, out: QueryHit[]): void;

  /** Awake bodies (b3World_GetAwakeBodyCount). */
  readonly awakeBodyCount: number;

  /** Free everything (b3DestroyWorld). */
  destroy(): void;
}
