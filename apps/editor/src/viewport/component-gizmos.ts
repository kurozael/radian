import { drawSceneGizmos, type GameObject } from "@radianengine/engine";

/** What the viewport shows this frame, for {@link drawComponentGizmos}. */
export interface ComponentGizmoFrame {
  /** The scene (or prefab scene) the viewport renders. */
  scene: GameObject;
  /** The document's selected objects. */
  selection: readonly GameObject[];
  /** Whether the view renders through the game camera (the Game tab), where engine draws no editor gizmos. */
  gameView: boolean;
  /** The viewport's Gizmos toggle (engine `Gizmo.Settings.GizmosEnabled`). */
  showGizmos: boolean;
}

/**
 * Run the components' `drawGizmos` for one viewport frame, before it renders (the engine's scene view calls
 * `Scene.EditorDraw` every frame): every active object's components while gizmos are shown, with `Gizmo.isSelected`
 * set on the selection. The Game tab draws none. Returns whether gizmos were drawn.
 */
export function drawComponentGizmos(frame: ComponentGizmoFrame): boolean {
  if (frame.gameView || !frame.showGizmos)
    return false;

  drawSceneGizmos(frame.scene, { selection: frame.selection, gizmosEnabled: true });
  return true;
}
