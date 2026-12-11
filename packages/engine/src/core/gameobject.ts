import { Guid } from "./guid.ts";
import { Game } from "./game.ts";
import { TagSet } from "./tags.ts";
import { Component, type ComponentType, type ConcreteComponentType } from "./component.ts";
import { createComponentList, type ComponentList, type ComponentMatch, type ComponentPredicate } from "./component-list.ts";
import { Vector3 } from "../math/vector3.ts";
import { Rotation } from "../math/rotation.ts";
import { Transform } from "../math/transform.ts";
import type { Scene } from "./scene.ts";

/** GameObject flags (engine `GameObjectFlags`). */
export const GameObjectFlags = {
  None: 0,
  /** Hidden from the editor hierarchy. */
  Hidden: 1,
  /** Never saved to disk. */
  NotSaved: 2,
  /** Only exists in the editor. */
  EditorOnly: 4,
  /** Not networked / not cloned with its parent. */
  NotNetworked: 8,
  /** Its transform is set directly every frame, so nothing smooths it (engine `NoInterpolation`, same value). */
  NoInterpolation: 16384,
} as const;

/**
 * Whether a component matches a search: a class (instanceof) or an interface predicate from `implementing` (an arrow
 * function, so it has no prototype).
 */
function matchesComponent(component: Component, match: ComponentMatch<unknown>): boolean {
  return (match as { prototype?: unknown }).prototype !== undefined ? component instanceof (match as ComponentType) : (match as ComponentPredicate<unknown>)(component);
}

/** Hooks installed by the serialization module, so cloning does not create an import cycle. */
export interface GameObjectSerializerHooks {
  clone(source: GameObject, parent: GameObject | null, transform: Transform | null, startEnabled?: boolean): GameObject;
}

/** How {@link GameObject.clone} places the copy. */
export interface CloneOptions {
  /** The new parent; the active scene when omitted (null makes an orphan). */
  parent?: GameObject | null;
  /** Local position of the copy (the source's when omitted). */
  position?: Vector3;
  /** Local rotation of the copy. */
  rotation?: Rotation;
  /** Local scale of the copy. */
  scale?: Vector3;
  /**
   * The whole local transform (wins over the separate parts), as the engine's `CloneConfig.Transform`: the copy's scale is
   * this scale times the source's, and a prefab (its template) also keeps its root position and rotation on top.
   */
  transform?: Transform | null;
  /** A name for the copy. */
  name?: string | null;
  /** Whether the copy starts enabled (default true). */
  startEnabled?: boolean;
}

/**
 * How to clone a GameObject (engine `CloneConfig`): `go.clone(Object.assign(new CloneConfig(), { name, transform }))`
 * or `new CloneConfig(transform, parent, startEnabled, name)`.
 */
export class CloneConfig implements CloneOptions {
  /** The local transform of the copy. */
  transform: Transform | null;

  /** The new parent; the active scene when undefined (null makes an orphan). */
  parent: GameObject | null | undefined;

  /** Whether the copy starts enabled. */
  startEnabled: boolean;

  /** A name for the copy (the source's when null). */
  name: string | null;

  /** the engine's `CloneConfig( Transform, GameObject parent = null, bool startEnabled = true, string name = null )`. */
  constructor(transform: Transform | null = null, parent?: GameObject | null, startEnabled = true, name: string | null = null) {
    this.transform = transform;
    this.parent = parent;
    this.startEnabled = startEnabled;
    this.name = name;
  }
}

/**
 * Told when a GameObject's world transform may have changed, directly or through an ancestor (engine
 * `GameTransform.OnTransformChanged`). Physics uses it to move bodies after gameplay moves their objects.
 */
export interface TransformObserver {
  /** Called synchronously from the transform setter; read the new transform lazily, not here. */
  transformChanged(go: GameObject): void;
}

/**
 * A node in the scene tree with a transform, child objects and components (engine `GameObject`).
 *
 * `new GameObject()` attaches to {@link Game.activeScene} like C#'s constructor does; pass `null` as
 * the parent to create an orphan that lives outside any scene (prefab templates do this).
 */
export class GameObject {
  /** @internal Installed by the serializer. */
  static _serializer: GameObjectSerializerHooks | null = null;

  id: Guid = Guid.newGuid();
  name: string;
  /** GameObjectFlags bitmask. */
  flags = 0;
  readonly tags = new TagSet();

  /** Prefab this object was instantiated from (set on the instance root only). */
  prefabSource: string | null = null;

  /** Serialized keys this build has no field for (NetworkMode etc.), preserved on save. */
  extraJson?: Record<string, unknown>;

  /** @internal The scene this object belongs to (a Scene points at itself). */
  _scene: Scene | null = null;

  /** @internal While true this object and its descendants never activate (used while deserializing). */
  _suppressActivation = false;

  /** @internal Notified when the world transform may have changed (physics bodies following this object). */
  _transformObserver: TransformObserver | null = null;

  private _parent: GameObject | null = null;
  private readonly _children: GameObject[] = [];
  private readonly _components = createComponentList(this);
  private _enabled: boolean;
  private _active = false;
  private _destroyed = false;
  private _destroyQueued = false;

  private _localPosition = Vector3.zero;
  private _localRotation = Rotation.identity;
  private _localScale = Vector3.one;
  private _local: Transform | null = Transform.identity;
  private _world: Transform | null = null;

  constructor(enabled = true, name = "Object", parent?: GameObject | null) {
    this._enabled = enabled;
    this.name = name;

    const target = parent === undefined ? Game.activeScene : parent;
    if (target)
      this.setParent(target, false);
  }

  /** The scene this object lives in, or null for orphans and prefab templates. */
  get scene(): Scene | null {
    return this._scene;
  }

  /** True for the scene root itself. */
  get isScene(): boolean {
    return this._scene === (this as unknown as Scene);
  }

  get isValid(): boolean {
    return !this._destroyed;
  }

  get isDestroyed(): boolean {
    return this._destroyed;
  }

  /** The object's own enabled flag. */
  get enabled(): boolean {
    return this._enabled;
  }

  set enabled(value: boolean) {
    if (this._enabled === value)
      return;

    this._enabled = value;
    this._updateActiveRecursive();
  }

  /** Enabled, and every ancestor enabled, inside a scene. */
  get active(): boolean {
    return this._active;
  }

  get parent(): GameObject | null {
    return this._parent;
  }

  /** Reparent keeping the world transform (engine `Parent` setter). Null means the scene root. */
  set parent(value: GameObject | null) {
    this.setParent(value, true);
  }

  get children(): readonly GameObject[] {
    return this._children;
  }

  /** The components on this object (engine `Components`): an array with the engine's `ComponentList` lookups. */
  get components(): ComponentList {
    return this._components;
  }

  /** The top-most ancestor below the scene. */
  get root(): GameObject {
    let go: GameObject = this;
    while (go._parent && !go._parent.isScene)
      go = go._parent;

    return go;
  }

  /** True when this object is an instantiated prefab's root. */
  get isPrefabInstanceRoot(): boolean {
    return this.prefabSource !== null;
  }

  isDescendantOf(other: GameObject): boolean {
    for (let p = this._parent; p; p = p._parent)
      if (p === other) return true;

    return false;
  }

  /**
   * Move under `parent` (or the scene root when null). With `keepWorldPosition` the world transform
   * is preserved; otherwise the local transform is kept and the world one changes.
   */
  setParent(parent: GameObject | null, keepWorldPosition = true): void {
    if (this.isScene || this._destroyed)
      return;

    const target = parent ?? this._scene;
    if (target === this._parent)
      return;

    if (target === this || (target && target.isDescendantOf(this)))
      throw new Error(`Cannot parent ${this.name} to itself or one of its descendants`);

    const world = keepWorldPosition && this._parent ? this.worldTransform : null;

    if (this._parent) {
      const siblings = this._parent._children;
      const index = siblings.indexOf(this);
      if (index >= 0)
        siblings.splice(index, 1);
    }

    this._parent = target;
    target?._children.push(this);

    const newScene = target ? target._scene : null;
    if (newScene !== this._scene) {
      this._scene?._unregisterTree(this);
      this._setSceneRecursive(newScene);
      newScene?._registerTree(this);
    }

    if (world)
      this.worldTransform = world;
    else
      this._invalidateWorld();

    this._updateActiveRecursive();
  }

  /** Move to `index` among its siblings (editor drag-reorder). */
  setSiblingIndex(index: number): void {
    const siblings = this._parent?._children;
    if (!siblings)
      return;

    const current = siblings.indexOf(this);
    if (current < 0)
      return;

    siblings.splice(current, 1);
    siblings.splice(Math.max(0, Math.min(index, siblings.length)), 0, this);
  }

  get localPosition(): Vector3 {
    return this._localPosition;
  }

  set localPosition(v: Vector3) {
    this._localPosition = v;
    this._local = null;
    this._invalidateWorld();
  }

  get localRotation(): Rotation {
    return this._localRotation;
  }

  set localRotation(v: Rotation) {
    this._localRotation = v;
    this._local = null;
    this._invalidateWorld();
  }

  get localScale(): Vector3 {
    return this._localScale;
  }

  set localScale(v: Vector3 | number) {
    this._localScale = typeof v === "number" ? Vector3.all(v) : v;
    this._local = null;
    this._invalidateWorld();
  }

  get localTransform(): Transform {
    return (this._local ??= new Transform(this._localPosition, this._localRotation, this._localScale));
  }

  set localTransform(t: Transform) {
    this._localPosition = t.position;
    this._localRotation = t.rotation;
    this._localScale = t.scale;
    this._local = t;
    this._invalidateWorld();
  }

  get worldTransform(): Transform {
    if (this._world)
      return this._world;

    const parent = this._parent;
    this._world = parent && !parent.isScene ? parent.worldTransform.toWorld(this.localTransform) : this.localTransform;
    return this._world;
  }

  set worldTransform(t: Transform) {
    const parent = this._parent;
    this.localTransform = parent && !parent.isScene ? parent.worldTransform.toLocal(t) : t;
  }

  /** World-space position; avoids allocating a {@link Transform} for root-level objects. */
  get worldPosition(): Vector3 {
    const parent = this._parent;
    return parent && !parent.isScene ? this.worldTransform.position : this._localPosition;
  }

  set worldPosition(v: Vector3) {
    const parent = this._parent;
    this.localPosition = parent && !parent.isScene ? parent.worldTransform.pointToLocal(v) : v;
  }

  /** World-space rotation; avoids allocating a {@link Transform} for root-level objects. */
  get worldRotation(): Rotation {
    const parent = this._parent;
    return parent && !parent.isScene ? this.worldTransform.rotation : this._localRotation;
  }

  set worldRotation(v: Rotation) {
    const parent = this._parent;
    this.localRotation = parent && !parent.isScene ? parent.worldRotation.inverse.mul(v) : v;
  }

  /** World-space scale; avoids allocating a {@link Transform} for root-level objects. */
  get worldScale(): Vector3 {
    const parent = this._parent;
    return parent && !parent.isScene ? this.worldTransform.scale : this._localScale;
  }

  set worldScale(v: Vector3 | number) {
    const value = typeof v === "number" ? Vector3.all(v) : v;
    const parent = this._parent;
    this.localScale = parent && !parent.isScene ? value.div(parent.worldScale) : value;
  }

  /** Add a component (engine `AddComponent<T>`). Callbacks fire immediately when this object is active. */
  addComponent<T extends Component>(type: ConcreteComponentType<T>, startEnabled = true): T {
    const component = new type();
    this._attachComponent(component, startEnabled);
    component._updateState();
    return component;
  }

  /** @internal Attach without activating. The serializer uses this, then activates the whole tree. */
  _attachComponent(component: Component, enabled: boolean): void {
    component._attach(this, enabled);
    this._components.push(component);
    this._scene?._registerComponent(component);
  }

  getOrAddComponent<T extends Component>(type: ConcreteComponentType<T>, startEnabled = true): T {
    return this.getComponent(type, true) ?? this.addComponent(type, startEnabled);
  }

  /**
   * First component of `type` on this object (engine `GetComponent<T>`). `type` is a class, or for an interface a
   * {@link ComponentMatch} predicate: `getComponent(implementing(isDamageable))`.
   */
  getComponent<T extends Component>(type: ComponentType<T>, includeDisabled?: boolean): T | null;
  getComponent<T>(type: ComponentMatch<T>, includeDisabled?: boolean): (Component & T) | null;
  getComponent(type: ComponentMatch<unknown>, includeDisabled = false): Component | null {
    for (const c of this._components)
      if (matchesComponent(c, type) && (includeDisabled || c.active) && !c.isDestroyed)
        return c;

    return null;
  }

  /** Every component of `type` (a class or an interface predicate) on this object. */
  getComponents<T extends Component>(type: ComponentType<T>, includeDisabled?: boolean): T[];
  getComponents<T>(type: ComponentMatch<T>, includeDisabled?: boolean): Array<Component & T>;
  getComponents(type: ComponentMatch<unknown>, includeDisabled = false): Component[] {
    const result: Component[] = [];
    for (const c of this._components)
      if (matchesComponent(c, type) && (includeDisabled || c.active) && !c.isDestroyed)
        result.push(c);

    return result;
  }

  /** The first component of `type` (a class or an interface predicate) on this object or its descendants. */
  getComponentInChildren<T extends Component>(type: ComponentType<T>, includeDisabled?: boolean, includeSelf?: boolean): T | null;
  getComponentInChildren<T>(type: ComponentMatch<T>, includeDisabled?: boolean, includeSelf?: boolean): (Component & T) | null;
  getComponentInChildren(type: ComponentMatch<unknown>, includeDisabled = false, includeSelf = true): Component | null {
    if (includeSelf) {
      const own = this.getComponent(type, includeDisabled);
      if (own)
        return own;
    }

    for (const child of this._children) {
      if (!includeDisabled && !child._enabled)
        continue;

      const found = child.getComponentInChildren(type, includeDisabled, true);
      if (found)
        return found;
    }

    return null;
  }

  /** Every component of `type` (a class or an interface predicate) on this object and its descendants. */
  getComponentsInChildren<T extends Component>(type: ComponentType<T>, includeDisabled?: boolean, includeSelf?: boolean, into?: T[]): T[];
  getComponentsInChildren<T>(type: ComponentMatch<T>, includeDisabled?: boolean, includeSelf?: boolean, into?: Array<Component & T>): Array<Component & T>;
  getComponentsInChildren(type: ComponentMatch<unknown>, includeDisabled = false, includeSelf = true, into: Component[] = []): Component[] {
    if (includeSelf)
      for (const c of this._components)
        if (matchesComponent(c, type) && (includeDisabled || c.active) && !c.isDestroyed)
          into.push(c);

    for (const child of this._children)
      if (includeDisabled || child._enabled)
        child.getComponentsInChildren(type, includeDisabled, true, into);

    return into;
  }

  /** The first component of `type` (a class or an interface predicate) on this object or its ancestors. */
  getComponentInParent<T extends Component>(type: ComponentType<T>, includeDisabled?: boolean, includeSelf?: boolean): T | null;
  getComponentInParent<T>(type: ComponentMatch<T>, includeDisabled?: boolean, includeSelf?: boolean): (Component & T) | null;
  getComponentInParent(type: ComponentMatch<unknown>, includeDisabled = false, includeSelf = true): Component | null {
    for (let go: GameObject | null = includeSelf ? this : this._parent; go; go = go._parent) {
      const found = go.getComponent(type, includeDisabled);
      if (found)
        return found;
    }

    return null;
  }

  /** Depth-first walk of this object and its descendants. Return false from `visit` to skip a subtree. */
  traverse(visit: (go: GameObject) => boolean | void): void {
    if (visit(this) === false)
      return;

    const children = this._children;
    const count = children.length;
    if (count === 0)
      return;

    if (count === 1) {
      children[0].traverse(visit);
      return;
    }

    const snapshot = [...children];
    for (let i = 0; i < snapshot.length; i++)
      snapshot[i].traverse(visit);
  }

  /** Find a descendant by name (depth-first). */
  findChild(name: string, recursive = true): GameObject | null {
    for (const child of this._children) {
      if (child.name === name)
        return child;

      if (recursive) {
        const found = child.findChild(name, true);
        if (found)
          return found;
      }
    }

    return null;
  }

  /**
   * Deep copy via serialization with fresh ids (engine `Clone`). The copy goes under `parent`, or the
   * active scene root when omitted.
   */
  clone(options: CloneOptions = {}): GameObject {
    const serializer = GameObject._serializer;
    if (!serializer)
      throw new Error("GameObject serializer not installed - import @radianengine/engine, not core files directly");

    let transform = options.transform ?? null;
    if (transform) {
      // Engine GameObject.Clone (upstream engine engine/Sandbox.Engine/Scene/GameObject/GameObject.Clone.cs): every clone
      // inherits the source's scale, and a prefab scene (here the orphan template) also keeps its root's position and
      // rotation - so a prefab authored at scale 12 spawns 12 times the CloneConfig scale.
      const local = this.localTransform;
      const template = this.prefabSource !== null && !this._parent && !this._scene;
      transform = new Transform(
        template ? transform.position.add(local.position) : transform.position,
        template ? transform.rotation.mul(local.rotation) : transform.rotation,
        transform.scale.mul(local.scale),
      );
    } else if (options.position || options.rotation || options.scale) {
      const base = this.localTransform;
      transform = new Transform(options.position ?? base.position, options.rotation ?? base.rotation, options.scale ?? base.scale);
    }

    const parent = options.parent === undefined ? Game.activeScene : options.parent;
    const copy = serializer.clone(this, parent, transform, options.startEnabled ?? true);
    if (options.name)
      copy.name = options.name;

    return copy;
  }

  /** Destroy at the end of the frame (engine `Destroy`). */
  destroy(): void {
    if (this._destroyed || this._destroyQueued)
      return;

    if (this._scene && !this.isScene) {
      this._destroyQueued = true;
      this._scene._queueDestroy(this);
    } else {
      this.destroyImmediate();
    }
  }

  /** Destroy right now, children first. */
  destroyImmediate(): void {
    if (this._destroyed)
      return;

    // Tell the children their parent is going, so a temporary effect can orphan itself and play out (engine
    // `OnParentBeingDestroyed`); a child that moved away survives.
    const scene = this._scene;
    if (this._children.length > 0) {
      if (scene && !scene.isEditor && !scene._clearing) {
        const children = [...this._children];
        for (let i = 0; i < children.length; i++) {
          const components = children[i]._components;
          if (components.length === 0)
            continue;
          const snapshot = [...components];
          for (let j = 0; j < snapshot.length; j++)
            snapshot[j].onParentDestroy();
        }
      }

      if (this._children.length > 0) {
        const children = [...this._children];
        for (let i = 0; i < children.length; i++) {
          const child = children[i];
          if (child._parent === this)
            child.destroyImmediate();
        }
      }
    }

    if (this._components.length > 0) {
      const components = [...this._components];
      for (let i = 0; i < components.length; i++)
        this._removeComponent(components[i]);
    }

    this._destroyed = true;
    this._active = false;

    if (this._parent) {
      const siblings = this._parent._children;
      const index = siblings.indexOf(this);
      if (index >= 0)
        siblings.splice(index, 1);
    }

    this._scene?._unregisterObject(this);
    this._parent = null;
    this._scene = null;
  }

  /**
   * @internal Put `next` in `previous`'s slot (same index, same scene registrations) without lifecycle
   * callbacks. Code hotload uses this to swap a component for an instance of its reloaded class.
   */
  _replaceComponent(previous: Component, next: Component): boolean {
    const index = this._components.indexOf(previous);
    if (index < 0)
      return false;

    this._components[index] = next;
    this._scene?._swapComponentIndexes(previous, next);
    return true;
  }

  /** @internal Tear down and detach one component. */
  _removeComponent(component: Component): void {
    component._teardown();

    const index = this._components.indexOf(component);
    if (index >= 0)
      this._components.splice(index, 1);

    this._scene?._unregisterComponent(component);
  }

  /**
   * @internal Re-evaluate active state for this subtree and notify components: every activating
   * component is awoken first, then enable/disable callbacks fire (engine ordering).
   */
  _updateActiveRecursive(): void {
    const touched: Component[] = [];
    this._refreshActive(touched);

    // Every component turning on reads as active to its siblings' onAwake and onEnabled, as in the engine (which marks
    // the whole batch enabled before running its callbacks).
    for (const component of touched)
      component._setActivating(true);

    try {
      for (const component of touched)
        component._awakeIfActivating();

      for (const component of touched)
        component._updateState();
    } finally {
      for (const component of touched)
        component._setActivating(false);
    }
  }

  private _refreshActive(touched: Component[]): void {
    const parent = this._parent;
    const parentActive = this.isScene ? true : parent ? parent._active : false;
    this._active = !this._destroyed && this._enabled && !this._suppressActivation && parentActive && !!this._scene;

    for (const component of this._components)
      touched.push(component);

    for (const child of this._children)
      child._refreshActive(touched);
  }

  private _setSceneRecursive(scene: Scene | null): void {
    this._scene = scene;
    for (const child of this._children)
      child._setSceneRecursive(scene);
  }

  private _invalidateWorld(): void {
    // Before the early out: an object whose cache is already empty still changed when set directly.
    this._transformObserver?.transformChanged(this);

    // A child can only have a cached world transform if its parent does, so an empty cache here
    // means the whole subtree is already clean.
    if (this._world === null)
      return;

    this._world = null;
    for (const child of this._children)
      child._invalidateWorld();
  }

  toString(): string {
    return `GameObject:${this.name}`;
  }
}

/** the engine's `IsValid()` extension: false for null, undefined and destroyed objects. */
export function isValid<T extends { readonly isValid: boolean }>(value: T | null | undefined): value is T {
  return !!value && value.isValid;
}
