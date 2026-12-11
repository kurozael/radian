import { describe, expect, it } from "vitest";
import {
  Component,
  GameObject,
  GameObjectSystem,
  Hotload,
  MissingComponent,
  Scene,
  Stage,
  TypeLibrary,
  Vector3,
  deserializeObject,
  property,
  register,
  serializeObject,
  type GameObjectJson,
} from "../index.ts";

/** Lifecycle calls seen by the test components. */
const calls: string[] = [];

/** Version 1 of a component, as first loaded. */
function defineV1() {
  @register("Test.Hotload.Turret")
  class Turret extends Component {
    @property speed = 10;
    @property label = "first";
    @property target: GameObject | null = null;
    /** Runtime-only state that is not a property. */
    shotsFired = 0;

    protected override onAwake(): void {
      calls.push("v1:awake");
    }

    protected override onEnabled(): void {
      calls.push("v1:enabled");
    }

    protected override onUpdate(): void {
      calls.push("v1:update");
    }

    /** Version marker. */
    version(): number {
      return 1;
    }
  }

  return Turret;
}

/** Version 2: a changed default, a new field, auto-accessor and #private storage, a changed onUpdate. */
function defineV2() {
  @register("Test.Hotload.Turret")
  class Turret extends Component {
    @property speed = 99;
    @property label = "second";
    @property target: GameObject | null = null;
    @property range = 500;
    @property accessor heat = 3;
    shotsFired = 0;
    #secret = 7;

    protected override onAwake(): void {
      calls.push("v2:awake");
    }

    protected override onEnabled(): void {
      calls.push("v2:enabled");
    }

    protected override onUpdate(): void {
      calls.push(`v2:update:${this.#secret}:${this.heat}`);
    }

    /** Version marker; reads private and accessor storage, which would throw on a re-prototyped old instance. */
    version(): number {
      return 2 + this.#secret * 0 + this.heat * 0;
    }
  }

  return Turret;
}

/** Holds references to other components in every shape the reference walk must handle. */
@register("Test.Hotload.Holder")
class Holder extends Component {
  @property({ kind: "component" }) turret: Component | null = null;
  list: Component[] = [];
  byName = new Map<string, Component>();
  keyed = new Map<Component, string>();
  set = new Set<Component>();
  nested = { inner: { turret: null as Component | null } };
}

function build(isEditor: boolean) {
  const Turret = defineV1();
  const scene = new Scene({ isEditor, activate: false });
  const go = new GameObject(true, "Turret", scene);
  const turret = go.addComponent(Turret);
  turret.speed = 42;
  turret.shotsFired = 5;
  const holderObject = new GameObject(true, "Holder", scene);
  const holder = holderObject.addComponent(Holder);
  holder.turret = turret;
  holder.list.push(turret);
  holder.byName.set("a", turret);
  holder.keyed.set(turret, "a");
  holder.set.add(turret);
  holder.nested.inner.turret = turret;
  return { scene, go, turret, holder };
}

describe("Hotload", () => {
  it("migrates live components to the new class and keeps their values", () => {
    const { scene, go, turret } = build(false);
    const id = turret.id;
    const Turret2 = defineV2();
    const result = Hotload.apply();

    const migrated = go.components[0] as InstanceType<typeof Turret2>;
    expect(result.types).toContain("Test.Hotload.Turret");
    expect(migrated).toBeInstanceOf(Turret2);
    expect(migrated).not.toBe(turret);
    expect(migrated.version()).toBe(2);
    expect(migrated.id).toBe(id);
    expect(migrated.gameObject).toBe(go);
    // Existing values survive; fields the new version added get their new defaults.
    expect(migrated.speed).toBe(42);
    expect(migrated.label).toBe("first");
    expect(migrated.shotsFired).toBe(5);
    expect(migrated.range).toBe(500);
    expect(migrated.heat).toBe(3);
    expect(scene.findComponent(id)).toBe(migrated);
    expect(scene.getAllComponents(Turret2)).toEqual([migrated]);
    expect(turret.isValid).toBe(false);
  });

  it("re-points references held by other components", () => {
    const { go, holder } = build(true);
    defineV2();
    Hotload.apply();

    const migrated = go.components[0];
    expect(holder.turret).toBe(migrated);
    expect(holder.list[0]).toBe(migrated);
    expect(holder.byName.get("a")).toBe(migrated);
    expect([...holder.keyed.keys()]).toEqual([migrated]);
    expect(holder.set.has(migrated)).toBe(true);
    expect(holder.nested.inner.turret).toBe(migrated);
  });

  it("keeps editor scenes inert", () => {
    calls.length = 0;
    const { scene, go } = build(true);
    defineV2();
    Hotload.apply();
    scene.tick(0.1);

    expect(calls).toEqual([]);
    expect(go.components[0].active).toBe(false);
  });

  it("keeps play scenes running without re-running awake or enable", () => {
    const { scene } = build(false);
    scene.tick(0.02);
    calls.length = 0;

    defineV2();
    Hotload.apply();
    scene.tick(0.02);

    expect(calls).toEqual(["v2:update:7:3"]);
  });

  it("serializes migrated components under the same type with the new fields", () => {
    const { go } = build(true);
    defineV2();
    Hotload.apply();

    const json = serializeObject(go);
    expect(json.Components?.[0].__type).toBe("Test.Hotload.Turret");
    expect(json.Components?.[0].Speed).toBe(42);
    expect(json.Components?.[0].Range).toBe(500);
    expect(json.Components?.[0].Heat).toBe(3);
  });

  it("lists only the newest class for pickers and keeps old instances resolvable", () => {
    const Turret1 = defineV1();
    const Turret2 = defineV2();
    Hotload.apply();

    const turrets = TypeLibrary.getTypes(Component as unknown as abstract new () => unknown).filter((t) => t.name === "Test.Hotload.Turret");
    expect(turrets.map((t) => t.ctor)).toEqual([Turret2]);
    expect(TypeLibrary.get(Turret1)?.ctor).toBe(Turret2);
    expect(TypeLibrary.nameOf(Turret1)).toBe("Test.Hotload.Turret");
  });

  it("swaps components inside prefab-like orphan trees reached through references", () => {
    const Turret = defineV1();
    const template = new GameObject(true, "Template", null);
    template.addComponent(Turret).speed = 11;
    const { holder } = build(true);
    holder.list.push(template.components[0]);

    const Turret2 = defineV2();
    Hotload.apply();

    expect(template.components[0]).toBeInstanceOf(Turret2);
    expect((template.components[0] as InstanceType<typeof Turret2>).speed).toBe(11);
    expect(holder.list[1]).toBe(template.components[0]);
  });

  it("turns missing components into real ones once their type exists", () => {
    const scene = new Scene({ isEditor: true, activate: false });
    const json: GameObjectJson = {
      __guid: "aaaaaaaa-0000-0000-0000-000000000001",
      Name: "Late",
      Components: [{ __type: "Test.Hotload.Late", __guid: "aaaaaaaa-0000-0000-0000-000000000002", Power: 9 }],
    };
    const go = deserializeObject(json, scene);
    expect(go.components[0]).toBeInstanceOf(MissingComponent);

    @register("Test.Hotload.Late")
    class Late extends Component {
      @property power = 1;
    }

    const result = Hotload.apply();
    expect(result.resolved).toBe(1);
    expect(go.components[0]).toBeInstanceOf(Late);
    expect((go.components[0] as Late).power).toBe(9);
    expect(go.components[0].id).toBe("aaaaaaaa-0000-0000-0000-000000000002");
  });

  it("carries static containers into the new class", () => {
    function defineHub(version: number) {
      @register("Test.Hotload.Hub")
      class Hub extends Component {
        static readonly listeners = new Set<() => void>();
        static readonly version = version;
      }

      return Hub;
    }

    const Hub1 = defineHub(1);
    const callback = () => {};
    Hub1.listeners.add(callback);
    const Hub2 = defineHub(2);
    Hotload.apply();

    expect(Hub2.listeners.has(callback)).toBe(true);
    expect(Hub2.version).toBe(2);
  });

  it("migrates systems and creates newly added ones", () => {
    const ticks: string[] = [];
    function defineSystem(tag: string) {
      @register("Test.Hotload.Ticker")
      class Ticker extends GameObjectSystem {
        count = 0;

        constructor(scene: Scene) {
          super(scene);
          this.listen(Stage.FinishUpdate, 0, () => {
            this.count++;
            ticks.push(tag);
          });
        }
      }

      return Ticker;
    }

    const Ticker1 = defineSystem("one");
    const scene = new Scene({ activate: false });
    scene.tick(0.01);
    expect(scene.getSystem(Ticker1)?.count).toBe(1);

    const Ticker2 = defineSystem("two");
    Hotload.apply();
    ticks.length = 0;
    scene.tick(0.01);

    expect(ticks).toEqual(["two"]);
    expect(scene.getSystem(Ticker2)?.count).toBe(2);
    expect(scene.getSystem(Ticker1)).toBeNull();

    @register("Test.Hotload.Added")
    class Added extends GameObjectSystem {}

    Hotload.apply();
    expect(scene.getSystem(Added)).not.toBeNull();
  });

  it("moves derived and base classes together", () => {
    function define(version: number) {
      @register("Test.Hotload.Base")
      class Base extends Component {
        @property base = 1;

        /** Version marker. */
        baseVersion(): number {
          return version;
        }
      }

      @register("Test.Hotload.Derived")
      class Derived extends Base {
        @property accessor derived = new Vector3(1, 2, 3);
      }

      return Derived;
    }

    const Derived1 = define(1);
    const scene = new Scene({ isEditor: true, activate: false });
    const component = new GameObject(true, "D", scene).addComponent(Derived1);
    component.base = 5;
    component.derived = new Vector3(4, 5, 6);

    const Derived2 = define(2);
    Hotload.apply();

    const migrated = scene.children[0].components[0] as InstanceType<typeof Derived2>;
    expect(migrated).toBeInstanceOf(Derived2);
    expect(migrated.baseVersion()).toBe(2);
    expect(migrated.base).toBe(5);
    expect(migrated.derived.toString()).toBe(new Vector3(4, 5, 6).toString());
  });

  it("keeps a watched root's references current", () => {
    const { go, turret } = build(true);
    const state = { selection: [turret] };
    const unwatch = Hotload.watch(state);
    defineV2();
    Hotload.apply();
    unwatch();

    expect(state.selection[0]).toBe(go.components[0]);
  });

  it("drops fields the new version removed but keeps runtime-assigned partial-class fields", () => {
    @register("Test.Hotload.Shrinking")
    class Shrinking1 extends Component {
      @property kept = 1;
      @property removed = 2;
      @property accessor removedAccessor = 3;
    }

    const scene = new Scene({ isEditor: true });
    const go = new GameObject(true, "Shrinking", scene);
    const before = go.addComponent(Shrinking1);
    before.kept = 10;
    before.removed = 20;
    // A member declared through interface merging (a C# partial class) only exists once assigned.
    (before as unknown as Record<string, unknown>).partialState = "runtime";

    @register("Test.Hotload.Shrinking")
    class Shrinking2 extends Component {
      @property kept = 1;
    }

    Hotload.apply();

    const migrated = go.components[0] as Shrinking2 & Record<string, unknown>;
    expect(migrated).toBeInstanceOf(Shrinking2);
    expect(migrated.kept).toBe(10);
    expect(Object.prototype.hasOwnProperty.call(migrated, "removed")).toBe(false);
    expect("removedAccessor" in migrated).toBe(false);
    expect(migrated.partialState).toBe("runtime");
  });
});
