import { Component } from "../core/component.ts";
import { ElementSize } from "../render/element-size.ts";
import { Fullscreen } from "../render/fullscreen.ts";
import { property, register } from "../core/type-library.ts";
import { RootPanel } from "./root-panel.ts";
import type { Panel } from "./panel.ts";
import type { RootPanelComponent } from "./root-component.ts";
import { ensureParentPanels } from "./panel-component.ts";
import { Screen, UISystem } from "./ui-system.ts";

/** How a ScreenPanel scales its UI (engine `ScreenPanel.AutoScale`). */
export enum ScaleStrategy {
  /** Scale so the UI is always laid out for a 1080 pixel tall screen. */
  ConsistentHeight,
  /** Use the desktop's scaling (devicePixelRatio), shrinking below 1080 pixels tall. */
  FollowDesktopScaling,
}

/** Design height the engine UI is authored against (ScreenPanel `ConsistentHeight`). */
const DESIGN_HEIGHT = 1080;

/**
 * Compute responsive UI scale for compact/mobile viewports without altering standard desktop scaling.
 * Desktop (>= 1024px wide and >= 640px tall) stays at exact `height / 1080`.
 * Compact landscape phones keep legible, thumb-tappable elements instead of shrinking to ~0.35x.
 * Portrait phones fit cleanly into a ~540px logical width so menus and HUDs never clip horizontally.
 */
export function computeResponsiveScale(width: number, height: number): number {
  const base = height / DESIGN_HEIGHT;
  const minDim = Math.min(width, height);
  if (width >= 1024 && height >= 640)
    return base;

  if (height > width) {
    // Portrait phone/tablet: keep logical width around 540-768px so stacked cards & sheets stay readable without zooming past 1x.
    return Math.max(Math.min(width / 540, height / 880, 1), 0.45);
  }

  if (minDim < 620) {
    // Landscape phone: raise floor so text & touch targets stay crisp while leaving open space in the center.
    return Math.max(base, Math.min(width / 1180, height / 620));
  }

  return base;
}

/** Whether a native text input currently holds DOM focus (used to guard orientation/scale while a soft keyboard is up). */
function isTextElementFocused(): boolean {
  if (typeof document === "undefined")
    return false;
  const active = document.activeElement;
  return active instanceof HTMLElement && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable);
}

/**
 * The root panel of a ScreenPanel (engine `GameRootPanel`): fills its host, scaled so 1px in the stylesheets is 1px
 * at 1080p, with `--sb-vh` and friends giving viewport units their engine meaning.
 */
export class GameRootPanel extends RootPanel {
  /** Scale automatically from the host size. */
  autoScale = true;

  /** Extra multiplier on the automatic scale, or the whole scale when not automatic. */
  manualScale = 1;

  /** The automatic scaling rule. */
  scaleStrategy = ScaleStrategy.ConsistentHeight;

  /** Host size, scale, responsive flags, keyboard inset and fullscreen generation written last, so unchanged frames touch nothing. */
  private written = { width: -1, height: -1, scale: -1, flags: -1, fs: -1, kb: -1 };

  /** Last non-keyboard viewport metrics, used to prevent Android soft-keyboard shrinks from flipping portrait into landscape. */
  private stableViewport = { width: 0, height: 0 };

  /** The UI scale in physical pixels: engine scales and rounds against the window's pixels, not CSS pixels. */
  override get screenPixelScale(): number {
    return this.scale * (typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);
  }

  /**
   * The host's client size. Reading it forces the browser to recalculate style and layout, which at the start of every
   * UI frame made each frame pay for an extra style pass (CSS animations dirty style every frame), so it is read again
   * only after a resize (see {@link ElementSize}).
   */
  private readonly hostSize = new ElementSize();

  /** Stop watching the host, then delete. */
  override delete(immediate = true): void {
    this.hostSize.dispose();
    super.delete(immediate);
  }

  /** Fit the host, update responsive viewport classes, and recompute the scale. */
  protected override updateScale(): void {
    const host = this.element.parentElement;
    const size = host ? this.hostSize.read(host) : null;
    const width = size ? size.width : window.innerWidth;
    const height = size ? size.height : window.innerHeight;

    const isTouch = Screen.isTouch;
    const textFocused = isTouch && isTextElementFocused();
    // On Android Chrome, opening the virtual keyboard shrinks `window.innerHeight` while `width` stays unchanged.
    // Preserve the pre-keyboard height for orientation/scale classification so portrait chat never morphs into landscape.
    const sameWidth = this.stableViewport.width > 0 && Math.abs(width - this.stableViewport.width) <= 4;
    const androidKeyboardShrink = textFocused && sameWidth && this.stableViewport.height - height > 120;
    if (!androidKeyboardShrink) {
      this.stableViewport.width = width;
      this.stableViewport.height = height;
    }

    const layoutHeight = androidKeyboardShrink ? this.stableViewport.height : height;
    const keyboardInset = Math.max(UISystem.keyboardInset, androidKeyboardShrink ? this.stableViewport.height - height : 0);
    const isKeyboardOpen = textFocused && keyboardInset > 60;

    const isPortrait = layoutHeight > width;
    const isMobile = Math.min(width, layoutHeight) < 620 || width < 780;
    const isLandscapeCompact = !isPortrait && layoutHeight < 560;
    const flags = (isTouch ? 1 : 0) | (isMobile ? 2 : 0) | (isPortrait ? 4 : 0) | (isLandscapeCompact ? 8 : 0) | (isKeyboardOpen ? 16 : 0);

    let scale = this.manualScale;
    if (this.autoScale) {
      if (this.scaleStrategy === ScaleStrategy.ConsistentHeight) {
        scale = computeResponsiveScale(width, layoutHeight) * this.manualScale;
      } else {
        const desktop = window.devicePixelRatio || 1;
        const minimum = DESIGN_HEIGHT * desktop;
        scale = (layoutHeight < minimum ? desktop * (layoutHeight / minimum) : desktop) * this.manualScale;
      }
    }

    scale = Math.max(scale, 0.001);
    this.scale = scale;

    const written = this.written;
    const fs = Fullscreen.changeCount;
    if (written.width === width && written.height === height && written.scale === scale && written.flags === flags && written.fs === fs && written.kb === keyboardInset)
      return;

    const flagsChanged = written.flags !== flags;
    written.width = width;
    written.height = height;
    written.scale = scale;
    written.flags = flags;
    written.fs = fs;
    written.kb = keyboardInset;

    this.element.classList.toggle("sb-touch", isTouch);
    this.element.classList.toggle("sb-mobile", isMobile);
    this.element.classList.toggle("sb-portrait", isPortrait);
    this.element.classList.toggle("sb-landscape-compact", isLandscapeCompact);
    this.element.classList.toggle("sb-keyboard-open", isKeyboardOpen);
    if (typeof document !== "undefined") {
      const docEl = document.documentElement;
      docEl.classList.toggle("sb-touch", isTouch);
      docEl.classList.toggle("sb-mobile", isMobile);
      docEl.classList.toggle("sb-portrait", isPortrait);
      docEl.classList.toggle("sb-landscape-compact", isLandscapeCompact);
      docEl.classList.toggle("sb-keyboard-open", isKeyboardOpen);
      docEl.style.setProperty("--sb-keyboard-inset-px", `${keyboardInset}px`);
    }
    if (flagsChanged)
      UISystem.markMouseInputDirty();

    const style = this.element.style;
    const w = width / scale;
    const h = height / scale;
    style.transform = `scale(${scale})`;
    style.width = `${w}px`;
    style.height = `${h}px`;
    style.setProperty("--sb-scale", String(scale));
    style.setProperty("--sb-keyboard-inset-px", `${keyboardInset}px`);
    style.setProperty("--sb-vw", `${w / 100}px`);
    style.setProperty("--sb-vh", `${h / 100}px`);
    style.setProperty("--sb-vmin", `${Math.min(w, h) / 100}px`);
    style.setProperty("--sb-vmax", `${Math.max(w, h) / 100}px`);
  }
}

/**
 * A screen-space UI layer (engine `ScreenPanel`). Owns a {@link GameRootPanel} drawn over the game canvas; every
 * {@link import("./panel-component.ts").PanelComponent} on this GameObject or below it becomes a child of that root.
 */
@register("Sandbox.ScreenPanel", { title: "Screen Panel", icon: "desktop_windows", category: "UI", aliases: ["PanelRoot"] })
export class ScreenPanel extends Component implements RootPanelComponent {
  /** Opacity of the whole UI. */
  @property({ range: { min: 0, max: 1 } }) opacity = 1;

  /** Scale multiplier (or the whole scale with auto scale off). */
  @property({ range: { min: 0, max: 5 } }) scale = 1;

  /** Scale with the screen size. */
  @property autoScreenScale = true;

  /** How the automatic scale is chosen. */
  @property({ enum: ScaleStrategy }) scaleStrategy: ScaleStrategy = ScaleStrategy.ConsistentHeight;

  /** Stacking order against other screen panels. */
  @property("int") zIndex = 100;

  /** Marks this as a root panel component. */
  readonly _isRootPanelComponent = true as const;

  /** The root panel, created on first use. */
  private root: GameRootPanel | null = null;

  /**
   * Where screen panels are drawn: the client's `#ui` overlay by default. Apps that draw the game into part of the
   * page (the editor's viewport) set this to an element covering their canvas.
   */
  static hostElement: HTMLElement | null = null;

  /** The element screen panels mount into. */
  static host(): HTMLElement {
    return ScreenPanel.hostElement ?? document.getElementById("ui") ?? document.body;
  }

  /** The root panel PanelComponents attach to. */
  getPanel(): Panel | null {
    return this.ensureRoot();
  }

  /** The root panel, created on demand (client only). */
  private ensureRoot(): GameRootPanel | null {
    if (typeof document === "undefined")
      return null;

    if (!this.root || !this.root.isValid) {
      this.root = new GameRootPanel();
      this.root.gameObject = this.gameObject;
      this.root.element.dataset.screenPanel = this.gameObject.name;
      this.root.element.style.display = "none";
      this.apply();
    }

    return this.root;
  }

  /** Create the root (hidden until enabled). */
  protected override onAwake(): void {
    this.ensureRoot();
  }

  /** Show the root over the game. */
  protected override onEnabled(): void {
    const root = this.ensureRoot();
    if (!root)
      return;

    root.mount(ScreenPanel.host());
    root.element.style.removeProperty("display");
    root._invalidateStyleCache("display");
    UISystem.markMouseInputDirty();
    this.apply();
    ensureParentPanels(this.gameObject);
  }

  /** Hide the root. */
  protected override onDisabled(): void {
    if (!this.root)
      return;
    this.root.element.style.setProperty("display", "none");
    this.root._invalidateStyleCache("display");
    UISystem.markMouseInputDirty();
  }

  /** Delete the root and everything in it. */
  protected override onDestroy(): void {
    this.root?.delete(true);
    this.root = null;
  }

  /** Apply opacity, stacking and scale settings. */
  protected override onUpdate(): void {
    this.apply();
  }

  /** Push the component's settings onto the root. */
  private apply(): void {
    const root = this.root;
    if (!root)
      return;

    root.autoScale = this.autoScreenScale;
    root.manualScale = this.scale;
    root.scaleStrategy = this.scaleStrategy;

    const style = root.element.style;
    const opacity = String(this.opacity);
    if (style.opacity !== opacity)
      style.opacity = opacity;

    const z = String(this.zIndex);
    if (style.zIndex !== z)
      style.zIndex = z;
  }
}
