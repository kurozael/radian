import { Panel, PanelLibrary } from "../panel.ts";
import { PanelEvent, type ButtonEvent, type MousePanelEvent } from "../events.ts";
import { UISystem } from "../ui-system.ts";
import { Label } from "./label.ts";

/**
 * A text field (engine `TextEntry`, `<TextEntry>` in markup). Editing uses a native `<input>` (a `<textarea>` when
 * {@link multiline}) styled as the engine `.content-label`, so caret, selection, IME and clipboard are the browser's.
 * Fires `onchange` and {@link onTextEdited} as the text changes, `onsubmit` (with the text) on Enter, `oncancel` on
 * Escape; the panel gets `:focus` while editing.
 */
export class TextEntry extends Panel {
  /** Element name for text entries created in code. */
  static readonly elementTag: string = "textentry";

  /** Called with the new text whenever it changes (engine `OnTextEdited`). */
  onTextEdited: ((text: string) => void) | null = null;

  /** Only numbers may be typed (engine `Numeric`). */
  numeric = false;

  /** Format for numeric values, like `0.00`; null keeps them as typed. */
  numberFormat: string | null = null;

  /** Smallest numeric value. */
  minValue: number | null = null;

  /** Largest numeric value. */
  maxValue: number | null = null;

  /** Characters typed must match this regular expression (engine `CharacterRegex`). */
  characterRegex: string | null = null;

  /** Placeholder shown while empty (engine `Placeholder`). */
  private placeholderText: string | null = null;

  /** Maximum number of characters (engine `MaxLength`). */
  private maxLengthValue: number | null = null;

  /** The native field. */
  private input: HTMLInputElement | HTMLTextAreaElement;

  /** The placeholder label, once there is a placeholder. */
  private placeholderLabel: Label | null = null;

  /** Whether the field is multi-line. */
  private multilineValue = false;

  /** Whether editing is off. */
  private disabledValue = false;

  /** Whether the text is read-only. */
  private readOnlyValue = false;

  /** A text entry. */
  constructor() {
    super();
    this.acceptsFocus = true;
    this.addClass("textentry");
    this.input = this.createInput(false);
    this.element.appendChild(this.input);
    this.updateEmpty();
  }

  /** Build the native field and wire it to the panel. */
  private createInput(multiline: boolean): HTMLInputElement | HTMLTextAreaElement {
    const input = document.createElement(multiline ? "textarea" : "input");
    input.className = "content-label";
    input.spellcheck = false;
    input.autocomplete = "off";
    if (input instanceof HTMLInputElement)
      input.type = "text";

    input.addEventListener("input", () => this.onInput());
    input.addEventListener("keydown", (e) => this.onKeyDown(e as KeyboardEvent));
    input.addEventListener("focus", () => {
      if (!this.hasFocus)
        this.focus();
    });
    input.addEventListener("blur", () => {
      if (this.hasFocus)
        this.blur();
    });
    return input;
  }

  /** The raw text (engine `Text`). */
  get text(): string {
    return this.input.value;
  }

  set text(value: string | number | null | undefined) {
    const text = value == null ? "" : String(value);
    if (this.input.value === text)
      return;

    this.input.value = text;
    this.updateEmpty();
  }

  /** The value: like {@link text}, but ignored while the user is editing (engine `Value`). */
  get value(): string {
    return this.input.value;
  }

  set value(value: string | number | null | undefined) {
    if (this.hasFocus)
      return;

    this.text = this.numeric ? this.fixNumeric(value == null ? "" : String(value)) : value;
  }

  /** Placeholder shown while empty. */
  get placeholder(): string | null {
    return this.placeholderText;
  }

  set placeholder(value: string | null | undefined) {
    this.placeholderText = value ?? null;
    if (value) {
      this.placeholderLabel ??= new Label(null, "placeholder");
      if (this.placeholderLabel.parent !== this)
        this.placeholderLabel.parent = this;
      this.placeholderLabel.text = value;
    } else if (this.placeholderLabel) {
      this.placeholderLabel.text = "";
    }

    this.updateEmpty();
  }

  /** Maximum characters. */
  get maxLength(): number | null {
    return this.maxLengthValue;
  }

  set maxLength(value: number | null | undefined) {
    this.maxLengthValue = value ?? null;
    if (value != null && value > 0)
      this.input.maxLength = value;
    else
      this.input.removeAttribute("maxlength");
  }

  /** Multi-line editing (a textarea; Enter adds a line instead of submitting). */
  get multiline(): boolean {
    return this.multilineValue;
  }

  set multiline(value: boolean) {
    if (value === this.multilineValue)
      return;

    this.multilineValue = value;
    this.setClass("is-multiline", value);
    const old = this.input;
    this.input = this.createInput(value);
    this.input.value = old.value;
    this.input.disabled = old.disabled;
    this.input.readOnly = old.readOnly;
    if (this.maxLengthValue)
      this.input.maxLength = this.maxLengthValue;
    old.replaceWith(this.input);
  }

  /** Disabled: no focus, `disabled` class. */
  get disabled(): boolean {
    return this.disabledValue;
  }

  set disabled(value: boolean) {
    this.disabledValue = value;
    this.acceptsFocus = !value;
    this.input.disabled = value;
    this.setClass("disabled", value);
  }

  /** Read-only: selectable but not editable, `readonly` class. */
  get readOnly(): boolean {
    return this.readOnlyValue;
  }

  set readOnly(value: boolean) {
    this.readOnlyValue = value;
    this.input.readOnly = value;
    this.setClass("readonly", value);
  }

  /** Number of characters. */
  get textLength(): number {
    return this.input.value.length;
  }

  /** Caret position. */
  get caretPosition(): number {
    return this.input.selectionStart ?? this.input.value.length;
  }

  set caretPosition(value: number) {
    this.input.setSelectionRange(value, value);
  }

  /** Markup attributes (`placeholder`, `maxlength`, `numeric`, `multiline`, `value`, `text`). */
  override setProperty(name: string, value: unknown): void {
    switch (name.toLowerCase()) {
      case "placeholder": this.placeholder = value == null ? null : String(value); return;
      case "maxlength": this.maxLength = value == null ? null : Number(value); return;
      case "numeric": this.numeric = value === true || value === "true"; return;
      case "multiline": this.multiline = value === true || value === "true"; return;
      case "disabled": this.disabled = value === true || value === "true"; return;
      case "readonly": this.readOnly = value === true || value === "true"; return;
      case "value": this.value = value as string; return;
      case "text": this.text = value as string; return;
    }

    super.setProperty(name, value);
  }

  /** Mirror UI focus onto the native field. */
  protected override onFocusChanged(focused: boolean): void {
    if (focused) {
      if (document.activeElement !== this.input)
        this.input.focus({ preventScroll: true });
    } else {
      if (document.activeElement === this.input)
        this.input.blur();
      if (this.numeric)
        this.text = this.fixNumeric(this.input.value);
    }

    this.updateEmpty();
  }

  /** Text typed: filter, then report the change. */
  private onInput(): void {
    const filtered = this.filter(this.input.value);
    if (filtered !== this.input.value)
      this.input.value = filtered;

    this.updateEmpty();
    this.onValueChanged();
  }

  /** Called when the text changes (engine `OnValueChanged`): `onchange`, `value` and {@link onTextEdited}. */
  onValueChanged(): void {
    const text = this.numeric ? this.fixNumeric(this.input.value, true) : this.input.value;
    this.createEvent("onchange");
    const change = new PanelEvent("value", this);
    change.value = text;
    this.createEvent(change);
    this.onTextEdited?.(text);
    this.stateHasChanged();
  }

  /** Enter submits (single line), Escape cancels. */
  private onKeyDown(e: KeyboardEvent): void {
    if (e.key === "Enter" && !this.multilineValue) {
      e.preventDefault();
      const text = this.input.value;
      this.blur();
      this.createEvent("onsubmit", text);
      return;
    }

    if (e.key === "Escape") {
      e.preventDefault();
      this.blur();
      this.createEvent("oncancel");
    }
  }

  /**
   * A left press is the entry's own, for placing the caret and selecting (engine `TextEntry.OnMouseDown`): it stops
   * here, so ancestors never see it (a HUD that drops focus on any press, a window that drags from its body).
   */
  protected override onMouseDown(event: MousePanelEvent): void {
    if (event.button !== "mouseleft")
      return;

    event.stopPropagation();
  }

  /** The release of the entry's own press stops here too (engine `TextEntry.OnMouseUp`). */
  protected override onMouseUp(event: MousePanelEvent): void {
    if (event.button !== "mouseleft")
      return;

    event.stopPropagation();
  }

  /** Moves over the entry are its own (engine `TextEntry.OnMouseMove`). */
  protected override onMouseMove(event: MousePanelEvent): void {
    super.onMouseMove(event);
    event.stopPropagation();
  }

  /** Typing is the native field's; keys do not bubble to parents while editing. */
  override onButtonTyped(event: ButtonEvent): void {
    event.stopPropagation = true;
  }

  /** Drop characters the entry does not allow. */
  private filter(text: string): string {
    let out = text;
    if (this.numeric)
      out = out.replace(/[^0-9.,-]/g, "");

    if (this.characterRegex) {
      try {
        const pattern = new RegExp(this.characterRegex);
        out = [...out].filter((c) => pattern.test(c)).join("");
      } catch {
        // An invalid pattern filters nothing.
      }
    }

    return out;
  }

  /** Clamp and format a numeric value (engine `FixNumeric`); `lenient` keeps partial input like "-". */
  private fixNumeric(text: string, lenient = false): string {
    const parsed = Number.parseFloat(text.replace(",", "."));
    if (Number.isNaN(parsed))
      return lenient ? text : "0";

    let value = parsed;
    if (this.minValue !== null)
      value = Math.max(this.minValue, value);
    if (this.maxValue !== null)
      value = Math.min(this.maxValue, value);

    if (this.numberFormat) {
      const decimals = /\.(0+)/.exec(this.numberFormat)?.[1].length ?? 0;
      return value.toFixed(decimals);
    }

    return lenient && value === parsed ? text : String(value);
  }

  /** Show the placeholder only while empty. */
  private updateEmpty(): void {
    const empty = this.input.value.length === 0;
    this.setClass("is-empty", empty);
    if (this.placeholderLabel) {
      const display = empty && this.placeholderText ? "" : "none";
      if (this.placeholderLabel.element.style.display !== display) {
        this.placeholderLabel.element.style.display = display;
        this.placeholderLabel._invalidateStyleCache("display");
        UISystem.markMouseInputDirty();
      }
    }
  }
}

PanelLibrary.register(TextEntry, "textentry");
