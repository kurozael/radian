import { Game } from "./game.ts";
import { Log } from "./log.ts";
import { RealTime, Time } from "./time.ts";
import { TypeLibrary } from "./type-library.ts";
import { GameObject } from "./gameobject.ts";
import { Component, type ComponentType } from "./component.ts";
import { GameObjectSystem, Stage, StageListeners } from "./system.ts";
import type { Guid } from "./guid.ts";
import type { CameraComponent } from "../components/rendering.ts";

/** A scope from {@link Scene.push}: `dispose()` restores the previously active scene. */
export interface SceneScope {
  /** Restore the scene that was active before the push. */
  dispose(): void;
}

/** Options for constructing a scene. */
export interface SceneOptions {
  /** Editor scenes only run components marked `executeInEditor`. */
  isEditor?: boolean;
  /** Fixed ticks per second (engine project TickRate). */
  tickRate?: number;
  /** Make this the active scene immediately. */
  activate?: boolean;
  /** Create the registered GameObjectSystems (defaults to true). */
  createSystems?: boolean;
  /**
   * Whether this is a full gameplay scene whose world-owning systems should run (engine `Scene.WantsSystemScene`,
   * default true). Private render scenes (ScenePanel) set it false so gameplay drivers do not run twice.
   */
  wantsSystemScene?: boolean;
}

/**
 * The root of a GameObject tree plus its tick loop (engine `Scene`). Holds the guid directory, the
 * per-type component index used by {@link getAllComponents}, and the registered systems.
 */
export class Scene extends GameObject {
  /** Weak handles to every scene that has not been destroyed, so code hotload can find live instances. */
  private static readonly registry = new Set<WeakRef<Scene>>();

  /** Every scene that has not been destroyed: game, editor documents and editor play sessions. */
  static get all(): Scene[] {
    const scenes: Scene[] = [];
    for (const ref of Scene.registry) {
      const scene = ref.deref();
      if (scene)
        scenes.push(scene);
      else
        Scene.registry.delete(ref);
    }

    return scenes;
  }

  readonly isEditor: boolean;

  /** Fixed ticks per second. */
  tickRate: number;

  /** Seconds of scene time. Mirrored into {@link Time.now} while this scene ticks. */
  time = 0;

  /**
   * Scene updates finished so far. engine builds every camera's post process stack at the end of a scene update
   * (`PostProcessSystem`), so a camera only post processes once an update has finished since it was enabled.
   */
  updateCount = 0;

  /** True while a scene file is being loaded into this scene. */
  isLoading = false;

  /** Source file this scene was loaded from, if any. */
  source: string | null = null;

  /** Scene-level JSON (SceneProperties etc.) preserved for saving. */
  sceneJson: Record<string, unknown> = {};

  /**
   * True for a full gameplay scene (engine `Scene.WantsSystemScene`). False for private render scenes such as a
   * ScenePanel's, whose systems exist (they are created for every scene) but should not drive the shared world.
   */
  wantsSystemScene: boolean;

  private readonly objects = new Map<Guid, GameObject>();
  private readonly componentsById = new Map<Guid, Component>();
  private readonly componentsByClass = new Map<Function, Set<Component>>();
  /** Matching live component sets cached per queried base/leaf type; cleared only when {@link componentsByClass} gains or drops a key. */
  private readonly subtypeSets = new Map<Function, Set<Component>[]>();
  private readonly updateSet = new Set<Component>();
  private readonly fixedUpdateSet = new Set<Component>();
  private readonly preRenderSet = new Set<Component>();
  private startQueue: Component[] = [];
  private readonly destroyQueue: Array<GameObject | Component> = [];
  private readonly stages = new StageListeners();
  private readonly systemList: GameObjectSystem[] = [];
  /** {@link getSystem} answers by requested type (null for none), dropped whenever {@link systemList} changes. */
  private readonly systemLookup = new Map<Function, GameObjectSystem | null>();
  /** Active cameras in this scene, refreshed lazily when cameras register, unregister, activate or deactivate. */
  private readonly activeCameras: CameraComponent[] = [];
  /** Whether {@link activeCameras} is up to date. */
  private activeCamerasValid = false;
  /** Whether this scene creates GameObjectSystems (and so gets ones hotload adds). */
  private readonly withSystems: boolean;
  /** This scene's entry in {@link Scene.registry}. */
  private readonly selfRef = new WeakRef<Scene>(this);
  private fixedAccumulator = 0;

  constructor(options: SceneOptions = {}) {
    super(true, "Scene", null);
    this._scene = this;
    this.isEditor = options.isEditor ?? false;
    this.tickRate = options.tickRate ?? 50;
    this.wantsSystemScene = options.wantsSystemScene ?? true;
    this._updateActiveRecursive();
    Scene.registry.add(this.selfRef);

    this.withSystems = options.createSystems ?? true;
    if (this.withSystems)
      this.createSystems();

    if (options.activate ?? true)
      Game.activeScene = this;
  }

  /** Every system instance in this scene. */
  get systems(): readonly GameObjectSystem[] {
    return this.systemList;
  }

  /**
   * The main camera (engine `Scene.Camera`): enabled cameras marked {@link CameraComponent.isMainCamera} first, then
   * the lowest priority, as the engine orders them. Null when the scene has none.
   */
  get camera(): CameraComponent | null {
    const type = Scene.cameraType;
    if (!type)
      return null;

    if (!this.activeCamerasValid) {
      this.activeCameras.length = 0;
      let hasActivating = false;
      const sets = this.matchingSets(type);
      for (let i = 0; i < sets.length; i++) {
        for (const c of sets[i]) {
          const camera = c as CameraComponent;
          if (camera.active) {
            this.activeCameras.push(camera);
            if (camera._isActivating)
              hasActivating = true;
          }
        }
      }
      this.activeCamerasValid = !hasActivating;
    }

    const count = this.activeCameras.length;
    if (count === 0)
      return null;
    if (count === 1)
      return this.activeCameras[0];

    let best = this.activeCameras[0];
    for (let i = 1; i < count; i++) {
      const camera = this.activeCameras[i];
      if ((camera.isMainCamera && !best.isMainCamera) || (camera.isMainCamera === best.isMainCamera && camera.priority < best.priority))
        best = camera;
    }

    return best;
  }

  /** @internal Clear and invalidate the cached active camera list. */
  _invalidateCameraCache(): void {
    this.activeCamerasValid = false;
    this.activeCameras.length = 0;
  }

  /** @internal Called by Component when its transient tree-activation flag changes. */
  _componentActivatingChanged(c: Component): void {
    if (Scene.cameraType && c instanceof Scene.cameraType)
      this._invalidateCameraCache();
  }

  /** @internal The CameraComponent class, installed by the rendering components (core cannot import them). */
  static cameraType: ComponentType<CameraComponent> | null = null;

  /**
   * The first system or component of a type in the scene (engine `Scene.Get<T>`), skipping destroyed components;
   * null when there is none.
   */
  get<T>(type: abstract new (...args: never[]) => T): T | null {
    for (const system of this.systemList)
      if (system instanceof type)
        return system as T;

    const sets = this.matchingSets(type);
    for (let i = 0; i < sets.length; i++) {
      for (const c of sets[i])
        if (c.isValid)
          return c as T;
    }

    return null;
  }

  /**
   * Make this the active scene until the returned scope is disposed (engine `Scene.Push()`, used as
   * `using ( scene.Push() ) { ... }`): new GameObjects attach to it meanwhile.
   */
  push(): SceneScope {
    const previous = Game.activeScene;
    Game.activeScene = this;
    return {
      dispose: () => {
        Game.activeScene = previous;
      },
    };
  }

  /** The system of `type`, if registered (engine `Scene.GetSystem<T>`). */
  getSystem<T extends GameObjectSystem>(type: abstract new (scene: Scene) => T): T | null {
    // Game code asks per entity per tick, so the list scan runs once per type until the list changes.
    let system = this.systemLookup.get(type);
    if (system === undefined) {
      system = this.systemList.find((s) => s instanceof type) ?? null;
      this.systemLookup.set(type, system);
    }

    return system as T | null;
  }

  /** Look up a GameObject by guid (engine `Scene.Directory.FindByGuid`). */
  findObject(id: Guid): GameObject | null {
    return this.objects.get(id) ?? null;
  }

  findComponent(id: Guid): Component | null {
    return this.componentsById.get(id) ?? null;
  }

  /** Live component sets whose constructor matches or extends `type`, cached until {@link componentsByClass} keys change. */
  private matchingSets(type: Function): Set<Component>[] {
    let sets = this.subtypeSets.get(type);
    if (sets !== undefined)
      return sets;

    sets = [];
    const proto = type.prototype as object | undefined;
    for (const [ctor, set] of this.componentsByClass) {
      if (ctor === type || (proto !== undefined && proto.isPrototypeOf(ctor.prototype)))
        sets.push(set);
    }

    this.subtypeSets.set(type, sets);
    return sets;
  }

  /** Visit every live component of `type` without allocating a result array. */
  forEachComponent<T extends Component>(type: ComponentType<T>, visit: (component: T) => void, includeDisabled = true): void {
    const sets = this.matchingSets(type);
    for (let i = 0; i < sets.length; i++) {
      for (const c of sets[i])
        if (includeDisabled || c.active)
          visit(c as T);
    }
  }

  /** Every live component of `type` in the scene, enabled or not (engine `GetAllComponents<T>`). */
  getAllComponents<T extends Component>(type: ComponentType<T>, includeDisabled = true): T[] {
    const result: T[] = [];
    const sets = this.matchingSets(type);
    for (let i = 0; i < sets.length; i++) {
      for (const c of sets[i])
        if (includeDisabled || c.active)
          result.push(c as T);
    }

    return result;
  }

  /** Every GameObject in the scene (excluding the scene itself). */
  getAllObjects(activeOnly = false): GameObject[] {
    const result: GameObject[] = [];
    for (const go of this.objects.values())
      if (!activeOnly || go.active)
        result.push(go);

    return result;
  }

  /** Create a GameObject at the scene root (engine `Scene.CreateObject`). */
  createObject(enabled = true, name = "Object"): GameObject {
    return new GameObject(enabled, name, this);
  }

  /**
   * Advance one frame: StartUpdate, fixed ticks (StartFixedUpdate, onFixedUpdate, PhysicsStep,
   * FinishFixedUpdate), onStart for new components, onUpdate, Interpolation, UpdateBones, FinishUpdate,
   * then deferred destroys. `deltaSeconds` is real time; Time.scale is applied here.
   */
  tick(deltaSeconds: number): void {
    const previousActive = Game.activeScene;
    Game.activeScene = this;
    RealTime.delta = deltaSeconds;

    try {
      const scaled = Math.min(deltaSeconds, 0.25) * Time.scale;
      const fixedDelta = 1 / this.tickRate;
      Time.fixedDelta = fixedDelta;
      Time.now = this.time;
      Time.delta = scaled;

      this.stages.run(Stage.StartUpdate);
      this.runStarts();

      this.fixedAccumulator += scaled;
      let steps = 0;
      while (this.fixedAccumulator >= fixedDelta && steps < 8) {
        this.fixedAccumulator -= fixedDelta;
        steps++;
        this.fixedStep(fixedDelta);
      }

      if (steps === 8)
        this.fixedAccumulator = 0;

      this.time += scaled;
      Time.now = this.time;
      Time.delta = scaled;

      this.runStarts();
      for (const c of this.updateSet)
        if (c.active) c._update();

      this.stages.run(Stage.Interpolation);
      this.stages.run(Stage.UpdateBones);
      this.stages.run(Stage.FinishUpdate);
      this.updateCount++;
      this.processDestroys();
    } finally {
      Game.activeScene = previousActive ?? this;
    }
  }

  /**
   * Run exactly one fixed tick outside {@link tick}, advancing scene time by the step. Dedicated
   * servers drive the simulation with this, then call {@link tick} with zero delta for updates.
   */
  fixedTick(fixedDelta = 1 / this.tickRate): void {
    const previousActive = Game.activeScene;
    Game.activeScene = this;

    try {
      Time.fixedDelta = fixedDelta;
      this.fixedStep(fixedDelta);
      this.time = this.fixedTime;
      Time.now = this.time;
    } finally {
      Game.activeScene = previousActive ?? this;
    }
  }

  /** Seconds of simulated fixed time. Tracks {@link time} to within one step. */
  fixedTime = 0;

  /**
   * How far the frame is between the last fixed tick and the next, 0-1: the blend factor for drawing
   * fixed-step state (physics bodies) interpolated between their previous and current tick.
   */
  get fixedInterpolation(): number {
    return Math.min(1, Math.max(0, this.fixedAccumulator * this.tickRate));
  }

  /** @internal Told about every component registered with this scene (physics finds collision listeners). */
  _componentAdded: ((component: Component) => void) | null = null;

  private fixedStep(fixedDelta: number): void {
    Time.now = this.fixedTime;
    Time.delta = fixedDelta;

    this.stages.run(Stage.StartFixedUpdate);
    this.runStarts();
    for (const c of this.fixedUpdateSet)
      if (c.active) c._fixedUpdate();

    this.stages.run(Stage.PhysicsStep);
    this.stages.run(Stage.FinishFixedUpdate);
    this.fixedTime += fixedDelta;
  }

  /** Client-only hook run by the renderer after the tick and before drawing. */
  preRender(): void {
    for (const c of this.preRenderSet)
      if (c.active) c._preRender();
  }

  /** Fire SceneLoaded listeners and every component's async onLoad. */
  async finishLoading(): Promise<void> {
    const loads: Promise<void>[] = [];
    for (const set of this.componentsByClass.values()) {
      for (const c of set) {
        if (!c.onLoad || (this.isEditor && !(c.constructor as typeof Component).executeInEditor))
          continue;

        try {
          const result = c.onLoad();
          if (result instanceof Promise)
            loads.push(result.catch((error) => Log.error(`${c.constructor.name}.onLoad failed`, error)));
        } catch (error) {
          Log.error(`${c.constructor.name}.onLoad failed`, error);
        }
      }
    }

    await Promise.all(loads);
    this.isLoading = false;
    this.stages.run(Stage.SceneLoaded);
  }

  /** @internal True while {@link clear} tears every object down (children must not orphan themselves into it). */
  _clearing = false;

  /** Remove every object, keeping the scene and its systems alive. */
  clear(): void {
    this._clearing = true;
    try {
      for (const child of [...this.children])
        child.destroyImmediate();
    } finally {
      this._clearing = false;
    }

    this.startQueue = [];
    this.destroyQueue.length = 0;
  }

  /** Tear the scene down entirely. */
  override destroyImmediate(): void {
    this.clear();
    for (const system of this.systemList)
      system.dispose();

    this.systemList.length = 0;
    this.systemLookup.clear();
    if (Game.activeScene === this)
      Game.activeScene = null;

    Scene.registry.delete(this.selfRef);
    super.destroyImmediate();
  }

  /**
   * @internal Swap a component for its hotloaded replacement in every index (guid directory, type
   * index, tick sets, start and destroy queues) without firing lifecycle callbacks.
   */
  _swapComponentIndexes(previous: Component, next: Component): void {
    this._unregisterComponent(previous);
    this._registerComponent(next);
    if (next.active)
      this._componentActivated(next, false);

    const start = this.startQueue.indexOf(previous);
    if (start >= 0)
      this.startQueue[start] = next;

    const destroy = this.destroyQueue.indexOf(previous);
    if (destroy >= 0)
      this.destroyQueue[destroy] = next;
  }

  /** @internal Swap a system for its hotloaded replacement, disposing the old one's stage listeners. */
  _replaceSystem(previous: GameObjectSystem, next: GameObjectSystem): void {
    const index = this.systemList.indexOf(previous);
    if (index >= 0)
      this.systemList[index] = next;
    else
      this.systemList.push(next);

    this.systemLookup.clear();
    previous.dispose();
  }

  /** @internal Create systems registered since this scene was built (hotload added a new system type). */
  _createMissingSystems(): GameObjectSystem[] {
    if (!this.withSystems || this.isDestroyed)
      return [];

    const created: GameObjectSystem[] = [];
    for (const info of TypeLibrary.getTypes(GameObjectSystem as unknown as abstract new () => unknown)) {
      if (info.ctor === GameObjectSystem || this.systemList.some((s) => s.constructor === info.ctor))
        continue;

      const system = this.createSystem(info.ctor as new (scene: Scene) => GameObjectSystem, info.name);
      if (system)
        created.push(system);
    }

    return created;
  }

  /** @internal */
  _addStageListener(stage: Stage, listener: Parameters<StageListeners["add"]>[1]): void {
    this.stages.add(stage, listener);
  }

  /** @internal */
  _removeStageListener(stage: Stage, listener: Parameters<StageListeners["add"]>[1]): void {
    this.stages.remove(stage, listener);
  }

  /** @internal Add a subtree's objects and components to the directory and type index. */
  _registerTree(root: GameObject): void {
    root.traverse((go) => {
      if (go !== this)
        this.objects.set(go.id, go);

      for (const c of go.components)
        this._registerComponent(c);
    });
  }

  /** @internal */
  _unregisterTree(root: GameObject): void {
    root.traverse((go) => {
      this._unregisterObject(go);
      for (const c of go.components)
        this._unregisterComponent(c);
    });
  }

  /** @internal */
  _unregisterObject(go: GameObject): void {
    if (this.objects.get(go.id) === go)
      this.objects.delete(go.id);
  }

  /** @internal Re-key an object whose id changed (deserialization assigns ids after attaching). */
  _rekeyObject(go: GameObject, oldId: Guid): void {
    if (this.objects.get(oldId) === go)
      this.objects.delete(oldId);

    this.objects.set(go.id, go);
  }

  /** @internal */
  _rekeyComponent(c: Component, oldId: Guid): void {
    if (this.componentsById.get(oldId) === c)
      this.componentsById.delete(oldId);

    this.componentsById.set(c.id, c);
  }

  /** @internal */
  _registerComponent(c: Component): void {
    this.componentsById.set(c.id, c);
    let set = this.componentsByClass.get(c.constructor);
    if (!set) {
      set = new Set();
      this.componentsByClass.set(c.constructor, set);
      this.subtypeSets.clear();
    }

    set.add(c);
    if (Scene.cameraType && c instanceof Scene.cameraType)
      this._invalidateCameraCache();
    this._componentAdded?.(c);
  }

  /** @internal */
  _unregisterComponent(c: Component): void {
    if (this.componentsById.get(c.id) === c)
      this.componentsById.delete(c.id);

    const set = this.componentsByClass.get(c.constructor);
    if (set) {
      set.delete(c);
      if (set.size === 0) {
        this.componentsByClass.delete(c.constructor);
        this.subtypeSets.clear();
      }
    }

    if (Scene.cameraType && c instanceof Scene.cameraType)
      this._invalidateCameraCache();
    this.updateSet.delete(c);
    this.fixedUpdateSet.delete(c);
    this.preRenderSet.delete(c);
  }

  /** @internal Called by Component when it becomes active. */
  _componentActivated(c: Component, needsStart: boolean): void {
    if (Scene.cameraType && c instanceof Scene.cameraType)
      this._invalidateCameraCache();

    if (c._overrides("onUpdate"))
      this.updateSet.add(c);

    if (c._overrides("onFixedUpdate"))
      this.fixedUpdateSet.add(c);

    if (c._overrides("onPreRender"))
      this.preRenderSet.add(c);

    if (needsStart)
      this.startQueue.push(c);
  }

  /** @internal */
  _componentDeactivated(c: Component): void {
    if (Scene.cameraType && c instanceof Scene.cameraType)
      this._invalidateCameraCache();
    this.updateSet.delete(c);
    this.fixedUpdateSet.delete(c);
    this.preRenderSet.delete(c);
  }

  /** @internal */
  _queueDestroy(target: GameObject | Component): void {
    this.destroyQueue.push(target);
  }

  private runStarts(): void {
    while (this.startQueue.length > 0) {
      const batch = this.startQueue;
      this.startQueue = [];
      for (const c of batch)
        c._start();
    }
  }

  private processDestroys(): void {
    while (this.destroyQueue.length > 0) {
      const batch = this.destroyQueue.splice(0);
      for (const target of batch)
        target.destroyImmediate();
    }
  }

  private createSystems(): void {
    for (const info of TypeLibrary.getTypes(GameObjectSystem as unknown as abstract new () => unknown)) {
      if (info.ctor !== GameObjectSystem)
        this.createSystem(info.ctor as new (scene: Scene) => GameObjectSystem, info.name);
    }
  }

  /** Construct one system for this scene, logging (not throwing) when its constructor fails. */
  private createSystem(ctor: new (scene: Scene) => GameObjectSystem, name: string): GameObjectSystem | null {
    try {
      const system = new ctor(this);
      this.systemList.push(system);
      this.systemLookup.clear();
      return system;
    } catch (error) {
      Log.error(`Failed to create system ${name}`, error);
      return null;
    }
  }
}
