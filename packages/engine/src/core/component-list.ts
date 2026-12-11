import type { Component, ComponentType, ConcreteComponentType } from "./component.ts";
import type { GameObject } from "./gameobject.ts";

/**
 * Where a component search looks and which components it accepts (engine `FindMode`, same values). Ported from
 * the engine's `engine/Sandbox.Engine/Scene/GameObject/ComponentList.cs` (MIT).
 */
export const FindMode = {
  Enabled: 1,
  Disabled: 2,
  InSelf: 4,
  InParent: 8,
  InAncestors: 16,
  InChildren: 32,
  InDescendants: 64,
  EnabledInSelf: 1 | 4,
  EnabledInSelfAndDescendants: 1 | 4 | 64,
  EnabledInSelfAndChildren: 1 | 4 | 32,
  DisabledInSelf: 2 | 4,
  DisabledInSelfAndDescendants: 2 | 4 | 64,
  DisabledInSelfAndChildren: 2 | 4 | 32,
  EverythingInSelf: 1 | 4 | 2,
  EverythingInSelfAndDescendants: 1 | 4 | 2 | 64,
  EverythingInSelfAndChildren: 1 | 4 | 2 | 32,
  EverythingInSelfAndParent: 1 | 4 | 2 | 8,
  EverythingInSelfAndAncestors: 1 | 4 | 2 | 16,
  EverythingInAncestors: 1 | 2 | 16,
  EverythingInChildren: 1 | 2 | 32,
  EverythingInDescendants: 1 | 2 | 64,
} as const;

/** A combination of {@link FindMode} values. */
export type FindMode = number;

/** Matches components implementing an interface, made with {@link implementing}. */
export type ComponentPredicate<T> = (component: Component) => component is Component & T;

/** What a search looks for: a component class, or an interface predicate from {@link implementing}. */
export type ComponentMatch<T> = ComponentType<Component & T> | ComponentPredicate<T>;

/**
 * Search for components implementing an interface: `go.components.get(implementing(isDamageable))`. TypeScript
 * interfaces have no runtime value, so the search uses the interface's guard function.
 */
export function implementing<T>(guard: (value: unknown) => value is T): ComponentPredicate<T> {
  return (component): component is Component & T => guard(component);
}

/** Whether a component matches a search (arrow predicates have no prototype; classes do). */
function matches(component: Component, match: ComponentMatch<unknown>): boolean {
  return (match as { prototype?: unknown }).prototype === undefined ? (match as ComponentPredicate<unknown>)(component) : component instanceof (match as ComponentType);
}

/**
 * A GameObject's components (engine `ComponentList`, `GameObject.Components`): the component array itself, so engine
 * code iterates it with no wrapper, plus the engine's lookup and creation methods. Searches take a {@link FindMode} (or,
 * like the engine's `Get<T>( bool includeDisabled )`, a boolean).
 */
export interface ComponentList extends ReadonlyArray<Component> {
  /** The GameObject these belong to. */
  readonly gameObject: GameObject;
  /** The first match (engine `Get<T>`), searching enabled components on this object by default. */
  get<T>(type: ComponentMatch<T>, search?: FindMode | boolean): (Component & T) | null;
  /** Every match (engine `GetAll<T>`), enabled ones on this object and its descendants by default. */
  getAll<T = Component>(type?: ComponentMatch<T> | FindMode, search?: FindMode): Array<Component & T>;
  /** Add a component (engine `Create<T>`). */
  create<T extends Component>(type: ConcreteComponentType<T>, startEnabled?: boolean): T;
  /** The first match in this object, or a new one (engine `GetOrCreate<T>`). */
  getOrCreate<T extends Component>(type: ConcreteComponentType<T>, search?: FindMode): T;
  /** Whether a match exists, writing it to `out.value` (engine `TryGet<T>`). */
  tryGet<T>(type: ComponentMatch<T>, out: { value: (Component & T) | null }, search?: FindMode): boolean;
  /** The first match on this object or its descendants. */
  getInDescendantsOrSelf<T>(type: ComponentMatch<T>, includeDisabled?: boolean): (Component & T) | null;
  /** The first match on its descendants. */
  getInDescendants<T>(type: ComponentMatch<T>, includeDisabled?: boolean): (Component & T) | null;
  /** The first match on this object or its children. */
  getInChildrenOrSelf<T>(type: ComponentMatch<T>, includeDisabled?: boolean): (Component & T) | null;
  /** The first match on its children. */
  getInChildren<T>(type: ComponentMatch<T>, includeDisabled?: boolean): (Component & T) | null;
  /** The first match on this object or its ancestors. */
  getInAncestorsOrSelf<T>(type: ComponentMatch<T>, includeDisabled?: boolean): (Component & T) | null;
  /** The first match on its ancestors. */
  getInAncestors<T>(type: ComponentMatch<T>, includeDisabled?: boolean): (Component & T) | null;
  /** The first match on this object or its parent. */
  getInParentOrSelf<T>(type: ComponentMatch<T>, includeDisabled?: boolean): (Component & T) | null;
  /** The first match on its parent. */
  getInParent<T>(type: ComponentMatch<T>, includeDisabled?: boolean): (Component & T) | null;
  /** The component with an id on this object, or null. */
  getById(id: string): Component | null;
  /** The number of components (engine `Count`). */
  readonly count: number;
}

/** The mutable list a GameObject owns. */
export type OwnedComponentList = ComponentList & Component[];

/** The search flags a boolean `includeDisabled` stands for. */
function searchOf(search: FindMode | boolean | undefined, fallback: FindMode): FindMode {
  return typeof search === "boolean" ? (search ? FindMode.EverythingInSelf : FindMode.EnabledInSelf) : (search ?? fallback);
}

/** Flags narrowed for a search continuing in children or a parent. */
function childFlags(find: FindMode): FindMode {
  let flags = (find | FindMode.InSelf) & ~(FindMode.InParent | FindMode.InAncestors);
  if ((find & FindMode.InDescendants) === 0)
    flags &= ~FindMode.InChildren;

  return flags;
}

/** Flags narrowed for a search continuing in the parent. */
function parentFlags(find: FindMode): FindMode {
  let flags = (find | FindMode.InSelf) & ~(FindMode.InChildren | FindMode.InDescendants);
  if ((find & FindMode.InAncestors) === 0)
    flags &= ~FindMode.InParent;

  return flags;
}

/** Engine `CollectAll` (into `results`) or `TryFindFirst` (`first`): the same traversal order. */
function search(list: ComponentList, match: ComponentMatch<unknown>, find: FindMode, results: Component[] | null): Component | null {
  const go = list.gameObject;
  let enabledOnly = (find & FindMode.Enabled) !== 0;
  let disabledOnly = (find & FindMode.Disabled) !== 0;
  if (enabledOnly === disabledOnly) {
    enabledOnly = false;
    disabledOnly = false;
  }

  if (enabledOnly && !go.enabled)
    return null;

  if ((find & FindMode.InSelf) !== 0) {
    for (let i = 0; i < list.length; i++) {
      const component = list[i];
      if (component.isDestroyed || (enabledOnly && !component.active) || (disabledOnly && component.active) || !matches(component, match))
        continue;

      if (!results)
        return component;

      results.push(component);
    }
  }

  if ((find & (FindMode.InChildren | FindMode.InDescendants)) !== 0) {
    const flags = childFlags(find);
    const children = go.children;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child.isDestroyed)
        continue;

      const found = search(child.components, match, flags, results);
      if (found)
        return found;
    }
  }

  if ((find & (FindMode.InParent | FindMode.InAncestors)) !== 0) {
    const parent = go.parent;
    if (parent && !parent.isScene)
      return search(parent.components, match, parentFlags(find), results);
  }

  return null;
}

/** The methods every component list shares. */
const methods: Omit<ComponentList, keyof ReadonlyArray<Component> | "gameObject"> & ThisType<ComponentList> = {
  get<T>(this: ComponentList, type: ComponentMatch<T>, find?: FindMode | boolean) {
    if (this.gameObject.isDestroyed)
      return null;

    return search(this, type as ComponentMatch<unknown>, searchOf(find, FindMode.EnabledInSelf), null) as (Component & T) | null;
  },
  getAll<T>(this: ComponentList, type?: ComponentMatch<T> | FindMode, find?: FindMode) {
    const results: Component[] = [];
    if (this.gameObject.isDestroyed)
      return results as Array<Component & T>;

    const match = typeof type === "number" || type === undefined ? (component: Component): component is Component & T => true : type;
    search(this, match as ComponentMatch<unknown>, typeof type === "number" ? type : (find ?? FindMode.EnabledInSelfAndDescendants), results);
    return results as Array<Component & T>;
  },
  create<T extends Component>(this: ComponentList, type: ConcreteComponentType<T>, startEnabled = true) {
    return this.gameObject.addComponent(type, startEnabled);
  },
  getOrCreate<T extends Component>(this: ComponentList, type: ConcreteComponentType<T>, find: FindMode = FindMode.EverythingInSelf) {
    return (search(this, type as ComponentMatch<unknown>, find, null) as T | null) ?? this.gameObject.addComponent(type, true);
  },
  tryGet<T>(this: ComponentList, type: ComponentMatch<T>, out: { value: (Component & T) | null }, find: FindMode = FindMode.EnabledInSelf) {
    out.value = this.get(type, find);
    return out.value !== null;
  },
  getInDescendantsOrSelf<T>(this: ComponentList, type: ComponentMatch<T>, includeDisabled = false) {
    return this.get(type, (includeDisabled ? FindMode.Disabled | FindMode.Enabled : FindMode.Enabled) | FindMode.InSelf | FindMode.InDescendants);
  },
  getInDescendants<T>(this: ComponentList, type: ComponentMatch<T>, includeDisabled = false) {
    return this.get(type, (includeDisabled ? FindMode.Disabled | FindMode.Enabled : FindMode.Enabled) | FindMode.InDescendants);
  },
  getInChildrenOrSelf<T>(this: ComponentList, type: ComponentMatch<T>, includeDisabled = false) {
    return this.get(type, (includeDisabled ? FindMode.Disabled | FindMode.Enabled : FindMode.Enabled) | FindMode.InSelf | FindMode.InChildren);
  },
  getInChildren<T>(this: ComponentList, type: ComponentMatch<T>, includeDisabled = false) {
    return this.get(type, (includeDisabled ? FindMode.Disabled | FindMode.Enabled : FindMode.Enabled) | FindMode.InChildren);
  },
  getInAncestorsOrSelf<T>(this: ComponentList, type: ComponentMatch<T>, includeDisabled = false) {
    return this.get(type, (includeDisabled ? FindMode.Disabled | FindMode.Enabled : FindMode.Enabled) | FindMode.InSelf | FindMode.InAncestors);
  },
  getInAncestors<T>(this: ComponentList, type: ComponentMatch<T>, includeDisabled = false) {
    return this.get(type, (includeDisabled ? FindMode.Disabled | FindMode.Enabled : FindMode.Enabled) | FindMode.InAncestors);
  },
  getInParentOrSelf<T>(this: ComponentList, type: ComponentMatch<T>, includeDisabled = false) {
    return this.get(type, (includeDisabled ? FindMode.Disabled | FindMode.Enabled : FindMode.Enabled) | FindMode.InSelf | FindMode.InParent);
  },
  getInParent<T>(this: ComponentList, type: ComponentMatch<T>, includeDisabled = false) {
    return this.get(type, (includeDisabled ? FindMode.Disabled | FindMode.Enabled : FindMode.Enabled) | FindMode.InParent);
  },
  getById(this: ComponentList, id: string) {
    for (let i = 0; i < this.length; i++)
      if (this[i].id === id)
        return this[i];

    return null;
  },
  get count(): number {
    return (this as unknown as ComponentList).length;
  },
};

/** Property descriptors installing {@link methods} on a list (non-enumerable, so the array still reads as one). */
const descriptors: PropertyDescriptorMap = Object.fromEntries(
  Object.entries(Object.getOwnPropertyDescriptors(methods)).map(([name, descriptor]) => [name, { ...descriptor, enumerable: false }]),
);

/**
 * The component list of a GameObject: a plain array (iteration stays on V8's fast array paths) carrying the
 * {@link ComponentList} methods as non-enumerable properties.
 */
export function createComponentList(gameObject: GameObject): OwnedComponentList {
  const list: Component[] = [];
  Object.defineProperty(list, "gameObject", { value: gameObject, enumerable: false });
  Object.defineProperties(list, descriptors);
  return list as OwnedComponentList;
}
