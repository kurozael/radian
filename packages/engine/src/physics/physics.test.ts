import { beforeAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  BoxCollider,
  CapsuleCollider,
  Collider,
  CollisionRules,
  CollisionRulesResult,
  Component,
  GameObject,
  HullCollider,
  HullPrimitiveType,
  Json,
  Model,
  ModelCollider,
  Physics,
  PlaneCollider,
  ResourceLibrary,
  Rigidbody,
  Rotation,
  Scene,
  SphereCollider,
  Vector2,
  Vector3,
  deserializeObject,
  register,
  serializeObject,
  type Collision,
  type CollisionStop,
  type GameObjectJson,
  type ICollisionListener,
  type ITriggerListener,
} from "../index.ts";
import { FileAssetProvider } from "../node.ts";

const assets = fileURLToPath(new URL("../../../../games/vast/assets/", import.meta.url));

// Runs against the backend VAST_PHYSICS_BACKEND names (default Box3D), for backends registered in physics/runtime.ts.
beforeAll(async () => {
  await Physics.init();
});

/** Run `seconds` of fixed ticks at 50 Hz. */
function simulate(scene: Scene, seconds: number, rate = 50): void {
  const steps = Math.round(seconds * rate);
  for (let i = 0; i < steps; i++)
    scene.fixedTick(1 / rate);
}

/** A scene with a large static floor at z = 0. */
function sceneWithFloor(): Scene {
  const scene = new Scene();
  const floor = new GameObject(true, "Floor", scene);
  floor.tags.add("world");
  floor.addComponent(PlaneCollider).scale = new Vector2(4000, 4000);
  return scene;
}

/** A dynamic 50-inch box at `position`. */
function dropBox(scene: Scene, position: Vector3, name = "Box"): { go: GameObject; rb: Rigidbody; collider: BoxCollider } {
  const go = new GameObject(true, name, scene);
  go.worldPosition = position;
  const collider = go.addComponent(BoxCollider);
  const rb = go.addComponent(Rigidbody);
  return { go, rb, collider };
}

const triggerCalls: string[] = [];

/** Records ITriggerListener callbacks. */
@register("Test.TriggerRecorder")
class TriggerRecorder extends Component implements ITriggerListener {
  onTriggerEnter(other: Collider): void {
    triggerCalls.push(`enter:${other.gameObject.name}`);
  }

  onTriggerExit(other: Collider): void {
    triggerCalls.push(`exit:${other.gameObject.name}`);
  }

  onObjectTriggerEnter(other: GameObject): void {
    triggerCalls.push(`object-enter:${other.name}`);
  }
}

const collisionCalls: string[] = [];

/** Records ICollisionListener callbacks. */
@register("Test.CollisionRecorder")
class CollisionRecorder extends Component implements ICollisionListener {
  onCollisionStart(collision: Collision): void {
    collisionCalls.push(`start:${collision.other.gameObject?.name}:${collision.contact.normalSpeed > 50 ? "fast" : "slow"}`);
  }

  onCollisionStop(collision: CollisionStop): void {
    collisionCalls.push(`stop:${collision.other.gameObject?.name}`);
  }
}

describe(`rigid bodies (${Physics.backendName})`, () => {
  it("fall under the engine gravity and come to rest on a plane", () => {
    // Low enough that the landing (about 520 in/s) does not make the box skid sideways: Box3D's sequential contact
    // solve with friction moves a box up to ~2 inches when it slams down flat at 17 m/s.
    const start = 150;
    const scene = sceneWithFloor();
    const { go, rb } = dropBox(scene, new Vector3(0, 0, start));

    simulate(scene, 0.5);
    // Free fall at 850 in/s^2 for 0.5 s drops about 106 inches (still airborne: the box bottom is ~18 inches up).
    expect(go.worldPosition.z).toBeLessThan(start - 90);
    expect(go.worldPosition.z).toBeGreaterThan(start - 120);
    expect(rb.velocity.z).toBeLessThan(-350);

    simulate(scene, 4);
    expect(go.worldPosition.z).toBeCloseTo(25, 0);
    expect(Math.abs(go.worldPosition.x)).toBeLessThan(0.5);
    expect(rb.velocity.length).toBeLessThan(1);
    expect(rb.sleeping).toBe(true);
    scene.destroyImmediate();
  });

  it("stacks, spheres roll and capsules settle", () => {
    const scene = sceneWithFloor();
    const a = dropBox(scene, new Vector3(0, 0, 30), "A");
    const b = dropBox(scene, new Vector3(0, 0, 90), "B");
    const ball = new GameObject(true, "Ball", scene);
    ball.worldPosition = new Vector3(300, 0, 100);
    ball.addComponent(SphereCollider).radius = 16;
    ball.addComponent(Rigidbody);
    const pill = new GameObject(true, "Pill", scene);
    pill.worldPosition = new Vector3(-300, 0, 100);
    pill.addComponent(CapsuleCollider);
    pill.addComponent(Rigidbody);

    simulate(scene, 4);
    expect(a.go.worldPosition.z).toBeCloseTo(25, 0);
    expect(b.go.worldPosition.z).toBeCloseTo(75, 0);
    expect(ball.worldPosition.z).toBeCloseTo(16, 0);
    expect(pill.worldPosition.z).toBeLessThan(40);
    scene.destroyImmediate();
  });

  it("teleports when the GameObject moves and keeps velocities set before it was built", () => {
    const scene = sceneWithFloor();
    const { go, rb } = dropBox(scene, new Vector3(0, 0, 25));
    rb.velocity = new Vector3(100, 0, 0);
    simulate(scene, 0.1);
    expect(go.worldPosition.x).toBeGreaterThan(5);

    go.worldPosition = new Vector3(1000, 0, 500);
    simulate(scene, 0.02);
    expect(go.worldPosition.x).toBeGreaterThan(995);
    expect(go.worldPosition.z).toBeGreaterThan(480);
    expect(rb.physicsBody!.position.x).toBeGreaterThan(995);
    scene.destroyImmediate();
  });

  it("lets a keyframed body push dynamic ones", () => {
    const scene = sceneWithFloor();
    const target = dropBox(scene, new Vector3(0, 0, 25), "Target");
    const pusher = new GameObject(true, "Pusher", scene);
    pusher.worldPosition = new Vector3(-100, 0, 30);
    pusher.addComponent(BoxCollider).scale = new Vector3(40, 200, 60);
    simulate(scene, 0.2);

    for (let i = 0; i < 50; i++) {
      pusher.worldPosition = pusher.worldPosition.add(new Vector3(6, 0, 0));
      scene.fixedTick(1 / 50);
    }

    expect(target.go.worldPosition.x).toBeGreaterThan(100);
    scene.destroyImmediate();
  });

  it("respects mass override, gravity scale and damping", () => {
    const scene = new Scene();
    const { rb } = dropBox(scene, new Vector3(0, 0, 1000));
    rb.massOverride = 42;
    simulate(scene, 0.04);
    expect(rb.mass).toBeCloseTo(42, 3);

    rb.gravityScale = 0;
    rb.velocity = Vector3.zero;
    simulate(scene, 0.5);
    expect(rb.velocity.length).toBeLessThan(0.01);

    rb.linearDamping = 5;
    rb.velocity = new Vector3(500, 0, 0);
    simulate(scene, 1);
    expect(rb.velocity.x).toBeLessThan(20);
    scene.destroyImmediate();
  });

  it("interpolates rendered poses between fixed ticks", () => {
    const scene = new Scene({ tickRate: 10 });
    const { go, rb } = dropBox(scene, new Vector3(0, 0, 0));
    rb.gravity = false;
    rb.velocity = new Vector3(100, 0, 0);
    scene.tick(0.1);
    scene.tick(0.1);
    const simulated = rb.physicsBody!.position.x;
    expect(simulated).toBeCloseTo(20, 0);
    scene.tick(0.05);
    // Half a tick on, the rendered pose is halfway between the last two steps (one step behind the simulation)...
    expect(go.worldPosition.x).toBeCloseTo(simulated - 5, 0);
    // ...and the next frame's gameplay sees the exact simulated pose again.
    scene.tick(0.001);
    expect(rb.physicsBody!.position.x).toBeCloseTo(simulated, 3);
    scene.destroyImmediate();
  });
});

describe(`triggers and collision events (${Physics.backendName})`, () => {
  it("fire trigger enter and exit with ITriggerListener and the callback fields", () => {
    triggerCalls.length = 0;
    const scene = sceneWithFloor();
    const zone = new GameObject(true, "Zone", scene);
    // The zone's bottom face sits 3 inches above the resting box's top: the box lands at ~800 in/s and bounces about
    // an inch (the default 0.05 restitution), and Box3D rests hulls on meshes (the PlaneCollider is the engine's
    // two-triangle mesh) one linear slop (~0.2 in) above the surface.
    zone.worldPosition = new Vector3(0, 0, 103);
    const trigger = zone.addComponent(BoxCollider);
    trigger.scale = new Vector3(200, 200, 100);
    trigger.isTrigger = true;
    zone.addComponent(TriggerRecorder);
    const entered: string[] = [];
    trigger.onTriggerEnter = (other) => entered.push(other.gameObject.name);

    const { go } = dropBox(scene, new Vector3(0, 0, 400), "Faller");
    simulate(scene, 3);
    expect(triggerCalls).toContain("enter:Faller");
    expect(triggerCalls).toContain("object-enter:Faller");
    expect(triggerCalls).toContain("exit:Faller");
    expect(entered).toEqual(["Faller"]);
    expect(go.worldPosition.z).toBeCloseTo(25, 0);
    scene.destroyImmediate();
  });

  it("keep a sleeping body inside a trigger and exit when it is destroyed", () => {
    triggerCalls.length = 0;
    const scene = sceneWithFloor();
    const zone = new GameObject(true, "Zone", scene);
    const trigger = zone.addComponent(BoxCollider);
    trigger.scale = new Vector3(400, 400, 200);
    trigger.isTrigger = true;
    zone.addComponent(TriggerRecorder);
    const { go, rb } = dropBox(scene, new Vector3(0, 0, 60), "Sleeper");
    simulate(scene, 4);
    expect(rb.sleeping).toBe(true);
    expect(triggerCalls.filter((c) => c === "enter:Sleeper")).toHaveLength(1);
    expect(triggerCalls).not.toContain("exit:Sleeper");
    expect(trigger.touching.map((c) => c.gameObject.name)).toEqual(["Sleeper"]);

    go.destroy();
    scene.tick(0);
    expect(triggerCalls).toContain("exit:Sleeper");
    expect(trigger.touching).toHaveLength(0);
    scene.destroyImmediate();
  });

  it("send collision start and stop to ICollisionListener components", () => {
    collisionCalls.length = 0;
    const scene = sceneWithFloor();
    const { go } = dropBox(scene, new Vector3(0, 0, 200), "Lander");
    go.addComponent(CollisionRecorder);
    simulate(scene, 2);
    expect(collisionCalls[0]).toBe("start:Floor:fast");

    go.worldPosition = new Vector3(0, 0, 500);
    simulate(scene, 0.1);
    expect(collisionCalls).toContain("stop:Floor");
    scene.destroyImmediate();
  });
});

describe(`traces (${Physics.backendName})`, () => {
  /** A static box target at x = 200 (faces at x = 175 and 225) tagged `tag`. */
  function target(scene: Scene, tag: string, position = new Vector3(200, 0, 0)): GameObject {
    const go = new GameObject(true, `Target-${tag}`, scene);
    go.worldPosition = position;
    go.tags.add(tag);
    go.addComponent(BoxCollider).static = true;
    return go;
  }

  it("ray hits the nearest collider with the right normal, fraction and objects", () => {
    const scene = new Scene();
    const near = target(scene, "near");
    target(scene, "far", new Vector3(500, 0, 0));

    const tr = scene.trace.ray(new Vector3(0, 0, 0), new Vector3(1000, 0, 0)).run();
    expect(tr.hit).toBe(true);
    expect(tr.gameObject?.name).toBe(near.name);
    expect(tr.collider).toBe(near.getComponent(BoxCollider));
    expect(tr.fraction).toBeCloseTo(0.175, 3);
    expect(tr.hitPosition.x).toBeCloseTo(175, 1);
    expect(tr.endPosition.x).toBeCloseTo(175, 1);
    expect(tr.normal.x).toBeCloseTo(-1, 3);
    expect(tr.hasTag("near")).toBe(true);
    expect(tr.startedSolid).toBe(false);

    const miss = scene.trace.ray(new Vector3(0, 0, 0), new Vector3(0, 1000, 0)).run();
    expect(miss.hit).toBe(false);
    expect(miss.fraction).toBe(1);
    expect(miss.endPosition.y).toBe(1000);
    scene.destroyImmediate();
  });

  it("filters by tags, ignores objects and runs all hits sorted", () => {
    const scene = new Scene();
    const near = target(scene, "near");
    const far = target(scene, "far", new Vector3(500, 0, 0));
    const ray = scene.trace.ray(new Vector3(0, 0, 0), new Vector3(1000, 0, 0));

    expect(ray.withTag("far").run().gameObject?.name).toBe(far.name);
    expect(ray.withoutTags("near").run().gameObject?.name).toBe(far.name);
    expect(ray.withAnyTags("nope", "far").run().gameObject?.name).toBe(far.name);
    expect(ray.withTag("nope").run().hit).toBe(false);
    expect(ray.ignoreGameObject(near).run().gameObject?.name).toBe(far.name);
    expect(ray.ignoreGameObjectHierarchy(near).run().gameObject?.name).toBe(far.name);

    const all = ray.runAll();
    expect(all.map((r) => r.gameObject?.name)).toEqual([near.name, far.name]);
    expect(all[1].fraction).toBeCloseTo(0.475, 3);

    // The builder is immutable: branching from `ray` above did not change it.
    expect(ray.run().gameObject?.name).toBe(near.name);
    scene.destroyImmediate();
  });

  it("sweeps spheres, boxes and capsules", () => {
    const scene = new Scene();
    target(scene, "box");
    const from = new Vector3(0, 0, 0), to = new Vector3(1000, 0, 0);

    const sphere = scene.trace.sphere(10, from, to).run();
    expect(sphere.hit).toBe(true);
    expect(sphere.fraction).toBeCloseTo(0.165, 2);
    expect(sphere.endPosition.x).toBeCloseTo(165, 0);
    expect(sphere.hitPosition.x).toBeCloseTo(175, 0);
    expect(sphere.normal.x).toBeCloseTo(-1, 2);

    const box = scene.trace.box(new Vector3(40, 40, 40), from, to).run();
    expect(box.fraction).toBeCloseTo(0.155, 2);
    expect(box.normal.x).toBeCloseTo(-1, 2);

    const capsule = scene.trace.capsule({ centerA: new Vector3(0, 0, -20), centerB: new Vector3(0, 0, 20), radius: 5 }, from, to).run();
    expect(capsule.fraction).toBeCloseTo(0.17, 2);

    const startedInside = scene.trace.ray(new Vector3(200, 0, 0), new Vector3(1000, 0, 0)).run();
    expect(startedInside.startedSolid).toBe(true);
    scene.destroyImmediate();
  });

  it("skips triggers unless asked and sweeps bodies", () => {
    const scene = new Scene();
    const zone = new GameObject(true, "Zone", scene);
    zone.worldPosition = new Vector3(100, 0, 0);
    const trigger = zone.addComponent(SphereCollider);
    trigger.isTrigger = true;
    trigger.radius = 20;
    const wall = target(scene, "wall");
    const from = new Vector3(0, 0, 0), to = new Vector3(1000, 0, 0);

    expect(scene.trace.ray(from, to).run().gameObject?.name).toBe(wall.name);
    expect(scene.trace.ray(from, to).hitTriggers().run().gameObject?.name).toBe(zone.name);
    expect(scene.trace.ray(from, to).hitTriggersOnly().runAll().map((r) => r.gameObject?.name)).toEqual([zone.name]);

    const mover = new GameObject(true, "Mover", scene);
    mover.addComponent(BoxCollider).scale = new Vector3(20, 20, 20);
    const rb = mover.addComponent(Rigidbody);
    rb.gravity = false;
    const sweep = scene.trace.body(rb.physicsBody!, new Vector3(1000, 0, 0)).run();
    expect(sweep.gameObject?.name).toBe(wall.name);
    expect(sweep.endPosition.x).toBeCloseTo(165, 0);
    scene.destroyImmediate();
  });

  it("honours IgnoreTraces and collider tags inherited from parents", () => {
    const scene = new Scene();
    const parent = new GameObject(true, "Ship", scene);
    parent.tags.add("ship");
    const child = new GameObject(true, "Hull", parent);
    child.worldPosition = new Vector3(200, 0, 0);
    child.addComponent(BoxCollider).static = true;
    const ray = scene.trace.ray(new Vector3(0, 0, 0), new Vector3(1000, 0, 0));
    expect(ray.run().gameObject?.name).toBe(child.name);
    expect(ray.withoutTags("ship").run().hit).toBe(false);

    child.getComponent(BoxCollider)!.colliderFlags = 1;
    expect(ray.run().hit).toBe(false);
    scene.destroyImmediate();
  });
});

describe(`collision rules (${Physics.backendName})`, () => {
  it("parse the engine's Collision.config and resolve tag sets", () => {
    const rules = CollisionRules.fromJson({
      Defaults: { solid: "Collide", trigger: "Trigger", ladder: "Ignore", water: "Trigger", playerclip: "Collide" },
      Pairs: [
        { a: "solid", b: "solid", r: "Collide" },
        { a: "trigger", b: "playerclip", r: "Ignore" },
        { a: "trigger", b: "solid", r: "Trigger" },
      ],
    });
    expect(rules.getCollisionRule("solid", "solid")).toBe(CollisionRulesResult.Collide);
    expect(rules.getCollisionRule("trigger", "playerclip")).toBe(CollisionRulesResult.Ignore);
    expect(rules.getCollisionRule("trigger", "solid")).toBe(CollisionRulesResult.Trigger);
    expect(rules.getCollisionRule("ladder", "solid")).toBe(CollisionRulesResult.Ignore);
    expect(rules.getCollisionRule("anything", "else")).toBe(CollisionRulesResult.Collide);
    expect(rules.getCollisionRuleForSets(["solid", "ladder"], ["solid"])).toBe(CollisionRulesResult.Collide);
    expect(rules.getCollisionRuleForSets(["ladder"], ["world"])).toBe(CollisionRulesResult.Ignore);
  });

  it("let ignored tag pairs pass through each other", () => {
    const previous = CollisionRules.current;
    CollisionRules.current = CollisionRules.fromJson({ Pairs: [{ a: "ghost", b: "world", r: "Ignore" }] });
    try {
      const scene = sceneWithFloor();
      const ghost = dropBox(scene, new Vector3(0, 0, 100), "Ghost");
      ghost.go.tags.add("ghost");
      const solid = dropBox(scene, new Vector3(200, 0, 100), "Solid");
      simulate(scene, 1.5);
      expect(solid.go.worldPosition.z).toBeCloseTo(25, 0);
      expect(ghost.go.worldPosition.z).toBeLessThan(-100);
      scene.destroyImmediate();
    } finally {
      CollisionRules.current = previous;
    }
  });
});

describe(`components (${Physics.backendName})`, () => {
  it("merge colliders under one Rigidbody into a compound and fall back when it is removed", () => {
    const scene = sceneWithFloor();
    const root = new GameObject(true, "Dumbbell", scene);
    root.worldPosition = new Vector3(0, 0, 200);
    const rb = root.addComponent(Rigidbody);
    for (const x of [-60, 60]) {
      const end = new GameObject(true, `End${x}`, root);
      end.localPosition = new Vector3(x, 0, 0);
      end.addComponent(SphereCollider).radius = 20;
    }

    simulate(scene, 3);
    expect(rb.physicsBody!.shapes).toHaveLength(2);
    expect(root.worldPosition.z).toBeCloseTo(20, 0);
    expect(root.children[0].worldPosition.z).toBeCloseTo(20, 0);

    rb.enabled = false;
    const ends = root.children.map((c) => c.getComponent(SphereCollider)!);
    expect(ends.every((c) => c.keyBody !== null)).toBe(true);
    scene.destroyImmediate();
  });

  it("builds hull colliders from primitives and points", () => {
    const scene = sceneWithFloor();
    const cone = new GameObject(true, "Cone", scene);
    cone.worldPosition = new Vector3(0, 0, 100);
    const hull = cone.addComponent(HullCollider);
    hull.type = HullPrimitiveType.Cylinder;
    hull.height = 40;
    hull.radius = 20;
    cone.addComponent(Rigidbody);
    simulate(scene, 3);
    expect(cone.worldPosition.z).toBeCloseTo(20, 0);
    scene.destroyImmediate();
  });

  it("uses a model's baked hulls, shared between colliders and scaled per collider", () => {
    const model = new Model("test/rock.model");
    const octahedron = [10, 0, 0, -10, 0, 0, 0, 10, 0, 0, -10, 0, 0, 0, 10, 0, 0, -10];
    (model as unknown as { parse(json: unknown): void }).parse({ version: 1, mesh: "rock.glb", materials: {}, bounds: { mins: [-10, -10, -10], maxs: [10, 10, 10] }, physics: { parts: [{ hulls: [{ points: octahedron }] }] } });
    model.state = "loaded";

    const scene = new Scene();
    const small = new GameObject(true, "Small", scene);
    const big = new GameObject(true, "Big", scene);
    big.worldPosition = new Vector3(100, 0, 0);
    big.worldScale = new Vector3(2, 2, 2);
    for (const go of [small, big]) {
      const collider = go.addComponent(ModelCollider);
      collider.static = true;
      collider.model = model;
    }

    const down = (x: number) => scene.trace.ray(new Vector3(x, 0, 100), new Vector3(x, 0, -100)).run();
    expect(down(0).hitPosition.z).toBeCloseTo(10, 0);
    expect(down(100).hitPosition.z).toBeCloseTo(20, 0);
    expect(down(0).collider).toBe(small.getComponent(ModelCollider));
    scene.destroyImmediate();
  });

  it("collides with the wreck model's imported hull, and falls back to bounds without one", () => {
    if (!existsSync(`${assets}models/tyco_specter_class.model`))
      return;

    ResourceLibrary.setProvider(new FileAssetProvider(assets));
    const model = Model.load("models/tyco_specter_class.model");
    const hull = (model.json as unknown as { physics?: { parts: Array<{ hulls: Array<{ points: number[] }> }> } }).physics?.parts[0].hulls[0].points;
    expect(hull?.length).toBeLessThanOrEqual(32 * 3);

    const scene = new Scene();
    const go = new GameObject(true, "Wreck", scene);
    const collider = go.addComponent(ModelCollider);
    collider.static = true;
    collider.model = model;
    const tr = scene.trace.ray(new Vector3(0, 0, 100), new Vector3(0, 0, -100)).run();
    expect(tr.hit).toBe(true);
    expect(tr.hitPosition.z).toBeGreaterThan(0);
    expect(tr.hitPosition.z).toBeLessThanOrEqual(model.bounds.maxs.z + 0.01);

    const bare = new Model("test/bare.model");
    (bare as unknown as { parse(json: unknown): void }).parse({ version: 1, mesh: "bare.glb", materials: {}, bounds: { mins: [-5, -5, -5], maxs: [5, 5, 15] } });
    bare.state = "loaded";
    collider.model = bare;
    expect(scene.trace.ray(new Vector3(0, 0, 100), new Vector3(0, 0, -100)).run().hitPosition.z).toBeCloseTo(15, 1);
    scene.destroyImmediate();
  });
});

describe("serialization", () => {
  it("re-saves the wreck prefab's ModelCollider byte for byte", () => {
    const path = `${assets}prefabs/wrecks/wreck.prefab`;
    if (!existsSync(path))
      return;

    ResourceLibrary.setProvider(new FileAssetProvider(assets));
    const json = Json.parse<{ RootObject: GameObjectJson }>(readFileSync(path, "utf8"));
    const original = json.RootObject.Components!.find((c) => c.__type === "Sandbox.ModelCollider")!;
    const go = deserializeObject(json.RootObject, null, { orphan: true });
    expect(go.getComponent(ModelCollider, true)).toBeInstanceOf(ModelCollider);
    const saved = serializeObject(go).Components!.find((c) => c.__type === "Sandbox.ModelCollider")!;
    expect(Json.stringify(saved)).toBe(Json.stringify(original));
  });

  it("round-trips every physics component in the engine's JSON shape", () => {
    const components = [
      { __type: "Sandbox.Rigidbody", __guid: "11111111-1111-1111-1111-111111111111", __enabled: true, Flags: 0, AngularDamping: 0, Gravity: true, LinearDamping: 0.5, Locking: { Pitch: true }, MassCenterOverride: "0,0,0", MassOverride: 10, MotionEnabled: true, OverrideMassCenter: false, RigidbodyFlags: 0, StartAsleep: false },
      { __type: "Sandbox.BoxCollider", __guid: "22222222-2222-2222-2222-222222222222", __enabled: true, Flags: 0, Center: "0,0,10", IsTrigger: false, Scale: "20,30,40", Static: false, Surface: null, SurfaceVelocity: "0,0,0", Friction: 0.3 },
      { __type: "Sandbox.SphereCollider", __guid: "33333333-3333-3333-3333-333333333333", __enabled: true, Flags: 0, Center: "0,0,0", IsTrigger: true, Radius: 12, Static: false, Surface: null, SurfaceVelocity: "0,0,0", Friction: null },
      { __type: "Sandbox.CapsuleCollider", __guid: "44444444-4444-4444-4444-444444444444", __enabled: true, Flags: 0, End: "0,0,30", IsTrigger: false, Radius: 8, Start: "0,0,0", Static: false, Surface: null, SurfaceVelocity: "0,0,0", Friction: null },
      { __type: "Sandbox.HullCollider", __guid: "55555555-5555-5555-5555-555555555555", __enabled: true, Flags: 0, BoxSize: "50,50,50", Center: "0,0,0", Height: 50, IsTrigger: false, Points: ["0,0,0", "1,0,0", "0,1,0", "0,0,1"], Radius: 25, Radius2: 0, Slices: 16, Static: false, Surface: null, SurfaceVelocity: "0,0,0", Type: "Points", Friction: null },
      { __type: "Sandbox.PlaneCollider", __guid: "66666666-6666-6666-6666-666666666666", __enabled: true, Flags: 0, Center: "0,0,0", IsTrigger: false, Normal: "0,0,1", Scale: "100,200", Static: true, Surface: null, SurfaceVelocity: "0,0,0", Friction: null },
    ];

    const sorted = (c: Record<string, unknown>) => {
      const { __type, __guid, __enabled, Flags, ...rest } = c;
      const out: Record<string, unknown> = { __type, __guid, __enabled, Flags };
      for (const key of Object.keys(rest).sort())
        out[key] = rest[key];
      return out;
    };

    const json: GameObjectJson = { __guid: "77777777-7777-7777-7777-777777777777", Name: "Physics", Components: components, Children: [] };
    const go = deserializeObject(json, null, { orphan: true });
    const saved = serializeObject(go).Components!;
    expect(saved.map((c) => Json.stringify(c))).toEqual(components.map((c) => Json.stringify(sorted(c))));
  });
});

describe(`rotation helpers (${Physics.backendName})`, () => {
  it("keeps rotated colliders oriented", () => {
    const scene = new Scene();
    const go = new GameObject(true, "Tilted", scene);
    go.worldPosition = new Vector3(200, 0, 0);
    go.worldRotation = Rotation.fromYaw(45);
    go.addComponent(BoxCollider).static = true;
    const tr = scene.trace.ray(new Vector3(0, 0, 0), new Vector3(1000, 0, 0)).run();
    // A 50-inch box turned 45 degrees presents a corner: 25 * sqrt(2) in front of its centre.
    expect(tr.hitPosition.x).toBeCloseTo(200 - 25 * Math.SQRT2, 0);
    scene.destroyImmediate();
  });
});
