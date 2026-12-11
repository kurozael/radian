import { Vector2 } from "../math/vector2.ts";
import type { Panel } from "./panel.ts";

/** Mouse buttons as flags (engine `MouseButtons`, whose values match Qt's). */
export enum MouseButtons {
  /** No button. */
  None = 0,
  /** The left button. */
  Left = 1,
  /** The right button. */
  Right = 2,
  /** The middle button (wheel click). */
  Middle = 4,
  /** The back side button. */
  Back = 8,
  /** The forward side button. */
  Forward = 16,
}

/** Keyboard modifier flags held during an event (engine `KeyboardModifiers`). */
export enum KeyboardModifiers {
  /** No modifier. */
  None = 0,
  /** Alt (Option). */
  Alt = 1,
  /** Control (Command on macOS). */
  Ctrl = 2,
  /** Shift. */
  Shift = 4,
}

/** Modifier flags from a DOM keyboard or mouse event. */
export function modifiersOf(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): KeyboardModifiers {
  let flags = KeyboardModifiers.None;
  if (event.altKey)
    flags |= KeyboardModifiers.Alt;
  if (event.ctrlKey || event.metaKey)
    flags |= KeyboardModifiers.Ctrl;
  if (event.shiftKey)
    flags |= KeyboardModifiers.Shift;

  return flags;
}

/**
 * An event travelling up the panel tree (engine `PanelEvent`). Created on the target and handed to each ancestor's
 * `onEvent` in turn until something calls {@link stopPropagation}.
 */
export class PanelEvent {
  /** The event name, lowercase with its `on` prefix (`onclick`). */
  readonly name: string;

  /** Optional payload (the new value of a control, a dropped object). */
  value: unknown = null;

  /** Panel time at which a debounced event fires. */
  time = 0;

  /** The button involved, in the engine's string form (`mouseleft`), when there is one. */
  button: string | null = null;

  /** The panel currently handling the event; changes as it bubbles up. */
  this: Panel | null = null;

  /** The panel the event started on. */
  target: Panel | null;

  /** False once {@link stopPropagation} has been called. */
  propagate = true;

  /** An event called `name` starting at `target`. */
  constructor(name: string, target: Panel | null = null) {
    this.name = name;
    this.target = target;
  }

  /** Whether this is the event called `name` (case-insensitive, like the engine). */
  is(name: string): boolean {
    return this.name === name || this.name.toLowerCase() === name.toLowerCase();
  }

  /** Stop the event from reaching further ancestors. */
  stopPropagation(): void {
    this.propagate = false;
  }
}

/** A mouse event (engine `MousePanelEvent`): which button, where, with which modifiers. */
export class MousePanelEvent extends PanelEvent {
  /** Lazily computed cursor position relative to the target's top left corner, in screen pixels. */
  private _localPosition: Vector2 | null = null;

  /** The button as an enum. */
  mouseButton: MouseButtons = MouseButtons.None;

  /** Clicks in quick succession that led to this event (2 for a double click). */
  clickCount = 1;

  /** Modifier keys held when it happened. */
  keyboardModifiers: KeyboardModifiers = KeyboardModifiers.None;

  /** A mouse event called `name` on `target` for `button` (`mouseleft`, `mouseright`, `mousemiddle`, `none`). */
  constructor(name: string, target: Panel, button: string) {
    super(name, target);
    this.button = button;
    if (button === "mouseleft")
      this.mouseButton = MouseButtons.Left;
    else if (button === "mouseright")
      this.mouseButton = MouseButtons.Right;
    else if (button === "mousemiddle")
      this.mouseButton = MouseButtons.Middle;
  }

  /** Cursor position relative to the target's top left corner, in screen pixels (computed lazily to avoid forced layout on every hover/move). */
  get localPosition(): Vector2 {
    if (this._localPosition === null)
      this._localPosition = this.target ? this.target.mousePosition : Vector2.zero;
    return this._localPosition;
  }

  set localPosition(value: Vector2) {
    this._localPosition = value;
  }

  /** Whether Shift was held. */
  get hasShift(): boolean {
    return (this.keyboardModifiers & KeyboardModifiers.Shift) !== 0;
  }

  /** Whether Control was held. */
  get hasCtrl(): boolean {
    return (this.keyboardModifiers & KeyboardModifiers.Ctrl) !== 0;
  }

  /** Whether Alt was held. */
  get hasAlt(): boolean {
    return (this.keyboardModifiers & KeyboardModifiers.Alt) !== 0;
  }
}

/**
 * A drag of a panel that wants drag events (engine `DragEvent`): `ondragstart` once the cursor moves 5 pixels with a
 * button held, `ondrag` on every move after, `ondragend` on release and `ondragcancel` when it is called off. Positions
 * are screen pixels; local ones are relative to the target's top left plus its scroll offset (in screen pixels), so
 * `localGrabPosition - localPosition` is how far the content should scroll to stay under the cursor.
 */
export class DragEvent extends PanelEvent {
  /** For `ondrag`: how far the cursor moved since the last one. */
  mouseDelta: Vector2 = Vector2.zero;

  /** Where on the target the drag started (local position plus scroll offset). */
  readonly localGrabPosition: Vector2;

  /** Where on the screen the drag started. */
  readonly screenGrabPosition: Vector2;

  /** The cursor relative to the target now, plus its scroll offset. */
  readonly localPosition: Vector2;

  /** The cursor on the screen now. */
  readonly screenPosition: Vector2;

  /** A drag event called `name` on `target`, which was grabbed at `localGrab` (`screenGrab` on the screen). */
  constructor(name: string, target: Panel, localGrab: Vector2, screenGrab: Vector2, screenPosition: Vector2) {
    super(name, target);
    this.localGrabPosition = localGrab;
    this.screenGrabPosition = screenGrab;
    this.screenPosition = screenPosition;
    const scroll = target.scrollOffset.mul(target.scaleToScreen);
    this.localPosition = target.mousePosition.add(scroll);
  }
}

/** A key or mouse button going down or up while a panel has focus or the mouse (engine `ButtonEvent`). */
export class ButtonEvent {
  /** The button in the engine's naming: `mouseleft`, `mousemiddle`, `a`, `enter`, `escape`, `up`. */
  readonly button: string;

  /** Pressed (true) or released (false). */
  readonly pressed: boolean;

  /** Modifier keys held at the time. */
  readonly keyboardModifiers: KeyboardModifiers;

  /** Set to stop the event reaching the parent panel. */
  stopPropagation = false;

  /** An event for `button` going down (`pressed`) or up. */
  constructor(button: string, pressed: boolean, modifiers: KeyboardModifiers = KeyboardModifiers.None) {
    this.button = button;
    this.pressed = pressed;
    this.keyboardModifiers = modifiers;
  }

  /** Whether Shift was held. */
  get hasShift(): boolean {
    return (this.keyboardModifiers & KeyboardModifiers.Shift) !== 0;
  }

  /** Whether Control was held. */
  get hasCtrl(): boolean {
    return (this.keyboardModifiers & KeyboardModifiers.Ctrl) !== 0;
  }

  /** Whether Alt was held. */
  get hasAlt(): boolean {
    return (this.keyboardModifiers & KeyboardModifiers.Alt) !== 0;
  }

  /** `button pressed` or `button released`. */
  toString(): string {
    return `${this.button} ${this.pressed ? "pressed" : "released"}`;
  }
}

/** Engine button names for DOM mouse buttons (`MouseEvent.button`). */
export const MOUSE_BUTTON_NAMES: readonly string[] = ["mouseleft", "mousemiddle", "mouseright", "mouseback", "mouseforward"];

/** Engine key names for the DOM `KeyboardEvent.key` values that differ from the lowercased key. */
const KEY_NAMES: Readonly<Record<string, string>> = {
  " ": "space",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
  control: "ctrl",
  meta: "ctrl",
  escape: "escape",
  enter: "enter",
  backspace: "backspace",
  delete: "delete",
  tab: "tab",
  pageup: "pgup",
  pagedown: "pgdn",
};

/** the engine button name for a DOM keyboard event's `key`. */
export function keyName(key: string): string {
  const lower = key.toLowerCase();
  return KEY_NAMES[lower] ?? lower;
}
