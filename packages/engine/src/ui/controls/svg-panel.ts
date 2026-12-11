import { Panel, PanelLibrary } from "../panel.ts";
import { UiAssets } from "../ui-assets.ts";

/**
 * An SVG image (engine `SvgPanel`, `<svg>` in markup). engine rasterizes the file, optionally recoloured, and draws
 * it to cover the panel; here the browser draws the file as the background (or, with {@link color}, as a mask over
 * that colour), sized by `background-size` like the engine's raster.
 */
export class SvgPanel extends Panel {
  /** Element name for SVG panels created in code. */
  static readonly elementTag: string = "svg";

  /** The SVG asset path or URL. */
  private srcValue: string | null = null;

  /** The colour the SVG is drawn in, or null for its own colours. */
  private colorValue: string | null = null;

  /** The SVG file (engine `Src`). */
  get src(): string | null {
    return this.srcValue;
  }

  set src(value: string | null | undefined) {
    if ((value ?? null) === this.srcValue)
      return;

    this.srcValue = value ?? null;
    this.apply();
  }

  /** Recolour (engine `Color`): any CSS colour. */
  get color(): string | null {
    return this.colorValue;
  }

  set color(value: string | null | undefined) {
    if ((value ?? null) === this.colorValue)
      return;

    this.colorValue = value ?? null;
    this.apply();
  }

  /** `src`, `color` and `content` (inline SVG markup) attributes. */
  override setProperty(name: string, value: unknown): void {
    switch (name) {
      case "src": this.src = value == null ? null : String(value); return;
      case "color": this.color = value == null ? null : String(value); return;
      case "content":
        this.src = value ? `data:image/svg+xml;utf8,${encodeURIComponent(String(value))}` : null;
        return;
    }

    super.setProperty(name, value);
  }

  /** Write the background or mask for the current source and colour. */
  private apply(): void {
    const style = this.element.style;
    const url = this.srcValue ? `url("${this.srcValue.startsWith("data:") ? this.srcValue : UiAssets.url(this.srcValue)}")` : "";
    if (this.colorValue && url) {
      style.backgroundImage = "";
      style.backgroundColor = this.colorValue;
      style.setProperty("mask-image", url);
      style.setProperty("mask-size", "cover");
      style.setProperty("mask-position", "center");
      style.setProperty("mask-repeat", "no-repeat");
    } else {
      style.removeProperty("mask-image");
      style.backgroundColor = "";
      style.backgroundImage = url;
    }
  }
}

PanelLibrary.register(SvgPanel, "svg");
