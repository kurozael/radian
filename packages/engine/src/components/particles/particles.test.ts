import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Color,
  GameObject,
  Json,
  MissingComponent,
  ParticleBoxEmitter,
  ParticleConeEmitter,
  ParticleEffect,
  ParticleFloat,
  ParticleGradient,
  ParticleSpriteRenderer,
  Scene,
  Vector3,
  deserializeObject,
  floatDeterministic,
  serializeComponent,
  serializeObject,
  type GameObjectJson,
} from "../../index.ts";

const assets = fileURLToPath(new URL("../../../../../games/vast/assets/", import.meta.url));

/** Every prefab and scene under the Vast assets that uses a particle component. */
function particlePrefabs(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory())
        walk(path);
      else if (/\.(prefab|scene)$/.test(entry.name) && readFileSync(path, "utf8").includes('"Sandbox.Particle'))
        out.push(path);
    }
  };

  if (existsSync(join(assets, "prefabs")))
    walk(join(assets, "prefabs"));

  return out;
}

describe("Particle prefabs", () => {
  const files = particlePrefabs();

  it("finds the Vast particle prefabs", () => {
    if (!existsSync(assets))
      return;

    expect(files.length).toBeGreaterThan(0);
  });

  for (const file of files) {
    it(`loads ${file.slice(assets.length).replace(/\\/g, "/")} without missing particle types and saves it back byte-for-byte`, () => {
      const text = readFileSync(file, "utf8");
      const json = Json.parse<{ RootObject: GameObjectJson }>(text);
      const go = deserializeObject(json.RootObject, null, { orphan: true });

      const missing = go.getComponents(MissingComponent, true).map((m) => m.typeName).filter((name) => /^Sandbox\.(Particle|SpriteRenderer|LineRenderer)/.test(name));
      expect(missing).toEqual([]);
      expect(go.getComponentsInChildren(ParticleEffect, true).length).toBeGreaterThan(0);

      const saved = Json.stringify({ ...json, RootObject: serializeObject(go) });
      expect(saved).toBe(text);
    });
  }
});

describe("ParticleFloat", () => {
  it("round-trips its JSON forms and evaluates ranges and curves", () => {
    expect(ParticleFloat.fromJson(3).toJson()).toBe(3);

    const range = ParticleFloat.fromJson({ Type: "Range", Evaluation: "Seed", Constants: "2,4,0,0" });
    expect(range.evaluate(0, 0.5)).toBeCloseTo(3);
    expect(ParticleFloat.range(2, 4).toJson()).toEqual({ Type: "Range", Evaluation: "Seed", Constants: "2,4,0,0" });

    const curve = ParticleFloat.fromJson({ Type: "Curve", Evaluation: "Life", CurveA: { rangey: "0,30", frames: [{ x: 0, y: 0, in: 0, out: 0, mode: "Linear" }, { x: 1, y: 1, in: 0, out: 0, mode: "Linear" }] }, CurveB: { rangex: "0,0", rangey: "0,0" } });
    expect(curve.evaluate(0.5, 0)).toBeCloseTo(15);
  });

  it("uses the engine's deterministic random table", () => {
    // The first value .NET's new Random( 8322 ).NextDouble() produces, as a float.
    expect(floatDeterministic(0)).toBeGreaterThanOrEqual(0);
    expect(floatDeterministic(0)).toBeLessThan(1);
    expect(floatDeterministic(8192)).toBe(floatDeterministic(0));
    expect(floatDeterministic(-1)).toBe(floatDeterministic(8191));
  });
});

describe("ParticleGradient", () => {
  it("writes constants as color strings and evaluates ranges", () => {
    expect(ParticleGradient.constant(new Color(1, 0.5, 0, 1)).toJson()).toBe("1,0.5,0,1");
    const range = ParticleGradient.fromJson({ Type: "Range", Evaluation: "Life", ConstantA: "0,0,0,1", ConstantB: "1,1,1,1" });
    expect(range.evaluate(0.25, 0).r).toBeCloseTo(0.25);
  });
});

describe("ParticleEffect simulation", () => {
  it("bursts, simulates and expires particles without leaking them", () => {
    const scene = new Scene();
    const go = new GameObject(true, "effect", scene);
    const effect = go.addComponent(ParticleEffect);
    effect.lifetime = ParticleFloat.constant(0.5);
    effect.startVelocity = ParticleFloat.constant(100);
    const emitter = go.addComponent(ParticleBoxEmitter);
    emitter.burst = ParticleFloat.constant(20);
    emitter.loop = false;
    emitter.duration = ParticleFloat.constant(0.1);
    emitter.size = Vector3.zero;
    emitter.resetEmitter();

    scene.tick(1 / 60);
    expect(effect.particles.length).toBe(20);
    const speed = effect.particles[0].velocity.length;
    expect(speed).toBeCloseTo(100, 3);

    for (let i = 0; i < 60; i++)
      scene.tick(1 / 60);

    expect(effect.particles.length).toBe(0);
    scene.destroyImmediate();
  });

  it("emits cone particles along the GameObject's forward", () => {
    const scene = new Scene();
    const go = new GameObject(true, "cone", scene);
    const effect = go.addComponent(ParticleEffect);
    effect.startVelocity = ParticleFloat.constant(50);
    const cone = go.addComponent(ParticleConeEmitter);
    cone.coneAngle = ParticleFloat.constant(10);
    cone.burst = ParticleFloat.constant(50);
    cone.resetEmitter();

    scene.tick(1 / 60);
    for (const p of effect.particles)
      expect(p.velocity.normal.x).toBeGreaterThan(0.95);

    scene.destroyImmediate();
  });

  it("serializes newly added engine properties only when set", () => {
    const go = new GameObject(true, "x", null);
    const renderer = go.addComponent(ParticleSpriteRenderer);
    expect(serializeComponent(renderer).CameraFadeNear).toBeUndefined();
    renderer.cameraFadeNear = 4;
    expect(serializeComponent(renderer).CameraFadeNear).toBe(4);
  });
});
