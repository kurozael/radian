import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  CameraComponent,
  Component,
  GameObject,
  MissingComponent,
  ModelRenderer,
  Rotation,
  Scene,
  Vector3,
  deserializeObject,
  property,
  register,
  serializeObject,
  type GameObjectJson,
} from "../index.ts";

const calls: string[] = [];

@register("Test.Lifecycle")
class Lifecycle extends Component {
  @property label = "default";
  @property speed = 1;
  @property target: GameObject | null = null;

  protected override onAwake(): void {
    calls.push(`awake:${this.label}`);
  }

  protected override onEnabled(): void {
    calls.push(`enabled:${this.label}`);
  }

  protected override onStart(): void {
    calls.push(`start:${this.label}`);
  }

  protected override onUpdate(): void {
    calls.push(`update:${this.label}`);
  }

  protected override onDisabled(): void {
    calls.push(`disabled:${this.label}`);
  }

  protected override onDestroy(): void {
    calls.push(`destroy:${this.label}`);
  }
}

describe("GameObject transforms", () => {
  it("keeps world transform when reparenting", () => {
    const scene = new Scene();
    const parent = new GameObject(true, "parent");
    parent.worldPosition = new Vector3(100, 0, 0);
    parent.worldRotation = Rotation.fromYaw(90);

    const child = new GameObject(true, "child");
    child.worldPosition = new Vector3(100, 50, 0);
    child.setParent(parent, true);

    expect(child.worldPosition.distance(new Vector3(100, 50, 0))).toBeLessThan(1e-6);
    expect(child.localPosition.distance(new Vector3(50, 0, 0))).toBeLessThan(1e-6);

    parent.worldPosition = new Vector3(0, 0, 0);
    expect(child.worldPosition.distance(new Vector3(0, 50, 0))).toBeLessThan(1e-6);
    scene.destroyImmediate();
  });
});

describe("Component lifecycle", () => {
  it("awakes, enables, starts, updates, then disables and destroys", () => {
    calls.length = 0;
    const scene = new Scene();
    const go = new GameObject(true, "go");
    const c = go.addComponent(Lifecycle);
    c.label = "a";

    scene.tick(1 / 60);
    go.destroy();
    scene.tick(1 / 60);

    expect(calls).toEqual(["awake:default", "enabled:default", "start:a", "update:a", "update:a", "disabled:a", "destroy:a"]);
    scene.destroyImmediate();
  });

  it("does not run gameplay components in editor scenes", () => {
    calls.length = 0;
    const scene = new Scene({ isEditor: true });
    new GameObject(true, "go").addComponent(Lifecycle);
    scene.tick(1 / 60);
    expect(calls).toEqual([]);
    scene.destroyImmediate();
  });
});

describe("Serialization", () => {
  it("round-trips properties and resolves references with fresh ids on clone", () => {
    const scene = new Scene();
    const root = new GameObject(true, "root");
    const child = new GameObject(true, "child", root);
    const c = root.addComponent(Lifecycle);
    c.label = "x";
    c.speed = 7;
    c.target = child;

    const copy = root.clone();
    const copied = copy.getComponent(Lifecycle)!;
    expect(copied.label).toBe("x");
    expect(copied.speed).toBe(7);
    expect(copied.target).toBe(copy.children[0]);
    expect(copy.id).not.toBe(root.id);
    scene.destroyImmediate();
  });

  it("loads a real Vast prefab and saves it back without losing unknown components", () => {
    const path = new URL("../../../../../vast/Assets/prefabs/asteroids/AurexAsteroid.prefab", import.meta.url);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return;
    }

    const json = JSON.parse(text) as { RootObject: GameObjectJson };
    const go = deserializeObject(json.RootObject, null, { orphan: true });

    expect(go.getComponent(ModelRenderer, true)?.model?.path).toBe("models/asteroids/gold/asteroid_1b.model");
    const missing = go.getComponents(MissingComponent, true).map((m) => m.typeName);
    expect(missing).toContain("Vast.MineableAsteroid");

    const saved = serializeObject(go);
    const types = (saved.Components ?? []).map((c) => c.__type);
    expect(types).toEqual(json.RootObject.Components!.map((c) => c.__type));
    const mineable = saved.Components!.find((c) => c.__type === "Vast.MineableAsteroid")!;
    expect(mineable.OreType).toBe("Vast.AurexOre");
    expect(saved.Children![0].Rotation).toBe("0,0,0.707106769,0.707106769");
  });
});

describe("Lossless JSON", () => {
  it("keeps 64-bit integers and enum names when re-saving a prefab", async () => {
    const { Json } = await import("../index.ts");
    const text = '{"RootObject":{"__guid":"30b7a429-dc2c-4dcd-bebc-7a42c8f36114","Name":"x","Components":[{"__type":"Sandbox.ModelRenderer","__guid":"7a1b3e07-21bc-4fcf-9adf-6089976b81ce","BodyGroups":18446744073709551615,"RenderType":"ShadowsOnly"}],"Children":[]}}';
    const json = Json.parse<{ RootObject: GameObjectJson }>(text);
    const go = deserializeObject(json.RootObject, null, { orphan: true });
    const out = Json.stringify({ RootObject: serializeObject(go) });
    expect(out).toContain('"BodyGroups": 18446744073709551615');
    expect(out).toContain('"RenderType": "ShadowsOnly"');
  });
});

describe("Prefab references", () => {
  it("resolves { prefab: path } references to the prefab template and writes them back by path", async () => {
    const { existsSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const { FileAssetProvider } = await import("../node.ts");
    const { ResourceLibrary, serializeComponent } = await import("../index.ts");
    const assets = fileURLToPath(new URL("../../../../games/vast/assets/", import.meta.url));
    const prefabPath = "prefabs/particles/explosion.medium.prefab";
    if (!existsSync(`${assets}/${prefabPath}`))
      return;

    ResourceLibrary.setProvider(new FileAssetProvider(assets));
    const go = deserializeObject({ Components: [{ __type: "Test.PrefabRef", Effect: { _type: "gameobject", prefab: prefabPath } }] }, null, { orphan: true });
    const ref = go.getComponent(PrefabRef, true)!;

    expect(ref.effect?.prefabSource).toBe(prefabPath);
    expect(ref.effect?.scene).toBeNull();
    expect(serializeComponent(ref).Effect).toEqual({ _type: "gameobject", prefab: prefabPath });
  });
});

@register("Test.PrefabRef")
class PrefabRef extends Component {
  @property(GameObject) effect: GameObject | null = null;
}

describe("GameObject fast paths", () => {
  it("matches worldTransform for root and child worldPosition, worldRotation, and worldScale", async () => {
    const { Vector3, Rotation } = await import("../index.ts");
    const scene = new Scene({ activate: false, createSystems: false });
    const root = scene.createObject(true, "Root");
    root.localPosition = new Vector3(10, 20, 30);
    root.localRotation = Rotation.fromYaw(90);
    root.localScale = new Vector3(2, 2, 2);

    expect(root.worldPosition).toEqual(root.worldTransform.position);
    expect(root.worldRotation).toEqual(root.worldTransform.rotation);
    expect(root.worldScale).toEqual(root.worldTransform.scale);

    const child = new GameObject(true, "Child", root);
    child.localPosition = new Vector3(5, 0, 0);
    expect(child.worldPosition).toEqual(child.worldTransform.position);
    expect(child.worldRotation).toEqual(child.worldTransform.rotation);
    expect(child.worldScale).toEqual(child.worldTransform.scale);

    const visited: string[] = [];
    root.traverse((go) => {
      visited.push(go.name);
      if (go === child)
        go.destroyImmediate();
    });
    expect(visited).toEqual(["Root", "Child"]);
    scene.destroyImmediate();
  });
});

@register("Test.CameraAwakeProbe")
class CameraAwakeProbe extends Component {
  @property disableMode: "none" | "component" | "gameobject" = "none";
  seenDuringAwake: CameraComponent | null = null;
  seenAfterDisable: CameraComponent | null = null;

  protected override onAwake(): void {
    this.seenDuringAwake = this.scene?.camera ?? null;
    const cam = this.gameObject.getComponent(CameraComponent, true);
    if (!cam)
      return;
    if (this.disableMode === "component") {
      cam.enabled = false;
      this.seenAfterDisable = this.scene?.camera ?? null;
    } else if (this.disableMode === "gameobject") {
      cam.gameObject.enabled = false;
      this.seenAfterDisable = this.scene?.camera ?? null;
    }
  }
}

describe("Scene.camera cache safety", () => {
  it("never latches a newly-cloned camera that is disabled inside onAwake while a sibling reads scene.camera", () => {
    const scene = new Scene({ activate: true, createSystems: false });
    try {
      // Build an orphan template with a sibling probe + CameraComponent.
      const template = new GameObject(true, "CameraRig", null);
      const probeTemplate = template.addComponent(CameraAwakeProbe);
      probeTemplate.disableMode = "component";
      template.addComponent(CameraComponent);

      // Clone into the active scene: probe.onAwake reads scene.camera (seeing the activating camera)
      // and then disables the camera before _updateState() runs.
      const rig1 = template.clone();
      const probe1 = rig1.getComponent(CameraAwakeProbe, true)!;
      const cam1 = rig1.getComponent(CameraComponent, true)!;
      expect(probe1.seenDuringAwake).toBe(cam1);
      expect(probe1.seenAfterDisable).toBeNull();
      expect(cam1.active).toBe(false);
      expect(scene.camera).toBeNull();

      // Same scenario when onAwake disables the camera's GameObject instead of the component.
      probeTemplate.disableMode = "gameobject";
      const rig2 = template.clone();
      const probe2 = rig2.getComponent(CameraAwakeProbe, true)!;
      const cam2 = rig2.getComponent(CameraComponent, true)!;
      expect(probe2.seenDuringAwake).toBe(cam2);
      expect(probe2.seenAfterDisable).toBeNull();
      expect(cam2.active).toBe(false);
      expect(scene.camera).toBeNull();
    } finally {
      scene.destroyImmediate();
    }
  });

  it("exposes a re-enabled disabled camera subtree immediately during sibling onAwake", () => {
    const scene = new Scene({ activate: true, createSystems: false });
    try {
      const rig = scene.createObject(false, "DisabledRig");
      const probe = rig.addComponent(CameraAwakeProbe);
      probe.disableMode = "none";
      const cam = rig.addComponent(CameraComponent);

      // Prime the cache while the camera subtree is disabled.
      expect(scene.camera).toBeNull();

      // Re-enable the subtree: sibling onAwake must see cam immediately.
      rig.enabled = true;
      expect(probe.seenDuringAwake).toBe(cam);
      expect(scene.camera).toBe(cam);

      // Destroying the camera immediately clears activeCameras on invalidation (no retained destroyed ref).
      cam.destroyImmediate();
      expect((scene as unknown as { activeCameras: CameraComponent[] }).activeCameras).toHaveLength(0);
      expect(scene.camera).toBeNull();
    } finally {
      scene.destroyImmediate();
    }
  });
});
