import type { Panel } from "./panel.ts";
import { UISystem } from "./ui-system.ts";

/**
 * Input focus in the game's UI (engine `Sandbox.UI.InputFocus`, ported from upstream engine
 * `engine/Sandbox.Engine/Systems/UI/Input/InputFocus.cs`, MIT): the panel keys go to. Focus here changes at once,
 * where engine applies a change on the next frame, so {@link next} is always {@link current}.
 */
export class InputFocus {
  /** The panel that has input focus, or null. */
  static get current(): Panel | null {
    return UISystem.focused;
  }

  /** The panel that will have focus next; the same as {@link current} because changes apply immediately. */
  static get next(): Panel | null {
    return UISystem.focused;
  }

  /** Focus `panel`, or its nearest ancestor that accepts focus; false when none does. */
  static set(panel: Panel | null): boolean {
    return UISystem.setFocusOrAncestor(panel);
  }

  /**
   * Clear keyboard focus. With a panel, focus moves to that panel's parent when it (or an ancestor) accepts focus,
   * as the engine's `Clear( panel )` does. Without one, false when nothing had focus.
   */
  static clear(panel?: Panel | null): boolean {
    if (panel === undefined) {
      if (UISystem.focused === null)
        return false;

      UISystem.setFocus(null);
      return true;
    }

    UISystem.setFocus(null);
    UISystem.setFocusOrAncestor(panel?.parent ?? null);
    return true;
  }
}
