import { Log } from "../../core/log.ts";
import { Rotation } from "../../math/rotation.ts";
import { Vector3 } from "../../math/vector3.ts";
import { decodeBase64, type EmbeddedWasm } from "../../native/native-module.ts";
import {
  BodyMotion,
  CONTACT_STRIDE,
  MOVE_STRIDE,
  type BackendWorld,
  type BodyDef,
  type PhysicsBackend,
  type QueryFilter,
  type QueryHit,
  type QueryShape,
  type ShapeDef,
  type StepOutput,
  type WorldDef,
} from "../backend.ts";
import type { CollisionRulesResult } from "../collision-rules.ts";
import { PhysicsShapeType, type ShapeGeometry } from "../physics-shape.ts";

/** The bridge's exports (native/box3d/bridge.c). Pointers are byte offsets into {@link Box3DExports.memory}. */
interface Box3DExports {
  /** The module's linear memory. */
  memory: WebAssembly.Memory;
  /** WASI reactor initialiser (static constructors). */
  _initialize(): void;
  /** Configure units and logging; returns the Box3D version. */
  b3x_init(): number;
  /** 1 for the SIMD128 build. */
  b3x_simd(): number;
  /** 1 for a double-precision build. */
  b3x_double_precision(): number;
  /** Bytes Box3D has allocated. */
  b3x_byte_count(): number;
  /** Allocate 16-byte aligned memory. */
  b3x_alloc(size: number): number;
  /** Free b3x_alloc memory. */
  b3x_free(ptr: number): void;
  /** Log ring address. */
  b3x_log_buffer(): number;
  /** Bytes in the log ring. */
  b3x_log_length(): number;
  /** Empty the log ring. */
  b3x_log_clear(): void;
  /** The shape definition block. */
  b3x_shape_def(): number;
  /** Size of the shape definition block. */
  b3x_shape_def_size(): number;
  /** Size of the fixed part of a query filter. */
  b3x_filter_size(): number;
  /** Create a world. */
  b3x_world_create(gx: number, gy: number, gz: number): number;
  /** Destroy a world. */
  b3x_world_destroy(w: number): void;
  /** The world's output header. */
  b3x_world_output(w: number): number;
  /** Set gravity. */
  b3x_world_set_gravity(w: number, x: number, y: number, z: number): void;
  /** Set a class rule. */
  b3x_world_set_rule(w: number, a: number, b: number, rule: number): void;
  /** Contact solver tuning and the speed cap. */
  b3x_world_set_tuning(w: number, hertz: number, dampingRatio: number, contactSpeed: number, maxLinearSpeed: number): void;
  /** Sleep and continuous collision switches. */
  b3x_world_enable(w: number, sleeping: number, continuous: number): void;
  /** Apply deferred mass updates. */
  b3x_world_commit(w: number): void;
  /** Step and fill the output arrays. */
  b3x_world_step(w: number, dt: number, subSteps: number): void;
  /** Awake body count. */
  b3x_world_awake_count(w: number): number;
  /** Hash of every body's state. */
  b3x_world_hash(w: number): number;
  /** Create a body. */
  b3x_body_create(w: number, slot: number, type: number, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number, vx: number, vy: number, vz: number, ax: number, ay: number, az: number, linearDamping: number, angularDamping: number, gravityScale: number, sleepThreshold: number, flags: number): number;
  /** Destroy a body. */
  b3x_body_destroy(w: number, slot: number): void;
  /** Change a body's type. */
  b3x_body_set_type(w: number, slot: number, type: number): void;
  /** Set damping. */
  b3x_body_set_damping(w: number, slot: number, linear: number, angular: number): void;
  /** Set the gravity multiplier. */
  b3x_body_set_gravity_scale(w: number, slot: number, scale: number): void;
  /** Set the sleep threshold. */
  b3x_body_set_sleep(w: number, slot: number, threshold: number, enableSleep: number): void;
  /** Set bullet mode. */
  b3x_body_set_bullet(w: number, slot: number, bullet: number): void;
  /** Set mass overrides. */
  b3x_body_set_mass(w: number, slot: number, mass: number, inertiaScale: number, hasCenter: number, cx: number, cy: number, cz: number): void;
  /** Set lock bits. */
  b3x_body_set_locks(w: number, slot: number, locks: number): void;
  /** Teleport. */
  b3x_body_set_transform(w: number, slot: number, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number, wake: number): void;
  /** Kinematic target. */
  b3x_body_set_target(w: number, slot: number, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number, dt: number): void;
  /** Transform to scratch. */
  b3x_body_get_transform(w: number, slot: number): number;
  /** Velocities to scratch. */
  b3x_body_get_velocity(w: number, slot: number): number;
  /** Set velocities. */
  b3x_body_set_velocity(w: number, slot: number, mask: number, lx: number, ly: number, lz: number, ax: number, ay: number, az: number): void;
  /** Add a force. */
  b3x_body_apply_force(w: number, slot: number, fx: number, fy: number, fz: number, hasPoint: number, px: number, py: number, pz: number): void;
  /** Add a torque. */
  b3x_body_apply_torque(w: number, slot: number, x: number, y: number, z: number): void;
  /** Add a linear impulse. */
  b3x_body_apply_impulse(w: number, slot: number, ix: number, iy: number, iz: number, hasPoint: number, px: number, py: number, pz: number): void;
  /** Add an angular impulse. */
  b3x_body_apply_angular_impulse(w: number, slot: number, x: number, y: number, z: number): void;
  /** Clear accumulated forces. */
  b3x_body_clear_forces(w: number, slot: number): void;
  /** Point velocity to scratch. */
  b3x_body_point_velocity(w: number, slot: number, px: number, py: number, pz: number): number;
  /** Mass data to scratch. */
  b3x_body_mass_data(w: number, slot: number): number;
  /** Whether awake. */
  b3x_body_is_awake(w: number, slot: number): number;
  /** Wake or sleep. */
  b3x_body_set_awake(w: number, slot: number, awake: number): void;
  /** Bounds to scratch. */
  b3x_body_bounds(w: number, slot: number): number;
  /** Build a hull. */
  b3x_hull_create(points: number, count: number, maxVertices: number): number;
  /** Free a hull. */
  b3x_hull_destroy(hull: number): void;
  /** Build a mesh BVH. */
  b3x_mesh_create(vertices: number, vertexCount: number, indices: number, triangleCount: number, flags: number): number;
  /** Free a mesh. */
  b3x_mesh_destroy(mesh: number): void;
  /** Build a height field. */
  b3x_heightfield_create(heights: number, countX: number, countZ: number, materials: number, sx: number, sy: number, sz: number, minHeight: number, maxHeight: number): number;
  /** Free a height field. */
  b3x_heightfield_destroy(heightField: number): void;
  /** Create the shape in the definition block. */
  b3x_shape_create(w: number, slot: number, userId: number): number;
  /** Destroy a shape. */
  b3x_shape_destroy(w: number, index: number, userId: number): void;
  /** Apply the definition block to a shape. */
  b3x_shape_update(w: number, index: number, userId: number): number;
  /** Ray batch. */
  b3x_cast_rays(w: number, rays: number, count: number, filter: number, all: number): number;
  /** Shape sweep batch. */
  b3x_cast_shapes(w: number, shapes: number, count: number, filter: number, all: number): number;
  /** Shape overlap batch. */
  b3x_overlap_shapes(w: number, shapes: number, count: number, filter: number, all: number): number;
  /** Box overlap. */
  b3x_overlap_aabb(w: number, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number, filter: number): number;
  /** Character mover solve. */
  b3x_mover_move(w: number, io: number, filter: number): number;
  /** Character mover planes. */
  b3x_mover_collide(w: number, io: number, filter: number): number;
  /** Character mover sweep. */
  b3x_mover_cast(w: number, io: number, filter: number): number;
  /** Create a joint. */
  b3x_joint_create(w: number, type: number, slotA: number, slotB: number, params: number): number;
  /** Destroy a joint. */
  b3x_joint_destroy(w: number, index: number): void;
  /** Joint force and torque to scratch. */
  b3x_joint_reaction(w: number, index: number): number;
}

/** Bytes in B3xShapeDef (checked against the module at load). */
const SHAPE_DEF_SIZE = 112;

/** Bytes in B3xFilter's fixed part: 8 class mask words, motions, sensors, two list counts. */
const FILTER_SIZE = 48;

/** Class mask words in B3xFilter (256 classes). */
const FILTER_CLASS_WORDS = 8;

/** Doubles per query hit (B3X_HIT_STRIDE). */
const HIT_STRIDE = 12;

/** Doubles per shape query (B3X_SHAPE_QUERY_STRIDE). */
const SHAPE_QUERY_STRIDE = 20;

/** Doubles in the character mover's in/out block: 20 header doubles plus 32 planes of 8. */
const MOVER_DOUBLES = 20 + 32 * 8;

/** Doubles of joint parameters (b3x_joint_create). */
const JOINT_PARAMS = 32;

/** Int32 fields of B3xOutput. */
const enum Out {
  Moves = 0,
  MoveCount = 1,
  MoveCapacity = 2,
  SensorBegin = 3,
  SensorBeginCount = 4,
  SensorBeginCapacity = 5,
  SensorEnd = 6,
  SensorEndCount = 7,
  SensorEndCapacity = 8,
  ContactBegin = 9,
  ContactBeginCount = 10,
  ContactBeginCapacity = 11,
  ContactEnd = 12,
  ContactEndCount = 13,
  ContactEndCapacity = 14,
  Hits = 15,
  HitCount = 16,
  HitCapacity = 17,
  AwakeBodyCount = 18,
  Scratch = 19,
}

/** B3xShapeDef flags. */
const enum ShapeFlag {
  Sensor = 1,
  ContactEvents = 2,
  IgnoreTraces = 4,
}

/** Body creation flags. */
const enum BodyFlag {
  Awake = 1,
  Bullet = 2,
}

/** Query shape types of the bridge. */
const QUERY_TYPES: Record<QueryShape["type"], number> = { sphere: 0, box: 1, capsule: 2, cylinder: 3, body: 4 };

/** Joint kinds {@link Box3DWorld.createJoint} can make. */
export type Box3DJointType = "weld" | "revolute" | "spherical" | "prismatic" | "distance";

/** Bridge numbers of {@link Box3DJointType}. */
const JOINT_TYPES: Record<Box3DJointType, number> = { weld: 0, revolute: 1, spherical: 2, prismatic: 3, distance: 4 };

/** Settings for {@link Box3DWorld.createJoint}; unset fields keep Box3D's defaults off. */
export interface Box3DJointSettings {
  /** Joint frame on body A, in its space. */
  frameA: { position: Vector3; rotation: Rotation };
  /** Joint frame on body B, in its space. */
  frameB: { position: Vector3; rotation: Rotation };
  /** Let the two bodies collide. */
  collideConnected?: boolean;
  /** Spring stiffness in hertz (0 disables the spring). */
  hertz?: number;
  /** Spring damping ratio. */
  dampingRatio?: number;
  /** Angular (radians) or linear (inches) limits. */
  limit?: { lower: number; upper: number };
  /** Motor target speed and maximum force or torque. */
  motor?: { speed: number; maxForce: number };
  /** Distance joint rest length, inches. */
  length?: number;
  /** Weld joint softness: linear and angular hertz (0 is rigid). */
  weldHertz?: { linear: number; angular: number };
  /** Spherical joint cone limit, radians. */
  coneAngle?: number;
}

/** A collision plane the character mover touched. */
export interface MoverPlane {
  /** Plane normal, pointing away from the surface. */
  normal: Vector3;
  /** Plane offset relative to the mover position. */
  offset: number;
  /** Closest point on the surface, world space. */
  point: Vector3;
  /** The touched shape's id. */
  shapeId: number;
}

/** Result of {@link Box3DWorld.moveCharacter}. */
export interface MoverResult {
  /** Where the capsule ended up. */
  position: Vector3;
  /** The velocity with components into touching planes removed. */
  velocity: Vector3;
  /** Planes touching the capsule at the end. */
  planes: MoverPlane[];
}

/** A capsule for the character mover: two sphere centres relative to the mover position, plus a radius. */
export interface MoverCapsule {
  /** First sphere centre (usually the bottom). */
  a: Vector3;
  /** Second sphere centre. */
  b: Vector3;
  /** Radius, inches. */
  radius: number;
}

/** A shared native geometry (cached b3HullData or b3MeshData) and how many shapes use it. */
interface SharedGeometry {
  /** Native pointer. */
  ptr: number;
  /** Shapes using it. */
  refs: number;
}

/** What the TS side remembers about a shape. */
interface ShapeRecord {
  /** Box3D shape index (the bridge handle, used with the shape id). */
  index: number;
  /** Owning body slot. */
  slot: number;
  /** Cache key of a shared hull or mesh in use, or null. */
  sharedKey: string | null;
  /** A mesh owned by this shape alone (freed with it), or 0. */
  ownedMesh: number;
}

/** What the TS side remembers about a body, for partial property updates. */
interface BodyRecord {
  /** Current motion. */
  motion: BodyMotion;
  /** Linear damping. */
  linearDamping: number;
  /** Angular damping. */
  angularDamping: number;
  /** Mass override, kg. */
  mass: number;
  /** Inertia multiplier. */
  inertiaScale: number;
  /** Centre of mass override. */
  massCenter: Vector3 | null;
  /** Ids of its shapes. */
  shapes: Set<number>;
}

/**
 * The instantiated Box3D module: its exports plus typed views over its linear memory. Views are re-derived whenever
 * the memory has grown (growth detaches the old ArrayBuffer), so read them through {@link views}.
 */
export class Box3DModule {
  /** The bridge's exports. */
  readonly exports: Box3DExports;

  /** Box3D version (major * 10000 + minor * 100 + revision). */
  readonly version: number;

  /** Built with the WASM SIMD128 kernel. */
  readonly simd: boolean;

  /** Built with double-precision positions. */
  readonly doublePrecision: boolean;

  /** Address of the shape definition block. */
  readonly shapeDef: number;

  /** Hulls shared by cache key. */
  readonly hulls = new Map<string, SharedGeometry>();

  /** Meshes shared by cache key. */
  readonly meshes = new Map<string, SharedGeometry>();

  /** The buffer the views cover. */
  private buffer: ArrayBuffer;

  /** Bytes. */
  u8!: Uint8Array;

  /** Int32 view. */
  i32!: Int32Array;

  /** Uint32 view. */
  u32!: Uint32Array;

  /** Float32 view. */
  f32!: Float32Array;

  /** Float64 view. */
  f64!: Float64Array;

  /** Wrap an instance and initialise the bridge. */
  constructor(instance: WebAssembly.Instance) {
    this.exports = instance.exports as unknown as Box3DExports;
    this.exports._initialize();
    this.version = this.exports.b3x_init();
    this.simd = this.exports.b3x_simd() === 1;
    this.doublePrecision = this.exports.b3x_double_precision() === 1;
    this.shapeDef = this.exports.b3x_shape_def();
    this.buffer = this.exports.memory.buffer;
    this.refresh();
    if (this.exports.b3x_shape_def_size() !== SHAPE_DEF_SIZE || this.exports.b3x_filter_size() !== FILTER_SIZE)
      throw new Error("Box3D bridge layout mismatch: rebuild with `npm run build:box3d`");
  }

  /** The module with current views (re-derived after memory growth). */
  views(): this {
    if (this.exports.memory.buffer !== this.buffer)
      this.refresh();

    return this;
  }

  /** Allocate `bytes` of native memory. */
  alloc(bytes: number): number {
    const ptr = this.exports.b3x_alloc(Math.max(16, bytes));
    if (!ptr)
      throw new Error(`Box3D: out of memory allocating ${bytes} bytes`);

    return ptr;
  }

  /** Free native memory from {@link alloc}. */
  free(ptr: number): void {
    if (ptr)
      this.exports.b3x_free(ptr);
  }

  /** Copy packed floats into fresh native memory (free it with {@link free}). */
  floats(values: ArrayLike<number>): number {
    const ptr = this.alloc(values.length * 4);
    const f32 = this.views().f32;
    const base = ptr >> 2;
    for (let i = 0; i < values.length; i++)
      f32[base + i] = values[i];

    return ptr;
  }

  /** Copy ints into fresh native memory (free it with {@link free}). */
  ints(values: ArrayLike<number>): number {
    const ptr = this.alloc(values.length * 4);
    const i32 = this.views().i32;
    const base = ptr >> 2;
    for (let i = 0; i < values.length; i++)
      i32[base + i] = values[i];

    return ptr;
  }

  /** Bytes Box3D has allocated. */
  get byteCount(): number {
    return this.exports.b3x_byte_count();
  }

  /** Linear memory size in bytes. */
  get memoryBytes(): number {
    return this.exports.memory.buffer.byteLength;
  }

  /** Forward Box3D's log messages (invalid input, assertions) to the engine log. */
  drainLog(): void {
    const length = this.exports.b3x_log_length();
    if (length <= 0)
      return;

    const start = this.exports.b3x_log_buffer();
    const bytes = this.views().u8;
    let text = "";
    for (let i = 0; i < length; i++)
      text += String.fromCharCode(bytes[start + i]);

    this.exports.b3x_log_clear();
    for (const line of text.split("\n"))
      if (line.length > 0)
        Log.warning(`Box3D: ${line}`);
  }

  /** Re-create the typed views over the current buffer. */
  private refresh(): void {
    const buffer = this.exports.memory.buffer;
    this.buffer = buffer;
    this.u8 = new Uint8Array(buffer);
    this.i32 = new Int32Array(buffer);
    this.u32 = new Uint32Array(buffer);
    this.f32 = new Float32Array(buffer);
    this.f64 = new Float64Array(buffer);
  }
}

/** Where the module bytes come from: the embedded build, other embedded bytes, or raw bytes (benchmark variants). */
export type Box3DBinary = EmbeddedWasm | Uint8Array;

/**
 * Box3D (Erin Catto's 3D physics engine, native/box3d) compiled to WebAssembly behind the {@link PhysicsBackend}
 * interface. One module instance serves every world. The C bridge (native/box3d/bridge.c) does the work on its side of
 * the boundary: Box3D runs in inches (b3SetLengthUnitsPerMeter), so nothing converts; tag class rules, query filtering
 * and event conversion run in C; per-step moves and events are fixed-stride arrays in WASM memory that
 * {@link StepOutput} views without copying; traces cross the boundary once each.
 */
export class Box3DBackend implements PhysicsBackend {
  /** Box3D solver sub-steps per collision step the world asks for (Box3D recommends 4). */
  static subStepsPerStep = 4;

  /** Backend name. */
  readonly name: string;

  /** The loaded module. */
  private module: Box3DModule | null = null;

  /** Use the embedded build, or other bytes (scalar or double-precision variants for benchmarks). */
  constructor(private readonly binary?: Box3DBinary, name = "box3d") {
    this.name = name;
  }

  /** The loaded module (after {@link load}). */
  get native(): Box3DModule {
    if (!this.module)
      throw new Error("Box3D backend is not loaded");

    return this.module;
  }

  /** Compile and instantiate the module. It imports nothing. */
  async load(): Promise<void> {
    if (this.module)
      return;

    const binary = this.binary ?? (await import("./box3d.wasm.ts")).default;
    const bytes = binary instanceof Uint8Array ? binary : decodeBase64(binary.base64);
    const compiled = await WebAssembly.compile(bytes as Uint8Array<ArrayBuffer>);
    this.module = new Box3DModule(await WebAssembly.instantiate(compiled, {}));
  }

  /** Create a world. */
  createWorld(def: WorldDef): Box3DWorld {
    return new Box3DWorld(this.native, def);
  }
}

/** An empty output array of each kind, for before the first step. */
const EMPTY_F64 = new Float64Array(0);

/** Empty int pairs. */
const EMPTY_I32 = new Int32Array(0);

/** One Box3D world. */
export class Box3DWorld implements BackendWorld {
  /** The last step's moves and events: views over the world's arrays in WASM memory. */
  readonly output: StepOutput = {
    moves: EMPTY_F64,
    moveCount: 0,
    sensorBegin: EMPTY_I32,
    sensorBeginCount: 0,
    sensorEnd: EMPTY_I32,
    sensorEndCount: 0,
    contactBegin: EMPTY_F64,
    contactBeginCount: 0,
    contactEnd: EMPTY_I32,
    contactEndCount: 0,
  };

  /** The module. */
  readonly native: Box3DModule;

  /** The bridge world pointer. */
  private readonly w: number;

  /** Int32 index of the output header. */
  private readonly header: number;

  /** Float64 index of the world's scratch array. */
  private readonly scratch: number;

  /** Query filter block and its capacity in bytes. */
  private filterPtr: number;

  /** Bytes at {@link filterPtr}. */
  private filterCapacity = 1024;

  /** Query input block: one shape query, also used for rays. */
  private readonly queryPtr: number;

  /** Character mover and joint parameter block. */
  private readonly ioPtr: number;

  /** Bodies by slot. */
  private readonly bodies: Array<BodyRecord | undefined> = [];

  /** Shapes by id. */
  private readonly shapes = new Map<number, ShapeRecord>();

  /** Set by {@link destroy}. */
  private destroyed = false;

  /** Create the native world. */
  constructor(native: Box3DModule, def: WorldDef) {
    this.native = native;
    const x = native.exports;
    this.w = x.b3x_world_create(def.gravity.x, def.gravity.y, def.gravity.z);
    if (!this.w)
      throw new Error("Box3D: world creation failed (at most 128 worlds)");

    this.header = x.b3x_world_output(this.w) >> 2;
    this.scratch = native.views().i32[this.header + Out.Scratch] >> 3;
    this.filterPtr = native.alloc(this.filterCapacity);
    this.queryPtr = native.alloc(SHAPE_QUERY_STRIDE * 8);
    this.ioPtr = native.alloc(Math.max(MOVER_DOUBLES, JOINT_PARAMS) * 8);
    native.drainLog();
  }

  /** Awake bodies. */
  get awakeBodyCount(): number {
    return this.native.exports.b3x_world_awake_count(this.w);
  }

  /** Set gravity, inches per second squared. */
  setGravity(gravity: Vector3): void {
    this.native.exports.b3x_world_set_gravity(this.w, gravity.x, gravity.y, gravity.z);
  }

  /** Set the rule between two tag classes. */
  setClassRule(a: number, b: number, rule: CollisionRulesResult): void {
    this.native.exports.b3x_world_set_rule(this.w, a, b, rule);
  }

  /** Create a body for `slot`. */
  createBody(slot: number, def: BodyDef): void {
    if (this.bodies[slot])
      this.destroyBody(slot);

    const x = this.native.exports;
    const p = def.position, q = def.rotation, v = def.linearVelocity, a = def.angularVelocity;
    const flags = (def.isAwake ? BodyFlag.Awake : 0) | (def.isBullet ? BodyFlag.Bullet : 0);
    if (!x.b3x_body_create(this.w, slot, def.motion, p.x, p.y, p.z, q.x, q.y, q.z, q.w, v.x, v.y, v.z, a.x, a.y, a.z, def.linearDamping, def.angularDamping, def.gravityScale, def.sleepThreshold, flags)) {
      this.native.drainLog();
      return;
    }

    this.bodies[slot] = {
      motion: def.motion,
      linearDamping: def.linearDamping,
      angularDamping: def.angularDamping,
      mass: def.mass,
      inertiaScale: def.inertiaScale,
      massCenter: def.massCenter,
      shapes: new Set(),
    };

    if (def.locks)
      x.b3x_body_set_locks(this.w, slot, def.locks);

    if (def.mass > 0 || def.inertiaScale !== 1 || def.massCenter)
      this.applyMass(slot);
  }

  /** Destroy a body and its shapes. */
  destroyBody(slot: number): void {
    const body = this.bodies[slot];
    if (!body)
      return;

    for (const id of body.shapes) {
      const shape = this.shapes.get(id);
      if (shape)
        this.releaseGeometry(shape);

      this.shapes.delete(id);
    }

    this.native.exports.b3x_body_destroy(this.w, slot);
    this.bodies[slot] = undefined;
  }

  /** Change how a body moves. */
  setBodyMotion(slot: number, motion: BodyMotion): void {
    const body = this.bodies[slot];
    if (!body || body.motion === motion)
      return;

    body.motion = motion;
    this.native.exports.b3x_body_set_type(this.w, slot, motion);
  }

  /** Apply changed body settings. */
  setBodyProperties(slot: number, def: Partial<BodyDef>): void {
    const body = this.bodies[slot];
    if (!body)
      return;

    const x = this.native.exports;
    if (def.linearDamping !== undefined || def.angularDamping !== undefined) {
      body.linearDamping = def.linearDamping ?? body.linearDamping;
      body.angularDamping = def.angularDamping ?? body.angularDamping;
      x.b3x_body_set_damping(this.w, slot, body.linearDamping, body.angularDamping);
    }

    if (def.gravityScale !== undefined)
      x.b3x_body_set_gravity_scale(this.w, slot, def.gravityScale);

    if (def.sleepThreshold !== undefined)
      x.b3x_body_set_sleep(this.w, slot, def.sleepThreshold, 1);

    if (def.isBullet !== undefined)
      x.b3x_body_set_bullet(this.w, slot, def.isBullet ? 1 : 0);

    if (def.locks !== undefined)
      x.b3x_body_set_locks(this.w, slot, def.locks);

    if (def.mass !== undefined || def.inertiaScale !== undefined || def.massCenter !== undefined) {
      body.mass = def.mass ?? body.mass;
      body.inertiaScale = def.inertiaScale ?? body.inertiaScale;
      body.massCenter = def.massCenter !== undefined ? def.massCenter : body.massCenter;
      this.applyMass(slot);
    }

    if (def.motion !== undefined)
      this.setBodyMotion(slot, def.motion);

    if (def.isAwake !== undefined && body.motion !== BodyMotion.Static)
      x.b3x_body_set_awake(this.w, slot, def.isAwake ? 1 : 0);
  }

  /** Add a shape. */
  createShape(slot: number, shapeId: number, def: ShapeDef): void {
    const body = this.bodies[slot];
    if (!body)
      return;

    if (this.shapes.has(shapeId))
      this.destroyShape(shapeId);

    const record: ShapeRecord = { index: 0, slot, sharedKey: null, ownedMesh: 0 };
    const temporary = this.writeShapeDef(def, record);
    record.index = this.native.exports.b3x_shape_create(this.w, slot, shapeId);
    this.native.free(temporary);
    if (!record.index) {
      this.releaseGeometry(record);
      this.native.drainLog();
      Log.warning(`Box3D: could not create a ${PhysicsShapeType[def.geometry.type]} shape (degenerate geometry?)`);
      return;
    }

    this.shapes.set(shapeId, record);
    body.shapes.add(shapeId);
  }

  /** Remove a shape. */
  destroyShape(shapeId: number): void {
    const shape = this.shapes.get(shapeId);
    if (!shape)
      return;

    this.native.exports.b3x_shape_destroy(this.w, shape.index, shapeId);
    this.releaseGeometry(shape);
    this.shapes.delete(shapeId);
    this.bodies[shape.slot]?.shapes.delete(shapeId);
  }

  /** Replace a shape's geometry and settings, in place when Box3D allows it. */
  updateShape(shapeId: number, def: ShapeDef): void {
    const shape = this.shapes.get(shapeId);
    if (!shape)
      return;

    const previous: ShapeRecord = { ...shape };
    shape.sharedKey = null;
    shape.ownedMesh = 0;
    const temporary = this.writeShapeDef(def, shape);
    const index = this.native.exports.b3x_shape_update(this.w, shape.index, shapeId);
    this.native.free(temporary);
    this.releaseGeometry(previous);
    if (!index) {
      this.releaseGeometry(shape);
      this.shapes.delete(shapeId);
      this.bodies[shape.slot]?.shapes.delete(shapeId);
      this.native.drainLog();
      return;
    }

    shape.index = index;
  }

  /** Apply deferred mass updates; everything else is applied immediately. */
  commit(): void {
    this.native.exports.b3x_world_commit(this.w);
  }

  /** Teleport. */
  setTransform(slot: number, position: Vector3, rotation: Rotation, wake: boolean): void {
    this.native.exports.b3x_body_set_transform(this.w, slot, position.x, position.y, position.z, rotation.x, rotation.y, rotation.z, rotation.w, wake ? 1 : 0);
  }

  /** Drive a kinematic body to a target over `dt` seconds. */
  moveKinematic(slot: number, position: Vector3, rotation: Rotation, dt: number): void {
    this.native.exports.b3x_body_set_target(this.w, slot, position.x, position.y, position.z, rotation.x, rotation.y, rotation.z, rotation.w, dt);
  }

  /** Read the origin transform. */
  getTransform(slot: number, out: Float64Array): void {
    if (!this.native.exports.b3x_body_get_transform(this.w, slot)) {
      out.fill(0, 0, 7);
      out[6] = 1;
      return;
    }

    const f64 = this.native.views().f64;
    for (let i = 0; i < 7; i++)
      out[i] = f64[this.scratch + i];
  }

  /** Read velocities. */
  getVelocity(slot: number, out: Float64Array): void {
    if (!this.native.exports.b3x_body_get_velocity(this.w, slot)) {
      out.fill(0, 0, 6);
      return;
    }

    const f64 = this.native.views().f64;
    for (let i = 0; i < 6; i++)
      out[i] = f64[this.scratch + i];
  }

  /** Set velocities, waking the body. */
  setVelocity(slot: number, linear: Vector3 | null, angular: Vector3 | null): void {
    const mask = (linear ? 1 : 0) | (angular ? 2 : 0);
    if (mask)
      this.native.exports.b3x_body_set_velocity(this.w, slot, mask, linear?.x ?? 0, linear?.y ?? 0, linear?.z ?? 0, angular?.x ?? 0, angular?.y ?? 0, angular?.z ?? 0);
  }

  /** Add a force, at a world point when given. */
  applyForce(slot: number, force: Vector3, point: Vector3 | null): void {
    this.native.exports.b3x_body_apply_force(this.w, slot, force.x, force.y, force.z, point ? 1 : 0, point?.x ?? 0, point?.y ?? 0, point?.z ?? 0);
  }

  /** Add a torque. */
  applyTorque(slot: number, torque: Vector3): void {
    this.native.exports.b3x_body_apply_torque(this.w, slot, torque.x, torque.y, torque.z);
  }

  /** Add a linear impulse, at a world point when given. */
  applyImpulse(slot: number, impulse: Vector3, point: Vector3 | null): void {
    this.native.exports.b3x_body_apply_impulse(this.w, slot, impulse.x, impulse.y, impulse.z, point ? 1 : 0, point?.x ?? 0, point?.y ?? 0, point?.z ?? 0);
  }

  /** Add an angular impulse. */
  applyAngularImpulse(slot: number, impulse: Vector3): void {
    this.native.exports.b3x_body_apply_angular_impulse(this.w, slot, impulse.x, impulse.y, impulse.z);
  }

  /** Clear accumulated forces and torques. */
  clearForces(slot: number): void {
    this.native.exports.b3x_body_clear_forces(this.w, slot);
  }

  /** Velocity of a world point on the body. */
  pointVelocity(slot: number, point: Vector3): Vector3 {
    if (!this.native.exports.b3x_body_point_velocity(this.w, slot, point.x, point.y, point.z))
      return Vector3.zero;

    const f64 = this.native.views().f64, s = this.scratch;
    return new Vector3(f64[s], f64[s + 1], f64[s + 2]);
  }

  /** Mass and local centre of mass. */
  massData(slot: number): { mass: number; center: Vector3 } {
    if (!this.native.exports.b3x_body_mass_data(this.w, slot))
      return { mass: 0, center: Vector3.zero };

    const f64 = this.native.views().f64, s = this.scratch;
    return { mass: f64[s], center: new Vector3(f64[s + 1], f64[s + 2], f64[s + 3]) };
  }

  /** Whether the body is awake. */
  isAwake(slot: number): boolean {
    return this.native.exports.b3x_body_is_awake(this.w, slot) === 1;
  }

  /** Wake or sleep a body. */
  setAwake(slot: number, awake: boolean): void {
    this.native.exports.b3x_body_set_awake(this.w, slot, awake ? 1 : 0);
  }

  /** World bounds of the body's shapes; the body position when it has none. */
  bounds(slot: number, out: Float64Array): void {
    const x = this.native.exports;
    if (x.b3x_body_bounds(this.w, slot)) {
      const f64 = this.native.views().f64;
      for (let i = 0; i < 6; i++)
        out[i] = f64[this.scratch + i];

      return;
    }

    if (x.b3x_body_get_transform(this.w, slot)) {
      const f64 = this.native.views().f64, s = this.scratch;
      out[0] = out[3] = f64[s];
      out[1] = out[4] = f64[s + 1];
      out[2] = out[5] = f64[s + 2];
    } else {
      out.fill(0, 0, 6);
    }
  }

  /** Step the world and expose its moves and events. */
  step(dt: number, subSteps: number): void {
    const out = this.output;
    if (this.destroyed || dt <= 0) {
      out.moveCount = out.sensorBeginCount = out.sensorEndCount = out.contactBeginCount = out.contactEndCount = 0;
      return;
    }

    this.native.exports.b3x_world_step(this.w, dt, Math.max(1, subSteps) * Box3DBackend.subStepsPerStep);
    this.readOutput();
    this.native.drainLog();
  }

  /** Cast a ray. */
  castRay(origin: Vector3, translation: Vector3, filter: QueryFilter, all: boolean, out: QueryHit[]): void {
    if (translation.x === 0 && translation.y === 0 && translation.z === 0)
      return;

    const f64 = this.native.views().f64;
    const q = this.queryPtr >> 3;
    f64[q] = origin.x; f64[q + 1] = origin.y; f64[q + 2] = origin.z;
    f64[q + 3] = translation.x; f64[q + 4] = translation.y; f64[q + 5] = translation.z;
    const filterPtr = this.writeFilter(filter);
    const count = this.native.exports.b3x_cast_rays(this.w, this.queryPtr, 1, filterPtr, all ? 1 : 0);
    this.readHits(count, out);
  }

  /** Sweep a shape. */
  castShape(origin: Vector3, rotation: Rotation, shape: QueryShape, translation: Vector3, filter: QueryFilter, all: boolean, out: QueryHit[]): void {
    this.writeShapeQuery(origin, rotation, shape, translation);
    const filterPtr = this.writeFilter(filter);
    const count = this.native.exports.b3x_cast_shapes(this.w, this.queryPtr, 1, filterPtr, all ? 1 : 0);
    this.readHits(count, out);
  }

  /**
   * Shapes overlapping a shape placed at `origin` (b3World_OverlapShape), each once with fraction 0 and the origin as
   * point; the first only unless `all`. Not part of {@link BackendWorld} yet (engine `FindInPhysics`-style queries).
   */
  overlapShape(origin: Vector3, rotation: Rotation, shape: QueryShape, filter: QueryFilter, all: boolean, out: QueryHit[]): void {
    this.writeShapeQuery(origin, rotation, shape, Vector3.zero);
    const filterPtr = this.writeFilter(filter);
    const count = this.native.exports.b3x_overlap_shapes(this.w, this.queryPtr, 1, filterPtr, all ? 1 : 0);
    this.readHits(count, out);
  }

  /** Shapes whose bounding boxes overlap a world box (b3World_OverlapAABB). */
  overlapBounds(mins: Vector3, maxs: Vector3, filter: QueryFilter, out: QueryHit[]): void {
    const filterPtr = this.writeFilter(filter);
    const count = this.native.exports.b3x_overlap_aabb(this.w, mins.x, mins.y, mins.z, maxs.x, maxs.y, maxs.z, filterPtr);
    this.readHits(count, out);
  }

  /**
   * Move a capsule character by `velocity * dt` with Box3D's plane-solver mover (b3World_CollideMover, b3SolvePlanes,
   * b3World_CastMover): it slides along what it touches instead of stopping, and returns the velocity clipped against
   * the touching planes. Kinematic character movement entirely in WASM, one call per move.
   */
  moveCharacter(position: Vector3, velocity: Vector3, dt: number, capsule: MoverCapsule, filter: QueryFilter, iterations = 5, tolerance = 0.4): MoverResult {
    const io = this.writeMover(position, velocity, dt, capsule, iterations, tolerance);
    const count = this.native.exports.b3x_mover_move(this.w, this.ioPtr, this.writeFilter(filter));
    const f64 = this.native.views().f64;
    return {
      position: new Vector3(f64[io], f64[io + 1], f64[io + 2]),
      velocity: new Vector3(f64[io + 3], f64[io + 4], f64[io + 5]),
      planes: this.readPlanes(io, count),
    };
  }

  /** The collision planes around a capsule at `position` without moving it (b3World_CollideMover). */
  collideCharacter(position: Vector3, capsule: MoverCapsule, filter: QueryFilter): MoverPlane[] {
    const io = this.writeMover(position, Vector3.zero, 0, capsule, 0, 0);
    const count = this.native.exports.b3x_mover_collide(this.w, this.ioPtr, this.writeFilter(filter));
    return this.readPlanes(io, count);
  }

  /** How far (0-1) a capsule at `position` can sweep along `translation` (b3World_CastMover). */
  castCharacter(position: Vector3, translation: Vector3, capsule: MoverCapsule, filter: QueryFilter): number {
    this.writeMover(position, translation, 0, capsule, 0, 0);
    return this.native.exports.b3x_mover_cast(this.w, this.ioPtr, this.writeFilter(filter));
  }

  /** Create a joint between two body slots (-1 is the static world). Returns a handle, or 0. */
  createJoint(type: Box3DJointType, slotA: number, slotB: number, settings: Box3DJointSettings): number {
    const f64 = this.native.views().f64;
    const p = this.ioPtr >> 3;
    f64.fill(0, p, p + JOINT_PARAMS);
    const frames = [settings.frameA, settings.frameB];
    for (let i = 0; i < 2; i++) {
      const o = p + i * 7, frame = frames[i];
      f64[o] = frame.position.x; f64[o + 1] = frame.position.y; f64[o + 2] = frame.position.z;
      f64[o + 3] = frame.rotation.x; f64[o + 4] = frame.rotation.y; f64[o + 5] = frame.rotation.z; f64[o + 6] = frame.rotation.w;
    }

    f64[p + 14] = settings.collideConnected ? 1 : 0;
    f64[p + 15] = settings.hertz ? 1 : 0;
    f64[p + 16] = settings.hertz ?? 0;
    f64[p + 17] = settings.dampingRatio ?? 0;
    f64[p + 18] = settings.limit ? 1 : 0;
    f64[p + 19] = settings.limit?.lower ?? 0;
    f64[p + 20] = settings.limit?.upper ?? 0;
    f64[p + 21] = settings.motor ? 1 : 0;
    f64[p + 22] = settings.motor?.maxForce ?? 0;
    f64[p + 23] = settings.motor?.speed ?? 0;
    f64[p + 24] = settings.length ?? 0;
    f64[p + 25] = settings.weldHertz?.linear ?? 0;
    f64[p + 26] = settings.weldHertz?.angular ?? 0;
    f64[p + 27] = settings.coneAngle !== undefined ? 1 : 0;
    f64[p + 28] = settings.coneAngle ?? 0;
    const handle = this.native.exports.b3x_joint_create(this.w, JOINT_TYPES[type], slotA, slotB, this.ioPtr);
    this.native.drainLog();
    return handle;
  }

  /** Destroy a joint from {@link createJoint}. */
  destroyJoint(handle: number): void {
    this.native.exports.b3x_joint_destroy(this.w, handle);
  }

  /** A joint's constraint force and torque from the last step. */
  jointReaction(handle: number): { force: Vector3; torque: Vector3 } {
    if (!this.native.exports.b3x_joint_reaction(this.w, handle))
      return { force: Vector3.zero, torque: Vector3.zero };

    const f64 = this.native.views().f64, s = this.scratch;
    return { force: new Vector3(f64[s], f64[s + 1], f64[s + 2]), torque: new Vector3(f64[s + 3], f64[s + 4], f64[s + 5]) };
  }

  /** Hash of every body's transform and velocity, for determinism checks (equal worlds hash equal). */
  stateHash(): number {
    return this.native.exports.b3x_world_hash(this.w) >>> 0;
  }

  /** Free the world. */
  destroy(): void {
    if (this.destroyed)
      return;

    this.destroyed = true;
    for (const shape of this.shapes.values())
      this.releaseGeometry(shape);

    this.shapes.clear();
    this.bodies.length = 0;
    const native = this.native;
    native.exports.b3x_world_destroy(this.w);
    native.free(this.filterPtr);
    native.free(this.queryPtr);
    native.free(this.ioPtr);
    this.output.moves = this.output.contactBegin = EMPTY_F64;
    this.output.sensorBegin = this.output.sensorEnd = this.output.contactEnd = EMPTY_I32;
  }

  /** Send a body's mass overrides to the bridge. */
  private applyMass(slot: number): void {
    const body = this.bodies[slot];
    if (!body)
      return;

    const c = body.massCenter;
    this.native.exports.b3x_body_set_mass(this.w, slot, body.mass, body.inertiaScale, c ? 1 : 0, c?.x ?? 0, c?.y ?? 0, c?.z ?? 0);
  }

  /**
   * Fill the bridge's shape definition block from `def`, acquiring shared or owned geometry into `record`. Returns a
   * temporary native allocation to free after the create/update call (raw hull points), or 0.
   */
  private writeShapeDef(def: ShapeDef, record: ShapeRecord): number {
    const native = this.native;
    const g = def.geometry;
    let geometry = 0;
    let points = 0;
    let pointCount = 0;
    let identityPlacement = true;

    if (g.type === PhysicsShapeType.Hull && g.points) {
      if (g.cacheKey) {
        geometry = this.acquire(native.hulls, `hull:${g.cacheKey}`, record, () => {
          const ptr = native.floats(g.points!);
          const hull = native.exports.b3x_hull_create(ptr, Math.floor(g.points!.length / 3), 32);
          native.free(ptr);
          return hull;
        });
      } else {
        points = native.floats(g.points);
        pointCount = Math.floor(g.points.length / 3);
      }
    } else if (g.type === PhysicsShapeType.Mesh && g.points && g.indices) {
      identityPlacement = isIdentityPlacement(g);
      if (g.cacheKey && identityPlacement) {
        geometry = this.acquire(native.meshes, `mesh:${g.cacheKey}`, record, () => this.createMesh(g.points!, g.indices!));
      } else {
        geometry = record.ownedMesh = this.createMesh(identityPlacement ? g.points : bakeMesh(g), g.indices);
      }
    }

    const base = native.shapeDef;
    const views = native.views();
    const i32 = views.i32, f32 = views.f32;
    const i = base >> 2;
    i32[i] = g.type;
    i32[i + 1] = (def.isSensor ? ShapeFlag.Sensor : 0) | (def.enableContactEvents ? ShapeFlag.ContactEvents : 0) | (def.ignoreTraces ? ShapeFlag.IgnoreTraces : 0);
    i32[i + 2] = def.collisionClass;
    i32[i + 3] = geometry;
    f32[i + 4] = def.density;
    f32[i + 5] = def.friction;
    f32[i + 6] = def.restitution;
    f32[i + 7] = 0;
    f32[i + 8] = 0; f32[i + 9] = 0; f32[i + 10] = 0;
    const placed = g.type === PhysicsShapeType.Mesh && !identityPlacement;
    const position = placed ? Vector3.zero : g.position;
    const rotation = placed ? Rotation.identity : g.rotation;
    f32[i + 11] = position.x; f32[i + 12] = position.y; f32[i + 13] = position.z;
    f32[i + 14] = rotation.x; f32[i + 15] = rotation.y; f32[i + 16] = rotation.z; f32[i + 17] = rotation.w;
    f32[i + 18] = g.radius ?? 0;
    f32[i + 19] = g.halfHeight ?? 0;
    const half = g.halfExtents ?? Vector3.zero;
    f32[i + 20] = half.x; f32[i + 21] = half.y; f32[i + 22] = half.z;
    const scale = placed ? Vector3.one : g.scale ?? Vector3.one;
    f32[i + 23] = scale.x; f32[i + 24] = scale.y; f32[i + 25] = scale.z;
    i32[i + 26] = points;
    i32[i + 27] = pointCount;
    return points;
  }

  /** A shared geometry for `key`, created on first use, with one more reference held by `record`. */
  private acquire(cache: Map<string, SharedGeometry>, key: string, record: ShapeRecord, create: () => number): number {
    let shared = cache.get(key);
    if (!shared) {
      const ptr = create();
      if (!ptr)
        return 0;

      shared = { ptr, refs: 0 };
      cache.set(key, shared);
    }

    shared.refs++;
    record.sharedKey = key;
    return shared.ptr;
  }

  /** Drop a shape's references to shared and owned geometry. */
  private releaseGeometry(record: ShapeRecord): void {
    const native = this.native;
    if (record.ownedMesh) {
      native.exports.b3x_mesh_destroy(record.ownedMesh);
      record.ownedMesh = 0;
    }

    const key = record.sharedKey;
    if (!key)
      return;

    record.sharedKey = null;
    const isMesh = key.startsWith("mesh:");
    const cache = isMesh ? native.meshes : native.hulls;
    const shared = cache.get(key);
    if (!shared || --shared.refs > 0)
      return;

    cache.delete(key);
    if (isMesh)
      native.exports.b3x_mesh_destroy(shared.ptr);
    else
      native.exports.b3x_hull_destroy(shared.ptr);
  }

  /** Build a native mesh from packed vertices and triangle indices. */
  private createMesh(vertices: ArrayLike<number>, indices: ArrayLike<number>): number {
    const native = this.native;
    const v = native.floats(vertices);
    const t = native.ints(indices);
    const mesh = native.exports.b3x_mesh_create(v, Math.floor(vertices.length / 3), t, Math.floor(indices.length / 3), 0);
    native.free(v);
    native.free(t);
    return mesh;
  }

  /** Write a query filter (and its ignore lists) into the filter block, growing it when the lists are long. */
  private writeFilter(filter: QueryFilter): number {
    const bodies = filter.ignoreBodies, shapes = filter.ignoreShapes;
    const bytes = FILTER_SIZE + (bodies.length + shapes.length) * 4;
    if (bytes > this.filterCapacity) {
      this.native.free(this.filterPtr);
      this.filterCapacity = Math.max(bytes, this.filterCapacity * 2);
      this.filterPtr = this.native.alloc(this.filterCapacity);
    }

    const views = this.native.views();
    const u32 = views.u32, i32 = views.i32;
    const f = this.filterPtr >> 2;
    const mask = filter.classMask;
    for (let i = 0; i < FILTER_CLASS_WORDS; i++)
      u32[f + i] = i < mask.length ? mask[i] : 0;

    i32[f + 8] = filter.motions;
    i32[f + 9] = filter.sensors;
    i32[f + 10] = bodies.length;
    i32[f + 11] = shapes.length;
    let o = f + 12;
    for (let i = 0; i < bodies.length; i++)
      i32[o++] = bodies[i];

    for (let i = 0; i < shapes.length; i++)
      i32[o++] = shapes[i];

    return this.filterPtr;
  }

  /** Write one shape query into the query block. */
  private writeShapeQuery(origin: Vector3, rotation: Rotation, shape: QueryShape, translation: Vector3): void {
    const f64 = this.native.views().f64;
    const q = this.queryPtr >> 3;
    f64[q] = origin.x; f64[q + 1] = origin.y; f64[q + 2] = origin.z;
    f64[q + 3] = rotation.x; f64[q + 4] = rotation.y; f64[q + 5] = rotation.z; f64[q + 6] = rotation.w;
    f64[q + 7] = translation.x; f64[q + 8] = translation.y; f64[q + 9] = translation.z;
    f64[q + 10] = QUERY_TYPES[shape.type];
    f64[q + 11] = shape.type === "body" ? shape.bodySlot : shape.radius;
    f64[q + 12] = shape.topRadius;
    const a = shape.type === "sphere" ? Vector3.zero : shape.a;
    f64[q + 13] = a.x; f64[q + 14] = a.y; f64[q + 15] = a.z;
    f64[q + 16] = shape.b.x; f64[q + 17] = shape.b.y; f64[q + 18] = shape.b.z;
  }

  /** Write the character mover block; returns its Float64 index. */
  private writeMover(position: Vector3, velocity: Vector3, dt: number, capsule: MoverCapsule, iterations: number, tolerance: number): number {
    const f64 = this.native.views().f64;
    const io = this.ioPtr >> 3;
    f64[io] = position.x; f64[io + 1] = position.y; f64[io + 2] = position.z;
    f64[io + 3] = velocity.x; f64[io + 4] = velocity.y; f64[io + 5] = velocity.z;
    f64[io + 6] = dt;
    f64[io + 7] = capsule.a.x; f64[io + 8] = capsule.a.y; f64[io + 9] = capsule.a.z;
    f64[io + 10] = capsule.b.x; f64[io + 11] = capsule.b.y; f64[io + 12] = capsule.b.z;
    f64[io + 13] = capsule.radius;
    f64[io + 14] = iterations;
    f64[io + 15] = tolerance;
    return io;
  }

  /** Read mover planes from the block at Float64 index `io`. */
  private readPlanes(io: number, count: number): MoverPlane[] {
    const f64 = this.native.views().f64;
    const planes: MoverPlane[] = [];
    for (let i = 0; i < count; i++) {
      const p = io + 20 + 8 * i;
      planes.push({ normal: new Vector3(f64[p], f64[p + 1], f64[p + 2]), offset: f64[p + 3], point: new Vector3(f64[p + 4], f64[p + 5], f64[p + 6]), shapeId: f64[p + 7] });
    }

    return planes;
  }

  /** Append the bridge's hit array to `out`. */
  private readHits(count: number, out: QueryHit[]): void {
    if (count <= 0)
      return;

    const views = this.native.views();
    const h = views.i32[this.header + Out.Hits] >> 3;
    const f64 = views.f64;
    for (let i = 0; i < count; i++) {
      const o = h + i * HIT_STRIDE;
      out.push({
        shapeId: f64[o + 1],
        slot: f64[o + 2],
        fraction: f64[o + 4],
        point: new Vector3(f64[o + 5], f64[o + 6], f64[o + 7]),
        normal: new Vector3(f64[o + 8], f64[o + 9], f64[o + 10]),
        startedSolid: f64[o + 11] !== 0,
        triangle: f64[o + 3],
      });
    }
  }

  /** Point the output arrays at the step's results in WASM memory (new views only when a buffer moved or grew). */
  private readOutput(): void {
    const views = this.native.views();
    const i32 = views.i32, h = this.header, out = this.output;
    out.moveCount = i32[h + Out.MoveCount];
    out.moves = viewF64(views.f64, out.moves, i32[h + Out.Moves], i32[h + Out.MoveCapacity] * MOVE_STRIDE);
    out.sensorBeginCount = i32[h + Out.SensorBeginCount];
    out.sensorBegin = viewI32(i32, out.sensorBegin, i32[h + Out.SensorBegin], i32[h + Out.SensorBeginCapacity] * 2);
    out.sensorEndCount = i32[h + Out.SensorEndCount];
    out.sensorEnd = viewI32(i32, out.sensorEnd, i32[h + Out.SensorEnd], i32[h + Out.SensorEndCapacity] * 2);
    out.contactBeginCount = i32[h + Out.ContactBeginCount];
    out.contactBegin = viewF64(views.f64, out.contactBegin, i32[h + Out.ContactBegin], i32[h + Out.ContactBeginCapacity] * CONTACT_STRIDE);
    out.contactEndCount = i32[h + Out.ContactEndCount];
    out.contactEnd = viewI32(i32, out.contactEnd, i32[h + Out.ContactEnd], i32[h + Out.ContactEndCapacity] * 2);
  }
}

/** A Float64Array of `length` at byte `ptr` in `memory`'s buffer, reusing `current` when it already is that view. */
function viewF64(memory: Float64Array, current: Float64Array, ptr: number, length: number): Float64Array {
  if (!ptr || length <= 0)
    return EMPTY_F64;

  if (current.buffer === memory.buffer && current.byteOffset === ptr && current.length === length)
    return current;

  return new Float64Array(memory.buffer, ptr, length);
}

/** An Int32Array of `length` at byte `ptr` in `memory`'s buffer, reusing `current` when it already is that view. */
function viewI32(memory: Int32Array, current: Int32Array, ptr: number, length: number): Int32Array {
  if (!ptr || length <= 0)
    return EMPTY_I32;

  if (current.buffer === memory.buffer && current.byteOffset === ptr && current.length === length)
    return current;

  return new Int32Array(memory.buffer, ptr, length);
}

/** Whether a mesh sits at the body origin unrotated (so a cached, unplaced native mesh can be shared). */
function isIdentityPlacement(g: ShapeGeometry): boolean {
  const p = g.position, q = g.rotation;
  return p.x === 0 && p.y === 0 && p.z === 0 && q.x === 0 && q.y === 0 && q.z === 0;
}

/** Mesh vertices scaled, rotated and offset into body space, for a mesh with its own placement. */
function bakeMesh(g: ShapeGeometry): Float32Array {
  const points = g.points!;
  const scale = g.scale ?? Vector3.one;
  const out = new Float32Array(points.length);
  for (let i = 0; i + 2 < points.length; i += 3) {
    const v = g.rotation.rotate(new Vector3(points[i] * scale.x, points[i + 1] * scale.y, points[i + 2] * scale.z));
    out[i] = v.x + g.position.x;
    out[i + 1] = v.y + g.position.y;
    out[i + 2] = v.z + g.position.z;
  }

  return out;
}
