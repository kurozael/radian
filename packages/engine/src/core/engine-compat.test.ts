import { describe, expect, it } from "vitest";
import {
  BBox,
  CameraComponent,
  CloneConfig,
  Color,
  Color32,
  Component,
  ConsoleSystem,
  ConVarFlags,
  CookieContainer,
  DeferredImports,
  Enums,
  FindMode,
  GameObject,
  GameObjectSystem,
  Guid,
  Hashing,
  Material,
  MathX,
  MemoryCookieStore,
  Mesh,
  Model,
  PointLight,
  Rotation,
  Scene,
  SimpleVertex,
  Transform,
  TypeLibrary,
  Vector2,
  Vector3,
  conCmd,
  conVar,
  implementing,
  register,
  type Light,
} from "../index.ts";

/** An interface the component searches find through its guard. */
interface Tinted {
  readonly isTinted: true;
}

/** Guard for {@link Tinted}. */
function isTinted(value: unknown): value is Tinted {
  return (value as Partial<Tinted> | null)?.isTinted === true;
}

@register("Test.Compat.Marker")
class Marker extends Component {}

@register("Test.Compat.TintedMarker")
class TintedMarker extends Marker implements Tinted {
  readonly isTinted = true as const;
}

@register("Test.Compat.Base", { abstract: true })
abstract class AbstractBase {}

@register("Test.Compat.Concrete")
class Concrete extends AbstractBase {
  constructor(readonly value = 7) {
    super();
  }
}

@register("Test.Compat.Commands")
class Commands {
  @conVar("test.compat.speed", { help: "How fast", min: 0, max: 10 }) static accessor speed = 2;
  @conVar("test.compat.locked", ConVarFlags.Replicated) static accessor locked = false;
  static calls: string[] = [];

  @conCmd("test.compat.say", { args: ["string", "int"] })
  static say(text: string, times = 1): void {
    for (let i = 0; i < times; i++)
      Commands.calls.push(text);
  }
}

@register("Test.Compat.System")
class CompatSystem extends GameObjectSystem {}

describe("Hashing and Guid", () => {
  it("matches .NET's MD5 and Guid byte order", () => {
    const hash = Hashing.md5(Hashing.utf8("abc"));
    expect(hash.map((b) => b.toString(16).padStart(2, "0")).join("")).toBe("900150983cd24fb0d6963f7d28e17f72");
    expect(Hashing.md5([]).map((b) => b.toString(16).padStart(2, "0")).join("")).toBe("d41d8cd98f00b204e9800998ecf8427e");
    expect(Guid.fromDotNetBytes(hash)).toBe("98500190-d23c-b04f-d696-3f7d28e17f72");
    expect(Guid.toDotNetBytes(Guid.fromDotNetBytes(hash))).toEqual(hash);
  });

  it("parses every .NET guid format", () => {
    const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
    expect(Guid.tryParse(id.toUpperCase())).toBe(id);
    expect(Guid.tryParse(id.replaceAll("-", ""))).toBe(id);
    expect(Guid.tryParse(`{${id}}`)).toBe(id);
    expect(Guid.tryParse("not a guid")).toBeNull();
    expect(() => Guid.parse("nope")).toThrow();
    expect(Guid.compare("00000000-0000-0000-0000-000000000001", id)).toBeLessThan(0);
  });
});

describe("small value helpers", () => {
  it("converts Color32 like the engine", () => {
    expect(Color32.fromColor(new Color(1, 0.5, 0, 1))).toEqual(new Color32(255, 127, 0, 255));
    expect(Color32.fromColor(new Color(2, 1, 0, 1)).r).toBe(255);
    expect(new Color32(255, 0, 0).toColor()).toEqual(new Color(1, 0, 0, 1));
    expect(new Color32(256, 0, 0).r).toBe(0);
  });

  it("parses enums like .NET", () => {
    enum Kind { None = 0, Ship = 1, Station = 2 }
    expect(Enums.tryParse(Kind, "Ship")).toBe(Kind.Ship);
    expect(Enums.tryParse(Kind, "station", true)).toBe(Kind.Station);
    expect(Enums.tryParse(Kind, "station")).toBeNull();
    expect(Enums.tryParse(Kind, "2")).toBe(2);
    expect(Enums.isDefined(Kind, 1)).toBe(true);
    expect(Enums.isDefined(Kind, 9)).toBe(false);
    expect(Enums.names(Kind)).toEqual(["None", "Ship", "Station"]);
  });

  it("has Rotation.random and MathX.lerpTo", () => {
    const r = Rotation.random;
    expect(Math.hypot(r.x, r.y, r.z, r.w)).toBeCloseTo(1, 6);
    expect(MathX.lerpTo(10, 20, 0.25)).toBe(12.5);
    expect(MathX.lerpTo(10, 20, 2)).toBe(20);
  });
});

describe("cookies", () => {
  it("stores JSON values and survives reopening", () => {
    const store = new MemoryCookieStore();
    const cookies = new CookieContainer("game.test", { store });
    expect(cookies.get("settings.volume", 0.4)).toBe(0.4);
    cookies.set("settings.volume", 0.8);
    cookies.set("ui.seen", true);
    cookies.setString("raw", "text");

    const reopened = new CookieContainer("game.test", { store });
    expect(reopened.get("settings.volume", 0.4)).toBe(0.8);
    expect(reopened.get("ui.seen", false)).toBe(true);
    expect(reopened.getString("raw")).toBe("text");
    reopened.remove("raw");
    expect(new CookieContainer("game.test", { store }).tryGetString("raw")).toBeNull();
  });
});

describe("console", () => {
  it("sets variables and runs commands", () => {
    expect(ConsoleSystem.getValue("test.compat.speed")).toBe("2");
    expect(ConsoleSystem.run("test.compat.speed 4.5")).toBe(true);
    expect(Commands.speed).toBe(4.5);
    ConsoleSystem.run("test.compat.speed 99");
    expect(Commands.speed).toBe(10);
    Commands.speed = -3;
    expect(Commands.speed).toBe(0);

    ConsoleSystem.run("test.compat.say \"hello world\" 2; test.compat.say once");
    expect(Commands.calls).toEqual(["hello world", "hello world", "once"]);
    expect(ConsoleSystem.run("test.compat.nothing")).toBe(false);

    // A missing argument with no default refuses the command (the engine's "Not enough arguments") instead of running it.
    expect(ConsoleSystem.run("test.compat.say")).toBe(false);
    expect(Commands.calls).toEqual(["hello world", "hello world", "once"]);
  });

  it("locks replicated variables on clients", () => {
    ConsoleSystem.isRemoteClient = true;
    try {
      expect(ConsoleSystem.setValue("test.compat.locked", "1")).toBe(false);
      ConsoleSystem.applyReplicated("test.compat.locked", "1");
      expect(Commands.locked).toBe(true);
    } finally {
      ConsoleSystem.isRemoteClient = false;
    }
  });
});

describe("TypeDescription", () => {
  it("describes registered types", () => {
    const base = TypeLibrary.getType(AbstractBase)!;
    const concrete = TypeLibrary.getType("Test.Compat.Concrete")!;
    expect(base.isAbstract).toBe(true);
    expect(concrete.isAbstract).toBe(false);
    expect(concrete.targetType).toBe(Concrete);
    expect(concrete.baseType).toBe(base);
    expect(TypeLibrary.create<Concrete>(Concrete)!.value).toBe(7);
    expect(TypeLibrary.create<AbstractBase>(AbstractBase)).toBeNull();
    expect(concrete.create<Concrete>(3).value).toBe(3);
    expect(TypeLibrary.getTypeByIdent(concrete.identity)).toBe(concrete);
    expect(TypeLibrary.getType("Test.Compat.Missing")).toBeNull();
  });
});

describe("components and scenes", () => {
  it("searches like the engine's ComponentList", () => {
    const scene = new Scene({ activate: false });
    const root = new GameObject(true, "Root", scene);
    const child = new GameObject(true, "Child", root);
    const marker = root.components.create(Marker);
    const tinted = child.components.create(TintedMarker);

    expect(root.components.get(Marker)).toBe(marker);
    expect(root.components.get(TintedMarker)).toBeNull();
    expect(root.components.get(TintedMarker, FindMode.EverythingInSelfAndDescendants)).toBe(tinted);
    expect(root.components.getAll(Marker)).toEqual([marker, tinted]);
    expect(root.components.getInDescendants(implementing(isTinted))).toBe(tinted);
    expect(child.components.getInAncestors(Marker)).toBe(marker);
    expect(root.components.getOrCreate(Marker)).toBe(marker);
    expect(marker.components).toBe(root.components);
    expect(root.components.count).toBe(1);
    expect([...root.components]).toEqual([marker]);

    tinted.enabled = false;
    expect(child.components.get(TintedMarker)).toBeNull();
    expect(child.components.get(TintedMarker, true)).toBe(tinted);
  });

  it("clones with a CloneConfig", () => {
    const scene = new Scene({ activate: false });
    const source = new GameObject(true, "Source", scene);
    source.components.create(Marker);
    const copy = source.clone(Object.assign(new CloneConfig(), { name: "Copy", transform: new Transform(new Vector3(1, 2, 3)), parent: scene }));
    expect(copy.name).toBe("Copy");
    expect(copy.localPosition).toEqual(new Vector3(1, 2, 3));
    expect(copy.components.get(Marker)).not.toBeNull();
    expect(source.clone(new CloneConfig(null, scene, false)).enabled).toBe(false);
  });

  it("clones with the engine's transform rules: scale inherits, a prefab keeps its root position and rotation", () => {
    const scene = new Scene({ activate: false });
    const source = new GameObject(true, "Source", scene);
    source.localTransform = new Transform(new Vector3(5, 0, 0), Rotation.fromYaw(90), new Vector3(2, 2, 2));
    const copy = source.clone(Object.assign(new CloneConfig(), { transform: new Transform(new Vector3(1, 2, 3), Rotation.identity, new Vector3(3, 3, 3)), parent: scene }));
    expect(copy.localPosition).toEqual(new Vector3(1, 2, 3));
    expect(copy.localRotation.angles().yaw).toBeCloseTo(0);
    expect(copy.localScale).toEqual(new Vector3(6, 6, 6));

    // A prefab template (megawreck.prefab's root is authored at scale 12).
    const template = new GameObject(true, "Template");
    template.prefabSource = "prefabs/test.prefab";
    template.localTransform = new Transform(new Vector3(0, 0, 10), Rotation.fromYaw(90), new Vector3(12, 12, 12));
    const instance = template.clone(Object.assign(new CloneConfig(), { transform: new Transform(new Vector3(100, 0, 0), Rotation.fromYaw(45)), parent: scene }));
    expect(instance.localPosition).toEqual(new Vector3(100, 0, 10));
    expect(instance.localRotation.angles().yaw).toBeCloseTo(135);
    expect(instance.localScale).toEqual(new Vector3(12, 12, 12));
  });

  it("finds the main camera, systems and components, and pushes", () => {
    const scene = new Scene({ activate: false });
    const back = new GameObject(true, "Back", scene).components.create(CameraComponent);
    back.priority = 5;
    const front = new GameObject(true, "Front", scene).components.create(CameraComponent);
    front.priority = 1;
    expect(scene.camera).toBe(front);
    front.isMainCamera = false;
    expect(scene.camera).toBe(back);

    expect(scene.get(CompatSystem)).toBeInstanceOf(CompatSystem);
    expect(scene.get(CameraComponent)).not.toBeNull();

    const light: Light = new GameObject(true, "Lamp", scene).components.create(PointLight);
    light.lightColor = Color.red;
    expect((light as PointLight).lightColor).toBe(Color.red);

    const scope = scene.push();
    expect(new GameObject().scene).toBe(scene);
    scope.dispose();
  });
});

describe("procedural meshes", () => {
  it("builds models from SimpleVertex meshes", () => {
    const material = Material.fromShader("shaders/test_compat.shader");
    expect(Material.fromShader("shaders/test_compat.shader")).toBe(material);

    const mesh = new Mesh(material);
    const n = new Vector3(0, 0, 1);
    const t = new Vector3(1, 0, 0);
    const vertices = [
      new SimpleVertex(new Vector3(0, 0, 0), n, t, new Vector2(0, 0)),
      new SimpleVertex(new Vector3(10, 0, 0), n, t, new Vector2(1, 0)),
      new SimpleVertex(new Vector3(0, 10, 0), n, t, new Vector2(0, 1)),
    ];
    mesh.createVertexBuffer(vertices.length, SimpleVertex.layout, vertices);
    mesh.createIndexBuffer(3, [0, 1, 2]);
    expect(mesh.bounds.maxs).toEqual(new Vector3(10, 10, 0));
    mesh.bounds = BBox.fromPositionAndSize(Vector3.zero, 40);

    const model = Model.builder.addMesh(mesh).create();
    expect(model.isProcedural).toBe(true);
    expect(model.bounds.maxs).toEqual(new Vector3(20, 20, 20));
    expect(model.materialFor("mesh0")).toBe(material);
  });
});

describe("DeferredImports", () => {
  it("fills bindings once linked, and at once afterwards", () => {
    const deferred = new DeferredImports<{ value: number }>();
    let first = 0;
    let second = 0;
    deferred.add((m) => (first = m.value));
    expect(deferred.linked).toBe(false);
    deferred.link({ value: 3 });
    expect(first).toBe(3);
    deferred.add((m) => (second = m.value));
    expect(second).toBe(3);
    expect(deferred.count).toBe(2);
  });
});
