import { Vector2 } from "../math/vector2.ts";
import { Input } from "./input.ts";

/** Whether the game wants the cursor shown (engine `MouseVisibility`). */
export enum MouseVisibility {
  /** Shown while a panel wants the mouse, hidden otherwise. */
  Auto = 0,
  /** Always shown. */
  Visible = 1,
  /** Always hidden. */
  Hidden = 2,
}

/**
 * The cursor for game code (engine `Mouse`): position in screen pixels of the game view, movement this frame and
 * visibility. Isomorphic: on the dedicated server it never moves. The browser input binder keeps
 * {@link Input.mousePosition} current; {@link Mouse.pixelScale} converts it to the view's pixels.
 */
export const Mouse = {
  /** View pixels per CSS pixel (the device pixel ratio of the game canvas); set by the browser runtime. */
  pixelScale: 1,

  /**
   * The requested cursor mode (engine `Mouse.Visibility`): Visible keeps the mouse with the UI, Hidden gives it to the
   * game, and Auto gives it to the UI while some screen panel wants it (see `Input.mouseState`).
   */
  get visibility(): MouseVisibility {
    return Input.mouseVisibility as MouseVisibility;
  },

  set visibility(value: MouseVisibility) {
    Input.mouseVisibility = value;
  },

  /** Cursor position in the game view's pixels, the space `CameraComponent.screenPixelToRay` takes. */
  get position(): Vector2 {
    const p = Input.mousePosition;
    const scale = Mouse.pixelScale;
    return scale === 1 ? p : new Vector2(p.x * scale, p.y * scale);
  },

  /**
   * Cursor movement this frame, in pixels, whoever has the mouse (engine `Mouse.Delta`, `InputRouter.MouseCursorDelta`);
   * `Input.mouseDelta` has it only while the mouse is the game's.
   */
  get delta(): Vector2 {
    return Input.cursorDelta;
  },

  /** Whether the cursor is shown: not pointer-locked and not hidden on request. */
  get visible(): boolean {
    return Mouse.visibility !== MouseVisibility.Hidden && !Input.isPointerLocked;
  },
};
