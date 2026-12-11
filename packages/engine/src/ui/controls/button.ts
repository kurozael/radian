import { Panel, PanelLibrary } from "../panel.ts";
import type { ButtonEvent } from "../events.ts";
import { MousePanelEvent } from "../events.ts";
import { Label } from "./label.ts";
import { IconPanel } from "./icon-panel.ts";

/**
 * A button (engine `Button`, `<button>` in markup). Takes focus but not on click, like the engine. Its icon, text and
 * help parts are built hidden up front, as the engine does, so markup children take their places among them the way
 * the engine's render tree places them: elements by markup index, text in a generated label after them.
 */
export class Button extends Panel {
  /** Element name for buttons created in code. */
  static readonly elementTag: string = "button";

  /** The icon part, hidden until an icon is set. */
  protected iconPanel: IconPanel;

  /** The column holding text and help, hidden until either is set. */
  protected rightColumn: Panel;

  /** The text part, hidden until text is set. */
  protected textLabel: Label;

  /** The help part, hidden until help is set. */
  protected helpLabel: Label;

  /** Storage for {@link value}. */
  private valueStored: unknown = null;

  /** Whether the button shows as selected (engine `Active`): sets the `active` class. */
  private activeValue = false;

  /** A button with optional text, icon and click action. */
  constructor(text?: string | null, icon?: string | null, onClick?: (() => void) | null) {
    super();
    this.addClass("button");
    this.acceptsFocus = true;
    this.focusOnClick = false;
    this.iconPanel = new IconPanel(null, "icon");
    this.iconPanel.parent = this;
    this.iconPanel.style.set("display", "none");
    this.rightColumn = new Panel(this, "button-right-column");
    this.rightColumn.style.set("display", "none");
    this.textLabel = new Label(null, "button-label button-text");
    this.textLabel.parent = this.rightColumn;
    this.textLabel.style.set("display", "none");
    this.helpLabel = new Label(null, "button-help");
    this.helpLabel.parent = this.rightColumn;
    this.helpLabel.style.set("display", "none");
    if (icon)
      this.icon = icon;
    if (text)
      this.text = text;
    if (onClick)
      this.addEventListener("onclick", onClick);
  }

  /** Button text (engine `Text`). */
  get text(): string {
    return this.textLabel.text;
  }

  set text(value: string | null | undefined) {
    if (!value) {
      this.textLabel.style.set("display", "none");
      this.textLabel.text = "";
      return;
    }

    this.textLabel.style.set("display", "flex");
    this.rightColumn.style.set("display", "flex");
    this.textLabel.text = value;
  }

  /** Smaller help text under the main text (engine `Help`). */
  get help(): string {
    return this.helpLabel.text;
  }

  set help(value: string | null | undefined) {
    if (!value) {
      this.helpLabel.style.set("display", "none");
      this.helpLabel.text = "";
      return;
    }

    this.helpLabel.style.set("display", "flex");
    this.rightColumn.style.set("display", "flex");
    this.helpLabel.text = value;
  }

  /** Material icon name shown before the text (engine `Icon`). */
  get icon(): string {
    return this.iconPanel.text;
  }

  set icon(value: string | null | undefined) {
    this.iconPanel.text = value ?? "";
    this.iconPanel.style.set("display", value ? "flex" : "none");
  }

  /** Value carried by the button (engine `Value`), for groups and menus. */
  get value(): unknown {
    return this.valueStored;
  }

  set value(value: unknown) {
    this.valueStored = value;
  }

  /** Disabled buttons get the `disabled` class (engine `Disabled`). */
  get disabled(): boolean {
    return this.hasClass("disabled");
  }

  set disabled(value: boolean) {
    this.setClass("disabled", value);
  }

  /** Selected state: the `active` class (engine `Active`). */
  get active(): boolean {
    return this.activeValue;
  }

  set active(value: boolean) {
    this.activeValue = value;
    this.setClass("active", value);
  }

  /** `text`, `icon`, `help`, `active`, `disabled` attributes. */
  override setProperty(name: string, value: unknown): void {
    switch (name) {
      case "text": this.text = value == null ? null : String(value); return;
      case "icon": this.icon = value == null ? null : String(value); return;
      case "help": this.help = value == null ? null : String(value); return;
      case "active": this.active = value === true || value === "true"; return;
      case "disabled": this.disabled = value === true || value === "true"; return;
    }

    super.setProperty(name, value);
  }

  /** Enter or space clicks a focused button (engine `TryClickFromKeyboard`). */
  override onButtonTyped(event: ButtonEvent): void {
    if (!this.disabled && (event.button === "enter" || event.button === "space")) {
      this.createEvent(new MousePanelEvent("onclick", this, "mouseleft"));
      return;
    }

    super.onButtonTyped(event);
  }
}

PanelLibrary.register(Button, "button");
