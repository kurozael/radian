import { Panel, PanelLibrary } from "../panel.ts";
import { PanelEvent, type MousePanelEvent } from "../events.ts";
import { Label } from "./label.ts";
import { IconPanel } from "./icon-panel.ts";

/**
 * A check box (engine `Checkbox`, `<checkbox>` in markup): a `.checkmark` icon and an optional `.label`, toggled by
 * clicking; the panel has the `checked` class while on. Fires `onchange` with the new value and calls
 * {@link onValueChanged}.
 */
export class Checkbox extends Panel {
  /** Element name for check boxes created in code. */
  static readonly elementTag: string = "checkbox";

  /** Called with the new state when it changes. */
  onValueChanged: ((value: boolean) => void) | null = null;

  /** The tick glyph. */
  readonly checkMark: IconPanel;

  /** The caption, once there is one. */
  private labelPanel: Label | null = null;

  /** Whether it is on. */
  private checkedValue = false;

  /** A check box. */
  constructor() {
    super();
    this.addClass("checkbox");
    this.acceptsFocus = true;
    // Engine `Checkbox`: a click toggles it without taking the keyboard from the game (`FocusOnClick = false`).
    this.focusOnClick = false;
    this.checkMark = new IconPanel("check", "checkmark");
    this.checkMark.parent = this;
  }

  /** Whether it is on (engine `Checked` / `Value`). */
  get checked(): boolean {
    return this.checkedValue;
  }

  set checked(value: boolean) {
    if (value === this.checkedValue)
      return;

    this.checkedValue = value;
    this.setClass("checked", value);
  }

  /** Same as {@link checked}. */
  get value(): boolean {
    return this.checkedValue;
  }

  set value(value: boolean) {
    this.checked = value;
  }

  /** The caption text (engine `LabelText`). */
  get labelText(): string {
    return this.labelPanel?.text ?? "";
  }

  set labelText(value: string | null | undefined) {
    if (!value) {
      this.labelPanel?.delete(true);
      this.labelPanel = null;
      return;
    }

    this.labelPanel ??= new Label(null, "label");
    if (this.labelPanel.parent !== this)
      this.labelPanel.parent = this;
    this.labelPanel.text = value;
  }

  /** `checked`, `value` and `text` attributes. */
  override setProperty(name: string, value: unknown): void {
    switch (name) {
      case "checked":
      case "value":
        this.checked = value === true || value === "true";
        return;
      case "text":
        this.labelText = value == null ? null : String(value);
        return;
    }

    super.setProperty(name, value);
  }

  /** Clicking toggles. */
  protected override onClick(event: MousePanelEvent): void {
    super.onClick(event);
    this.checked = !this.checked;
    const change = new PanelEvent("onchange", this);
    change.value = this.checked;
    this.createEvent(change);
    this.onValueChanged?.(this.checked);
  }
}

PanelLibrary.register(Checkbox, "checkbox");
