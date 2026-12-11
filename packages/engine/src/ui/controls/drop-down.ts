import { PanelLibrary } from "../panel.ts";
import { PanelEvent, type MousePanelEvent } from "../events.ts";
import { Label } from "./label.ts";
import { IconPanel } from "./icon-panel.ts";
import { Button } from "./button.ts";
import { BasePopup } from "./base-popup.ts";

/** One choice in a {@link DropDown} (engine `Option`). */
export interface Option {
  /** Shown text. */
  readonly title: string;
  /** The value selecting it sets. */
  readonly value: unknown;
  /** Optional Material icon. */
  readonly icon?: string | null;
}

/** The open list of a drop-down: a `.popup-panel` under it with one `.option` per choice. */
class DropDownPopup extends BasePopup {
  /** The list for `owner`, placed below it and as wide. */
  constructor(owner: DropDown) {
    super();
    this.addClass("popup-panel below-stretch flat-top");
    const root = owner.findPopupPanel();
    if (root)
      this.parent = root;

    const box = owner.box;
    const scale = owner.scaleFromScreen;
    this.style.left = box.left * scale;
    this.style.top = box.bottom * scale;
    this.style.width = box.rect.width * scale;
  }
}

/**
 * A drop-down choice (engine `DropDown`, `<select>` / `<dropdown>` in markup): a button showing the selected
 * option's text and icon with an `expand_more` indicator; clicking opens a popup of `.option` buttons. Selecting
 * sets {@link value}, fires `onchange` and calls {@link valueChanged}.
 */
export class DropDown extends Button {
  /** Element name for drop-downs created in code. */
  static override readonly elementTag: string = "dropdown";

  /** The choices. */
  options: Option[] = [];

  /** Builds the choices when the list opens (engine `BuildOptions`). */
  buildOptions: (() => Option[]) | null = null;

  /** Called with the new value (engine `ValueChanged`). */
  valueChanged: ((value: unknown) => void) | null = null;

  /** The selected option. */
  private selected: Option | null = null;

  /** The open list, if any. */
  private popup: DropDownPopup | null = null;

  /** A drop-down. */
  constructor() {
    super();
    this.addClass("popupbutton dropdown");
    new IconPanel("expand_more", "dropdown_indicator").parent = this;
  }

  /** The selected value. Setting it selects the matching option without firing a change. */
  override get value(): unknown {
    return this.selected?.value ?? null;
  }

  override set value(value: unknown) {
    const option = this.options?.find((o) => o.value === value || String(o.value) === String(value)) ?? null;
    this.select(option, false);
  }

  /** Open or close the list. */
  protected override onClick(event: MousePanelEvent): void {
    super.onClick(event);
    if (this.popup && this.popup.isValid) {
      this.popup.delete();
      this.popup = null;
      this.removeClass("open");
      return;
    }

    this.open();
  }

  /** Close the list on Escape. */
  protected override onEscape(event: PanelEvent): void {
    if (this.popup && this.popup.isValid) {
      this.popup.delete();
      this.popup = null;
      this.removeClass("open");
      event.stopPropagation();
      return;
    }

    super.onEscape(event);
  }

  /** Show the choices (engine `Open`). */
  open(): void {
    if (this.buildOptions)
      this.options = this.buildOptions();
    else if (this.options.length === 0)
      this.options = this.optionsFromMarkup();

    const popup = new DropDownPopup(this);
    for (const option of this.options) {
      const row = new Button(option.title, option.icon ?? null, () => this.select(option, true));
      row.addClass("option");
      if (this.selected && option.value === this.selected.value)
        row.addClass("active");
      row.parent = popup;
    }

    this.popup = popup;
    this.addClass("open");
  }

  /** Select an option; `triggerChange` fires the change events (engine `Select`). */
  protected select(option: Option | null, triggerChange: boolean): void {
    const changed = option !== this.selected;
    this.selected = option;
    this.text = option?.title ?? "";
    this.icon = option?.icon ?? null;

    if (this.popup && this.popup.isValid) {
      this.popup.delete();
      this.popup = null;
      this.removeClass("open");
    }

    if (!triggerChange || !changed)
      return;

    const change = new PanelEvent("onchange", this);
    change.value = option?.value ?? null;
    this.createEvent(change);
    this.valueChanged?.(option?.value ?? null);
  }

  /** `<option value="...">Title</option>` children from markup, as choices. */
  private optionsFromMarkup(): Option[] {
    const options: Option[] = [];
    for (const child of this.children) {
      if (child.elementName !== "option")
        continue;

      const label = child.children.find((c) => c instanceof Label) as Label | undefined;
      const title = label?.text ?? child.getAttribute("title") ?? "";
      options.push({ title, value: child.getAttribute("value") ?? title, icon: child.getAttribute("icon") });
    }

    return options;
  }
}

PanelLibrary.register(DropDown, "select", "dropdown");
