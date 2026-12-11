import { Vector2 } from "../math/vector2.ts";
import { Vector3 } from "../math/vector3.ts";
import { Angles } from "../math/angles.ts";

/** One named action from the engine `ProjectSettings/Input.config` format. */
export interface InputAction {
  Name: string;
  GroupName?: string;
  Title?: string | null;
  KeyboardCode: string;
  GamepadCode?: string;
}

/**
 * Connects {@link Input} to a platform's event source. The browser binder (`@radianengine/engine/client`) listens to the DOM;
 * the dedicated server installs none, so every query reads as "nothing pressed", like the engine's dedicated server.
 */
export type InputBinder = (input: InputImpl, element: unknown) => () => void;

/**
 * What the game's input context is doing with the mouse or the keyboard right now (engine
 * `Sandbox.Engine.InputContext.InputState`, ported from upstream engine `engine/Sandbox.Engine/Core/Context/InputContext.cs`,
 * MIT).
 */
export enum InputState {
  /** Doesn't want it. */
  Ignore = 0,
  /** Interacting with UI: the cursor is shown and buttons go to the panel under it or with focus. */
  UI = 1,
  /** Interacting with the game. */
  Game = 2,
}

/**
 * Where a panel sends button input (engine `Sandbox.UI.PanelInputType`, upstream engine
 * `engine/Sandbox.Engine/Systems/UI/PanelInputType.cs`, MIT).
 */
export enum PanelInputType {
  /** Regular behaviour: the panel takes the buttons pressed on it or while it has focus. */
  UI = 0,
  /** Redirect to the game's Input: a press on the panel, or a key while it has focus, still reaches the game. */
  Game = 1,
}

/** What input routing needs to know about a panel (the engine `IPanel` members `InputContext` reads). */
export interface InputPanel {
  /** The panel takes the mouse: its `pointer-events` is not none (engine `IPanel.WantsPointerEvents`). */
  readonly wantsPointerEvents: boolean;
  /** Where its button input goes (engine `IPanel.ButtonInput`). */
  readonly buttonInput: PanelInputType;
}

/** How the UI runtime answers the browser binder's questions about a DOM event target (set by the UI system). */
export interface InputUiRouting {
  /** Whether `target` belongs to the game's UI (screen or world panels over the game view), not the rest of the page. */
  isGameUi(target: unknown): boolean;
  /**
   * The screen panel the mouse is on for an event at `target` and (x, y) client pixels, as the engine's hovered panel
   * (`UISystem.Input.Hovered`): null over the game view, and over world panels, which are not screen input.
   */
  panelAt(target: unknown, x: number, y: number): InputPanel | null;
  /** Whether a touch starting on `target` may transition into 3D camera orbit or pinch-zoom if dragged/pinched. */
  allowsWorldTouchOrbit?(target: unknown): boolean;
  /** Cancel any in-progress UI touch press/hold (called when a touch transitions into 3D camera orbit or pinch). */
  cancelActiveTouch?(): void;
}

/** Seconds after the window becomes active in which a game click is ignored (engine `InputRouter.OnMouseButton`). */
const WINDOW_ACTIVATE_CLICK_GRACE = 0.1;

/** Mouse buttons by engine key name, the keys {@link InputImpl.blockTextInputUntilButtonsReleased} leaves out. */
function isMouseKey(key: string): boolean {
  return key.startsWith("mouse");
}

/** Seconds on a monotonic clock. */
function nowSeconds(): number {
  return (typeof performance !== "undefined" ? performance.now() : Date.now()) / 1000;
}

/** Vast's input actions, mirroring `ProjectSettings/Input.config`. Replaced by {@link Input.loadConfig}. */
const DEFAULT_ACTIONS: Array<[string, string]> = [
  ["Forward", "W"], ["Backward", "S"], ["Left", "A"], ["Right", "D"], ["Jump", "space"], ["Run", "shift"],
  ["Walk", "alt"], ["Duck", "ctrl"], ["Attack1", "mouse1"], ["Attack2", "mouse2"], ["Reload", "r"], ["Use", "e"],
  ["Slot1", "1"], ["Slot2", "2"], ["Slot3", "3"], ["Slot4", "4"], ["Slot5", "5"], ["Slot6", "6"], ["Slot7", "7"],
  ["Slot8", "8"], ["Slot9", "9"], ["Slot0", "0"], ["SlotPrev", "mouse4"], ["SlotNext", "mouse5"], ["View", "C"],
  ["Voice", "v"], ["Drop", "g"], ["Flashlight", "f"], ["Score", "tab"], ["Menu", "Q"], ["Chat", "enter"],
  ["ToggleTurrets", "space"], ["ToggleMining", "m"],
];

/** Raw keys by engine name, ignoring the action table (engine `Input.Keyboard`). */
export interface KeyboardInput {
  /** The key is held. */
  down(key: string): boolean;
  /** The key went down this frame. */
  pressed(key: string): boolean;
  /** The key went up this frame. */
  released(key: string): boolean;
}

/**
 * engine-style input (`Input.Down("Forward")`, `Input.Pressed("Attack1")`, `Input.MouseDelta`). Isomorphic: the state
 * lives here and a platform binder feeds it (see {@link InputBinder}); without one (the dedicated server) nothing is
 * ever held. Call {@link beginFrame} before the scene ticks and {@link endFrame} after it, so pressed/released edges
 * and mouse deltas reset each frame.
 *
 * It is also the game's input context (engine `InputContext`, routed as `InputRouter` does): the UI system reports the
 * panel under the cursor, mouse capture and keyboard focus ({@link updateInputFromUI}), and the binder's raw events
 * go through {@link _mouseButton}, {@link _key}, {@link _mouseMove} and {@link _wheel}, which apply the engine's rules. A
 * press on a panel that wants the mouse is the UI's and never the game's; a press anywhere else is the game's, and
 * stays held while the cursor crosses UI; releases always reach the game. Mouse movement reaches
 * {@link mouseDelta} only while the mouse is the game's or captured, the wheel
 * only when no panel under the cursor wants the mouse, and keys only while no panel has keyboard focus.
 * (`Mouse.delta` always has the movement.)
 */
export class InputImpl {
  /** The binder {@link attach} uses; set by the browser entry. */
  static binder: InputBinder | null = null;

  /** Mouse movement since the last frame, in pixels, while the mouse is the game's or captured (engine `Input.MouseDelta`). */
  mouseDelta = Vector2.zero;
  /** Cursor movement since the last frame, in pixels, whoever has the mouse (engine `InputRouter.MouseCursorDelta`, `Mouse.Delta`). */
  cursorDelta = Vector2.zero;
  /** Wheel movement since the last frame (positive y scrolls up / away), when no panel under the cursor took it. */
  mouseWheel = Vector2.zero;
  /** Cursor position relative to the attached element, in CSS pixels. */
  mousePosition = Vector2.zero;
  /** Always false - no gamepad support yet. */
  readonly usingController = false;
  /** True when the active input device is touch / coarse pointer (initialized and updated by the browser binder). */
  isTouch = false;
  /** True while a single-finger touch drag on the 3D viewport is actively orbiting the camera. */
  touchOrbit = false;
  /** True while a two-finger touch pinch on the 3D viewport is actively zooming the camera. */
  touchPinching = false;
  /** True while an interactive touch overlay (such as the RadialMenu) owns finger movement and blocks world orbit. */
  touchOrbitBlocked = false;
  /** When true no game input is reported (menus, chat). */
  suppressed = false;
  /** Degrees of look per pixel of mouse movement, used by {@link analogLook}. */
  sensitivity = 0.12;
  /**
   * Escape went down this frame and nothing has consumed it yet (engine `Input.EscapePressed`). Set it false to
   * consume the press so the next handler (a menu behind a window) does not also react.
   */
  escapePressed = false;

  /** Raw keys by engine name (engine `Input.Keyboard`). */
  readonly keyboard: KeyboardInput = {
    down: (key) => !this.suppressed && this.held.has(key.toLowerCase()),
    pressed: (key) => !this.suppressed && this.pressedKeys.has(key.toLowerCase()),
    released: (key) => !this.suppressed && this.releasedKeys.has(key.toLowerCase()),
  };

  /** Action name (lowercase) to its bound keys. */
  private readonly actions = new Map<string, string[]>();
  /** Keys currently held. */
  private readonly held = new Set<string>();
  /** Keys that went down this frame. */
  private readonly pressedKeys = new Set<string>();
  /** Keys that went up this frame. */
  private readonly releasedKeys = new Set<string>();
  /** Actions cleared this frame by {@link clear} (engine `Input.Clear`). */
  private readonly clearedActions = new Set<string>();
  /** Mouse movement since the last {@link beginFrame}. */
  private pendingDeltaX = 0;
  /** Mouse movement since the last {@link beginFrame}. */
  private pendingDeltaY = 0;
  /** Wheel movement since the last {@link beginFrame}. */
  private pendingWheelX = 0;
  /** Wheel movement since the last {@link beginFrame}. */
  private pendingWheelY = 0;
  /** Cursor movement since the last {@link beginFrame}, whoever has the mouse. */
  private pendingCursorX = 0;
  /** Cursor movement since the last {@link beginFrame}, whoever has the mouse. */
  private pendingCursorY = 0;
  /** Escape went down since the last {@link beginFrame}. */
  private pendingEscape = false;

  /**
   * The cursor mode the game asked for, a `MouseVisibility` value (0 Auto, 1 Visible, 2 Hidden); `Mouse.visibility`
   * reads and writes it.
   */
  mouseVisibility = 0;
  /**
   * Some visible screen panel wants the mouse (engine `UISystem.DoAnyPanelsWantMouseVisible` over
   * `RootPanel.ChildrenWantMouseInput`), which puts an Auto cursor in UI mode. Set by the UI system each frame.
   */
  uiWantsMouse = false;
  /** The screen panel under the cursor (engine `InputContext.MouseFocusPanel`), refreshed at every press and wheel. */
  mouseFocusPanel: InputPanel | null = null;
  /** A panel has captured the mouse (engine `InputContext.MouseCapture`): movement goes to the game as in game mode. */
  mouseCapture = false;
  /** The panel with keyboard focus (engine `InputContext.KeyboardFocusPanel`). */
  keyboardFocusPanel: InputPanel | null = null;
  /** Whether keys go to the game or to the focused panel (engine `InputContext.KeyboardState`). */
  keyboardState: InputState = InputState.Game;
  /** The UI runtime's answers about DOM targets for the browser binder; null without UI. */
  uiRouting: InputUiRouting | null = null;
  /** Every key and mouse button physically down, whoever it went to (engine `InputContext._pressed`). */
  private readonly downKeys = new Set<string>();
  /** Keys held when keyboard focus changed, whose typed text is blocked until they come up (engine `_blockingTextInput`). */
  private readonly blockingTextInput = new Set<string>();
  /** When the window last became active, in seconds. */
  private windowActivatedAt = -Infinity;
  /** The attached element (a DOM element in the browser). */
  element: unknown = null;
  /** Undoes the binder's listeners. */
  private detachListeners: (() => void) | null = null;

  /** Input with Vast's default actions. */
  constructor() {
    this.setActions(DEFAULT_ACTIONS.map(([Name, KeyboardCode]) => ({ Name, KeyboardCode })));
  }

  /** Optional hook invoked after {@link loadConfig} replaces the default action table (e.g. to reapply user keybinds). */
  onConfigLoaded: (() => void) | null = null;

  /** Load actions from an engine Input.config (`{ Actions: [...] }`) or a bare action array. */
  loadConfig(config: { Actions?: InputAction[] } | InputAction[]): void {
    const actions = Array.isArray(config) ? config : config.Actions ?? [];
    this.setActions(actions);
    this.onConfigLoaded?.();
  }

  /** Replace the bound keys for a single named action (used by live user key rebinding). */
  setActionKeys(action: string, keys: readonly string[]): void {
    this.actions.set(action.toLowerCase(), keys.map((k) => k.toLowerCase()));
  }

  /** Replace the action table. */
  setActions(actions: InputAction[]): void {
    this.actions.clear();
    for (const action of actions) {
      const key = action.Name.toLowerCase();
      const keys = this.actions.get(key) ?? [];
      if (action.KeyboardCode && action.KeyboardCode !== "None")
        keys.push(action.KeyboardCode.toLowerCase());

      this.actions.set(key, keys);
    }
  }

  /** Every configured action name (lowercase). */
  get actionNames(): string[] {
    return [...this.actions.keys()];
  }

  /** Start listening to `element` through the platform binder (a no-op where there is none). */
  attach(element: unknown): void {
    this.detach();
    this.element = element;
    this.detachListeners = InputImpl.binder?.(this, element) ?? null;
  }

  /** Stop listening. */
  detach(): void {
    this.detachListeners?.();
    this.detachListeners = null;
    this.element = null;
  }

  /** @internal Binder: a key or mouse button went down. */
  _keyDown(key: string): void {
    if (!this.held.has(key)) {
      this.pressedKeys.add(key);
      if (key === "escape")
        this.pendingEscape = true;
    }

    this.held.add(key);
  }

  /** @internal Binder: a key or mouse button went up. */
  _keyUp(key: string): void {
    if (this.held.delete(key))
      this.releasedKeys.add(key);
  }

  /**
   * Whether the mouse is the UI's or the game's (engine `InputContext.MouseState`, as `UISystem.UpdateInput` decides it):
   * a pointer locked to the game view is the game's; otherwise `Mouse.visibility` Visible is UI, Hidden is game, and
   * Auto is UI while some screen panel wants the mouse ({@link uiWantsMouse}).
   */
  get mouseState(): InputState {
    if (this.isPointerLocked)
      return InputState.Game;

    if (this.mouseVisibility === 1)
      return InputState.UI;

    if (this.mouseVisibility === 2)
      return InputState.Game;

    return this.uiWantsMouse ? InputState.UI : InputState.Game;
  }

  /**
   * The UI system's report for this frame (engine `InputContext.UpdateInputFromUI`): whether a screen panel wants the
   * mouse, the panel under the cursor, whether a panel captured the mouse, and where keys go. A change of keyboard
   * focus or state blocks text from keys still held until they come up.
   */
  updateInputFromUI(uiWantsMouse: boolean, mouseFocus: InputPanel | null, mouseCapture: boolean, keyboardState: InputState, keyboardFocus: InputPanel | null): void {
    this.uiWantsMouse = uiWantsMouse;
    this.mouseFocusPanel = mouseFocus;
    this.mouseCapture = mouseCapture;
    if (this.keyboardFocusPanel !== keyboardFocus || this.keyboardState !== keyboardState) {
      this.blockTextInputUntilButtonsReleased();
      this.keyboardFocusPanel = keyboardFocus;
      this.keyboardState = keyboardState;
    }
  }

  /**
   * Remember the keys held right now and block the text they type until each comes up (engine
   * `InputContext.BlockTextInputUntilButtonsReleased`), so a key held into a newly focused field does not type into it.
   */
  blockTextInputUntilButtonsReleased(): void {
    this.blockingTextInput.clear();
    for (const key of this.downKeys) {
      if (!isMouseKey(key))
        this.blockingTextInput.add(key);
    }
  }

  /**
   * @internal Binder: a mouse button went down or up (engine `InputContext.OnMouseButton` and `InputRouter.OnMouseButton`).
   * A press reaches the game while the mouse is the game's, or when the panel under the cursor ({@link mouseFocusPanel})
   * is none, does not want the mouse, or redirects its buttons to the game. A release always does, so a press that
   * started in the world is let go wherever the cursor is. A press just after the window became active is ignored
   * unless the mouse is the UI's.
   */
  _mouseButton(key: string, down: boolean): void {
    if (down) {
      if (nowSeconds() - this.windowActivatedAt < WINDOW_ACTIVATE_CLICK_GRACE && this.mouseState !== InputState.UI)
        return;

      this.downKeys.add(key);
    } else {
      this.downKeys.delete(key);
    }

    const state = this.mouseState;
    if (state === InputState.Ignore)
      return;

    const focus = this.mouseFocusPanel;
    const gameToo = focus === null || !focus.wantsPointerEvents || focus.buttonInput === PanelInputType.Game;
    if (state !== InputState.Game && !gameToo && down)
      return;

    if (down)
      this._keyDown(key);
    else
      this._keyUp(key);
  }

  /**
   * @internal Binder: a key went down or up (engine `InputContext.IN_Button` and `OnButton`). A press reaches the game
   * while no panel has keyboard focus; Escape always does. A release always does. `typing` is set when the key is aimed
   * at a native text field, whose keys are never the game's. Returns true when the key is still held from before
   * keyboard focus last changed, so the binder blocks the text it would type (engine `IN_Text`).
   */
  _key(key: string, down: boolean, typing = false): boolean {
    if (!down) {
      this.downKeys.delete(key);
      this.blockingTextInput.delete(key);
      this._keyUp(key);
      return false;
    }

    this.downKeys.add(key);
    if (this.blockingTextInput.has(key))
      return true;

    if (!typing && (this.keyboardState === InputState.Game || key === "escape"))
      this._keyDown(key);

    return false;
  }

  /**
   * @internal Binder: the mouse moved by (dx, dy) to (x, y) relative to the element (engine `InputRouter.OnMouseMotion`
   * and `InputContext.In_MousePosition`). The cursor always moves; the game sees the movement while the mouse is the
   * game's or captured.
   */
  _mouseMove(dx: number, dy: number, x: number, y: number): void {
    this.pendingCursorX += dx;
    this.pendingCursorY += dy;
    if (this.mouseState === InputState.Game || this.mouseCapture) {
      this.pendingDeltaX += dx;
      this.pendingDeltaY += dy;
    }

    this.mousePosition = new Vector2(x, y);
  }

  /**
   * @internal Binder: the wheel turned (engine `InputContext.IN_MouseWheel`): the panel under the cursor takes it when
   * it wants the mouse, otherwise the game does.
   */
  _wheel(dx: number, dy: number): void {
    const focus = this.mouseFocusPanel;
    if (focus !== null && focus.wantsPointerEvents)
      return;

    this.pendingWheelX += dx;
    this.pendingWheelY += dy;
  }

  /** @internal Binder: the window became active; its activating click is not a game click (engine `OnWindowActive`). */
  _windowActivated(): void {
    this.windowActivatedAt = nowSeconds();
  }

  /** @internal Binder: the window lost focus, so every held key is released. */
  _blur(): void {
    for (const key of this.held)
      this.releasedKeys.add(key);

    this.held.clear();
    this.downKeys.clear();
    this.blockingTextInput.clear();
    this.touchOrbit = false;
    this.touchPinching = false;
  }

  /** @internal Whether `key` is held (no suppression). */
  _isHeld(key: string): boolean {
    return this.held.has(key);
  }

  /**
   * Latch this frame's accumulated mouse movement. Call once at the start of a frame, before the
   * scene ticks; {@link endFrame} clears the edges afterwards.
   */
  beginFrame(): void {
    this.mouseDelta = this.pendingDeltaX === 0 && this.pendingDeltaY === 0 ? Vector2.zero : new Vector2(this.pendingDeltaX, this.pendingDeltaY);
    this.cursorDelta = this.pendingCursorX === 0 && this.pendingCursorY === 0 ? Vector2.zero : new Vector2(this.pendingCursorX, this.pendingCursorY);
    this.mouseWheel = this.pendingWheelX === 0 && this.pendingWheelY === 0 ? Vector2.zero : new Vector2(this.pendingWheelX, this.pendingWheelY);
    this.escapePressed = this.pendingEscape && !this.suppressed;
    this.pendingDeltaX = 0;
    this.pendingDeltaY = 0;
    this.pendingCursorX = 0;
    this.pendingCursorY = 0;
    this.pendingWheelX = 0;
    this.pendingWheelY = 0;
    this.pendingEscape = false;
  }

  /** Clear pressed/released edges. Call once per frame after the scene ticked. */
  endFrame(): void {
    this.pressedKeys.clear();
    this.releasedKeys.clear();
    this.clearedActions.clear();
  }

  /** The keys bound to an action, or the name itself as a raw key. */
  private keysFor(action: string): string[] {
    return this.actions.get(action.toLowerCase()) ?? [action.toLowerCase()];
  }

  /** Whether any key of `action` is in `set`. */
  private anyIn(action: string, set: ReadonlySet<string>): boolean {
    if (this.suppressed || (this.clearedActions.size > 0 && this.clearedActions.has(action.toLowerCase())))
      return false;

    const keys = this.keysFor(action);
    for (let i = 0; i < keys.length; i++) {
      if (set.has(keys[i]))
        return true;
    }

    return false;
  }

  /** The action (or raw key name) is held (engine `Input.Down`). */
  down(action: string): boolean {
    return this.anyIn(action, this.held);
  }

  /** The action went down this frame (engine `Input.Pressed`). */
  pressed(action: string): boolean {
    return this.anyIn(action, this.pressedKeys);
  }

  /** The action went up this frame (engine `Input.Released`). */
  released(action: string): boolean {
    return this.anyIn(action, this.releasedKeys);
  }

  /** Report the action as not held or pressed for the rest of this frame (engine `Input.Clear`). */
  clear(action: string): void {
    this.clearedActions.add(action.toLowerCase());
  }

  /** Release the action's keys until they are pressed again (engine `Input.ReleaseAction`). */
  releaseAction(action: string): void {
    for (const key of this.keysFor(action)) {
      if (this.held.delete(key))
        this.releasedKeys.add(key);
    }
  }

  /** A raw key by engine name ("w", "space", "mouse1"), ignoring actions. */
  keyboardDown(key: string): boolean {
    return this.keyboard.down(key);
  }

  /** WASD as a vector: +X forward, +Y left (engine `Input.AnalogMove`). */
  get analogMove(): Vector3 {
    const x = (this.down("Forward") ? 1 : 0) - (this.down("Backward") ? 1 : 0);
    const y = (this.down("Left") ? 1 : 0) - (this.down("Right") ? 1 : 0);
    return x === 0 && y === 0 ? Vector3.zero : new Vector3(x, y, 0);
  }

  /** Mouse movement as look angles (engine `Input.AnalogLook`). */
  get analogLook(): Angles {
    if (this.suppressed)
      return Angles.zero;

    return new Angles(this.mouseDelta.y * this.sensitivity, -this.mouseDelta.x * this.sensitivity, 0);
  }

  /** Pointer-lock hooks the binder provides. */
  pointerLock: { lock(): void; unlock(): void; readonly locked: boolean } | null = null;

  /** Lock the pointer to the attached element for mouse-look. */
  lockPointer(): void {
    this.pointerLock?.lock();
  }

  /** Release a pointer lock. */
  unlockPointer(): void {
    this.pointerLock?.unlock();
  }

  /** The pointer is locked to the attached element. */
  get isPointerLocked(): boolean {
    return this.pointerLock?.locked ?? false;
  }
}

/** Process-wide input state (engine `Input`). Reads as idle on the dedicated server. */
export const Input = new InputImpl();

/** Raw keys by engine name, ignoring the action table (engine `Input.Keyboard`): `Keyboard.down("q")`. */
export const Keyboard: KeyboardInput = Input.keyboard;
