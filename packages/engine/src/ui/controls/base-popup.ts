import { Panel } from "../panel.ts";
import { UISystem } from "../ui-system.ts";

/** Every open popup, oldest first. */
const allPopups: BasePopup[] = [];

/**
 * Base of floating popups (engine `BasePopup`): context menus, item popups. Popups register themselves so
 * {@link BasePopup.closeAll} can dismiss every one except the chain the user is interacting with.
 */
export abstract class BasePopup extends Panel {
  /** Survive {@link BasePopup.closeAll} while still attached (engine `StayOpen`). */
  stayOpen = false;

  /** The popup that opened this one, for nested menus (engine `ParentPopup`). */
  protected get parentPopup(): BasePopup | null {
    return null;
  }

  /** A popup, registered as open. */
  constructor() {
    super();
    allPopups.push(this);
  }

  /** Close every popup except the one containing `exceptThisOne` and the popups it was opened from. */
  static closeAll(exceptThisOne: Panel | null = null): void {
    if (allPopups.length === 0)
      return;

    for (let i = allPopups.length - 1; i >= 0; i--)
      if (!allPopups[i].isValid) allPopups.splice(i, 1);

    const floater = exceptThisOne?.ancestorOfType(BasePopup) ?? null;
    for (const popup of [...allPopups]) {
      if (popup === floater)
        continue;
      if (popup.stayOpen && popup.parent)
        continue;
      if (floater && floater.isInChainOf(popup))
        continue;

      const index = allPopups.indexOf(popup);
      if (index >= 0)
        allPopups.splice(index, 1);

      popup.delete();
    }
  }

  /** Whether `ancestor` opened this popup, directly or through other popups. */
  private isInChainOf(ancestor: BasePopup): boolean {
    for (let popup = this.parentPopup; popup; popup = popup.parentPopup)
      if (popup === ancestor)
        return true;

    return false;
  }

  /** Unregister. */
  override onDeleted(): void {
    super.onDeleted();
    const index = allPopups.indexOf(this);
    if (index >= 0)
      allPopups.splice(index, 1);
  }
}

// A press anywhere on the UI closes the popups outside the clicked one, as the engine's PanelInput does.
UISystem.closePopups = (clickedOn) => BasePopup.closeAll(clickedOn);
