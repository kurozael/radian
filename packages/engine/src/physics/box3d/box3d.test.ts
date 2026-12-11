import { beforeAll, describe, expect, it } from "vitest";
import { Rotation } from "../../math/rotation.ts";
import { Vector3 } from "../../math/vector3.ts";
import { decodeBase64 } from "../../native/native-module.ts";
import { box3dSourceHash, recordedBox3dHash } from "../../../../../tools/native/build-box3d.ts";
import { BodyMotion, MOVE_STRIDE, type BodyDef, type QueryFilter, type QueryHit, type ShapeDef } from "../backend.ts";
import { CollisionRulesResult } from "../collision-rules.ts";
import { PhysicsShapeType, type ShapeGeometry } from "../physics-shape.ts";
import { Box3DBackend, type Box3DWorld } from "./box3d-backend.ts";
import wasm from "./box3d.wasm.ts";

// Backend-level tests of the Box3D bridge (native/box3d/bridge.c). the engine-facing behaviour is covered by
// ../physics.test.ts with VAST_PHYSICS_BACKEND=box3d.

let backend: Box3DBackend;

beforeAll(async () => {
  backend = new Box3DBackend();
  await backend.load();
});

/** A body definition with defaults. */
function bodyDef(motion: BodyMotion, position: Vector3, overrides: Partial<BodyDef> = {}): BodyDef {
  return {
    motion,
    position,
    rotation: Rotation.identity,
    linearVelocity: Vector3.zero,
    angularVelocity: Vector3.zero,
    linearDamping: 0,
    angularDamping: 0,
    gravityScale: 1,
    sleepThreshold: 0,
    isAwake: true,
    isBullet: false,
    locks: 0,
    mass: 0,
    inertiaScale: 1,
    massCenter: null,
    ...overrides,
  };
}

/** A shape definition with defaults. */
function shapeDef(geometry: Partial<ShapeGeometry> & { type: PhysicsShapeType }, overrides: Partial<ShapeDef> = {}): ShapeDef {
  return {
    geometry: { position: Vector3.zero, rotation: Rotation.identity, ...geometry },
    density: 2000,
    friction: 0.6,
    restitution: 0,
    isSensor: false,
    enableContactEvents: false,
    collisionClass: 0,
    ignoreTraces: false,
    ...overrides,
  };
}

/** A box geometry of half size `h`. */
function box(h: number, position = Vector3.zero): Partial<ShapeGeometry> & { type: PhysicsShapeType } {
  return { type: PhysicsShapeType.Box, halfExtents: new Vector3(h, h, h), position };
}

/** A filter that accepts every class, motion and non-sensor shape. */
function everything(overrides: Partial<QueryFilter> = {}): QueryFilter {
  return { classMask: new Uint32Array([0xffffffff, 0xffffffff, 0xffffffff]), motions: 7, sensors: 0, ignoreBodies: [], ignoreShapes: [], ...overrides };
}

let nextShape = 1;

/** A world with a 4000-inch static floor box (top at z = 0) in slot 0. */
function worldWithFloor(target = backend): { world: Box3DWorld; floorShape: number } {
  const world = target.createWorld({ gravity: new Vector3(0, 0, -850), maxBodies: 1024 });
  world.createBody(0, bodyDef(BodyMotion.Static, Vector3.zero));
  const floorShape = nextShape++;
  world.createShape(0, floorShape, shapeDef({ type: PhysicsShapeType.Box, halfExtents: new Vector3(2000, 2000, 10), position: new Vector3(0, 0, -10) }));
  return { world, floorShape };
}

/** Step `seconds` at 50 Hz. */
function run(world: Box3DWorld, seconds: number): void {
  for (let i = 0; i < Math.round(seconds * 50); i++)
    world.step(1 / 50, 1);
}

/** A body's position. */
function position(world: Box3DWorld, slot: number): Vector3 {
  const t = new Float64Array(7);
  world.getTransform(slot, t);
  return new Vector3(t[0], t[1], t[2]);
}

describe("box3d module", () => {
  it("is the SIMD build, imports nothing and matches its sources", () => {
    const module = new WebAssembly.Module(decodeBase64(wasm.base64));
    expect(WebAssembly.Module.imports(module)).toEqual([]);
    expect(backend.native.simd).toBe(true);
    expect(backend.native.doublePrecision).toBe(false);
    expect(backend.native.version).toBeGreaterThan(0);
    // Edited native/box3d sources without `npm run build:box3d` leave a stale module.
    expect(recordedBox3dHash()).toBe(box3dSourceHash());
  });
});

describe("box3d bodies", () => {
  it("fall, land on the floor and sleep", () => {
    const { world } = worldWithFloor();
    world.createBody(1, bodyDef(BodyMotion.Dynamic, new Vector3(0, 0, 100)));
    world.createShape(1, nextShape++, shapeDef(box(25)));
    world.commit();
    run(world, 0.2);
    expect(world.output.moveCount).toBe(1);
    expect(world.output.moves[0]).toBe(1);
    run(world, 3);
    const p = position(world, 1);
    expect(p.z).toBeCloseTo(25, 0);
    expect(world.isAwake(1)).toBe(false);
    expect(world.awakeBodyCount).toBe(0);
    world.destroy();
  });

  it("stack ten boxes without toppling", () => {
    const { world } = worldWithFloor();
    for (let i = 0; i < 10; i++) {
      world.createBody(1 + i, bodyDef(BodyMotion.Dynamic, new Vector3(0, 0, 25 + i * 50.5)));
      world.createShape(1 + i, nextShape++, shapeDef(box(25)));
    }

    world.commit();
    run(world, 5);
    const top = position(world, 10);
    expect(Math.hypot(top.x, top.y)).toBeLessThan(1);
    expect(top.z).toBeGreaterThan(470);
    world.destroy();
  });

  it("compute mass from density and apply overrides", () => {
    const { world } = worldWithFloor();
    world.createBody(1, bodyDef(BodyMotion.Dynamic, new Vector3(0, 0, 100)));
    world.createShape(1, nextShape++, shapeDef(box(25)));
    world.commit();
    // 50 inches = 1.27 m: 2.048 m^3 at 2000 kg/m^3.
    expect(world.massData(1).mass).toBeCloseTo(2000 * 1.27 ** 3, -1);
    world.setBodyProperties(1, { mass: 10, massCenter: new Vector3(0, 0, 5) });
    const data = world.massData(1);
    expect(data.mass).toBeCloseTo(10, 4);
    expect(data.center.z).toBeCloseTo(5, 4);
    world.destroy();
  });

  it("lock axes with a motion lock joint", () => {
    const world = backend.createWorld({ gravity: new Vector3(0, 0, -850), maxBodies: 16 });
    world.createBody(0, bodyDef(BodyMotion.Dynamic, new Vector3(0, 0, 100), { locks: 4 /* BodyLock.Z */ }));
    world.createShape(0, nextShape++, shapeDef(box(10)));
    world.commit();
    world.setVelocity(0, new Vector3(100, 0, 0), null);
    run(world, 1);
    const p = position(world, 0);
    expect(p.z).toBeCloseTo(100, 0);
    expect(p.x).toBeGreaterThan(90);
    world.destroy();
  });
});

describe("box3d events", () => {
  it("report sensor begin and end with the caller's shape ids", () => {
    const { world } = worldWithFloor();
    world.createBody(1, bodyDef(BodyMotion.Static, new Vector3(0, 0, 300)));
    const sensor = nextShape++;
    world.createShape(1, sensor, shapeDef(box(50), { isSensor: true }));
    world.createBody(2, bodyDef(BodyMotion.Dynamic, new Vector3(0, 0, 500)));
    const visitor = nextShape++;
    world.createShape(2, visitor, shapeDef({ type: PhysicsShapeType.Sphere, radius: 10 }));
    world.commit();

    const begins: number[] = [], ends: number[] = [];
    for (let i = 0; i < 150; i++) {
      world.step(1 / 50, 1);
      const o = world.output;
      for (let k = 0; k < o.sensorBeginCount; k++)
        begins.push(o.sensorBegin[2 * k], o.sensorBegin[2 * k + 1]);

      for (let k = 0; k < o.sensorEndCount; k++)
        ends.push(o.sensorEnd[2 * k], o.sensorEnd[2 * k + 1]);
    }

    expect(begins).toEqual([sensor, visitor]);
    expect(ends).toEqual([sensor, visitor]);
    world.destroy();
  });

  it("report contact begin with point, normal and approach speed", () => {
    const { world, floorShape } = worldWithFloor();
    world.createBody(1, bodyDef(BodyMotion.Dynamic, new Vector3(0, 0, 60)));
    const ball = nextShape++;
    world.createShape(1, ball, shapeDef({ type: PhysicsShapeType.Sphere, radius: 10 }, { enableContactEvents: true }));
    world.commit();
    let record: number[] | null = null;
    for (let i = 0; i < 50 && !record; i++) {
      world.step(1 / 50, 1);
      const o = world.output;
      if (o.contactBeginCount > 0)
        record = Array.from(o.contactBegin.subarray(0, 10));
    }

    expect(record).not.toBeNull();
    const [a, b, , , pz, nx, ny, nz, approach] = record!;
    expect([a, b].sort()).toEqual([floorShape, ball].sort());
    expect(pz).toBeCloseTo(0, 0);
    // Normal from A to B: up when the floor is A.
    const sign = a === floorShape ? 1 : -1;
    expect(nx).toBeCloseTo(0, 3);
    expect(ny).toBeCloseTo(0, 3);
    expect(nz * sign).toBeCloseTo(1, 3);
    // Dropped 50 inches: about 290 in/s at impact.
    expect(approach).toBeGreaterThan(200);
    world.destroy();
  });

  it("apply class rules: Ignore and Trigger pairs pass through", () => {
    for (const rule of [CollisionRulesResult.Ignore, CollisionRulesResult.Trigger]) {
      const { world } = worldWithFloor();
      world.setClassRule(0, 3, rule);
      world.createBody(1, bodyDef(BodyMotion.Dynamic, new Vector3(0, 0, 100)));
      world.createShape(1, nextShape++, shapeDef(box(10), { collisionClass: 3 }));
      world.createBody(2, bodyDef(BodyMotion.Dynamic, new Vector3(500, 0, 100)));
      world.createShape(2, nextShape++, shapeDef(box(10), { collisionClass: 4 }));
      world.commit();
      run(world, 1);
      expect(position(world, 1).z).toBeLessThan(-100);
      expect(position(world, 2).z).toBeCloseTo(10, 0);
      world.destroy();
    }
  });
});

describe("box3d queries", () => {
  /** A world with a static 50-inch box (top at z = 50) and a dynamic sphere above it out of the way. */
  function queryWorld(): { world: Box3DWorld; boxShape: number; sensorShape: number; hiddenShape: number } {
    const world = backend.createWorld({ gravity: Vector3.zero, maxBodies: 16 });
    world.createBody(0, bodyDef(BodyMotion.Static, new Vector3(0, 0, 25)));
    const boxShape = nextShape++;
    world.createShape(0, boxShape, shapeDef(box(25), { collisionClass: 1 }));
    world.createBody(1, bodyDef(BodyMotion.Static, new Vector3(0, 0, 100)));
    const sensorShape = nextShape++;
    world.createShape(1, sensorShape, shapeDef(box(10), { isSensor: true }));
    world.createBody(2, bodyDef(BodyMotion.Static, new Vector3(0, 0, 150)));
    const hiddenShape = nextShape++;
    world.createShape(2, hiddenShape, shapeDef(box(10), { ignoreTraces: true }));
    world.commit();
    return { world, boxShape, sensorShape, hiddenShape };
  }

  it("ray hits the box top with the right fraction, point and normal", () => {
    const { world, boxShape } = queryWorld();
    const hits: QueryHit[] = [];
    world.castRay(new Vector3(5, 5, 250), new Vector3(0, 0, -400), everything(), false, hits);
    expect(hits).toHaveLength(1);
    expect(hits[0].shapeId).toBe(boxShape);
    expect(hits[0].slot).toBe(0);
    expect(hits[0].fraction).toBeCloseTo(0.5, 4);
    expect(hits[0].point.z).toBeCloseTo(50, 3);
    expect(hits[0].normal.z).toBeCloseTo(1, 4);
    expect(hits[0].startedSolid).toBe(false);
    world.destroy();
  });

  it("filters by class, motion, sensor mode, ignore lists and IgnoreTraces", () => {
    const { world, boxShape, sensorShape } = queryWorld();
    const from = new Vector3(0, 0, 300), down = new Vector3(0, 0, -400);
    const cast = (filter: QueryFilter, all = true): number[] => {
      const hits: QueryHit[] = [];
      world.castRay(from, down, filter, all, hits);
      return hits.map((h) => h.shapeId);
    };

    expect(cast(everything())).toEqual([boxShape]);
    expect(cast(everything({ sensors: 1 }))).toEqual([sensorShape, boxShape]);
    expect(cast(everything({ sensors: 2 }))).toEqual([sensorShape]);
    expect(cast(everything({ classMask: new Uint32Array([1]) }))).toEqual([]);
    expect(cast(everything({ classMask: new Uint32Array([2]) }))).toEqual([boxShape]);
    expect(cast(everything({ motions: 4 }))).toEqual([]);
    expect(cast(everything({ ignoreBodies: [0] }))).toEqual([]);
    expect(cast(everything({ ignoreShapes: [boxShape], sensors: 1 }))).toEqual([sensorShape]);
    expect(cast(everything({ sensors: 1 }), false)).toEqual([sensorShape]);
    world.destroy();
  });

  it("sweeps spheres, boxes, capsules, cylinders and bodies", () => {
    const { world } = queryWorld();
    world.createBody(5, bodyDef(BodyMotion.Dynamic, new Vector3(300, 0, 300)));
    world.createShape(5, nextShape++, shapeDef(box(10)));
    world.commit();
    const from = new Vector3(300, 0, 300), translation = new Vector3(-300, 0, -280);
    const shapes = [
      { type: "sphere", radius: 10, topRadius: -1, a: Vector3.zero, b: Vector3.zero, bodySlot: -1 },
      { type: "box", radius: 0, topRadius: -1, a: new Vector3(-10, -10, -10), b: new Vector3(10, 10, 10), bodySlot: -1 },
      { type: "capsule", radius: 10, topRadius: -1, a: new Vector3(0, 0, -10), b: new Vector3(0, 0, 10), bodySlot: -1 },
      { type: "cylinder", radius: 10, topRadius: -1, a: new Vector3(0, 0, -10), b: new Vector3(0, 0, 10), bodySlot: -1 },
      { type: "body", radius: 0, topRadius: -1, a: Vector3.zero, b: Vector3.zero, bodySlot: 5 },
    ] as const;

    for (const shape of shapes) {
      const hits: QueryHit[] = [];
      // The swept body sits at the start: primitive sweeps skip it like the body sweep skips itself.
      world.castShape(from, Rotation.identity, { ...shape }, translation, everything({ ignoreBodies: [5] }), false, hits);
      expect(hits, shape.type).toHaveLength(1);
      expect(hits[0].slot).toBe(0);
      // The sweep comes down onto the box's top face from above and to the side; the normal faces the query.
      expect(hits[0].normal.z + hits[0].normal.x, shape.type).toBeGreaterThan(0.5);
      expect(hits[0].fraction).toBeGreaterThan(0.5);
      expect(hits[0].fraction).toBeLessThan(1);
    }

    world.destroy();
  });

  it("finds overlapping shapes", () => {
    const { world, boxShape, sensorShape } = queryWorld();
    const hits: QueryHit[] = [];
    world.overlapShape(new Vector3(0, 0, 70), Rotation.identity, { type: "sphere", radius: 40, topRadius: -1, a: Vector3.zero, b: Vector3.zero, bodySlot: -1 }, everything({ sensors: 1 }), true, hits);
    expect(hits.map((h) => h.shapeId).sort()).toEqual([boxShape, sensorShape].sort());
    world.destroy();
  });

  it("moves a character capsule along the floor and against a wall", () => {
    const { world } = worldWithFloor();
    world.createBody(1, bodyDef(BodyMotion.Static, new Vector3(100, 0, 50)));
    world.createShape(1, nextShape++, shapeDef({ type: PhysicsShapeType.Box, halfExtents: new Vector3(10, 200, 50) }));
    world.commit();
    const capsule = { a: new Vector3(0, 0, 16), b: new Vector3(0, 0, 56), radius: 16 };
    let p = new Vector3(0, 0, 0.5);
    let planes = 0;
    for (let i = 0; i < 50; i++) {
      // Push into the wall diagonally: the mover slides along it in +y.
      const result = world.moveCharacter(p, new Vector3(200, 200, -10), 1 / 50, capsule, everything());
      p = result.position;
      planes = result.planes.length;
    }

    expect(p.x).toBeLessThan(90 - 16 + 1);
    expect(p.x).toBeGreaterThan(90 - 16 - 2);
    expect(p.y).toBeGreaterThan(150);
    expect(p.z).toBeGreaterThan(-0.5);
    expect(planes).toBeGreaterThanOrEqual(2);
    world.destroy();
  });
});

describe("box3d joints", () => {
  it("keeps a revolute pendulum at its length", () => {
    const world = backend.createWorld({ gravity: new Vector3(0, 0, -850), maxBodies: 16 });
    world.createBody(0, bodyDef(BodyMotion.Dynamic, new Vector3(100, 0, 0)));
    world.createShape(0, nextShape++, shapeDef({ type: PhysicsShapeType.Sphere, radius: 5 }));
    world.commit();
    // Hinge about world y at the origin (joint frames' z axis turned onto y); the bob swings down.
    const handle = world.createJoint("revolute", -1, 0, {
      frameA: { position: Vector3.zero, rotation: new Rotation(-Math.SQRT1_2, 0, 0, Math.SQRT1_2) },
      frameB: { position: new Vector3(-100, 0, 0), rotation: new Rotation(-Math.SQRT1_2, 0, 0, Math.SQRT1_2) },
    });
    expect(handle).toBeGreaterThan(0);
    let minZ = 0;
    for (let i = 0; i < 100; i++) {
      world.step(1 / 50, 1);
      const p = position(world, 0);
      // Soft joint: the rod stretches a little under the swing's load.
      expect(Math.abs(p.length - 100)).toBeLessThan(0.5);
      minZ = Math.min(minZ, p.z);
    }

    expect(minZ).toBeLessThan(-95);
    world.destroyJoint(handle);
    world.destroy();
  });
});

describe("box3d determinism", () => {
  /** Drop a pile of mixed shapes and return the state hash and final move array after `steps`. */
  function pile(target: Box3DBackend, steps: number): { hash: number; moves: number[] } {
    const { world } = worldWithFloor(target);
    let shape = 100000;
    for (let i = 0; i < 200; i++) {
      const p = new Vector3((i % 7) * 30 - 90 + (i % 3), Math.floor(i / 7) % 6 * 30 - 75, 40 + Math.floor(i / 42) * 45 + (i % 5));
      world.createBody(1 + i, bodyDef(BodyMotion.Dynamic, p, { rotation: new Rotation(0, 0, Math.sin(i), Math.cos(i)).normal }));
      const kind = i % 3;
      world.createShape(1 + i, shape++, kind === 0 ? shapeDef(box(12)) : kind === 1 ? shapeDef({ type: PhysicsShapeType.Sphere, radius: 12 }) : shapeDef({ type: PhysicsShapeType.Capsule, radius: 8, halfHeight: 10 }));
    }

    world.commit();
    for (let i = 0; i < steps; i++)
      world.step(1 / 50, 1);

    const out = world.output;
    const moves = Array.from(out.moves.subarray(0, out.moveCount * MOVE_STRIDE));
    const hash = world.stateHash();
    world.destroy();
    return { hash, moves };
  }

  it("steps identical worlds bit-identically, in one module and across module instances", async () => {
    const a = pile(backend, 120);
    const b = pile(backend, 120);
    const other = new Box3DBackend();
    await other.load();
    const c = pile(other, 120);
    expect(a.moves.length).toBeGreaterThan(0);
    expect(b.hash).toBe(a.hash);
    expect(c.hash).toBe(a.hash);
    expect(b.moves).toEqual(a.moves);
    expect(c.moves).toEqual(a.moves);
  });

  it("keeps its output views valid when memory grows", () => {
    const { world } = worldWithFloor();
    world.createBody(1, bodyDef(BodyMotion.Dynamic, new Vector3(0, 0, 100)));
    world.createShape(1, nextShape++, shapeDef(box(10)));
    world.commit();
    world.step(1 / 50, 1);
    const before = backend.native.memoryBytes;
    const big = backend.createWorld({ gravity: Vector3.zero, maxBodies: 20000 });
    for (let i = 0; i < 20000; i++) {
      big.createBody(i, bodyDef(BodyMotion.Dynamic, new Vector3(i * 30, 0, 0)));
      big.createShape(i, nextShape++, shapeDef({ type: PhysicsShapeType.Sphere, radius: 10 }));
    }

    big.commit();
    big.step(1 / 50, 1);
    expect(backend.native.memoryBytes).toBeGreaterThan(before);
    expect(big.output.moveCount).toBe(20000);
    world.step(1 / 50, 1);
    expect(world.output.moveCount).toBe(1);
    expect(world.output.moves[0]).toBe(1);
    expect(world.output.moves[3]).toBeLessThan(100);
    big.destroy();
    world.destroy();
  });
});
