/** @jsxImportSource @radianengine/engine */
import { MathX, Mouse, Panel, hashCombine, type Child, type MousePanelEvent } from "@radianengine/engine/client";
import "./setting-slider.razor.scss";

/**
 * Hand port of Vast's `Code/ui/SettingSlider.razor` (gallery fixture): the house slider, a themed track, fill and
 * knob. Click or drag anywhere on it to set the value. Exercises parameters, `ref`, mouse overrides with
 * `hasActive` capture, `Box` and `Mouse.position`, `stateHasChanged` and `buildHash`.
 */
export class SettingSlider extends Panel {
  /** Element name (the Razor component's class name). */
  static readonly elementTag: string = "settingslider";

  /** The value at the far left of the track. */
  min = 0;

  /** The value at the far right of the track. */
  max = 1;

  /** Snap increment for the value (0 = continuous). */
  step = 0.05;

  /** Current value, clamped to [min, max]. */
  value = 0;

  /** Fired with the new value whenever a click or drag moves the slider. */
  onValueChanged: ((value: number) => void) | null = null;

  /** Fired with the final value when the press ends. */
  onReleased: ((value: number) => void) | null = null;

  /** The track panel, referenced so mouse positions can map onto its box. */
  private track: Panel | null = null;

  /** Where the knob and fill sit along the track (0..1). */
  private get fraction(): number {
    return this.max > this.min ? MathX.clamp((this.value - this.min) / (this.max - this.min), 0, 1) : 0;
  }

  /** Markup. */
  override render(): Child {
    return (
      <root>
        <div ref={(p: Panel | null) => (this.track = p)} class="track">
          <div class="fill" style={`width: ${this.fraction * 100}%;`}></div>
          <div class="knob" style={`left: ${this.fraction * 100}%;`}></div>
        </div>
      </root>
    );
  }

  /** Jump to the click. */
  protected override onMouseDown(e: MousePanelEvent): void {
    super.onMouseDown(e);
    this.setFromMouse();
    e.stopPropagation();
  }

  /** Drag while held: hasActive is the press capture. */
  protected override onMouseMove(e: MousePanelEvent): void {
    super.onMouseMove(e);
    if (!this.hasActive)
      return;

    this.setFromMouse();
    e.stopPropagation();
  }

  /** Report the final value. */
  protected override onMouseUp(e: MousePanelEvent): void {
    super.onMouseUp(e);
    this.onReleased?.(this.value);
  }

  /** Map the cursor's position along the track into a snapped value and publish it if it moved. */
  private setFromMouse(): void {
    const track = this.track;
    if (!track || this.max <= this.min)
      return;

    const normalized = MathX.lerpInverse(Mouse.position.x, track.box.left, track.box.right, true);
    let value = MathX.lerp(this.min, this.max, normalized, true);
    if (this.step > 0)
      value = MathX.snapToGrid(value, this.step);

    value = MathX.clamp(value, this.min, this.max);
    if (value === this.value)
      return;

    this.value = value;
    this.onValueChanged?.(value);
    this.stateHasChanged();
  }

  /** Rebuild when the value or range changes. */
  protected override buildHash(): unknown {
    return hashCombine(this.value, this.min, this.max);
  }
}
