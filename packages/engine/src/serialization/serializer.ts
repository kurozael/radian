import { Guid } from "../core/guid.ts";
import { Log } from "../core/log.ts";
import { Component, ComponentFlags } from "../core/component.ts";
import { GameObject, GameObjectFlags } from "../core/gameobject.ts";
import { register, TypeLibrary, type PropertyOptions } from "../core/type-library.ts";
import { Vector3 } from "../math/vector3.ts";
import { Rotation } from "../math/rotation.ts";
import { Transform } from "../math/transform.ts";
import { readValue, writeValue, type ReferenceResolver } from "./values.ts";
import type { Scene } from "../core/scene.ts";

/** A GameObject as stored in the engine `.prefab` / `.scene` JSON. */
export interface GameObjectJson {
  __guid?: string;
  __version?: number;
  Flags?: number;
  Name?: string;
  Position?: string;
  Rotation?: string;
  Scale?: string;
  Tags?: string;
  Enabled?: boolean;
  Components?: ComponentJson[];
  Children?: GameObjectJson[];
  __Prefab?: string;
  [key: string]: unknown;
}

/** A component as stored in the engine JSON: `__type`, `__guid`, `__enabled`, `Flags` and its properties. */
export interface ComponentJson {
  __type: string;
  __guid?: string;
  __enabled?: boolean;
  Flags?: number;
  [key: string]: unknown;
}

const GAMEOBJECT_KEYS = new Set(["__guid", "__version", "Flags", "Name", "Position", "Rotation", "Scale", "Tags", "Enabled", "Components", "Children", "__Prefab"]);
const COMPONENT_KEYS = new Set(["__type", "__guid", "__enabled", "Flags"]);

/**
 * the engine's Action Graph hooks on every component (`Component.OnComponentStart` and the rest). They are kept on
 * {@link Component.actionHooks} and written back as read: this engine has no Action Graph to run them.
 */
export const COMPONENT_ACTION_HOOKS: ReadonlySet<string> = new Set(["OnComponentDestroy", "OnComponentDisabled", "OnComponentEnabled", "OnComponentFixedUpdate", "OnComponentStart", "OnComponentUpdate"]);

/**
 * Stand-in for a component whose type this build does not know yet - usually C# that has not been
 * ported. It keeps the original JSON verbatim so loading and re-saving a prefab never loses data.
 */
@register("Sandbox.MissingComponent", { hidden: true })
export class MissingComponent extends Component {
  /** The original serialized component. */
  json: ComponentJson = { __type: "" };

  /** The type name that failed to resolve. */
  get typeName(): string {
    return this.json.__type;
  }
}

/** Hook used to instantiate `__Prefab` references found inside scene files. */
export type PrefabLoader = (path: string) => GameObjectJson | null;

let prefabLoader: PrefabLoader | null = null;

/** Installed by the resource library. */
export function setPrefabLoader(loader: PrefabLoader): void {
  prefabLoader = loader;
}

/**
 * Resolves a `{ "_type": "gameobject", "prefab": "path" }` property (a field typed as GameObject that
 * points at a prefab, e.g. a ship's DeathExplosionPrefab) to that prefab's template object. `assign` may
 * run later when the prefab still has to load on the client.
 */
export type PrefabReferenceResolver = (path: string, assign: (template: GameObject | null) => void) => void;

let prefabReferenceResolver: PrefabReferenceResolver | null = null;

/** Installed by the resource library. */
export function setPrefabReferenceResolver(resolver: PrefabReferenceResolver): void {
  prefabReferenceResolver = resolver;
}

/** Options for {@link deserializeObject}. */
export interface DeserializeOptions {
  /** Assign fresh guids (clone / prefab instantiation) and remap references inside the tree. */
  newIds?: boolean;
  /** Replace the root's local transform. */
  transform?: Transform | null;
  /** Leave the result orphaned and inactive (prefab templates). */
  orphan?: boolean;
}

interface PendingReference {
  json: unknown;
  kind: "gameobject" | "component";
  assign: (value: unknown) => void;
}

class DeserializeContext implements ReferenceResolver {
  readonly objects = new Map<string, GameObject>();
  readonly components = new Map<string, Component>();
  readonly remap = new Map<string, string>();
  readonly pending: PendingReference[] = [];
  readonly created: Component[] = [];

  constructor(readonly newIds: boolean, readonly scene: Scene | null) {}

  id(original: string | undefined): string {
    if (!original)
      return Guid.newGuid();

    const normalized = Guid.normalize(original);
    if (!this.newIds)
      return normalized;

    let mapped = this.remap.get(normalized);
    if (!mapped) {
      mapped = Guid.newGuid();
      this.remap.set(normalized, mapped);
    }

    return mapped;
  }

  writeObject(): unknown {
    return null;
  }

  deferObject(json: unknown, kind: "gameobject" | "component", assign: (value: unknown) => void): void {
    this.pending.push({ json, kind, assign });
  }

  resolve(): void {
    for (const ref of this.pending) {
      const json = ref.json as Record<string, unknown> | string | null;
      if (!json) {
        ref.assign(null);
        continue;
      }

      // Older files store a bare guid string for GameObject references.
      const goId = typeof json === "string" ? json : (json.go as string | undefined);
      const componentId = typeof json === "string" ? undefined : (json.component_id as string | undefined);

      const prefabPath = typeof json === "string" ? undefined : (json.prefab as string | undefined);

      if (ref.kind === "gameobject" && prefabPath) {
        if (prefabReferenceResolver)
          prefabReferenceResolver(prefabPath, ref.assign);
        else
          ref.assign(null);
      } else if (ref.kind === "gameobject") {
        ref.assign(goId ? this.lookupObject(goId) : null);
      } else {
        ref.assign(componentId ? this.lookupComponent(componentId) : null);
      }
    }
  }

  private lookupObject(id: string): GameObject | null {
    const n = Guid.normalize(id);
    return this.objects.get(this.remap.get(n) ?? n) ?? this.scene?.findObject(n) ?? null;
  }

  private lookupComponent(id: string): Component | null {
    const n = Guid.normalize(id);
    return this.components.get(this.remap.get(n) ?? n) ?? this.scene?.findComponent(n) ?? null;
  }
}

class SerializeContext implements ReferenceResolver {
  writeObject(value: unknown, kind: "gameobject" | "component"): unknown {
    if (kind === "gameobject") {
      const go = value as GameObject;
      if (!go?.isValid)
        return null;

      // A prefab template lives outside every scene; it is referenced by path, not by guid.
      if (!go.scene && go.prefabSource)
        return { _type: "gameobject", prefab: go.prefabSource };

      return { _type: "gameobject", go: go.id };
    }

    const c = value as Component;
    if (!c?.isValid)
      return null;

    return {
      _type: "component",
      component_id: c.id,
      go: c.gameObject.id,
      component_type: TypeLibrary.get(c.constructor)?.className ?? c.constructor.name,
    };
  }

  deferObject(): void {}
}

/** Serialized keys each loaded component's JSON had, for `optional` properties. */
const loadedKeys = new WeakMap<Component, Set<string>>();

/** JSON of each class's default `optional` property values, keyed by class then property name. */
const defaultJson = new Map<Function, Map<string, string>>();

/** Whether `written` is the JSON a freshly constructed `ctor` writes for property `name`. */
function isDefaultValue(ctor: Function, name: string, options: PropertyOptions, written: unknown): boolean {
  let defaults = defaultJson.get(ctor);
  if (!defaults) {
    defaults = new Map();
    defaultJson.set(ctor, defaults);
  }

  let json = defaults.get(name);
  if (json === undefined) {
    const fresh = new (ctor as new () => Record<string, unknown>)();
    json = JSON.stringify(writeValue(fresh[name], options, null)) ?? "null";
    defaults.set(name, json);
  }

  return (JSON.stringify(written) ?? "null") === json;
}

/** Serialize one component to the engine JSON. */
export function serializeComponent(component: Component, refs: ReferenceResolver = new SerializeContext()): ComponentJson {
  if (component instanceof MissingComponent)
    return { ...component.json, __guid: component.id, __enabled: component.enabled };

  const info = TypeLibrary.get(component.constructor);
  const json: ComponentJson = {
    __type: info?.name ?? component.constructor.name,
    __guid: component.id,
    __enabled: component.enabled,
  };

  // Files that left out zero Flags (hand-written and older prefabs) re-save without it.
  if (component.flags !== 0 || !loadedKeys.get(component) || loadedKeys.get(component)!.has("Flags"))
    json.Flags = component.flags;

  const props: Record<string, unknown> = { ...component.extraJson, ...component.actionHooks };
  for (const prop of TypeLibrary.getProperties(component.constructor)) {
    if (prop.options.noSerialize || prop.options.secret)
      continue;

    try {
      const written = writeValue((component as unknown as Record<string, unknown>)[prop.name], prop.options, refs);
      if (prop.options.optional && !loadedKeys.get(component)?.has(prop.serializedName) && isDefaultValue(component.constructor, prop.name, prop.options, written))
        continue;

      props[prop.serializedName] = written;
    } catch (error) {
      Log.warning(`Failed to serialize ${json.__type}.${prop.name}`, error);
    }
  }

  // Engine writes the component's version straight after Flags, then the properties in name order.
  if ("__version" in props) {
    json.__version = props.__version;
    delete props.__version;
  }

  for (const key of Object.keys(props).sort())
    json[key] = props[key];

  return json;
}

/** Serialize a GameObject tree to the engine JSON. Objects flagged NotSaved are skipped. */
export function serializeObject(go: GameObject, refs: ReferenceResolver = new SerializeContext()): GameObjectJson {
  const json: GameObjectJson = {
    __guid: go.id,
    __version: 2,
    Flags: go.flags,
    Name: go.name,
    Position: go.localPosition.toString(),
    Rotation: go.localRotation.toString(),
    Scale: go.localScale.toString(),
    Tags: go.tags.toString(),
    Enabled: go.enabled,
  };

  if (go.extraJson)
    for (const [key, value] of Object.entries(go.extraJson))
      json[key] = value;

  json.Components = go.components
    .filter((c) => !(c.flags & ComponentFlags.NotSaved) && !c.isDestroyed)
    .map((c) => serializeComponent(c, refs));

  json.Children = go.children
    .filter((c) => !(c.flags & GameObjectFlags.NotSaved) && c.isValid)
    .map((c) => serializeObject(c, refs));

  return json;
}

function buildObject(json: GameObjectJson, ctx: DeserializeContext): GameObject {
  if (json.__Prefab && prefabLoader) {
    const prefab = prefabLoader(json.__Prefab);
    if (prefab) {
      const instance = buildObject({ ...prefab, __guid: json.__guid ?? prefab.__guid }, ctx);
      instance.prefabSource = json.__Prefab;
      if (json.Position) instance.localPosition = Vector3.parse(json.Position);
      if (json.Rotation) instance.localRotation = Rotation.parse(json.Rotation);
      if (json.Scale) instance.localScale = Vector3.parse(json.Scale);
      if (json.Name) instance.name = json.Name;
      return instance;
    }

    Log.warning(`Missing prefab ${json.__Prefab}`);
  }

  const go = new GameObject(json.Enabled ?? true, json.Name ?? "Object", null);
  go.id = ctx.id(json.__guid);
  go.flags = json.Flags ?? 0;
  go.localTransform = new Transform(Vector3.parse(json.Position ?? "0,0,0"), Rotation.parse(json.Rotation ?? "0,0,0,1"), Vector3.parse(json.Scale ?? "1,1,1"));
  go.tags.parse(json.Tags ?? "");
  ctx.objects.set(go.id, go);

  for (const [key, value] of Object.entries(json)) {
    if (!GAMEOBJECT_KEYS.has(key)) {
      go.extraJson ??= {};
      go.extraJson[key] = value;
    }
  }

  for (const componentJson of json.Components ?? []) {
    const component = buildComponent(componentJson, ctx);
    go._attachComponent(component, componentJson.__enabled ?? true);
    ctx.components.set(component.id, component);
    ctx.created.push(component);
  }

  for (const childJson of json.Children ?? []) {
    const child = buildObject(childJson, ctx);
    child.setParent(go, false);
  }

  return go;
}

function buildComponent(json: ComponentJson, ctx: DeserializeContext): Component {
  const info = TypeLibrary.get(json.__type);
  if (!info || !(info.ctor.prototype instanceof Component) || info.ctor === MissingComponent) {
    const missing = new MissingComponent();
    missing.json = json;
    missing.id = ctx.id(json.__guid);
    return missing;
  }

  const component = new (info.ctor as new () => Component)();
  component.id = ctx.id(json.__guid);
  component.flags = json.Flags ?? 0;
  applyComponentJson(component, json, ctx);
  return component;
}

/** Apply serialized property values onto an existing component (also used by the editor's undo). */
export function applyComponentJson(component: Component, json: Record<string, unknown>, refs: ReferenceResolver | null): void {
  const target = component as unknown as Record<string, unknown>;
  let keys = loadedKeys.get(component);
  if (!keys) {
    keys = new Set();
    loadedKeys.set(component, keys);
  }

  for (const [key, value] of Object.entries(json)) {
    keys.add(key);
    if (COMPONENT_KEYS.has(key))
      continue;

    if (COMPONENT_ACTION_HOOKS.has(key)) {
      component.actionHooks ??= {};
      component.actionHooks[key] = value;
      continue;
    }

    const prop = TypeLibrary.findProperty(component.constructor, key);
    if (!prop) {
      component.extraJson ??= {};
      component.extraJson[key] = value;
      continue;
    }

    try {
      readValue(value, prop.options, target[prop.name], refs, (v) => (target[prop.name] = v));
    } catch (error) {
      Log.warning(`Failed to read ${component.constructor.name}.${prop.name}`, error);
    }
  }
}

/**
 * @internal Rebuild a {@link MissingComponent} whose `__type` is now registered (code hotload added the
 * class). The new component keeps the guid, flags and enabled state; references in its JSON resolve
 * against the owner's scene, or the owner's tree when it is an orphan such as a prefab template. The
 * result is not attached; the caller swaps it in. Returns null while the type is still unknown.
 */
export function rebuildMissingComponent(missing: MissingComponent): Component | null {
  const info = TypeLibrary.get(missing.typeName);
  if (!info || !(info.ctor.prototype instanceof Component) || info.ctor === MissingComponent)
    return null;

  const owner = missing.gameObject;
  const scene = owner?.scene ?? null;
  const ctx = new DeserializeContext(false, scene);
  if (owner && !scene) {
    let top = owner;
    while (top.parent)
      top = top.parent;

    top.traverse((go) => {
      ctx.objects.set(go.id, go);
      for (const c of go.components)
        ctx.components.set(c.id, c);
    });
  }

  const component = new (info.ctor as new () => Component)();
  component.id = missing.id;
  component.flags = typeof missing.json.Flags === "number" ? missing.json.Flags : 0;
  component._attach(owner, missing.enabled);
  applyComponentJson(component, missing.json, ctx);
  ctx.resolve();
  return component;
}

/**
 * Build a GameObject tree from the engine JSON. The tree is created orphaned, references are resolved,
 * every component gets `onValidate`, and only then is the root attached to `parent` - so onAwake and
 * onEnabled always see fully-populated properties.
 */
export function deserializeObject(json: GameObjectJson, parent: GameObject | null, options: DeserializeOptions = {}): GameObject {
  const scene = parent?.scene ?? null;
  const ctx = new DeserializeContext(options.newIds ?? false, scene);
  const root = buildObject(json, ctx);

  if (options.transform)
    root.localTransform = options.transform;

  ctx.resolve();
  for (const component of ctx.created)
    component._validate();

  if (parent && !options.orphan)
    root.setParent(parent, false);

  return root;
}

/** Load a scene file's objects into `scene`, replacing what is there. */
export function loadSceneJson(scene: Scene, json: Record<string, unknown>): void {
  scene.clear();
  scene.isLoading = true;

  const { GameObjects, ...rest } = json as { GameObjects?: GameObjectJson[]; [key: string]: unknown };
  scene.sceneJson = rest;
  if (typeof rest.__guid === "string")
    scene.id = rest.__guid;

  const ctx = new DeserializeContext(false, scene);
  const roots: GameObject[] = [];
  for (const goJson of GameObjects ?? [])
    roots.push(buildObject(goJson, ctx));

  ctx.resolve();
  for (const component of ctx.created)
    component._validate();

  for (const root of roots) {
    root._suppressActivation = true;
    root.setParent(scene, false);
  }

  // Activate only after everything is in the scene so cross-object lookups in onAwake succeed.
  for (const root of roots) {
    root._suppressActivation = false;
    root._updateActiveRecursive();
  }
}

/** Serialize a scene to the engine `.scene` JSON. */
export function saveSceneJson(scene: Scene): Record<string, unknown> {
  const refs = new SerializeContext();
  return {
    __guid: scene.id,
    ...scene.sceneJson,
    GameObjects: scene.children
      .filter((c) => !(c.flags & GameObjectFlags.NotSaved) && c.isValid)
      .map((c) => serializeObject(c, refs)),
  };
}

GameObject._serializer = {
  clone(source, parent, transform, startEnabled = true) {
    const json = serializeObject(source);
    if (!startEnabled)
      json.Enabled = false;

    const copy = deserializeObject(json, parent, { newIds: true, transform });
    copy.prefabSource = source.prefabSource;
    return copy;
  },
};
