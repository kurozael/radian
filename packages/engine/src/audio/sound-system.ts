import type { Scene } from "../core/scene.ts";
import { GameObjectSystem, Stage } from "../core/system.ts";
import { register } from "../core/type-library.ts";
import { CameraComponent } from "../components/rendering.ts";
import { AudioListener } from "./sound-components.ts";
import { Sound } from "./sound.ts";

/** Updates between rescans for a better main camera (a cached valid one is otherwise kept). */
const CAMERA_RESCAN_UPDATES = 30;

/**
 * Drives audio once per frame for its scene, at the end of the update after everything has moved: points the listener at
 * the scene's {@link AudioListener} or main camera (engine `Scene.UpdateDefaultListener`) and runs the mix update. Does
 * nothing where there is no audio backend (the dedicated server). When the scene is destroyed its positional sounds stop.
 */
@register("Sandbox.SoundSystem")
export class SoundSystem extends GameObjectSystem {
  /** The cached main camera. */
  private camera: CameraComponent | null = null;

  /** Updates left until the next camera rescan. */
  private rescanIn = 0;

  /** Best camera found during {@link mainCamera}'s zero-allocation scan. */
  private scanBest: CameraComponent | null = null;

  /** Bound camera visitor avoiding per-rescan array and closure allocations. */
  private readonly visitCamera = (camera: CameraComponent) => {
    if (camera.isMainCamera && (!this.scanBest || camera.priority > this.scanBest.priority))
      this.scanBest = camera;
  };

  /** Hook the end of the frame. */
  constructor(scene: Scene) {
    super(scene);
    this.listen(Stage.FinishUpdate, 10000, () => this.update(), "Sound");
  }

  /** Stop the scene's sounds and unhook. */
  override dispose(): void {
    Sound._sceneDestroyed(this.scene);
    this.camera = null;
    super.dispose();
  }

  /** Move the listener and mix. */
  private update(): void {
    if (!Sound.backend)
      return;

    const listener = AudioListener.activeIn(this.scene);
    const camera = this.mainCamera();
    if (listener)
      Sound._listenFrom(this.scene, listener.worldPosition, listener.useCameraDirection && camera ? camera.worldRotation : listener.worldRotation);
    else if (camera)
      Sound._listenFrom(this.scene, camera.worldPosition, camera.worldRotation);

    Sound.update();
  }

  /** The enabled main camera with the highest priority, as the renderer picks it; rescanned now and then. */
  private mainCamera(): CameraComponent | null {
    const cached = this.camera;
    if (cached && cached.isValid && cached.active && this.rescanIn-- > 0)
      return cached;

    this.rescanIn = CAMERA_RESCAN_UPDATES;
    this.scanBest = null;
    this.scene.forEachComponent(CameraComponent, this.visitCamera, false);
    const best = this.scanBest;
    this.scanBest = null;

    this.camera = best;
    return best;
  }
}
