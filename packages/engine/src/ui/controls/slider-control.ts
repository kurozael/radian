import { MathX } from "../../math/mathx.ts";
import { Panel, PanelLibrary } from "../panel.ts";
import { PanelEvent, type MousePanelEvent } from "../events.ts";
import { Mouse } from "../ui-system.ts";
import { Label } from "./label.ts";

/**
 * A horizontal slider (engine `SliderControl`, `<slidercontrol>` in markup): `.inner` holding optional `.values`
 * and the `.track` with its `.track-active` fill and `.thumb`. Click or drag to set {@link value}, snapped to
 * {@link step}; fires `onchange` with the value and calls {@link onValueChanged}.
 */
export class SliderControl extends Panel {
  /** Element name for sliders created in code. */
  static readonly elementTag: string = "slidercontrol";

  /** Smallest value. */
  min = 0;

  /** Largest value. */
  max = 100;

  /** Snap increment (0 is continuous). */
  step = 1;

  /** Show the min and max above the track (engine `ShowRange`). */
  showRange = false;

  /** Called with the new value when the user moves the slider. */
  onValueChanged: ((value: number) => void) | null = null;

  /** The current value. */
  private valueCurrent = 0;

  /** The `.inner` column. */
  private readonly inner: Panel;

  /** The track. */
  private readonly track: Panel;

  /** The filled part of the track. */
  private readonly trackActive: Panel;

  /** The handle. */
  private readonly thumb: Panel;

  /** The min and max labels row, while shown. */
  private values: Panel | null = null;

  /** A slider. */
  constructor() {
    super();
    this.addClass("slidercontrol");
    this.inner = new Panel(this, "inner");
    this.track = new Panel(this.inner, "track");
    this.trackActive = new Panel(this.track, "track-active");
    this.thumb = new Panel(this.track, "thumb");
    this.updatePosition();
  }

  /** The value, clamped to the range. */
  get value(): number {
    return this.valueCurrent;
  }

  set value(value: number) {
    const clamped = MathX.clamp(Number(value) || 0, this.min, this.max);
    if (clamped === this.valueCurrent)
      return;

    this.valueCurrent = clamped;
    this.updatePosition();
  }

  /** `min`, `max`, `step` and `value` attributes from markup strings. */
  override setProperty(name: string, value: unknown): void {
    switch (name.toLowerCase()) {
      case "min": this.min = Number(value); this.updatePosition(); return;
      case "max": this.max = Number(value); this.updatePosition(); return;
      case "step": this.step = Number(value); return;
      case "value": this.value = Number(value); return;
    }

    super.setProperty(name, value);
  }

  /** Keep the range labels in step with {@link showRange}. */
  override tick(): void {
    super.tick();
    if (this.showRange && !this.values) {
      this.values = new Panel(null, "values");
      this.values.parent = this.inner;
      this.inner.setChildIndex(this.values, 0);
      new Label(String(this.min), "left").parent = this.values;
      new Label(String(this.max), "right").parent = this.values;
    } else if (!this.showRange && this.values) {
      this.values.delete(true);
      this.values = null;
    }
  }

  /** Jump to the click. */
  protected override onMouseDown(event: MousePanelEvent): void {
    super.onMouseDown(event);
    this.setFromMouse();
    event.stopPropagation();
  }

  /** Drag while pressed. */
  protected override onMouseMove(event: MousePanelEvent): void {
    super.onMouseMove(event);
    if (!this.hasActive)
      return;

    this.setFromMouse();
    event.stopPropagation();
  }

  /** Map the cursor onto the track and set the snapped value. */
  private setFromMouse(): void {
    const box = this.track.box;
    if (box.rect.width <= 0)
      return;

    const fraction = MathX.lerpInverse(Mouse.position.x, box.left, box.right, true);
    let value = MathX.lerp(this.min, this.max, fraction, true);
    if (this.step > 0)
      value = MathX.snapToGrid(value, this.step);

    value = MathX.clamp(value, this.min, this.max);
    if (value === this.valueCurrent)
      return;

    this.value = value;
    const change = new PanelEvent("onchange", this);
    change.value = value;
    this.createEvent(change);
    this.onValueChanged?.(value);
  }

  /** Place the fill and thumb for the value. */
  private updatePosition(): void {
    if (!this.thumb)
      return;

    const fraction = this.max > this.min ? (this.valueCurrent - this.min) / (this.max - this.min) : 0;
    const percent = `${MathX.clamp(fraction, 0, 1) * 100}%`;
    this.trackActive.element.style.width = percent;
    this.thumb.element.style.left = percent;
  }
}

PanelLibrary.register(SliderControl, "slidercontrol", "slider");
