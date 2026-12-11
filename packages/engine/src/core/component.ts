import { Guid } from "./guid.ts";
import { Log } from "./log.ts";
import type { GameObject } from "./gameobject.ts";
import type { Scene } from "./scene.ts";
import type { TagSet } from "./tags.ts";
import type { Vector3 } from "../math/vector3.ts";
import type { Rotation } from "../math/rotation.ts";
import type { Transform } from "../math/transform.ts";
import type { ComponentList, ComponentMatch } from "./component-list.ts";
import { TypeLibrary } from "./type-library.ts";

/** Any component class, including abstract ones - used for lookups. */
export type ComponentType<T extends Component = Component> = abstract new () => T;

/** A constructible component class - used for creation. */
export type ConcreteComponentType<T extends Component = Component> = new () => T;

/** Component flags (engine `ComponentFlags`). */
export const ComponentFlags = {
  None: 0,
  /** Hidden from the inspector. */
  Hidden: 1,
  /** Never saved to disk. */
  NotSaved: 2,
  /** Not networked / cloned. */
  NotNetworked: 4,
} as const;

/**
 * Base class for everything attached to a {@link GameObject} (engine `Component`).
 *
 * Lifecycle, in order: `onAwake` (once, first activation), `onEnabled`, `onStart` (once, before the
 * first update), `onUpdate` / `onFixedUpdate` / `onPreRender` while active, `onDisabled`, `onDestroy`.
 * In editor scenes only components whose class sets `static executeInEditor = true` receive callbacks.
 */
export abstract class Component {
  /** Run lifecycle callbacks inside the editor (engine `Component.ExecuteInEditor`). */
  static executeInEditor = false;

  /** Stable identity, the `__guid` in prefab and scene files. */
  id: Guid = Guid.newGuid();

  /** ComponentFlags bitmask. */
  flags = 0;

  /** Serialized JSON keys this build has no property for, kept so saving never loses data. */
  extraJson?: Record<string, unknown>;

  /**
   * the engine's Action Graph lifecycle hooks (`OnComponentEnabled`, `OnComponentStart`, `OnComponentUpdate`,
   * `OnComponentFixedUpdate`, `OnComponentDisabled`, `OnComponentDestroy`), as serialized. engine writes them on every
   * component, null unless a designer attached a visual script. This engine has no Action Graph, so they are kept as
   * read and written back unchanged, never run; {@link COMPONENT_ACTION_HOOKS} lists them.
   */
  actionHooks?: Record<string, unknown>;

  /** @internal Owner, assigned by GameObject when the component is attached. */
  _gameObject!: GameObject;

  private _enabled = true;
  private _awoken = false;
  private _started = false;
  private _isActive = false;

  /**
   * Set while a tree activation is between its awake and enable passes for a component that is turning on: engine
   * marks every sibling active before any OnAwake runs, so `getComponent` in OnAwake finds them (see {@link active}).
   */
  private _activating = false;
  private _destroyed = false;

  get gameObject(): GameObject {
    return this._gameObject;
  }

  get scene(): Scene | null {
    return this._gameObject?.scene ?? null;
  }

  /** The component's own enabled flag. */
  get enabled(): boolean {
    return this._enabled;
  }

  set enabled(value: boolean) {
    if (this._enabled === value)
      return;

    this._enabled = value;
    this._updateState();
  }

  /** Enabled, attached to an active GameObject and not destroyed (or turning on in the current activation pass). */
  get active(): boolean {
    return this._isActive || this._activating;
  }

  /** False once destroyed (engine `IsValid`). */
  get isValid(): boolean {
    return !this._destroyed && !!this._gameObject && this._gameObject.isValid;
  }

  get isDestroyed(): boolean {
    return this._destroyed;
  }

  get tags(): TagSet {
    return this._gameObject.tags;
  }

  get worldPosition(): Vector3 {
    return this._gameObject.worldPosition;
  }

  set worldPosition(v: Vector3) {
    this._gameObject.worldPosition = v;
  }

  get worldRotation(): Rotation {
    return this._gameObject.worldRotation;
  }

  set worldRotation(v: Rotation) {
    this._gameObject.worldRotation = v;
  }

  get worldScale(): Vector3 {
    return this._gameObject.worldScale;
  }

  set worldScale(v: Vector3) {
    this._gameObject.worldScale = v;
  }

  get worldTransform(): Transform {
    return this._gameObject.worldTransform;
  }

  set worldTransform(v: Transform) {
    this._gameObject.worldTransform = v;
  }

  get localPosition(): Vector3 {
    return this._gameObject.localPosition;
  }

  set localPosition(v: Vector3) {
    this._gameObject.localPosition = v;
  }

  get localRotation(): Rotation {
    return this._gameObject.localRotation;
  }

  set localRotation(v: Rotation) {
    this._gameObject.localRotation = v;
  }

  get localScale(): Vector3 {
    return this._gameObject.localScale;
  }

  set localScale(v: Vector3) {
    this._gameObject.localScale = v;
  }

  get localTransform(): Transform {
    return this._gameObject.localTransform;
  }

  set localTransform(v: Transform) {
    this._gameObject.localTransform = v;
  }

  /** The components of this component's GameObject (engine `Component.Components`). */
  get components(): ComponentList {
    return this.gameObject.components;
  }

  /** The first component of `type` (a class, or an interface predicate from `implementing`) on this GameObject. */
  getComponent<T extends Component>(type: ComponentType<T>, includeDisabled?: boolean): T | null;
  getComponent<T>(type: ComponentMatch<T>, includeDisabled?: boolean): (Component & T) | null;
  getComponent(type: ComponentMatch<unknown>, includeDisabled = false): Component | null {
    return this._gameObject.getComponent(type, includeDisabled);
  }

  /** Every component of `type` on this GameObject. */
  getComponents<T extends Component>(type: ComponentType<T>, includeDisabled?: boolean): T[];
  getComponents<T>(type: ComponentMatch<T>, includeDisabled?: boolean): Array<Component & T>;
  getComponents(type: ComponentMatch<unknown>, includeDisabled = false): Component[] {
    return this._gameObject.getComponents(type, includeDisabled);
  }

  /** The first component of `type` on this GameObject or its descendants. */
  getComponentInChildren<T extends Component>(type: ComponentType<T>, includeDisabled?: boolean, includeSelf?: boolean): T | null;
  getComponentInChildren<T>(type: ComponentMatch<T>, includeDisabled?: boolean, includeSelf?: boolean): (Component & T) | null;
  getComponentInChildren(type: ComponentMatch<unknown>, includeDisabled = false, includeSelf = true): Component | null {
    return this._gameObject.getComponentInChildren(type, includeDisabled, includeSelf);
  }

  /** Every component of `type` on this GameObject and its descendants. */
  getComponentsInChildren<T extends Component>(type: ComponentType<T>, includeDisabled?: boolean, includeSelf?: boolean): T[];
  getComponentsInChildren<T>(type: ComponentMatch<T>, includeDisabled?: boolean, includeSelf?: boolean): Array<Component & T>;
  getComponentsInChildren(type: ComponentMatch<unknown>, includeDisabled = false, includeSelf = true): Component[] {
    return this._gameObject.getComponentsInChildren(type, includeDisabled, includeSelf);
  }

  /** The first component of `type` on this GameObject or its ancestors. */
  getComponentInParent<T extends Component>(type: ComponentType<T>, includeDisabled?: boolean, includeSelf?: boolean): T | null;
  getComponentInParent<T>(type: ComponentMatch<T>, includeDisabled?: boolean, includeSelf?: boolean): (Component & T) | null;
  getComponentInParent(type: ComponentMatch<unknown>, includeDisabled = false, includeSelf = true): Component | null {
    return this._gameObject.getComponentInParent(type, includeDisabled, includeSelf);
  }

  addComponent<T extends Component>(type: ConcreteComponentType<T>, startEnabled = true): T {
    return this._gameObject.addComponent(type, startEnabled);
  }

  getOrAddComponent<T extends Component>(type: ConcreteComponentType<T>, startEnabled = true): T {
    return this._gameObject.getOrAddComponent(type, startEnabled);
  }

  /** Destroy at the end of the frame (engine `Destroy`). */
  destroy(): void {
    if (this._destroyed)
      return;

    const scene = this.scene;
    if (scene)
      scene._queueDestroy(this);
    else
      this.destroyImmediate();
  }

  /** Destroy right now. Prefer {@link destroy} inside update loops. */
  destroyImmediate(): void {
    if (this._destroyed)
      return;

    this._gameObject?._removeComponent(this);
  }

  /** Called once when the component first becomes active. */
  protected onAwake(): void {}

  /** Called once before the first update. */
  protected onStart(): void {}

  /** Called each time the component becomes active. */
  protected onEnabled(): void {}

  /** Called each time the component stops being active. */
  protected onDisabled(): void {}

  /** Called every frame while active. */
  protected onUpdate(): void {}

  /** Called every fixed tick while active. */
  protected onFixedUpdate(): void {}

  /**
   * Called on the components of a GameObject whose parent is being destroyed, before it is destroyed with it (engine
   * `OnParentDestroy`). Re-parenting the GameObject here keeps it alive, as {@link TemporaryEffect} does to orphan.
   */
  onParentDestroy(): void {}

  /** Called on clients right before rendering, after all updates. */
  protected onPreRender(): void {}

  /** Called when destroyed, after `onDisabled`. */
  protected onDestroy(): void {}

  /** Called after properties were changed by deserialization or the inspector. */
  protected onValidate(): void {}

  /**
   * Put every `@property` back to its default (engine `Component.Reset`): the editor calls this when the component
   * is added and from its Reset menu item. Override to size defaults to the object (call `super.reset()` first, as
   * Engine overrides call `base.Reset()`). Defaults come from a fresh instance of the class, so field initializers
   * define them; properties without a setter are left alone.
   */
  reset(): void {
    const ctor = this.constructor as new () => Component;
    const defaults = new ctor() as unknown as Record<string, unknown>;
    const target = this as unknown as Record<string, unknown>;
    for (const property of TypeLibrary.getProperties(ctor)) {
      if (!isWritable(this, property.name))
        continue;

      target[property.name] = defaults[property.name];
    }
  }

  /**
   * Draw editor gizmos (engine `DrawGizmos`). The editor calls it every frame in the scene view, inside the object's
   * {@link Gizmo.transform} and with {@link Gizmo.isSelected} set, while gizmos are shown (see `drawSceneGizmos`).
   */
  protected drawGizmos(): void {}

  /** @internal Whether the class overrides {@link drawGizmos} (engine `OverridesDrawGizmos`), so the editor skips the rest. */
  get _overridesDrawGizmos(): boolean {
    return this.drawGizmos !== Component.prototype.drawGizmos;
  }

  /** @internal Run {@link drawGizmos}, logging what it throws (engine `DrawGizmosInternal`). */
  _drawGizmos(): void {
    try {
      this.drawGizmos();
    } catch (error) {
      Log.error(`Exception when calling 'DrawGizmos' on ${this.constructor.name}`, error);
    }
  }

  /**
   * Optional async work awaited while the containing scene loads (engine `OnLoad`). Runs after the
   * whole scene is deserialized and before the first tick.
   */
  onLoad?(): Promise<void> | void;

  /** @internal True when the subclass overrides the given callback - drives the scene's tick lists. */
  _overrides(name: "onUpdate" | "onFixedUpdate" | "onPreRender"): boolean {
    return this[name] !== Component.prototype[name];
  }

  /** @internal Attach to an owner without firing callbacks; the owner activates us afterwards. */
  _attach(gameObject: GameObject, enabled: boolean): void {
    this._gameObject = gameObject;
    this._enabled = enabled;
  }

  /** @internal Whether this component should currently be active. */
  _shouldBeActive(): boolean {
    const go = this._gameObject;
    const scene = go?.scene ?? null;
    const runsHere = !!scene && (!scene.isEditor || (this.constructor as typeof Component).executeInEditor);
    return !this._destroyed && this._enabled && !!go && go.active && runsHere;
  }

  /**
   * @internal First half of tree activation: every component in a newly active subtree is awoken
   * before any of them is enabled, so onEnabled can rely on siblings' onAwake having run.
   */
  _awakeIfActivating(): void {
    if (this._awoken || this._isActive || !this._shouldBeActive())
      return;

    this._awoken = true;
    this._call("onAwake");
  }

  /** @internal True while this component is turning on in the current tree activation pass. */
  get _isActivating(): boolean {
    return this._activating;
  }

  /** @internal Mark (or clear) this component as turning on in the current tree activation (see {@link active}). */
  _setActivating(activating: boolean): void {
    const next = activating && !this._isActive && this._shouldBeActive();
    if (this._activating === next)
      return;

    this._activating = next;
    this._gameObject?.scene?._componentActivatingChanged(this);
  }

  /** @internal Recompute the active state and fire enable/disable callbacks. */
  _updateState(): void {
    const shouldBeActive = this._shouldBeActive();
    const scene = this._gameObject?.scene ?? null;

    if (!shouldBeActive && this._activating) {
      this._activating = false;
      scene?._componentActivatingChanged(this);
    }

    if (shouldBeActive === this._isActive)
      return;

    this._isActive = shouldBeActive;

    if (shouldBeActive) {
      if (!this._awoken) {
        this._awoken = true;
        this._call("onAwake");
      }

      // onAwake may have disabled or destroyed us.
      if (!this._isActive)
        return;

      scene!._componentActivated(this, !this._started);
      this._call("onEnabled");
    } else {
      scene?._componentDeactivated(this);
      this._call("onDisabled");
    }
  }

  /** @internal Mark the destroy and run teardown callbacks. GameObject handles list removal. */
  _teardown(): void {
    if (this._destroyed)
      return;

    this._destroyed = true;
    this._updateState();
    if (this._awoken)
      this._call("onDestroy");
  }

  /**
   * @internal Mark an instance that hotload replaced with a newer class as invalid, without firing
   * callbacks: anything still holding it (a closure, a private field) sees `isValid === false`.
   */
  _retire(): void {
    this._destroyed = true;
    this._isActive = false;
  }

  /** @internal */
  _start(): void {
    if (this._started || !this._isActive)
      return;

    this._started = true;
    this._call("onStart");
  }

  /** @internal */
  _update(): void {
    this._call("onUpdate");
  }

  /** @internal */
  _fixedUpdate(): void {
    this._call("onFixedUpdate");
  }

  /** @internal */
  _preRender(): void {
    this._call("onPreRender");
  }

  /** @internal */
  _validate(): void {
    this._call("onValidate");
  }

  private _call(name: "onAwake" | "onStart" | "onEnabled" | "onDisabled" | "onUpdate" | "onFixedUpdate" | "onPreRender" | "onDestroy" | "onValidate"): void {
    try {
      this[name]();
    } catch (error) {
      Log.error(`${this.constructor.name}.${name} threw`, error);
    }
  }
}

/** Whether `name` can be assigned on `target`: a data property, or an accessor with a setter, along its prototypes. */
function isWritable(target: object, name: string): boolean {
  for (let o: object | null = target; o && o !== Object.prototype; o = Object.getPrototypeOf(o) as object | null) {
    const descriptor = Object.getOwnPropertyDescriptor(o, name);
    if (descriptor)
      return descriptor.set !== undefined || descriptor.writable === true;
  }

  return true;
}
