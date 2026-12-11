import { Language } from "../../core/language.ts";
import { Panel, PanelLibrary } from "../panel.ts";
import type { MousePanelEvent } from "../events.ts";
import { UISystem } from "../ui-system.ts";
import { sanitizeRichText } from "./rich-text.ts";

/**
 * A text label (engine `Label`, `<label>` and `<text>` in markup). Text starting with `#` is a localization token,
 * resolved through `Language` and re-resolved when the language changes, unless {@link tokenize} is off. Text
 * between a label's tags in markup becomes its text.
 */
export class Label extends Panel {
  /** Element name for labels created in code. */
  static readonly elementTag: string = "label";

  /** Resolve `#token` text through the phrase tables. */
  tokenize = true;

  /** Whether the text can be selected with the mouse (engine allows it by default). */
  selectable = true;

  /** The shown text. */
  private textValue = "";

  /** The `#token` the text came from, if any. */
  private textToken: string | null = null;

  /** Whether the text is markup (engine `IsRich`). */
  private rich = false;

  /** Called with the clicked element of rich text (engine `OnNodeClicked`); by default links open in a new tab. */
  onNodeClicked: ((node: Element) => void) | null = null;

  /** A label showing `text`, with `classes`. */
  constructor(text?: string | null, classes?: string | null) {
    super();
    this.addClass("label");
    if (text)
      this.text = text;
    if (classes)
      this.addClass(classes);
  }

  /** Labels take markup text content directly. */
  get _takesTextContent(): boolean {
    return true;
  }

  /** The text (engine `Text`). Setting `#token` shows the phrase. */
  get text(): string {
    return this.textValue;
  }

  set text(value: string | number | null | undefined) {
    let text = value == null ? "" : String(value);
    if (this.tokenize && text.length > 1 && text[0] === "#") {
      this.textToken = text;
      text = Language.getPhrase(text.slice(1));
    } else {
      this.textToken = null;
    }

    if (text === this.textValue)
      return;

    this.textValue = text;
    this.writeText(text);
  }

  /**
   * Treat the text as markup (engine `IsRich`): inline elements such as `<b>`, `<i>`, `<span class>` and
   * `<a href>` render inline and take their look from the stylesheets (engine gives them no default styles).
   */
  get isRich(): boolean {
    return this.rich;
  }

  set isRich(value: boolean) {
    if (value === this.rich)
      return;

    this.rich = value;
    this.element.classList.toggle("sb-rich", value);
    if (value)
      this.watchRichHover();
    this.writeText(this.textValue);
  }

  /**
   * The element holding the text, created on the first write: an `<sb-text>` run one pixel wider than the label
   * (base.css), because engine lays label text out at the box width plus one (`TextBlock.Measure` sets
   * `MaxWidth = width + 1`), so a line up to a pixel longer than its box overflows rather than wrapping. A custom
   * tag, so game stylesheets' type selectors (`span`) never reach it.
   */
  private textElement: HTMLElement | null = null;

  /**
   * The plain text's node while it is {@link textElement}'s only child. A new text edits it in place: replacing the
   * node (`textContent`) made the browser recalculate the run's style and rebuild its layout objects on every change,
   * which labels updated every frame (distances, timers, counters) paid for in each frame's style recalculation.
   */
  private textNode: Text | null = null;

  /** Put the text into the element. */
  protected writeText(text: string): void {
    if (!this.textElement) {
      this.textElement = document.createElement("sb-text");
      this.element.append(this.textElement);
    }

    if (this.rich) {
      this.textNode = null;
      this.textElement.replaceChildren(sanitizeRichText(text));
      return;
    }

    const node = this.textNode;
    if (text !== "" && node !== null && this.textElement.firstChild === node && node.nextSibling === null) {
      node.data = text;
      return;
    }

    this.textElement.textContent = text;
    this.textNode = text === "" ? null : (this.textElement.firstChild as Text | null);
  }

  /** Give rich text elements `:hover` (the runtime's class) as the cursor crosses them. */
  private watchRichHover(): void {
    const element = this.element;
    if (element.dataset.richHover)
      return;

    element.dataset.richHover = "1";
    element.addEventListener("pointerover", (e) => {
      const target = e.target as Element;
      if (target !== element && target !== this.textElement && element.contains(target))
        target.classList.add("sb-hover");
    });
    element.addEventListener("pointerout", (e) => {
      const target = e.target as Element;
      if (target !== element && target !== this.textElement)
        target.classList.remove("sb-hover");
    });
    element.addEventListener("click", (e) => {
      const anchor = (e.target as Element | null)?.closest("a");
      if (!anchor || !element.contains(anchor))
        return;
      const href = anchor.getAttribute("href")?.trim() ?? "";
      // Custom link handlers and non-http(s) links must never trigger browser navigation;
      // plain http(s) links carry target="_blank" rel="noopener noreferrer" from sanitizeRichText.
      if (this.onNodeClicked || !/^https?:\/\//i.test(href))
        e.preventDefault();
    });
  }

  /** A click on a rich text link calls {@link onNodeClicked}; plain http(s) links open natively in a new tab. */
  protected override onClick(event: MousePanelEvent): void {
    super.onClick(event);
    if (!this.rich || !this.onNodeClicked)
      return;

    const pressed = UISystem.pointerElement;
    const node = pressed && this.element.contains(pressed) && pressed !== this.element && pressed !== this.textElement ? pressed : null;
    if (!node)
      return;

    this.onNodeClicked(node);
  }

  /** Markup content becomes the text (engine `SetContent`). */
  override setContent(value: string): void {
    this.text = value;
  }

  /** `text` and `selectable` attributes. */
  override setProperty(name: string, value: unknown): void {
    if (name === "text") {
      this.text = value as string;
      return;
    }

    if (name === "selectable")
      return;

    if (name === "isrich" || name === "rich") {
      this.isRich = value === true || value === "true" || value === "";
      return;
    }

    super.setProperty(name, value);
  }

  /** Re-resolve a token after a language change. */
  override languageChanged(): void {
    if (this.textToken) {
      const token = this.textToken;
      this.textToken = null;
      this.textValue = "";
      this.text = token;
    }

    super.languageChanged();
  }

  /** Number of characters. */
  get textLength(): number {
    return this.textValue.length;
  }
}

PanelLibrary.register(Label, "label", "text");
