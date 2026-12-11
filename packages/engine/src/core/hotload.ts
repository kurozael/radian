import { Log } from "./log.ts";
import { TypeLibrary, type TypeReplacement } from "./type-library.ts";
import { Component } from "./component.ts";
import { GameObject } from "./gameobject.ts";
import { GameObjectSystem } from "./system.ts";
import { Scene } from "./scene.ts";
import { TagSet } from "./tags.ts";
import { Resource } from "../resources/resource-library.ts";
import { MissingComponent, rebuildMissingComponent } from "../serialization/serializer.ts";
import { Vector2 } from "../math/vector2.ts";
import { Vector3 } from "../math/vector3.ts";
import { Rotation } from "../math/rotation.ts";
import { Angles } from "../math/angles.ts";
import { Color } from "../math/color.ts";
import { Transform } from "../math/transform.ts";
import { BBox } from "../math/bbox.ts";
import { Ray } from "../math/ray.ts";
import { Matrix4 } from "../math/matrix4.ts";

/** What one {@link Hotload.apply} did, for logs and the editor console. */
export interface HotloadResult {
  /** Registered names whose class was replaced. */
  readonly types: string[];
  /** Registered names that are new since the last hotload. */
  readonly added: string[];
  /** Component instances moved onto their new class. */
  readonly components: number;
  /** GameObjectSystem instances moved onto their new class. */
  readonly systems: number;
  /** Missing components whose type now exists and that became real components. */
  readonly resolved: number;
  /** References (fields, array slots, map and set entries) re-pointed at upgraded instances. */
  readonly references: number;
  /** Things hotload could not upgrade, as human-readable notes. */
  readonly warnings: string[];
  /** Wall time of the hotload. */
  readonly milliseconds: number;
}

/** Called after every hotload with what changed. */
export type HotloadListener = (result: HotloadResult) => void;

/** Supplies extra objects for hotload to scan: orphan GameObject trees (prefab templates) or any state roots. */
export type HotloadRootProvider = () => Iterable<object>;

/** Upper bound on objects visited by one reference walk, so a pathological graph cannot hang the editor. */
const VISIT_BUDGET = 5_000_000;

/** Immutable engine value types and engine handles that can never hold a component reference. */
const OPAQUE_CLASSES: Function[] = [Vector2, Vector3, Rotation, Angles, Color, Transform, BBox, Ray, Matrix4, TagSet, Resource, Scene];

/** Keys of a system's own state that belong to its new instance and are never copied from the old one. */
const SYSTEM_OWN_KEYS = new Set<PropertyKey>(["listeners", "scene"]);

/** Statics every class has that are never part of its state. */
const CLASS_KEYS = new Set<PropertyKey>(["prototype", "length", "name", Symbol.metadata]);

/** True for objects the reference walk never enters: value types, buffers, resources, DOM and GPU handles. */
function isOpaque(value: object): boolean {
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Promise || value instanceof Date || value instanceof RegExp || value instanceof Error)
    return true;

  if (value instanceof WeakMap || value instanceof WeakSet || value instanceof WeakRef)
    return true;

  if (typeof EventTarget !== "undefined" && value instanceof EventTarget)
    return true;

  for (const type of OPAQUE_CLASSES)
    if (value instanceof type) return true;

  const name = (value.constructor as { name?: string } | undefined)?.name ?? "";
  return name.startsWith("GPU");
}

/** True for an empty Set, Map, array or plain object - a freshly initialised static container. */
function isEmptyContainer(value: unknown): boolean {
  if (value instanceof Set || value instanceof Map)
    return value.size === 0;

  if (Array.isArray(value))
    return value.length === 0;

  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === 0;
}

/**
 * Whether an old field value can move into a field whose fresh default is `current`. A field whose type
 * changed between versions (a number that became a Vector3) keeps the new default instead, like the engine
 * hotload skipping fields it cannot convert.
 */
function isCompatible(value: unknown, current: unknown): boolean {
  if (value === null || value === undefined || current === null || current === undefined)
    return true;

  if (typeof value !== typeof current)
    return false;

  if (typeof value !== "object")
    return true;

  if (Array.isArray(value) !== Array.isArray(current))
    return false;

  const a = Object.getPrototypeOf(value) as { constructor?: { name?: string } } | null;
  const b = Object.getPrototypeOf(current) as { constructor?: { name?: string } } | null;
  return a === b || (!!a && !!b && a.constructor?.name === b.constructor?.name);
}

/** Read the current value behind `key` on `target`, through a getter when the key is an accessor. */
function currentValue(target: object, key: PropertyKey): unknown {
  try {
    return Reflect.get(target, key);
  } catch {
    return undefined;
  }
}

/**
 * One hotload pass: swaps live instances of replaced classes for instances of the new classes, then
 * re-points every reachable reference. A port of the idea behind the engine's `Sandbox.Hotload`
 * (upstream engine `engine/Sandbox.Hotload`, MIT): instead of patching the old objects, build fresh ones
 * of the new type, copy fields across by name and upgrade references wherever they are found.
 */
class HotloadPass {
  /** Old class to new class, collapsed so a class replaced twice before a pass maps straight to the newest. */
  readonly swaps = new Map<Function, Function>();
  /** Old instance to its replacement. */
  readonly upgrades = new Map<object, object>();
  /** GameObject trees whose components have been swapped. */
  readonly trees = new Set<GameObject>();
  /** Orphan trees found during the reference walk that still need their components swapped. */
  readonly discovered: GameObject[] = [];
  /** Resolved missing components, activated once every reference is fixed. */
  readonly resolved: Component[] = [];
  /** Notes for things that could not be upgraded. */
  readonly warnings: string[] = [];
  /** Components moved onto a new class. */
  components = 0;
  /** Systems moved onto a new class. */
  systems = 0;
  /** References re-pointed at upgraded instances. */
  references = 0;
  /** Objects already seen by the current reference walk. */
  private visited = new Set<object>();
  /** Objects visited by the current walk, checked against {@link VISIT_BUDGET}. */
  private visits = 0;
  /** Types already reported by {@link warnStale}. */
  private readonly warnedTypes = new Set<Function>();
  /** Own fields a fresh instance of each old component class gets on construction (null when it cannot be built). */
  private readonly declaredFields = new Map<Function, ReadonlySet<PropertyKey> | null>();

  constructor(replacements: readonly TypeReplacement[]) {
    for (const { previous, current } of replacements) {
      for (const [old, now] of this.swaps)
        if (now === previous) this.swaps.set(old, current);

      this.swaps.set(previous, current);
    }
  }

  /** Carry static state (registries, callback sets) from old classes into the empty containers of the new ones. */
  carryStatics(): void {
    for (const [old, now] of this.swaps) {
      for (const key of Reflect.ownKeys(old)) {
        if (CLASS_KEYS.has(key))
          continue;

        const previous = Object.getOwnPropertyDescriptor(old, key);
        const next = Object.getOwnPropertyDescriptor(now, key);
        if (!previous || !("value" in previous) || !next || !("value" in next) || !next.writable)
          continue;

        if (previous.value !== next.value && isEmptyContainer(next.value) && isCompatible(previous.value, next.value))
          (now as unknown as Record<PropertyKey, unknown>)[key] = previous.value;
      }
    }
  }

  /** Swap the components (and, for scenes, the systems) of one GameObject tree. */
  migrateTree(root: GameObject): void {
    let top = root;
    while (top.parent)
      top = top.parent;

    if (this.trees.has(top))
      return;

    this.trees.add(top);
    top.traverse((go) => {
      for (const component of [...go.components])
        this.migrateComponent(go, component);
    });

    if (top instanceof Scene) {
      for (const system of [...top.systems])
        this.migrateSystem(top, system);
    }
  }

  /** Turn missing components whose type now exists into real ones, in every tree seen so far. */
  resolveMissing(): void {
    for (const top of this.trees) {
      top.traverse((go) => {
        for (const component of [...go.components]) {
          if (!(component instanceof MissingComponent) || component.isDestroyed)
            continue;

          const rebuilt = rebuildMissingComponent(component);
          if (!rebuilt || !go._replaceComponent(component, rebuilt))
            continue;

          component._retire();
          this.upgrades.set(component, rebuilt);
          this.resolved.push(rebuilt);
        }
      });
    }
  }

  /** Replace one component with an instance of its new class when its class was reloaded. */
  private migrateComponent(go: GameObject, component: Component): void {
    const next = this.swaps.get(component.constructor);
    if (!next) {
      this.warnStale(component);
      return;
    }

    let fresh: Component;
    try {
      fresh = new (next as new () => Component)();
    } catch (error) {
      this.warnings.push(`Could not construct the new ${TypeLibrary.nameOf(next) ?? next.name}: ${error instanceof Error ? error.message : error}`);
      return;
    }

    this.copyState(component, fresh, this.droppedFields(component.constructor, fresh));
    if (!go._replaceComponent(component, fresh))
      return;

    component._retire();
    this.upgrades.set(component, fresh);
    this.components++;
  }

  /** Replace one system with an instance of its new class when its class was reloaded. */
  private migrateSystem(scene: Scene, system: GameObjectSystem): void {
    const next = this.swaps.get(system.constructor);
    if (!next) {
      this.warnStale(system);
      return;
    }

    let fresh: GameObjectSystem;
    try {
      fresh = new (next as new (scene: Scene) => GameObjectSystem)(scene);
    } catch (error) {
      this.warnings.push(`Could not construct the new ${TypeLibrary.nameOf(next) ?? next.name}: ${error instanceof Error ? error.message : error}`);
      return;
    }

    this.copyState(system, fresh, SYSTEM_OWN_KEYS);
    scene._replaceSystem(system, fresh);
    this.upgrades.set(system, fresh);
    this.systems++;
  }

  /**
   * Fields the old class declared that `fresh`, an instance of its new version, no longer has: those are dropped,
   * as the engine hotload drops removed fields. Fields neither version declares (members of an interface-merged partial
   * class, assigned at runtime) are not in the set, so their state carries over.
   */
  private droppedFields(previous: Function, fresh: object): ReadonlySet<PropertyKey> | null {
    let declared = this.declaredFields.get(previous);
    if (declared === undefined) {
      try {
        declared = new Set(Reflect.ownKeys(new (previous as new () => object)()));
      } catch {
        declared = null;
      }

      this.declaredFields.set(previous, declared);
    }

    if (!declared)
      return null;

    const dropped = new Set<PropertyKey>();
    for (const key of declared)
      if (!Object.prototype.hasOwnProperty.call(fresh, key))
        dropped.add(key);

    return dropped.size > 0 ? dropped : null;
  }

  /** A class that was not re-run but derives from a replaced one keeps its old base; say so once. */
  private warnStale(instance: object): void {
    for (let proto = Object.getPrototypeOf(Object.getPrototypeOf(instance)); proto; proto = Object.getPrototypeOf(proto)) {
      if (!this.swaps.has(proto.constructor))
        continue;

      const type = instance.constructor;
      if (!this.warnedTypes.has(type)) {
        this.warnedTypes.add(type);
        this.warnings.push(`${TypeLibrary.nameOf(type) ?? type.name} derives from reloaded ${TypeLibrary.nameOf(proto.constructor) ?? proto.constructor.name} but was not reloaded itself`);
      }

      return;
    }
  }

  /**
   * Copy an instance's state onto its replacement: first accessors declared by the reloaded classes
   * (auto-accessors and `#private` storage live behind them, invisible to reflection), then own fields.
   * Fields in `skip` are left behind (the new class removed them); accessors the new class no longer declares are not
   * copied; fields it added keep their new defaults.
   */
  private copyState(previous: object, fresh: object, skip: ReadonlySet<PropertyKey> | null): void {
    const done = new Set<PropertyKey>();

    for (let proto = Object.getPrototypeOf(previous); proto && this.swaps.has(proto.constructor); proto = Object.getPrototypeOf(proto)) {
      for (const key of Reflect.ownKeys(proto)) {
        const descriptor = key === "constructor" || done.has(key) ? undefined : Object.getOwnPropertyDescriptor(proto, key);
        if (!descriptor?.get || !descriptor.set || !(key in fresh))
          continue;

        done.add(key);
        let value: unknown;
        try {
          value = descriptor.get.call(previous);
        } catch {
          continue;
        }

        this.assign(fresh, key, value);
      }
    }

    for (const key of Reflect.ownKeys(previous)) {
      if (skip?.has(key) || done.has(key))
        continue;

      const descriptor = Object.getOwnPropertyDescriptor(previous, key);
      if (descriptor && "value" in descriptor)
        this.assign(fresh, key, descriptor.value);
    }
  }

  /** Copy one field value onto the replacement unless the new class changed the field's type. */
  private assign(target: object, key: PropertyKey, value: unknown): void {
    const current = currentValue(target, key);

    // The new class re-created its own bound callbacks (arrow-function fields); the old ones close over the old instance.
    if (typeof value === "function" && typeof current === "function")
      return;

    if (!isCompatible(value, current))
      return;

    try {
      (target as Record<PropertyKey, unknown>)[key] = value;
    } catch {
      // A getter-only property or a frozen object: the fresh default stands.
    }
  }

  /** Re-point every reachable reference at upgraded instances. Returns false when the walk ran out of budget. */
  walk(roots: Iterable<object>): boolean {
    this.visited = new Set();
    this.visits = 0;

    try {
      for (const top of this.trees) {
        top.traverse((go) => {
          for (const component of go.components)
            this.visitValue(component);
        });

        if (top instanceof Scene)
          for (const system of top.systems)
            this.visitValue(system);
      }

      for (const root of roots)
        this.visitValue(root);

      for (const info of TypeLibrary.all())
        this.visitStatics(info.ctor);
    } catch (error) {
      if (error !== VISIT_BUDGET)
        throw error;

      this.warnings.push(`Stopped the reference walk after ${VISIT_BUDGET.toLocaleString()} objects; some references may still point at old instances`);
      return false;
    }

    return true;
  }

  /** Walk a registered class's static fields. */
  private visitStatics(ctor: Function): void {
    for (const key of Reflect.ownKeys(ctor)) {
      if (CLASS_KEYS.has(key))
        continue;

      const descriptor = Object.getOwnPropertyDescriptor(ctor, key);
      if (!descriptor || !("value" in descriptor) || descriptor.value === null || typeof descriptor.value !== "object")
        continue;

      const next = this.visitValue(descriptor.value);
      if (next !== descriptor.value && descriptor.writable)
        (ctor as unknown as Record<PropertyKey, unknown>)[key] = next;
    }
  }

  /** Visit one value; returns its replacement when it was an upgraded instance. */
  private visitValue(value: unknown): unknown {
    if (value === null || typeof value !== "object")
      return value;

    const upgraded = this.upgrades.get(value);
    if (upgraded) {
      this.references++;
      return upgraded;
    }

    if (this.visited.has(value))
      return value;

    this.visited.add(value);
    if (++this.visits > VISIT_BUDGET)
      throw VISIT_BUDGET;

    if (value instanceof GameObject) {
      let top = value;
      while (top.parent)
        top = top.parent;

      if (!this.trees.has(top) && !this.discovered.includes(top))
        this.discovered.push(top);

      return value;
    }

    if (isOpaque(value))
      return value;

    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const next = this.visitValue(value[i]);
        if (next !== value[i])
          value[i] = next;
      }
    } else if (value instanceof Map) {
      this.visitMap(value);
    } else if (value instanceof Set) {
      this.visitSet(value);
    } else {
      this.visitFields(value);
    }

    return value;
  }

  /** Walk a Map's keys and values, rebuilding it in order when a key was upgraded. */
  private visitMap(map: Map<unknown, unknown>): void {
    let rekey = false;
    const entries: Array<[unknown, unknown]> = [];
    for (const [key, item] of map) {
      const nextKey = this.visitValue(key);
      const nextItem = this.visitValue(item);
      if (nextKey !== key)
        rekey = true;
      else if (nextItem !== item)
        map.set(key, nextItem);

      entries.push([nextKey, nextItem]);
    }

    if (rekey) {
      map.clear();
      for (const [key, item] of entries)
        map.set(key, item);
    }
  }

  /** Walk a Set's members, rebuilding it in order when a member was upgraded. */
  private visitSet(set: Set<unknown>): void {
    let changed = false;
    const items: unknown[] = [];
    for (const item of set) {
      const next = this.visitValue(item);
      changed ||= next !== item;
      items.push(next);
    }

    if (changed) {
      set.clear();
      for (const item of items)
        set.add(item);
    }
  }

  /** Walk an object's own fields, plus the accessors that components and systems declare. */
  private visitFields(target: object): void {
    for (const key of Reflect.ownKeys(target)) {
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (!descriptor || !("value" in descriptor) || descriptor.value === null || typeof descriptor.value !== "object")
        continue;

      const next = this.visitValue(descriptor.value);
      if (next !== descriptor.value && descriptor.writable)
        (target as Record<PropertyKey, unknown>)[key] = next;
    }

    // Auto-accessor storage is private; reach it through the accessors that project classes declare.
    if (!(target instanceof Component) && !(target instanceof GameObjectSystem))
      return;

    const base = target instanceof Component ? Component.prototype : GameObjectSystem.prototype;
    for (let proto = Object.getPrototypeOf(target); proto && proto !== base; proto = Object.getPrototypeOf(proto)) {
      for (const key of Reflect.ownKeys(proto)) {
        const descriptor = key === "constructor" ? undefined : Object.getOwnPropertyDescriptor(proto, key);
        if (!descriptor?.get || !descriptor.set)
          continue;

        const value = currentValue(target, key);
        if (value === null || typeof value !== "object")
          continue;

        const next = this.visitValue(value);
        if (next !== value) {
          try {
            descriptor.set.call(target, next);
          } catch {
            // Setter rejected the value; leave the old reference.
          }
        }
      }
    }
  }
}

/** Subscribers notified after every hotload. */
const listeners = new Set<HotloadListener>();

/** Roots registered with {@link Hotload.watch}. */
const watched = new Set<object>();

/** Root providers registered with {@link Hotload.addRoots}. */
const providers = new Set<HotloadRootProvider>();

/**
 * Code hotload (engine `Hotload`). When project code is re-evaluated (Vite HMR in the editor and the dev
 * client), every `@register`ed class is registered again under the same name; {@link apply} then moves
 * live instances onto the new classes:
 *
 * - Components in every live scene and every orphan tree (prefab templates, anything reachable) are
 *   rebuilt as instances of the new class with their fields copied across by name - including
 *   auto-accessor and `#private`-backed accessors - and swapped into the same GameObject slot, guid and
 *   scene indexes. No lifecycle callbacks run, so editor scenes stay inert and play scenes keep going.
 * - GameObjectSystems get the same treatment per scene; system types new since the last hotload are
 *   created in every live scene.
 * - Missing components whose type now exists become real components.
 * - Every reference reachable from scenes, systems, watched roots and registered classes' statics
 *   (fields, arrays, Map keys and values, Set members, accessors) is re-pointed at the new instances.
 * - Empty static containers on a new class (callback sets, registries) inherit the old class's contents.
 *
 * Limits: references held only in closures or `#private` fields of objects that are not themselves
 * reloaded cannot be found; instances of reloaded classes that are not components or systems (entities,
 * plain helpers) keep running their old code until recreated; a class that extends a reloaded class but
 * was not re-evaluated keeps its old base. Changed field defaults do not touch existing instances.
 */
export const Hotload = {
  /** Whether class registrations are waiting to be applied. */
  get pending(): boolean {
    return TypeLibrary.hasChanges;
  },

  /**
   * Treat everything registered so far as the starting point: the first load of project code is not a
   * hotload. Call once after the code first evaluates; later {@link apply} calls report only what changed.
   */
  baseline(): void {
    TypeLibrary.takeChanges();
  },

  /** True when a result changed anything worth reporting. */
  changed(result: HotloadResult): boolean {
    return result.types.length > 0 || result.added.length > 0 || result.resolved > 0 || result.warnings.length > 0;
  },

  /**
   * Move every live instance of a re-registered class onto the new class and fix up references.
   * Call once the new code has finished evaluating (the HMR accept callback). Returns what changed.
   */
  apply(): HotloadResult {
    const started = performance.now();
    const changes = TypeLibrary.takeChanges();
    const pass = new HotloadPass(changes.replaced);
    pass.carryStatics();

    const roots: object[] = [...watched];
    for (const provider of providers) {
      try {
        for (const root of provider())
          roots.push(root);
      } catch (error) {
        pass.warnings.push(`A hotload root provider failed: ${error instanceof Error ? error.message : error}`);
      }
    }

    const scenes = Scene.all;
    for (const scene of scenes)
      pass.migrateTree(scene);

    for (const root of roots)
      if (root instanceof GameObject) pass.migrateTree(root);

    pass.resolveMissing();

    // Walking can discover orphan trees (a field pointing at a prefab template); swap those and walk again.
    for (let round = 0; round < 4; round++) {
      if (!pass.walk(roots) || pass.discovered.length === 0)
        break;

      for (const tree of pass.discovered.splice(0))
        pass.migrateTree(tree);

      pass.resolveMissing();
    }

    for (const component of pass.resolved) {
      component._validate();
      component._updateState();
    }

    let systems = pass.systems;
    for (const scene of scenes)
      systems += scene._createMissingSystems().length;

    const result: HotloadResult = {
      types: changes.replaced.map((r) => r.name),
      added: changes.added.map((t) => t.name),
      components: pass.components,
      systems,
      resolved: pass.resolved.length,
      references: pass.references,
      warnings: pass.warnings,
      milliseconds: performance.now() - started,
    };

    for (const warning of result.warnings)
      Log.warning(`Hotload: ${warning}`);

    for (const listener of listeners) {
      try {
        listener(result);
      } catch (error) {
        Log.error("Hotload listener failed", error);
      }
    }

    return result;
  },

  /** Run `listener` after every hotload. Returns an unsubscribe function. */
  listen(listener: HotloadListener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  /**
   * Keep references inside `root` up to date across hotloads (engine `Hotload.Watch`): anything reachable
   * from it that points at a replaced component or system is re-pointed. Returns an unwatch function.
   */
  watch(root: object): () => void {
    watched.add(root);
    return () => watched.delete(root);
  },

  /** Add a source of extra roots, such as cached prefab templates. Returns a removal function. */
  addRoots(provider: HotloadRootProvider): () => void {
    providers.add(provider);
    return () => providers.delete(provider);
  },

  /** Short human-readable summary of a result, for logs. */
  describe(result: HotloadResult): string {
    const parts = [`${result.types.length} type${result.types.length === 1 ? "" : "s"} reloaded`];
    if (result.added.length)
      parts.push(`${result.added.length} added`);

    parts.push(`${result.components} component${result.components === 1 ? "" : "s"} migrated`);
    if (result.systems)
      parts.push(`${result.systems} system${result.systems === 1 ? "" : "s"}`);

    if (result.resolved)
      parts.push(`${result.resolved} missing component${result.resolved === 1 ? "" : "s"} resolved`);

    return `${parts.join(", ")} in ${result.milliseconds.toFixed(1)} ms`;
  },
};
