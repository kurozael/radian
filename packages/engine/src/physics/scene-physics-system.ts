import { Application } from "../core/game.ts";
import { Scene } from "../core/scene.ts";
import { GameObjectSystem, Stage } from "../core/system.ts";
import { Time } from "../core/time.ts";
import { register } from "../core/type-library.ts";
import { Physics } from "./runtime.ts";
import { PhysicsWorld } from "./physics-world.ts";
import { SceneTrace } from "./scene-trace.ts";

/** Where a scene keeps its physics system, so `scene.physicsWorld` (read by every trace) skips the system search. */
const SYSTEM = Symbol("vast.scenePhysics");

declare module "../core/scene.ts" {
  interface Scene {
    /**
     * The scene's physics world (engine `Scene.PhysicsWorld`), created on first use. Null until {@link Physics.init}
     * has finished, and for scenes built without systems.
     */
    readonly physicsWorld: PhysicsWorld | null;

    /** A new trace against the scene (engine `Scene.Trace`): `scene.trace.ray(from, to).run()`. */
    readonly trace: SceneTrace;
  }
}

/**
 * Steps the scene's physics world on the fixed tick (engine `ScenePhysicsSystem`,
 * engine/Sandbox.Engine/Systems/Physics/3d/ScenePhysicsSystem.cs): restores exact poses at the start of each frame and
 * fixed tick so gameplay never reads a render-only pose, steps the backend at {@link Stage.PhysicsStep} (after components'
 * onFixedUpdate, so their changes apply this tick), and writes interpolated poses for rendering at
 * {@link Stage.Interpolation}. Editor scenes never step.
 */
@register("Sandbox.ScenePhysicsSystem", { hidden: true })
export class ScenePhysicsSystem extends GameObjectSystem {
  /** The world, created on first use. */
  private world: PhysicsWorld | null = null;

  /** Hook the scene's tick stages. */
  constructor(scene: Scene) {
    super(scene);
    this.listen(Stage.StartUpdate, -1000, () => this.world?.restoreInterpolated(), "RestorePhysicsPoses");
    this.listen(Stage.StartFixedUpdate, -1000, () => this.world?.restoreInterpolated(), "RestorePhysicsPoses");
    this.listen(Stage.PhysicsStep, 0, () => this.step(), "UpdatePhysics");
    this.listen(Stage.Interpolation, -1000, () => this.interpolate(), "InterpolatePhysics");
    scene._componentAdded = (component) => this.world?._componentAdded(component);
    (scene as unknown as Record<symbol, ScenePhysicsSystem>)[SYSTEM] = this;
  }

  /** The scene's world, created on first use once Box3D has loaded. */
  get physicsWorld(): PhysicsWorld | null {
    if (this.world)
      return this.world;

    if (!Physics.isReady || this.scene.isDestroyed)
      return null;

    this.world = new PhysicsWorld({ scene: this.scene });
    this.world.subSteps = Physics.subSteps;
    this.world.interpolate = !Application.isDedicatedServer && !this.scene.isEditor;
    return this.world;
  }

  /** Destroy the world with the scene. */
  override dispose(): void {
    super.dispose();
    if (this.scene._componentAdded)
      this.scene._componentAdded = null;

    this.world?.destroy();
    this.world = null;
    const holder = this.scene as unknown as Record<symbol, ScenePhysicsSystem | undefined>;
    if (holder[SYSTEM] === this)
      holder[SYSTEM] = undefined;
  }

  /** One fixed tick of simulation. */
  private step(): void {
    if (this.scene.isEditor)
      return;

    this.world?.step(Time.delta);
  }

  /** Blend poses between the last two steps for rendering. */
  private interpolate(): void {
    this.world?.interpolateTransforms(this.scene.fixedInterpolation);
  }
}

Object.defineProperty(Scene.prototype, "physicsWorld", {
  configurable: true,
  get(this: Scene): PhysicsWorld | null {
    return (this as unknown as Record<symbol, ScenePhysicsSystem | undefined>)[SYSTEM]?.physicsWorld ?? null;
  },
});

Object.defineProperty(Scene.prototype, "trace", {
  configurable: true,
  get(this: Scene): SceneTrace {
    return new SceneTrace(this);
  },
});
