import { Panel } from "./panel.ts";
import { UISystem } from "./ui-system.ts";

/**
 * The top of a panel tree (engine `RootPanel`): ticked by the {@link UISystem} every frame and drawn wherever its
 * owner puts its element (a ScreenPanel's overlay, a WorldPanel's 3D layer, or any DOM element). Carries the UI
 * scale its descendants report through `scaleToScreen`, and the base styles every engine UI starts from.
 */
export class RootPanel extends Panel {
  /** Screen pixels per design pixel. */
  scale = 1;

  /** Whether this root is drawn in the 3D world. */
  get isWorldPanel(): boolean {
    return false;
  }

  /** A root panel, ticking from now on. */
  constructor() {
    super(null, null, "rootpanel");
    this.element.classList.add("vast-ui-root");
    if (RootPanel.masksText)
      this.element.classList.add("sb-text-mask");

    UISystem.addRoot(this);
  }

  /**
   * Whether text under root panels is painted through a glyph mask (`sb-text-mask`, see base.css): Chromium on
   * Windows, whose DirectWrite rendering boosts the contrast of light text on dark backgrounds so small UI text comes
   * out about a quarter heavier than engine draws it.
   */
  static masksText = typeof navigator !== "undefined" && (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform === "Windows";

  /**
   * Screen pixels per layout pixel: the pixels engine rounds scaled lengths up to (`Length.Scale` ceils each pixel
   * length after multiplying it by the UI scale). The UI scale itself by default; a screen root also counts the device
   * pixel ratio, since the engine's screen pixels are the window's physical pixels.
   */
  get screenPixelScale(): number {
    return this.scale;
  }

  /** The `--sb-px` value written last, so unchanged frames touch nothing. */
  private writtenScreenPixel = "";

  /** @internal Called by the UI system before the tree ticks; roots update their scale and size here. */
  _beforeTick(): void {
    this.updateScale();
    this.writeScreenPixel();
  }

  /** Recompute {@link scale} and the root's size (engine `UpdateScale`). */
  protected updateScale(): void {}

  /**
   * Write `--sb-px`, one screen pixel in layout pixels, which the stylesheet dialect rounds pixel sizes, offsets,
   * margins, paddings and gaps up to (`screenPixelValue` in `css/panel-css.ts`) and labels round their text box to.
   */
  private writeScreenPixel(): void {
    const scale = this.screenPixelScale;
    const value = `${scale > 0 && Number.isFinite(scale) ? 1 / scale : 1}px`;
    if (value === this.writtenScreenPixel)
      return;

    this.writtenScreenPixel = value;
    this.element.style.setProperty("--sb-px", value);
  }

  /** Stop ticking, then delete; roots delete immediately unless told otherwise (engine `RootPanel.Delete`). */
  override delete(immediate = true): void {
    UISystem.removeRoot(this);
    super.delete(immediate);
  }

  /** @internal Mount the root's element inside `host`. */
  mount(host: HTMLElement): void {
    if (this.element.parentElement !== host)
      host.appendChild(this.element);
  }
}
