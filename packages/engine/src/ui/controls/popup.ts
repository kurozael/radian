import { Rect } from "../../math/rect.ts";
import { Vector2 } from "../../math/vector2.ts";
import { Panel } from "../panel.ts";
import { UISystem } from "../ui-system.ts";
import type { ButtonEvent } from "../events.ts";
import { BasePopup } from "./base-popup.ts";
import { Button } from "./button.ts";
import { IconPanel } from "./icon-panel.ts";
import { Label } from "./label.ts";

/** Where a {@link Popup} sits relative to the panel that opened it (engine `Popup.PositionMode`). */
export enum PopupPositionMode {
  /** To the left, vertically centred on the source. */
  Left,
  /** To the right, vertically centred on the source. */
  Right,
  /** To the left, bottoms aligned. */
  LeftBottom,
  /** To the right, bottoms aligned. */
  RightBottom,
  /** To the right, tops aligned (flips left when there is no room against an anchor rect). */
  RightTop,
  /** Above, left edges aligned. */
  AboveLeft,
  /** Above, right edges aligned. */
  AboveRight,
  /** Below, left edges aligned. */
  BelowLeft,
  /** Below, centred (the `.below-center` style shifts it back by half its width). */
  BelowCenter,
  /** Below, right edges aligned. */
  BelowRight,
  /** Below, as wide as the source. */
  BelowStretch,
  /** Above, centred. */
  AboveCenter,
  /** At the cursor when it opened. */
  UnderMouse,
}

/** The class each position adds (engine `SetPositioning`). */
const POSITION_CLASSES: Readonly<Partial<Record<PopupPositionMode, string>>> = {
  [PopupPositionMode.Left]: "left",
  [PopupPositionMode.Right]: "right",
  [PopupPositionMode.LeftBottom]: "left-bottom",
  [PopupPositionMode.RightBottom]: "right-bottom",
  [PopupPositionMode.RightTop]: "right-top",
  [PopupPositionMode.AboveLeft]: "above-left",
  [PopupPositionMode.AboveCenter]: "above-center",
  [PopupPositionMode.AboveRight]: "above-right",
  [PopupPositionMode.BelowLeft]: "below-left",
  [PopupPositionMode.BelowCenter]: "below-center",
  [PopupPositionMode.BelowRight]: "below-right",
  [PopupPositionMode.BelowStretch]: "below-stretch",
};

/**
 * A floating panel placed against the panel that opened it (engine `Popup`): a `.popup-panel` in the source's root,
 * positioned every tick for its {@link position} mode, or kept on screen against an {@link anchorRect}. Options added
 * with {@link addOption} close every popup when clicked.
 */
export class Popup extends BasePopup {
  /** The positioning modes (engine `Popup.PositionMode`). */
  static readonly PositionMode = PopupPositionMode;

  /** A screen rect to anchor to instead of the source panel, kept on screen by flipping above or below. */
  anchorRect: Rect | null = null;

  /** The panel that opened the popup. */
  popupSource: Panel | null = null;

  /** Where it sits relative to the source. */
  position: PopupPositionMode = PopupPositionMode.BelowLeft;

  /** Gap between the source and the popup, design pixels. */
  popupSourceOffset = 0;

  /** Close when the source goes away (engine `CloseWhenParentIsHidden`). */
  closeWhenParentIsHidden = false;

  /** The header, once a title or icon is set. */
  private header: Panel | null = null;

  /** The header's icon. */
  private headerIcon: IconPanel | null = null;

  /** The header's title. */
  private headerTitle: Label | null = null;

  /** Cursor position when an `UnderMouse` popup opened. */
  private openedAt = Vector2.zero;

  /** A popup; with a source it is placed at once (engine `Popup( source, position, offset )`). */
  constructor(sourcePanel?: Panel | null, position: PopupPositionMode = PopupPositionMode.BelowLeft, offset = 0) {
    super();
    if (sourcePanel)
      this.setPositioning(sourcePanel, position, offset);
  }

  /** Attach to `sourcePanel`'s root and position (engine `SetPositioning`). */
  setPositioning(sourcePanel: Panel, position: PopupPositionMode, offset: number): void {
    this.popupSource = sourcePanel;
    this.position = position;
    this.popupSourceOffset = offset;
    this.openedAt = UISystem.mouse.position;
    this.addClass("popup-panel");
    this.parent = sourcePanel.findPopupPanel();
    this.positionMe(true);
    const cls = POSITION_CLASSES[position];
    if (cls)
      this.addClass(cls);
  }

  /** The header title (created on demand). */
  get title(): string {
    return this.headerTitle?.text ?? "";
  }

  set title(value: string) {
    this.createHeader();
    this.headerTitle!.text = value;
  }

  /** The header icon (created on demand). */
  get icon(): string {
    return this.headerIcon?.text ?? "";
  }

  set icon(value: string) {
    this.createHeader();
    this.headerIcon!.text = value;
  }

  /** The `.header` with its icon and title. */
  private createHeader(): void {
    if (this.header && this.header.isValid)
      return;

    this.header = new Panel(this, "header");
    this.headerIcon = new IconPanel(null);
    this.headerIcon.parent = this.header;
    this.headerTitle = new Label(null, "title");
    this.headerTitle.parent = this.header;
  }

  /** Add a button that closes every popup, then runs `action` (engine `AddOption`). */
  addOption(text: string, icon?: string | null, action?: (() => void) | null): Panel {
    const button = new Button(text, icon ?? null, () => {
      BasePopup.closeAll();
      action?.();
    });
    button.parent = this;
    return button;
  }

  /** Mark success and close every popup. */
  success(): void {
    this.addClass("success");
    BasePopup.closeAll();
  }

  /** Mark failure and close every popup. */
  failure(): void {
    this.addClass("failure");
    BasePopup.closeAll();
  }

  /** Follow the source every tick; close with it when asked to. */
  override tick(): void {
    super.tick();
    if (!this.isValid)
      return;

    if (this.closeWhenParentIsHidden && (!this.popupSource || !this.popupSource.isValid)) {
      this.delete();
      return;
    }

    this.positionMe(false);
  }

  /** Keys go to the source, which is the popup's owner (engine `OnButtonTyped`). */
  override onButtonTyped(event: ButtonEvent): void {
    if (this.popupSource && this.popupSource.isValid)
      this.popupSource.onButtonTyped(event);
    else
      super.onButtonTyped(event);
  }

  /** Place the popup for its mode (engine `PositionMe`). Lengths are design pixels of the source's root. */
  private positionMe(initial: boolean): void {
    const source = this.popupSource;
    if (!source || !source.isValid)
      return;

    const scale = source.scaleFromScreen;
    const screen = UISystem.screenSize;
    const style = this.style;

    if (this.anchorRect) {
      const bounds = new Rect(0, 0, screen.x * scale, screen.y * scale);
      const a = this.anchorRect;
      const anchor = new Rect(a.x * scale, a.y * scale, a.width * scale, a.height * scale);
      const at = anchorPosition(anchor, this.box.rect.size.mul(scale), bounds, this.position, this.popupSourceOffset);
      style.left = at.x;
      style.top = at.y;
      style.maxWidth = bounds.width;
      style.maxHeight = bounds.height;
      return;
    }

    const box = source.box.rect;
    const rect = new Rect(box.x * scale, box.y * scale, box.width * scale, box.height * scale);
    const w = screen.x * scale;
    const h = screen.y * scale;
    const parentRect = this.parent ? this.parent.box.rect : new Rect(0, 0, screen.x, screen.y);
    const parentWidth = parentRect.width * scale;
    const parentHeight = parentRect.height * scale;
    const offset = this.popupSourceOffset;

    if (screen.y > 100)
      style.maxHeight = screen.y - 50;

    switch (this.position) {
      case PopupPositionMode.Left:
        style.left = null;
        style.right = w - rect.left + offset;
        style.top = rect.top + rect.height * 0.5;
        break;
      case PopupPositionMode.Right:
        style.right = null;
        style.left = rect.right + offset;
        style.top = rect.top + rect.height * 0.5;
        break;
      case PopupPositionMode.RightBottom:
        style.right = null;
        style.left = rect.right + offset;
        style.top = null;
        style.bottom = h - rect.bottom;
        break;
      case PopupPositionMode.LeftBottom:
        style.left = null;
        style.right = w - rect.left + offset;
        style.top = null;
        style.bottom = h - rect.bottom;
        break;
      case PopupPositionMode.RightTop:
        style.right = null;
        style.left = rect.right + offset;
        style.top = rect.top;
        break;
      case PopupPositionMode.AboveLeft:
        style.left = rect.left;
        style.bottom = parentHeight - rect.top + offset;
        break;
      case PopupPositionMode.AboveCenter:
        style.left = rect.left + rect.width * 0.5;
        style.bottom = parentHeight - rect.top + offset;
        break;
      case PopupPositionMode.AboveRight:
        style.left = null;
        style.right = parentWidth - rect.right;
        style.bottom = parentHeight - rect.top + offset;
        break;
      case PopupPositionMode.BelowLeft:
        style.left = rect.left;
        style.top = rect.bottom + offset;
        break;
      case PopupPositionMode.BelowCenter:
        style.left = rect.center.x;
        style.top = rect.bottom + offset;
        break;
      case PopupPositionMode.BelowRight:
        style.left = null;
        style.right = parentWidth - rect.right;
        style.top = rect.bottom + offset;
        break;
      case PopupPositionMode.BelowStretch:
        style.left = rect.left;
        style.width = rect.width;
        style.top = rect.bottom + offset;
        break;
      case PopupPositionMode.UnderMouse:
        if (initial) {
          style.left = this.openedAt.x * scale;
          style.top = (this.openedAt.y + offset) * scale;
        }
        break;
    }
  }
}

/**
 * Where a popup of `size` goes against `anchor` inside `bounds`: below (or above for the above modes), flipping
 * when the other side has more room, clamped into the bounds; `RightTop` beside it (engine `Popup.AnchorPosition`).
 */
export function anchorPosition(anchor: Rect, size: Vector2, bounds: Rect, position: PopupPositionMode, gap: number): Vector2 {
  if (position === PopupPositionMode.RightTop) {
    const rightSpace = bounds.right - anchor.right - gap;
    const leftSpace = anchor.left - bounds.left - gap;
    const x = rightSpace < size.x && leftSpace > rightSpace ? anchor.left - gap - size.x : anchor.right + gap;
    return new Vector2(clamp(x, bounds.left, Math.max(bounds.left, bounds.right - size.x)), clamp(anchor.top, bounds.top, Math.max(bounds.top, bounds.bottom - size.y)));
  }

  let above = position === PopupPositionMode.AboveLeft;
  const belowSpace = bounds.bottom - anchor.bottom - gap;
  const aboveSpace = anchor.top - bounds.top - gap;
  if (above ? aboveSpace < size.y && belowSpace > aboveSpace : belowSpace < size.y && aboveSpace > belowSpace)
    above = !above;

  return new Vector2(
    clamp(anchor.left, bounds.left, Math.max(bounds.left, bounds.right - size.x)),
    clamp(above ? anchor.top - gap - size.y : anchor.bottom + gap, bounds.top, Math.max(bounds.top, bounds.bottom - size.y)),
  );
}

/** Clamp into a range. */
function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}
