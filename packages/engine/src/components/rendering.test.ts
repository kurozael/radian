import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CameraComponent, Component, DirectionalLight, Json, Model, ModelRenderer, ResourceLibrary, Scene, Time, TrailRenderer, Vector3, deserializeObject, serializeObject, type GameObjectJson, type ModelJson } from "../index.ts";
import { FileAssetProvider } from "../node.ts";

const assets = fileURLToPath(new URL("../../../../games/vast/assets/", import.meta.url));

/** A Model parsed from inline JSON, without an asset provider. */
function modelFrom(json: ModelJson): Model {
  const model = new Model("test.model");
  (model as unknown as { parse(json: ModelJson): void }).parse(json);
  return model;
}

describe("ModelRenderer.Materials", () => {
  it("round-trips the engine's per-slot overrides in both the path and { Id, Path } forms", () => {
    const text = JSON.stringify({
      RootObject: {
        __guid: "30b7a429-dc2c-4dcd-bebc-7a42c8f36114",
        Name: "x",
        Components: [
          {
            __type: "Sandbox.ModelRenderer",
            __guid: "7a1b3e07-21bc-4fcf-9adf-6089976b81ce",
            Materials: { indexed: { "0": { Id: "c956ec11-6396-4aef-9fed-4d518ed3466a", Path: "models/asteroids/gems/asteroid1d_voidstone.vmat" }, "2": "materials/x.mat" } },
          },
        ],
        Children: [],
      },
    });

    const json = Json.parse<{ RootObject: GameObjectJson }>(text);
    const go = deserializeObject(json.RootObject, null, { orphan: true });
    const saved = serializeObject(go).Components![0];
    expect(saved.Materials).toEqual(json.RootObject.Components![0].Materials);
  });

  it("re-saves the voidstone prefab's ModelRenderer unchanged", () => {
    const path = `${assets}prefabs/asteroids/voidstoneasteroid.prefab`;
    if (!existsSync(path))
      return;

    ResourceLibrary.setProvider(new FileAssetProvider(assets));
    const json = Json.parse<{ RootObject: GameObjectJson }>(readFileSync(path, "utf8"));
    const original = json.RootObject.Components!.find((c) => c.__type === "Sandbox.ModelRenderer")!;
    const go = deserializeObject(json.RootObject, null, { orphan: true });
    const saved = serializeObject(go).Components!.find((c) => c.__type === "Sandbox.ModelRenderer")!;
    expect(Json.stringify(saved)).toBe(Json.stringify(original));

    const renderer = go.getComponent(ModelRenderer, true)!;
    expect(renderer.slotMaterialOverride("Asteroid1d_Crystal")?.path).toBe("models/asteroids/gems/asteroid1d_voidstone.mat");
  });

  it("indexes overrides by the model's slot order", () => {
    const model = modelFrom({
      version: 1,
      mesh: "test.glb",
      materials: { Hull: "materials/hull.mat", Glass: "materials/glass.mat", Trim: "materials/hull.mat" },
      bounds: { mins: [0, 0, 0], maxs: [1, 1, 1] },
      slots: ["materials/glass.mat", "materials/hull.mat"],
    });

    expect(model.materialSlot("Glass")).toBe(0);
    expect(model.materialSlot("Hull")).toBe(1);
    expect(model.materialSlot("Trim")).toBe(1);
    expect(model.materialSlot("Unknown")).toBe(-1);

    const renderer = new ModelRenderer();
    renderer.model = model;
    renderer.materials = { indexed: { "1": "materials/paint.mat" } };
    expect(renderer.slotMaterialOverride("Glass")).toBeNull();
  });

  it("falls back to distinct material order for models written before slots", () => {
    const model = modelFrom({
      version: 1,
      mesh: "test.glb",
      materials: { Hull: "materials/hull.mat", Trim: "materials/hull.mat", Glass: "materials/glass.mat" },
      bounds: { mins: [0, 0, 0], maxs: [1, 1, 1] },
    });

    expect(model.materialSlot("Trim")).toBe(0);
    expect(model.materialSlot("Glass")).toBe(1);
  });
});

describe("DirectionalLight.sceneSun", () => {
  /** A scene with directional lights named by `names`, enabled in that order. */
  function lights(names: string): { scene: Scene; light: Record<string, DirectionalLight> } {
    const scene = new Scene({ activate: false });
    const light: Record<string, DirectionalLight> = {};
    for (const name of names)
      light[name] = scene.createObject(true, name).addComponent(DirectionalLight);
    return { scene, light };
  }

  it("is the light in the last slot of the engine's light list: the most recently enabled while none is removed", () => {
    const a = lights("KFR");
    expect(DirectionalLight.sceneSun(a.scene)).toBe(a.light.R);
    const b = lights("RFK");
    expect(DirectionalLight.sceneSun(b.scene)).toBe(b.light.K);

    // Re-enabling makes a light the newest again (engine creates a new SceneDirectionalLight).
    b.light.R.enabled = false;
    b.light.R.enabled = true;
    expect(DirectionalLight.sceneSun(b.scene)).toBe(b.light.R);
  });

  it("keeps a removed light lighting until the next frame has rendered, then moves the last slot into its place", () => {
    // Measured in the engine with ShipThumbnails' rig: disabling Rim of Key, Fill, Rim hands the scene to Fill a frame
    // later, and of Fill, Key, Rim to Key.
    const a = lights("KFR");
    a.light.R.enabled = false;
    expect(DirectionalLight.sceneSun(a.scene)).toBe(a.light.R);
    a.scene.tick(0.016);
    expect(DirectionalLight.sceneSun(a.scene)).toBe(a.light.R);
    a.scene.tick(0.016);
    expect(DirectionalLight.sceneSun(a.scene)).toBe(a.light.F);

    const b = lights("FKR");
    b.light.R.gameObject.enabled = false;
    b.scene.tick(0.016);
    b.scene.tick(0.016);
    expect(DirectionalLight.sceneSun(b.scene)).toBe(b.light.K);

    // The scene's sun disabled before a rig's Key, Fill and Rim are enabled: Rim lights the first frame, then Rim
    // moves into the sun's slot and Fill is last, as the engine renders it.
    const c = lights("S");
    c.light.S.enabled = false;
    for (const name of "KFR")
      c.light[name] = c.scene.createObject(true, name).addComponent(DirectionalLight);
    expect(DirectionalLight.sceneSun(c.scene)).toBe(c.light.R);
    c.scene.tick(0.016);
    c.scene.tick(0.016);
    expect(DirectionalLight.sceneSun(c.scene)).toBe(c.light.F);

    // With every light gone the scene has no sun.
    for (const name of "KFR")
      c.light[name].enabled = false;
    c.scene.tick(0.016);
    c.scene.tick(0.016);
    expect(DirectionalLight.sceneSun(c.scene)).toBeNull();
    for (const { scene } of [a, b, c])
      scene.destroyImmediate();
  });
});

describe("CameraComponent.hasPostProcessStack", () => {
  it("is built at the end of the first scene update after the camera is enabled, as the engine's PostProcessSystem does", () => {
    const scene = new Scene({ activate: false });
    // A camera set up and rendered in one go (ShipThumbnails' RenderToTexture rig) renders with no post processing.
    const camera = scene.createObject(true, "Camera").addComponent(CameraComponent);
    expect(camera.hasPostProcessStack).toBe(false);
    scene.tick(0.016);
    expect(camera.hasPostProcessStack).toBe(true);

    // A camera enabled during an update is built at that update's end; re-enabling keeps the stack.
    let late: CameraComponent | null = null;
    class SpawnCamera extends Component {
      protected override onUpdate(): void {
        late ??= scene.createObject(true, "Late Camera").addComponent(CameraComponent);
      }
    }
    scene.createObject(true, "Spawner").addComponent(SpawnCamera);
    scene.tick(0.016);
    expect(late!.hasPostProcessStack).toBe(true);
    camera.enabled = false;
    camera.enabled = true;
    expect(camera.hasPostProcessStack).toBe(true);
    scene.destroyImmediate();
  });
});

describe("TrailRenderer", () => {
  it("places its points on the colour and width curves by age, half width each side (engine SceneTrailObject.Build)", () => {
    const scene = new Scene({ activate: false });
    const go = scene.createObject(true, "Trail");
    const trail = go.addComponent(TrailRenderer);
    trail.pointDistance = 1;
    trail.lifeTime = 1;
    for (let i = 0; i < 4; i++) {
      go.worldPosition = new Vector3(i * 10, 0, 0);
      scene.tick(0.1);
    }

    // Newest first; the point at list index j of n, with life l left, samples 1 - l * j / n.
    const deltas = trail._pointDeltas ?? [];
    expect(deltas).toHaveLength(4);
    const step = Time.delta;
    expect(step).toBeGreaterThan(0);
    for (let i = 0; i < 4; i++)
      expect(deltas[i]).toBeCloseTo(1 - (1 - (step * (i + 1)) / trail.lifeTime) * ((3 - i) / 4), 5);

    expect(trail._widthScale).toBe(0.5);
    expect(trail.additive).toBe(false);
    scene.destroyImmediate();
  });

  it("pins a live head point at worldPosition during sub-pointDistance motion and onPreRender pose updates", () => {
    const scene = new Scene({ activate: false });
    const go = scene.createObject(true, "TrailLive");
    const trail = go.addComponent(TrailRenderer);
    trail.pointDistance = 2;
    trail.lifeTime = 2;

    go.worldPosition = new Vector3(0, 0, 0);
    scene.tick(0.05);

    // Move less than pointDistance: the ribbon should immediately track the live position at delta 0.
    go.worldPosition = new Vector3(0.4, 0.2, 0);
    scene.tick(0.05);
    expect(trail.vectorPoints).not.toBeNull();
    expect(trail.vectorPoints!).toHaveLength(2);
    expect(trail.vectorPoints![0].x).toBeCloseTo(0.4, 5);
    expect(trail.vectorPoints![0].y).toBeCloseTo(0.2, 5);
    expect(trail._pointDeltas![0]).toBe(0);

    // Simulate post-update pose smoothing before rendering: preRender re-pins the head without waiting a frame.
    go.worldPosition = new Vector3(0.9, 0.5, 0);
    scene.preRender();
    expect(trail.vectorPoints![0].x).toBeCloseTo(0.9, 5);
    expect(trail.vectorPoints![0].y).toBeCloseTo(0.5, 5);
    expect(trail._pointDeltas![0]).toBe(0);
    scene.destroyImmediate();
  });
});
