import { afterEach, describe, expect, it } from "vitest";
import {
  AmbientLight,
  BBox,
  BoxCollider,
  CameraComponent,
  CapsuleCollider,
  Color,
  Component,
  ComponentFlags,
  DirectionalLight,
  FovAxis,
  GameObjectFlags,
  Gizmo,
  ParticleBoxEmitter,
  ParticleConeEmitter,
  ParticleEffect,
  ParticleSphereEmitter,
  PointLight,
  PostProcessVolume,
  Scene,
  SceneVolume,
  SoundBoxComponent,
  SoundPointComponent,
  SphereCollider,
  SpotLight,
  SpriteRenderer,
  Transform,
  Vector2,
  Vector3,
  VolumetricFogVolume,
  drawSceneGizmos,
  drawSceneVolumeGizmo,
  property,
  register,
} from "../index.ts";
import { gizmoLines } from "../render/gizmo.ts";

/** What each gizmo draw saw: the object, its selection state and transform. */
const seen: Array<{ name: string; selected: boolean; position: Vector3; color: Color }> = [];

/** A component recording its gizmo draws. */
@register("Test.SceneGizmos.Recorder")
class Recorder extends Component {
  /** A sized property, reset to its default by `reset`. */
  @property radius = 100;
  /** A label property. */
  @property label = "default";
  /** Not a property: `reset` leaves it alone. */
  runtimeOnly = 1;

  /** Record the draw and dirty the color, which the next component must not inherit. */
  protected override drawGizmos(): void {
    seen.push({ name: this.gameObject.name, selected: Gizmo.isSelected, position: Gizmo.transform.position, color: Gizmo.draw.color });
    Gizmo.draw.color = Color.red;
  }
}

/** A component without gizmos. */
@register("Test.SceneGizmos.Plain")
class Plain extends Component {}

/** A component whose gizmo draw throws. */
@register("Test.SceneGizmos.Thrower")
class Thrower extends Component {
  /** Always fails. */
  protected override drawGizmos(): void {
    throw new Error("broken gizmo");
  }
}

/** A component sizing itself in `reset` after the base reset, as the engine overrides do. */
@register("Test.SceneGizmos.Fitted")
class Fitted extends Component {
  /** Sized to the object's scale on reset. */
  @property size = 10;
  /** Reset to its default by the base reset. */
  @property other = 5;

  /** Base reset, then fit. */
  override reset(): void {
    super.reset();
    this.size = this.worldScale.x * 100;
  }
}

afterEach(() => {
  seen.length = 0;
  Gizmo.clear();
  Gizmo.enabled = false;
  Gizmo.isSelected = false;
  Gizmo.transform = Transform.identity;
  Gizmo.draw.color = Color.white;
  Gizmo.draw.ignoreDepth = false;
});

describe("Component.reset", () => {
  it("puts every property back to its class default and leaves other fields", () => {
    const c = new Scene({ isEditor: true }).createObject(true, "A").addComponent(Recorder);
    c.radius = 5;
    c.label = "changed";
    c.runtimeOnly = 7;
    c.reset();
    expect(c.radius).toBe(100);
    expect(c.label).toBe("default");
    expect(c.runtimeOnly).toBe(7);
  });

  it("runs an override after the base reset", () => {
    const go = new Scene({ isEditor: true }).createObject(true, "Scaled");
    go.localScale = 3;
    const c = go.addComponent(Fitted);
    c.other = 1;
    c.reset();
    expect(c.size).toBe(300);
    expect(c.other).toBe(5);
  });
});

describe("drawSceneGizmos", () => {
  it("draws every active object's gizmo components in their world transform, flagging the selection", () => {
    const scene = new Scene({ isEditor: true });
    const a = scene.createObject(true, "A");
    a.worldPosition = new Vector3(10, 0, 0);
    a.addComponent(Recorder);
    a.addComponent(Plain);
    const child = scene.createObject(true, "Child");
    child.setParent(a, false);
    child.localPosition = new Vector3(0, 5, 0);
    child.addComponent(Recorder);

    drawSceneGizmos(scene, { selection: [child] });
    expect(seen.map((s) => s.name)).toEqual(["A", "Child"]);
    expect(seen[0].selected).toBe(false);
    expect(seen[1].selected).toBe(true);
    expect(seen[1].position.distance(new Vector3(10, 5, 0))).toBeLessThan(1e-6);
    // Each component starts from white, whatever the previous one left.
    expect(seen[1].color).toBe(Color.white);
    // The caller's gizmo state is restored.
    expect(Gizmo.transform).toBe(Transform.identity);
    expect(Gizmo.isSelected).toBe(false);
  });

  it("follows the engine's skips: gizmos off, disabled objects and components, hidden flags and tags, disabled types", () => {
    const scene = new Scene({ isEditor: true });
    const shown = scene.createObject(true, "Shown");
    shown.addComponent(Recorder);
    scene.createObject(false, "Disabled").addComponent(Recorder);
    scene.createObject(true, "DisabledComponent").addComponent(Recorder, false);
    const hiddenComponent = scene.createObject(true, "HiddenComponent").addComponent(Recorder);
    hiddenComponent.flags |= ComponentFlags.Hidden;
    const hiddenObject = scene.createObject(true, "HiddenObject");
    hiddenObject.flags |= GameObjectFlags.Hidden;
    hiddenObject.addComponent(Recorder);
    const tagged = scene.createObject(true, "Tagged");
    tagged.tags.add("hidden");
    tagged.addComponent(Recorder);

    drawSceneGizmos(scene, { selection: [], gizmosEnabled: false });
    expect(seen).toEqual([]);

    drawSceneGizmos(scene, { selection: [] });
    expect(seen.map((s) => s.name)).toEqual(["Shown"]);

    seen.length = 0;
    drawSceneGizmos(scene, { selection: [], isGizmoEnabled: (name) => name !== "Test.SceneGizmos.Recorder" });
    expect(seen).toEqual([]);
  });

  it("logs a throwing gizmo and keeps drawing the rest", () => {
    const scene = new Scene({ isEditor: true });
    const go = scene.createObject(true, "Mixed");
    go.addComponent(Recorder);
    go.addComponent(Thrower);
    expect(() => drawSceneGizmos(scene, { selection: [] })).not.toThrow();
    expect(seen.map((s) => s.name)).toEqual(["Mixed"]);
  });
});

/** Assert every emitted depth-tested gizmo vertex position and color is finite, returning the vertex count. */
function expectFiniteLines(): number {
  const buf = gizmoLines.depthTested;
  for (let i = 0; i < buf.count * 3; i++)
    expect(Number.isFinite(buf.positions[i])).toBe(true);
  for (let i = 0; i < buf.count * 4; i++)
    expect(Number.isFinite(buf.colors[i])).toBe(true);
  return buf.count;
}

/** Measure the maximum X coordinate among all emitted depth-tested gizmo vertices. */
function maxEmittedX(): number {
  const buf = gizmoLines.depthTested;
  let max = -Infinity;
  for (let i = 0; i < buf.count; i++)
    max = Math.max(max, buf.positions[i * 3]);
  return max;
}

describe("GizmoDraw primitives", () => {
  it("draws finite wireframe lines for lineCone, lineFrustum and lineCapsule", () => {
    Gizmo.enabled = true;

    Gizmo.clear();
    Gizmo.draw.lineCone(Vector3.zero, Vector3.forward, 100, 30, 16);
    expect(expectFiniteLines()).toBeGreaterThan(0);

    Gizmo.clear();
    Gizmo.draw.lineFrustum(10, 200, 8, 4.5, 160, 90);
    expect(expectFiniteLines()).toBeGreaterThan(0);

    Gizmo.clear();
    Gizmo.draw.lineCapsule(Vector3.zero, new Vector3(0, 0, 50), 12, 16);
    expect(expectFiniteLines()).toBeGreaterThan(0);

    // Degenerate capsule (a === b) falls back to a finite sphere without NaN.
    Gizmo.clear();
    Gizmo.draw.lineCapsule(Vector3.zero, Vector3.zero, 12, 16);
    expect(expectFiniteLines()).toBeGreaterThan(0);
  });
});

describe("built-in component gizmos", () => {
  it("draws CameraComponent body always and capped perspective or orthographic frustum when selected", () => {
    Gizmo.enabled = true;
    const scene = new Scene({ isEditor: true });
    const go = scene.createObject(true, "MainCamera");
    go.localScale = new Vector3(5, 5, 5);
    const cam = go.addComponent(CameraComponent);
    cam.fieldOfView = 70;
    cam.fovAxis = FovAxis.Horizontal;
    cam.zNear = 10;
    cam.zFar = 100000;

    // Unselected: compact cinema body, unscaled.
    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [] });
    const unselectedVerts = expectFiniteLines();
    expect(unselectedVerts).toBeGreaterThan(0);
    expect(maxEmittedX()).toBeLessThan(20);

    // Selected perspective: adds viewing frustum capped at preview far distance (600).
    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [go] });
    const perspVerts = expectFiniteLines();
    expect(perspVerts).toBeGreaterThan(unselectedVerts);
    expect(maxEmittedX()).toBeCloseTo(600, 3);

    // Selected orthographic: finite ortho frustum.
    cam.orthographic = true;
    cam.orthographicHeight = 400;
    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [go] });
    const orthoVerts = expectFiniteLines();
    expect(orthoVerts).toBeGreaterThan(unselectedVerts);
    expect(maxEmittedX()).toBeCloseTo(600, 3);
  });

  it("draws DirectionalLight, PointLight, SpotLight, AmbientLight and SpriteRenderer gizmos", () => {
    Gizmo.enabled = true;
    const scene = new Scene({ isEditor: true });

    const sunGo = scene.createObject(true, "Sun");
    const sun = sunGo.addComponent(DirectionalLight);
    sun.lightColor = new Color(0.01, 0.01, 0.01, 1);

    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [] });
    const sunUnselected = expectFiniteLines();
    expect(sunUnselected).toBeGreaterThan(0);

    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [sunGo] });
    expect(expectFiniteLines()).toBeGreaterThan(sunUnselected);
    sunGo.destroyImmediate();

    const pointGo = scene.createObject(true, "Point");
    const point = pointGo.addComponent(PointLight);
    point.radius = 250;

    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [] });
    const pointUnselected = expectFiniteLines();
    expect(pointUnselected).toBeGreaterThan(0);

    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [pointGo] });
    expect(expectFiniteLines()).toBeGreaterThan(pointUnselected);
    pointGo.destroyImmediate();

    const spotGo = scene.createObject(true, "Spot");
    const spot = spotGo.addComponent(SpotLight);
    spot.radius = 300;
    spot.coneOuter = 40;
    spot.coneInner = 15;

    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [] });
    const spotUnselected = expectFiniteLines();
    expect(spotUnselected).toBeGreaterThan(0);

    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [spotGo] });
    expect(expectFiniteLines()).toBeGreaterThan(spotUnselected);
    spotGo.destroyImmediate();

    const ambientGo = scene.createObject(true, "Ambient");
    ambientGo.addComponent(AmbientLight);
    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [ambientGo] });
    expect(expectFiniteLines()).toBeGreaterThan(0);
    ambientGo.destroyImmediate();

    const spriteGo = scene.createObject(true, "Sprite");
    const sprite = spriteGo.addComponent(SpriteRenderer);
    sprite.size = new Vector2(32, 24);
    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [] });
    expect(gizmoLines.depthTested.count).toBe(0);
    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [spriteGo] });
    expect(expectFiniteLines()).toBeGreaterThan(0);
  });

  it("draws VolumetricFogVolume (BBox and JSON bounds) and SceneVolume helpers", () => {
    Gizmo.enabled = true;
    const scene = new Scene({ isEditor: true });

    const fogGo = scene.createObject(true, "Fog");
    const fog = fogGo.addComponent(VolumetricFogVolume);
    fog.bounds = BBox.fromPositionAndSize(Vector3.zero, new Vector3(200, 150, 100));

    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [] });
    const fogUnselected = expectFiniteLines();
    expect(fogUnselected).toBeGreaterThan(0);

    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [fogGo] });
    expect(expectFiniteLines()).toBeGreaterThan(fogUnselected);

    // Raw { Mins, Maxs } JSON object assigned directly is also handled safely.
    (fog as unknown as { bounds: unknown }).bounds = { Mins: "-50,-50,-50", Maxs: "50,50,50" };
    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [fogGo] });
    expect(expectFiniteLines()).toBeGreaterThan(0);
    fogGo.destroyImmediate();

    const ppGo = scene.createObject(true, "PostProcess");
    const pp = ppGo.addComponent(PostProcessVolume);
    pp.sceneVolume = { Type: "Box", Box: { Mins: "-100,-100,-100", Maxs: "100,100,100" } };
    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [ppGo] });
    expect(expectFiniteLines()).toBeGreaterThan(0);

    // Direct drawSceneVolumeGizmo covers Sphere, Capsule and skips Infinite.
    Gizmo.clear();
    drawSceneVolumeGizmo(new SceneVolume({ Type: "Sphere", Sphere: { Center: "0,0,0", Radius: 64 } }), Color.cyan);
    expect(expectFiniteLines()).toBeGreaterThan(0);

    Gizmo.clear();
    drawSceneVolumeGizmo(new SceneVolume({ Type: "Capsule", Capsule: { CenterA: "0,0,0", CenterB: "0,0,80", Radius: 20 } }), Color.cyan);
    expect(expectFiniteLines()).toBeGreaterThan(0);

    Gizmo.clear();
    drawSceneVolumeGizmo(new SceneVolume({ Type: "Infinite" }), Color.cyan);
    expect(gizmoLines.depthTested.count).toBe(0);
  });

  it("draws ParticleBoxEmitter, ParticleSphereEmitter and ParticleConeEmitter gizmos", () => {
    Gizmo.enabled = true;
    const scene = new Scene({ isEditor: true });

    const boxGo = scene.createObject(true, "BoxEmitter");
    boxGo.addComponent(ParticleEffect);
    boxGo.addComponent(ParticleBoxEmitter);
    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [] });
    const boxUnselected = expectFiniteLines();
    expect(boxUnselected).toBeGreaterThan(0);
    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [boxGo] });
    expect(expectFiniteLines()).toBeGreaterThan(boxUnselected);
    boxGo.destroyImmediate();

    const sphereGo = scene.createObject(true, "SphereEmitter");
    sphereGo.addComponent(ParticleEffect);
    sphereGo.addComponent(ParticleSphereEmitter);
    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [] });
    expect(expectFiniteLines()).toBeGreaterThan(0);
    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [sphereGo] });
    expect(expectFiniteLines()).toBeGreaterThan(0);
    sphereGo.destroyImmediate();

    const coneGo = scene.createObject(true, "ConeEmitter");
    coneGo.addComponent(ParticleEffect);
    coneGo.addComponent(ParticleConeEmitter);
    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [] });
    const coneUnselected = expectFiniteLines();
    expect(coneUnselected).toBeGreaterThan(0);
    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [coneGo] });
    expect(expectFiniteLines()).toBeGreaterThan(coneUnselected);
  });

  it("draws BoxCollider, SphereCollider and CapsuleCollider wireframes only when selected", () => {
    Gizmo.enabled = true;
    const scene = new Scene({ isEditor: true });

    for (const [name, setup] of [
      ["Box", (go: ReturnType<Scene["createObject"]>) => { go.addComponent(BoxCollider); }],
      ["Sphere", (go: ReturnType<Scene["createObject"]>) => { go.addComponent(SphereCollider); }],
      ["Capsule", (go: ReturnType<Scene["createObject"]>) => { go.addComponent(CapsuleCollider); }],
    ] as const) {
      const go = scene.createObject(true, name);
      setup(go);

      Gizmo.clear();
      drawSceneGizmos(scene, { selection: [] });
      expect(gizmoLines.depthTested.count).toBe(0);

      Gizmo.clear();
      drawSceneGizmos(scene, { selection: [go] });
      expect(expectFiniteLines()).toBeGreaterThan(0);

      go.destroyImmediate();
    }
  });

  it("draws SoundPointComponent speaker icon always and attenuation sphere when selected", () => {
    Gizmo.enabled = true;
    const scene = new Scene({ isEditor: true });
    const go = scene.createObject(true, "Audio");
    const sound = go.addComponent(SoundPointComponent);
    sound.playOnStart = false;
    sound.distance = 400;

    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [] });
    const unselectedVerts = expectFiniteLines();
    expect(unselectedVerts).toBeGreaterThan(0);

    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [go] });
    expect(expectFiniteLines()).toBeGreaterThan(unselectedVerts);
    go.destroyImmediate();

    const boxGo = scene.createObject(true, "AudioBox");
    const box = boxGo.addComponent(SoundBoxComponent);
    box.playOnStart = false;
    Gizmo.clear();
    drawSceneGizmos(scene, { selection: [boxGo] });
    expect(expectFiniteLines()).toBeGreaterThan(0);
  });
});
