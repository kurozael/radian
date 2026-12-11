/** @jsxImportSource @radianengine/engine */
import { Panel, PanelLibrary, Vector2, hashCombine, type Child, type Rect } from "@radianengine/engine/client";
import "./confirm-window.razor.scss";

/** Z-index while open, above the other windows (Vast's `PinnedZIndex`). */
const PINNED_Z_INDEX = 6000;

/**
 * Hand port of Vast's `Code/ui/ConfirmWindow.razor` (gallery fixture, without the item preview cards): the generic
 * yes/no dialog. Its horizontal centring is `DraggableWindow.OnLayout`'s: the stylesheet puts the left edge at the
 * screen middle and {@link onLayout} pulls the laid out rect back by half its width before paint.
 */
export class ConfirmWindow extends Panel {
  /** The live dialog (engine `Instance`). */
  static instance: ConfirmWindow | null = null;

  /** Whether the dialog is showing. */
  private open = false;

  /** Title text. */
  private title = "";

  /** Message text. */
  private message = "";

  /** Confirm button text (a token or literal). */
  private confirmText = "#ui.confirm.confirm";

  /** Runs on confirm. */
  private onConfirm: (() => void) | null = null;

  /** Pop the dialog (engine `ConfirmWindow.Open`). */
  static show(title: string, message: string, confirmText: string, onConfirm: () => void): void {
    const instance = ConfirmWindow.instance;
    if (!instance)
      return;

    instance.title = title;
    instance.message = message;
    instance.confirmText = confirmText || "#ui.confirm.confirm";
    instance.onConfirm = onConfirm;
    instance.open = true;
    instance.stateHasChanged();
  }

  /** Markup. */
  override render(): Child {
    return (
      <root class="confirm-prompt">
        {this.open && (
          <div class="window">
            <div class="cp-head drag-handle">
              <label class="cp-title">{this.title}</label>
              <button class="close" onclick={() => this.cancel()}>✕</button>
            </div>
            <div class="cp-body">
              <label class="cp-message">{this.message}</label>
            </div>
            <div class="cp-foot">
              <button class="cp-cancel" onclick={() => this.cancel()}>#ui.confirm.cancel</button>
              <button class="cp-confirm" onclick={() => this.confirm()}>{this.confirmText}</button>
            </div>
          </div>
        )}
      </root>
    );
  }

  /** Become the instance once built. */
  protected override onAfterTreeRender(firstTime: boolean): void {
    if (firstTime)
      ConfirmWindow.instance = this;
  }

  /** Centre horizontally on the left edge before paint (DraggableWindow's `AutoCenterHorizontal`). */
  override onLayout(layoutRect: { value: Rect }): void {
    layoutRect.value = layoutRect.value.translate(new Vector2(-layoutRect.value.width * 0.5, 0));
  }

  /** Pin above other windows while open. */
  override tick(): void {
    super.tick();
    if (this.open && this.style.zIndex !== PINNED_Z_INDEX)
      this.style.zIndex = PINNED_Z_INDEX;
  }

  /** Close and run the callback. */
  private confirm(): void {
    this.open = false;
    const callback = this.onConfirm;
    this.onConfirm = null;
    callback?.();
    this.stateHasChanged();
  }

  /** Close without running the callback. */
  private cancel(): void {
    this.open = false;
    this.onConfirm = null;
    this.stateHasChanged();
  }

  /** Forget the instance. */
  override onDeleted(): void {
    if (ConfirmWindow.instance === this)
      ConfirmWindow.instance = null;

    super.onDeleted();
  }

  /** Rebuild when the dialog changes. */
  protected override buildHash(): unknown {
    return hashCombine(this.open, this.title, this.message, this.confirmText);
  }
}

PanelLibrary.register(ConfirmWindow, "confirmwindow");
