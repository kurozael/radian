import { PanelLibrary } from "../panel.ts";
import { Label } from "./label.ts";

/**
 * A Material Icons glyph (engine `IconPanel`, `<i>` / `<icon>` in markup): the text is the icon's ligature name
 * (`close`, `paid`). A text starting with `https://` shows that image instead.
 */
export class IconPanel extends Label {
  /** Element name for icons created in code. */
  static override readonly elementTag: string = "iconpanel";

  /** An icon showing `icon`, with `classes`. */
  constructor(icon?: string | null, classes?: string | null) {
    super();
    this.tokenize = false;
    this.addClass("iconpanel");
    if (icon)
      this.text = icon;
    if (classes)
      this.addClass(classes);
  }

  /** The icon name; a URL shows as the background image instead. */
  override get text(): string {
    return super.text;
  }

  override set text(value: string | number | null | undefined) {
    const text = value == null ? "" : String(value);
    if (text.startsWith("https://")) {
      this.style.backgroundImage = text;
      super.text = "";
      return;
    }

    if (this.style.backgroundImage)
      this.style.backgroundImage = null;

    super.text = text;
  }
}

PanelLibrary.register(IconPanel, "iconpanel", "icon", "i");
