import { Vector2 } from "../math/vector2.ts";
import { Rect } from "../math/rect.ts";
import { Log } from "../core/log.ts";
import { RealTime } from "../core/time.ts";
import { Hotload } from "../core/hotload.ts";
import { ButtonEvent, DragEvent, KeyboardModifiers, MOUSE_BUTTON_NAMES, MousePanelEvent, PanelEvent, keyName, modifiersOf } from "./events.ts";
import { Input, InputState, PanelInputType, type InputPanel, type InputUiRouting } from "../input/input.ts";
import type { Panel } from "./panel.ts";

/** The hover pseudo-class bit (mirrors `PseudoClass` in panel.ts, which imports this module). */
const HOVER = 1;

/** The active pseudo-class bit. */
const ACTIVE = 2;

/** The intro pseudo-class bit. */
const INTRO = 8;

/** Mouse button slots tracked for presses: left, middle, right (engine keeps left > right > middle priority). */
const BUTTON_SLOTS = 3;

/** A queued pointer or wheel event, processed on the next UI frame. */
interface InputRecord {
  /** What happened. */
  kind: "down" | "up" | "wheel" | "double" | "cancel";
  /** DOM button index (0 left, 1 middle, 2 right). */
  button: number;
  /** The DOM element under the pointer at the time. */
  target: EventTarget | null;
  /** Wheel delta in notches (positive y scrolls down). */
  delta: Vector2;
  /** Modifier keys. */
  modifiers: KeyboardModifiers;
  /** True for touch release so sticky `:hover` clears right after the click dispatches. */
  clearHover?: boolean;
}

/** Drag tracking for one mouse button (the drag half of the engine `PanelInput.MouseButtonState`). */
interface DragState {
  /** The button is down. */
  held: boolean;
  /** The panel that gets the drag events (engine `DragTarget`), found at the press. */
  target: Panel | null;
  /** The cursor moved far enough that this is a drag, not a click. */
  dragged: boolean;
  /** Where on {@link target} the press was, plus its scroll offset, in screen pixels. */
  grabLocal: Vector2;
  /** Where on the screen the press was. */
  grabScreen: Vector2;
  /** The press's `onmousedown`: a handler stopping it keeps the press from turning into a drag. */
  downEvent: MousePanelEvent | null;
}

/** Pixels the cursor must move with a button held before a press becomes a drag (the engine's threshold). */
const DRAG_THRESHOLD = 5;

/** Plays a UI sound event by name; set by the game or the engine's audio (see {@link UISystem.soundPlayer}). */
export type UiSoundPlayer = (sound: string, panel: Panel) => void;

/** A root panel as the UI system sees it. */
interface RootLike extends Panel {
  /** Called once per frame before the tree ticks (scale, layout). */
  _beforeTick?(): void;
  /** The root draws in the world (a WorldPanel's), so it is not screen input. */
  readonly isWorldPanel?: boolean;
}

/**
 * Runs the UI (engine `UISystem`): ticks every root panel once per animation frame, routes the mouse and keyboard to
 * panels with the engine's rules (hover, press, click on the same panel, wheel, double click, focus), drives `:intro` and
 * deferred outro deletion, tooltips and `sound-in` / `sound-out`. Starts its own `requestAnimationFrame` loop when the
 * first root panel appears; tests turn {@link autoTick} off and call {@link frame}.
 */
class UISystemImpl {
  /** Frames run so far; panel box caches are valid for one frame. */
  frameNumber = 0;

  /** Run frames from requestAnimationFrame automatically. */
  autoTick = true;

  /** The cursor, in screen (viewport CSS) pixels. */
  readonly mouse = {
    /** Cursor position. */
    position: Vector2.zero,
    /** Movement since the previous UI frame. */
    delta: Vector2.zero,
    /** Smoothed movement per frame (engine `Mouse.Velocity`), what a drag scroll keeps moving with on release. */
    velocity: Vector2.zero,
    /** Whether the cursor is shown (not pointer-locked). */
    get visible(): boolean {
      return typeof document === "undefined" || document.pointerLockElement == null;
    },
  };

  /** Plays `sound-in` / `sound-out` and `Panel.playSound`; null plays nothing. */
  soundPlayer: UiSoundPlayer | null = null;

  /**
   * Called with the panel under the cursor on every mouse button press on the UI, before the press is dispatched
   * (engine `IGameInstanceDll.ClosePopups` from `PanelInput`): BasePopup sets it to close every popup outside the
   * one clicked.
   */
  closePopups: ((clickedOn: Panel | null) => void) | null = null;

  /** How long the cursor rests before a tooltip shows, seconds (game UI: immediately). */
  tooltipDelay = 0;

  /** After a tooltip closes, the next opens without delay for this long, seconds. */
  tooltipGrace = 0.5;

  /** Set while a throwaway panel is built to read a reloaded class's field defaults; it registers nowhere. */
  constructingTemplate = false;

  /** Bumped on every code hotload, so render trees match reloaded classes by name on their next build. */
  hotloadGeneration = 0;

  /** Root panels to tick. */
  private readonly roots = new Set<RootLike>();

  /** Panels whose class overrides `onLayout`. */
  private readonly layoutPanels = new Set<Panel>();

  /** The `ref Rect` holder handed to `onLayout`, reused. */
  private readonly layoutRect: { value: Rect } = { value: Rect.zero };

  /** Pending translate writes queued during `runLayouts` read phase so reads and writes never interleave. */
  private readonly pendingLayoutWrites: Array<{ panel: Panel; dx: number; dy: number }> = [];

  /** Cached result of `wantsMouseInput()` across screen roots, invalidated on tree/class/style changes. */
  private cachedWantsMouse = false;

  /** Whether {@link cachedWantsMouse} must be recomputed on the next frame. */
  private mouseInputDirty = true;

  /** Panels showing `:intro`, waiting for the frame after their first. */
  private intros: Panel[] = [];

  /** {@link frameNumber} when each intro panel was created. */
  private readonly introFrames = new WeakMap<Panel, number>();

  /** Panels playing their outro. */
  private readonly deleting: Panel[] = [];

  /** Panels whose state changed this frame, for sound rules. */
  private readonly soundCandidates = new Set<Panel>();

  /** Callbacks run after the panels tick each frame (ScenePanel renders, WorldPanel placement). */
  private readonly afterTickCallbacks = new Set<() => void>();

  /** The deepest panel under the cursor that takes input. */
  private hovered: Panel | null = null;

  /** The panel each mouse button was pressed on. */
  private readonly pressed: Array<Panel | null> = [null, null, null];

  /** Drag tracking per mouse button slot. */
  private readonly drags: DragState[] = [newDragState(), newDragState(), newDragState()];

  /** Panels still moving from a drag scroll's release. */
  private readonly scrolling = new Set<Panel>();

  /** Panels with `preferScrollToBottom` enabled, synced at the start of each frame while layout is clean. */
  private readonly scrollPinPanels = new Set<Panel>();

  /** The focused panel. */
  focused: Panel | null = null;

  /** The panel capturing the mouse (engine `Panel.MouseCapture`), see {@link setMouseCapture}. */
  mouseCapture: Panel | null = null;

  /** What the game's input binder asks about DOM targets (see {@link InputUiRouting}). */
  private readonly inputRouting: InputUiRouting = {
    isGameUi: (target) => typeof Element !== "undefined" && target instanceof Element && target.closest(".vast-ui-root, .vast-world-panel") !== null,
    panelAt: (target, x, y) => this.screenPanelAt(target as EventTarget | null, x, y),
    allowsWorldTouchOrbit: (target) => typeof Element !== "undefined" && target instanceof Element && target.closest(".sb-world-orbit, [data-sb-world-orbit]") !== null,
    cancelActiveTouch: () => this.cancelActiveTouch(),
  };

  /** Pointer and wheel events waiting for the frame. */
  private readonly inputQueue: InputRecord[] = [];

  /** The element last under the pointer (after skipping undrawn ancestors). */
  private pointerTarget: EventTarget | null = null;

  /** Raw DOM `pointermove` target waiting to be resolved once per frame inside `processInput`. */
  private rawPointerTarget: EventTarget | null = null;

  /** Last raw DOM target passed through {@link visibleTarget}, avoiding redundant ancestor `getComputedStyle` walks. */
  private lastVisibleRawTarget: EventTarget | null = null;

  /** Reusable scratch lists for batching `trackSound` reads before `switch` class writes in hover/active changes. */
  private readonly switchScratchA: Panel[] = [];
  private readonly switchScratchB: Panel[] = [];

  /** Elements found undrawn under the pointer (see {@link visibleTarget}), ignored by hit tests until drawn again. */
  private readonly undrawn = new Set<Element>();

  /** Whether the pointer moved since the last frame. */
  private pointerMoved = false;

  /** Cursor position at the previous frame. */
  private lastMouse = Vector2.zero;

  /** Whether DOM listeners are installed. */
  private listening = false;

  /** The pending animation frame, when the loop is running. */
  private rafHandle = 0;

  /** RealTime of the previous frame. */
  private lastFrameTime = 0;

  /** Tooltip: the panel whose tooltip is up or pending. */
  private tooltipOwner: Panel | null = null;

  /** Tooltip: the panel showing. */
  private tooltipPanel: Panel | null = null;

  /** Tooltip: when the cursor arrived on {@link tooltipOwner}. */
  private tooltipHoverStart = 0;

  /** Tooltip: when the last tooltip closed. */
  private tooltipLastHidden = -Infinity;

  /** Tooltip: a panel whose tooltip stays down until the cursor leaves it (after a click). */
  private tooltipSuppressed: Panel | null = null;

  /** Touch state: active primary touch pointer id (null when no touch is down). */
  private activeTouchId: number | null = null;

  /** Panel that received the active touch press, used to preserve taps on moving world markers. */
  private activeTouchPanel: Panel | null = null;

  /** Active touch coordinates by pointerId, used for two-finger pinch-to-wheel on UI panels. */
  private readonly activeTouches = new Map<number, { x: number; y: number }>();

  /** Previous inter-finger distance during a two-finger UI pinch. */
  private uiPinchDist = 0;

  /** Timer for synthesizing a right-click context menu on stationary touch long-press. */
  private longPressTimer: ReturnType<typeof setTimeout> | null = null;

  /** True after a touch long-press already fired a synthetic right-click, suppressing the release tap. */
  private longPressFired = false;

  /** Screen coordinates where the current touch press started. */
  private longPressStartX = 0;
  private longPressStartY = 0;

  /** Last completed touch tap info for synthesizing double-tap (`ondoubleclick`). */
  private lastTapAt = 0;
  private lastTapX = 0;
  private lastTapY = 0;
  private lastTapTarget: EventTarget | null = null;
  private lastTapPanel: Panel | null = null;

  /** True when the most recent pointer input came from a touchscreen (suppresses sticky hover and hover tooltips). */
  private lastPointerWasTouch = false;

  /** Estimated virtual keyboard height in CSS pixels (tracked via `window.visualViewport` when a text field is focused). */
  private _keyboardInset = 0;

  /**
   * Cancel any pending touch long-press right-click timer. Call from custom press-and-hold UI controls
   * (such as a radial action wheel) once their own hold gesture activates.
   */
  cancelLongPress(): void {
    if (this.longPressTimer !== null) {
      clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
  }

  /**
   * Abort the currently active UI touch press/hold without firing a click. Called when a touch starting over a
   * world marker transitions into 3D camera orbit or two-finger pinch-zoom.
   */
  cancelActiveTouch(): void {
    this.cancelLongPress();
    this.longPressFired = false;
    this.lastTapAt = 0;
    this.lastTapTarget = null;
    this.lastTapPanel = null;
    if (this.activeTouchId !== null) {
      this.activeTouchId = null;
      this.activeTouchPanel = null;
      this.queueInput("cancel", 0, null, Vector2.zero, KeyboardModifiers.None, true);
    }
  }

  /** Estimated virtual keyboard inset in CSS pixels (0 when closed or on desktop). */
  get keyboardInset(): number {
    return this._keyboardInset;
  }

  /** Recompute {@link keyboardInset} from `window.visualViewport` and the currently focused element. */
  refreshViewportMetrics(): void {
    syncScreenMetrics();
    if (typeof window === "undefined") {
      this._keyboardInset = 0;
      return;
    }

    const active = typeof document !== "undefined" ? document.activeElement : null;
    const isTextFocused = active instanceof HTMLElement && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable);
    const vv = window.visualViewport;
    if (isTextFocused && vv) {
      const inset = Math.max(0, Math.round(window.innerHeight - (vv.height + vv.offsetTop)));
      this._keyboardInset = inset > 60 ? inset : 0;
    } else {
      this._keyboardInset = 0;
    }
  }

  /** The window size in CSS pixels (engine `Screen.Size` for the UI). */
  get screenSize(): Vector2 {
    ensureScreenMetrics();
    return _screenSize;
  }

  /** The DOM element last under the pointer (rich text uses it to find the clicked link). */
  get pointerElement(): Element | null {
    return typeof Element !== "undefined" && this.pointerTarget instanceof Element ? this.pointerTarget : null;
  }

  /** The panel under the cursor, if any. */
  get hoveredPanel(): Panel | null {
    return this.hovered;
  }

  /** The panel the left (else right, else middle) button was pressed on. */
  get activePanel(): Panel | null {
    return this.pressed[0] ?? this.pressed[2] ?? this.pressed[1];
  }

  /** The tooltip panel showing, if any. */
  get currentTooltip(): Panel | null {
    return this.tooltipPanel;
  }

  /** @internal Mark the cached `wantsMouseInput()` result dirty so it is recomputed next frame. */
  markMouseInputDirty(): void {
    this.mouseInputDirty = true;
    this.lastVisibleRawTarget = null;
  }

  /** @internal Track a new panel for `:intro`. */
  panelCreated(panel: Panel): void {
    if (this.constructingTemplate)
      return;

    this.mouseInputDirty = true;
    this.intros.push(panel);
    this.introFrames.set(panel, this.frameNumber);
  }

  /** @internal Visit a panel's `onLayout` every frame. */
  trackLayout(panel: Panel): void {
    if (!this.constructingTemplate)
      this.layoutPanels.add(panel);
  }

  /**
   * After a code hotload: every panel rebuilds on its next tick, keeping its render tree so panels whose class was
   * reloaded move onto the new class in place instead of being recreated.
   */
  hotloaded(): void {
    this.mouseInputDirty = true;
    this.hotloadGeneration++;
    for (const root of this.roots)
      root._hotloaded();
  }

  /** @internal Register a root panel to tick every frame. */
  addRoot(root: Panel): void {
    this.roots.add(root as RootLike);
    this.mouseInputDirty = true;
    this.listen();
    this.ensureLoop();
  }

  /** @internal Stop ticking a root panel. */
  removeRoot(root: Panel): void {
    this.roots.delete(root as RootLike);
    this.mouseInputDirty = true;
    // Frames stop with the last root: nothing is left to want the mouse.
    if (this.roots.size === 0) {
      this.cachedWantsMouse = false;
      Input.uiWantsMouse = false;
      Input.mouseFocusPanel = null;
    }
  }

  /** Every root panel. */
  get rootPanels(): ReadonlySet<Panel> {
    return this.roots;
  }

  /** Run `callback` after the panels tick, every frame, until the returned function is called. */
  afterTick(callback: () => void): () => void {
    this.afterTickCallbacks.add(callback);
    return () => this.afterTickCallbacks.delete(callback);
  }

  /** @internal A panel's parent changed. */
  parentChanged(_panel: Panel, _old: Panel | null, _parent: Panel | null): void {
    this.mouseInputDirty = true;
  }

  /** @internal A panel's classes or pseudo-classes changed: check its sound rules this frame. */
  stateChanged(panel: Panel): void {
    this.mouseInputDirty = true;
    if (panel.soundState !== null)
      this.soundCandidates.add(panel);
  }

  /** @internal Keep stepping `panel`'s scroll velocity every frame until it stops. */
  trackScrollVelocity(panel: Panel): void {
    this.scrolling.add(panel);
  }

  /** Whether a drag (of a panel that wants drag events) is in progress. */
  get isDragging(): boolean {
    for (const drag of this.drags) {
      if (drag.dragged && drag.target)
        return true;
    }

    return false;
  }

  /**
   * Call off a drag in progress, as Escape does (engine `CancelDrag`): the dragged panel gets `ondragcancel` and
   * nothing is dropped. False when nothing was being dragged.
   */
  cancelDrag(): boolean {
    let cancelled = false;
    for (const drag of this.drags) {
      if (!drag.dragged || !drag.target)
        continue;

      if (drag.target.isValid)
        drag.target.createEvent(new DragEvent("ondragcancel", drag.target, drag.grabLocal, drag.grabScreen, this.mouse.position));
      resetDrag(drag, drag.held);
      cancelled = true;
    }

    return cancelled;
  }

  /** @internal Queue a panel's outro deletion (engine `AddDeferredDeletion`). */
  deferDeletion(panel: Panel): void {
    this.deleting.push(panel);
  }

  /** @internal Register or unregister a panel with `preferScrollToBottom` enabled. */
  _setScrollPin(panel: Panel, enabled: boolean): void {
    if (enabled)
      this.scrollPinPanels.add(panel);
    else
      this.scrollPinPanels.delete(panel);
  }

  /** @internal Forget a deleted panel everywhere. */
  panelDeleted(panel: Panel): void {
    this.mouseInputDirty = true;
    this.roots.delete(panel as RootLike);
    this.layoutPanels.delete(panel);
    this.scrollPinPanels.delete(panel);
    if (this.hovered === panel)
      this.hovered = null;
    for (let i = 0; i < BUTTON_SLOTS; i++)
      if (this.pressed[i] === panel) this.pressed[i] = null;
    if (this.focused === panel) {
      this.focused = null;
      this.updateKeyboardFocus();
    }
    if (this.mouseCapture === panel)
      this.setMouseCapture(panel, false);
    if (this.tooltipOwner === panel)
      this.tooltipOwner = null;
    if (this.tooltipPanel === panel)
      this.tooltipPanel = null;
    this.soundCandidates.delete(panel);
    this.scrolling.delete(panel);
    for (const drag of this.drags) {
      if (drag.target === panel)
        resetDrag(drag, drag.held);
    }
  }

  /**
   * Focus `panel`, or its nearest ancestor that accepts focus (engine `UISystem.SetFocus`). False when none does, which
   * leaves focus where it was.
   */
  setFocusOrAncestor(panel: Panel | null): boolean {
    for (let p = panel; p; p = p.parent) {
      if (p.acceptsFocus) {
        this.setFocus(p);
        return true;
      }
    }

    return false;
  }

  /** Move keyboard focus to `panel` (or clear it). */
  setFocus(panel: Panel | null): void {
    if (this.focused === panel)
      return;

    const old = this.focused;
    this.focused = panel;
    if (old && old.isValid) {
      this.trackSound(old);
      old._setFocused(false);
    }

    if (panel) {
      this.trackSound(panel);
      panel._setFocused(true);
    }

    this.updateKeyboardFocus();
  }

  /**
   * Start (`capture` true) or end `panel`'s mouse capture (engine `Panel.SetMouseCapture`). While captured the pointer is
   * locked to the panel, so the cursor stays put, and its movement reaches `Mouse.delta` and the game's
   * `Input.mouseDelta` (engine `InputContext.MouseCapture`).
   */
  setMouseCapture(panel: Panel, capture: boolean): void {
    if (capture) {
      this.mouseCapture = panel;
      Input.mouseCapture = true;
      if (typeof document !== "undefined" && document.pointerLockElement !== panel.element) {
        try {
          const request = panel.element.requestPointerLock?.() as unknown;
          if (request instanceof Promise)
            request.catch(() => {});
        } catch {
          // Without a user gesture the browser refuses: the capture still routes movement, the cursor stays free.
        }
      }

      return;
    }

    if (this.mouseCapture !== panel)
      return;

    this.mouseCapture = null;
    Input.mouseCapture = false;
    if (typeof document !== "undefined" && document.pointerLockElement === panel.element)
      document.exitPointerLock();
  }

  /** Tell the game's input who has the keyboard now (engine `KeyboardState` and `KeyboardFocusPanel`). */
  private updateKeyboardFocus(): void {
    const focused = this.focused;
    const state = focused !== null && focused.buttonInput !== PanelInputType.Game ? InputState.UI : InputState.Game;
    Input.updateInputFromUI(Input.uiWantsMouse, Input.mouseFocusPanel, Input.mouseCapture, state, focused);
  }

  /**
   * Drop focus from a panel that can no longer have it (engine `UISystem.TickFocus`): hidden, deleted, or no longer
   * accepting focus.
   */
  private tickFocus(): void {
    const focused = this.focused;
    if (focused !== null && (!focused.isValid || !focused.acceptsFocus || !focused.isVisible))
      this.setFocus(null);
  }

  /**
   * Report this frame's UI state to the game's input (engine `UISystem.UpdateInput` and
   * `InputContext.UpdateInputFromUI`): whether a visible screen panel wants the mouse (only asked while the cursor mode
   * is Auto, as only then does it matter), the screen panel under the cursor, mouse capture, and keyboard focus.
   */
  private updateInputContext(): void {
    let wantsMouse = false;
    if (Input.mouseVisibility === 0) {
      if (this.mouseInputDirty) {
        this.mouseInputDirty = false;
        let next = false;
        for (const root of this.roots) {
          if (!root.isWorldPanel && root.wantsMouseInput()) {
            next = true;
            break;
          }
        }
        this.cachedWantsMouse = next;
      }
      wantsMouse = this.cachedWantsMouse;
    }

    const hovered = this.hovered;
    const screenHovered = hovered !== null && hovered.isValid && !(hovered.findRootPanel() as RootLike | null)?.isWorldPanel ? hovered : null;
    const focused = this.focused;
    const keyboardState = focused !== null && focused.buttonInput !== PanelInputType.Game ? InputState.UI : InputState.Game;
    Input.updateInputFromUI(wantsMouse, screenHovered, this.mouseCapture !== null, keyboardState, focused);
  }

  /**
   * The screen panel the mouse is on for an event at `target`, (x, y) client pixels: what engine routes buttons by
   * (`Input.Hovered`). Undrawn panels are passed over as hit testing does, and world panels are not screen input.
   */
  private screenPanelAt(target: EventTarget | null, x: number, y: number): InputPanel | null {
    const visible = this.visibleTarget(target, x, y);
    if (typeof Element === "undefined" || !(visible instanceof Element) || visible.closest(".vast-world-panel"))
      return null;

    return this.uiPanelAt(visible);
  }

  /** Re-apply tokenized text after a language change. */
  languageChanged(): void {
    for (const root of this.roots)
      root.languageChanged();
  }

  /** Play a UI sound through {@link soundPlayer}. */
  playSound(sound: string, panel: Panel): void {
    try {
      this.soundPlayer?.(sound, panel);
    } catch (error) {
      Log.warning(`UI sound ${sound} failed`, error);
    }
  }

  /**
   * One UI frame (engine `UISystem.Simulate`): end last frame's intros, route input, tick every root, run deferred
   * deletions, sounds and tooltips, then the after-tick callbacks.
   */
  frame(): void {
    this.frameNumber++;
    const now = RealTime.now;
    this.lastFrameTime = now;

    // Sync `preferScrollToBottom` panels first while Blink's layout from the previous frame is clean,
    // avoiding forced synchronous reflows after `processInput()` mutates hover classes.
    if (this.scrollPinPanels.size > 0) {
      for (const panel of this.scrollPinPanels) {
        if (!panel.isValid || panel.isDeleting) {
          this.scrollPinPanels.delete(panel);
          continue;
        }
        if (panel.element.isConnected)
          panel._syncPreferScrollToBottom();
      }
    }

    this.endIntros();
    this.revealDrawn();
    this.processInput();
    this.tickFocus();
    this.updateInputContext();

    for (const root of this.roots) {
      try {
        root._beforeTick?.();
        root._tickInternal();
      } catch (error) {
        Log.error("UI root tick failed", error);
      }
    }

    this.runDeferredDeletion();
    this.stepScrollVelocities();
    this.runLayouts();
    this.updateTooltip();
    this.checkSounds();

    for (const callback of this.afterTickCallbacks) {
      try {
        callback();
      } catch (error) {
        Log.error("UI after-tick callback failed", error);
      }
    }
  }

  /** Start the animation frame loop if it should run. */
  private ensureLoop(): void {
    if (!this.autoTick || this.rafHandle !== 0 || typeof requestAnimationFrame === "undefined")
      return;

    const loop = () => {
      this.rafHandle = 0;
      if (!this.autoTick || this.roots.size === 0)
        return;

      this.rafHandle = requestAnimationFrame(loop);
      this.frame();
    };

    this.rafHandle = requestAnimationFrame(loop);
  }

  /** Take `:intro` off panels that have been drawn once (engine switches it off after their first layout). */
  private endIntros(): void {
    const intros = this.intros;
    if (intros.length === 0)
      return;

    let forced = false;
    const keep: Panel[] = [];
    for (const panel of intros) {
      if (!panel.isValid || !panel.hasIntro)
        continue;

      if ((this.introFrames.get(panel) ?? 0) >= this.frameNumber || !panel.element.isConnected) {
        // Not drawn yet: it keeps its intro until it is.
        keep.push(panel);
        continue;
      }

      if (!forced) {
        // The browser must have computed the intro styles for a transition to run from them.
        forced = true;
        void getComputedStyle(panel.element).opacity;
      }

      panel.switch(INTRO, false);
    }

    this.intros = keep;
  }

  /**
   * Call `onLayout` on the panels that override it with their laid out box (engine calls it during layout), and
   * apply any move as a CSS translate, so it shows in this frame's paint. Forces at most one layout.
   */
  private runLayouts(): void {
    if (this.layoutPanels.size === 0)
      return;

    // Phase 1 (READ): measure all panels that need layout and collect translate deltas before writing any styles,
    // avoiding interleaved layout read/write thrashing across panels.
    const writes = this.pendingLayoutWrites;
    writes.length = 0;
    const rect = this.layoutRect;
    for (const panel of this.layoutPanels) {
      const element = panel.element;
      if (!panel.isValid || panel.isDeleting || !element.isConnected || !panel._needsLayout)
        continue;

      const base = panel._layoutRect();
      if (!base)
        continue;

      const baseX = base.x;
      const baseY = base.y;
      rect.value = base;
      try {
        panel.onLayout(rect);
      } catch (error) {
        Log.error(`${panel.constructor.name}.onLayout failed`, error);
        continue;
      }

      const dx = rect.value.x - baseX;
      const dy = rect.value.y - baseY;
      if (dx !== panel.layoutOffsetX || dy !== panel.layoutOffsetY)
        writes.push({ panel, dx, dy });
    }

    // Phase 2 (WRITE): apply all translate offsets in a single batch.
    for (let i = 0; i < writes.length; i++) {
      const w = writes[i];
      w.panel._setLayoutOffset(w.dx, w.dy);
    }
    writes.length = 0;
  }

  /** Move panels still coasting after a drag scroll. */
  private stepScrollVelocities(): void {
    if (this.scrolling.size === 0)
      return;

    const delta = Math.min(RealTime.delta || 1 / 60, 0.1);
    for (const panel of this.scrolling) {
      if (!panel._stepScrollVelocity(delta))
        this.scrolling.delete(panel);
    }
  }

  /** Remove panels whose outro transitions have finished (engine `RunDeferredDeletion`). */
  private runDeferredDeletion(): void {
    const list = this.deleting;
    if (list.length === 0)
      return;

    // Check transitions across every pending deletion before removing any element from the DOM. Removing a sibling
    // shifts sibling-index() and invalidates styles, so interleaving getAnimations() with remove() causes O(N) style
    // recalculations and can trigger cascading transitions across a replaced list.
    const ready: Panel[] = [];
    for (let i = 0; i < list.length; i++) {
      const panel = list[i];
      if (!panel.isValid) {
        list.splice(i--, 1);
        continue;
      }

      if (panel.element.isConnected && panel.hasActiveTransitions)
        continue;

      list.splice(i--, 1);
      ready.push(panel);
    }

    for (let i = 0; i < ready.length; i++) {
      try {
        ready[i].delete(true);
      } catch (error) {
        Log.warning(`Exception while deferred-deleting ${ready[i]}`, error);
      }
    }
  }

  /** Install the DOM listeners that feed input to the UI. */
  private listen(): void {
    if (this.listening || typeof window === "undefined")
      return;

    this.listening = true;
    Input.uiRouting = this.inputRouting;
    const options = { capture: true } as const;

    window.addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch") {
        this.lastPointerWasTouch = true;
        this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });

        // Two-finger pinch over a UI panel (e.g. a 3D map scene) translates smoothly into onMouseWheel.
        // Skip when the 3D game viewport owns the pinch so crossing HUD widgets never injects stray UI scroll.
        if (this.activeTouches.size >= 2) {
          if (Input.touchPinching) {
            this.uiPinchDist = 0;
            return;
          }
          const iter = this.activeTouches.values();
          const a = iter.next().value!;
          const b = iter.next().value!;
          const dist = Math.hypot(b.x - a.x, b.y - a.y);
          if (this.uiPinchDist > 0) {
            const delta = dist - this.uiPinchDist;
            if (Math.abs(delta) > 0.25) {
              const midX = (a.x + b.x) * 0.5;
              const midY = (a.y + b.y) * 0.5;
              const hit = typeof document.elementFromPoint === "function" ? document.elementFromPoint(midX, midY) : e.target;
              const midTarget = this.visibleTarget(hit, midX, midY);
              if (this.uiPanelAt(midTarget)) {
                const wheelDelta = Math.max(-3.5, Math.min(3.5, -delta * 0.035));
                this.queueInput("wheel", 0, midTarget, new Vector2(0, wheelDelta), modifiersOf(e));
              }
            }
          }
          this.uiPinchDist = dist;
          return;
        }

        if (this.activeTouchId === null || e.pointerId !== this.activeTouchId)
          return;

        if (this.longPressTimer !== null && Math.hypot(e.clientX - this.longPressStartX, e.clientY - this.longPressStartY) > 12)
          this.cancelLongPress();
      } else {
        this.lastPointerWasTouch = false;
      }

      this.mouse.position = new Vector2(e.clientX, e.clientY);
      this.rawPointerTarget = e.target;
      this.pointerMoved = true;
    }, options);

    window.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "touch") {
        this.lastPointerWasTouch = true;
        Input.isTouch = true;
        this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (this.activeTouches.size >= 2) {
          // Second finger landed: switch to pinch mode and cancel any single-finger press/hold.
          this.cancelLongPress();
          if (this.activeTouchId !== null) {
            this.queueInput("cancel", 0, null, Vector2.zero, modifiersOf(e), true);
            this.activeTouchId = null;
            this.activeTouchPanel = null;
          }
          if (!Input.touchPinching) {
            const iter = this.activeTouches.values();
            const a = iter.next().value!;
            const b = iter.next().value!;
            this.uiPinchDist = Math.hypot(b.x - a.x, b.y - a.y);
          }
          return;
        }

        if (this.activeTouchId !== null && this.activeTouchId !== e.pointerId)
          return;

        this.activeTouchId = e.pointerId;
        this.longPressFired = false;
        this.longPressStartX = e.clientX;
        this.longPressStartY = e.clientY;
        this.mouse.position = new Vector2(e.clientX, e.clientY);
        const target = this.visibleTarget(e.target, e.clientX, e.clientY);
        const targetPanel = this.uiPanelAt(target);
        this.activeTouchPanel = targetPanel;
        this.pointerTarget = target;
        const modifiers = modifiersOf(e);
        this.queueInput("down", 0, target, Vector2.zero, modifiers);

        // Long-press on non-input UI panels synthesizes a right-click so context menus work on touchscreens.
        // Controls with their own hold gesture (e.g. RadialMenu) opt out via `data-sb-no-longpress`.
        const isTextField = target instanceof Element && target.closest("input, textarea") !== null;
        const skipsLongPress = target instanceof Element && target.closest(".sb-no-longpress, [data-sb-no-longpress]") !== null;
        if (!isTextField && !skipsLongPress && targetPanel) {
          this.cancelLongPress();
          const pressX = e.clientX;
          const pressY = e.clientY;
          this.longPressTimer = setTimeout(() => {
            this.longPressTimer = null;
            if (this.activeTouchId === null)
              return;
            this.longPressFired = true;
            this.mouse.position = new Vector2(pressX, pressY);
            const current = this.visibleTarget(target, pressX, pressY);
            this.queueInput("cancel", 0, null, Vector2.zero, modifiers, false);
            this.queueInput("down", 2, current, Vector2.zero, modifiers);
            this.queueInput("up", 2, current, Vector2.zero, modifiers, true);
          }, 460);
        }
        return;
      }

      this.lastPointerWasTouch = false;
      this.mouse.position = new Vector2(e.clientX, e.clientY);
      const target = this.visibleTarget(e.target, e.clientX, e.clientY);
      this.rawPointerTarget = e.target;
      this.lastVisibleRawTarget = e.target;
      this.pointerTarget = target;
      this.queueInput("down", e.button, target, Vector2.zero, modifiersOf(e));
    }, options);

    // A <button> takes native focus on mousedown, which blurs the TextEntry a click handler may just have focused
    // (Link in Chat from a context menu). engine buttons never take focus from a click (`Button.FocusOnClick` is false,
    // focus follows `UISystem.SetFocusFromClick`), so native focus stays where the UI system put it.
    window.addEventListener("mousedown", (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target && target.closest("button") && target.closest(".vast-ui-root") && !target.closest("input, textarea"))
        e.preventDefault();
    }, options);

    const endTouchPointer = (e: PointerEvent, cancelled: boolean) => {
      this.activeTouches.delete(e.pointerId);
      if (this.activeTouches.size < 2)
        this.uiPinchDist = 0;

      if (e.pointerId !== this.activeTouchId)
        return;

      this.cancelLongPress();
      const startPanel = this.activeTouchPanel;
      this.activeTouchId = null;
      this.activeTouchPanel = null;

      if (cancelled || this.longPressFired) {
        this.longPressFired = false;
        this.queueInput("cancel", 0, null, Vector2.zero, modifiersOf(e), true);
        return;
      }

      this.mouse.position = new Vector2(e.clientX, e.clientY);
      const travel = Math.hypot(e.clientX - this.longPressStartX, e.clientY - this.longPressStartY);
      let target = this.visibleTarget(e.target, e.clientX, e.clientY);
      let tappedPanel = this.uiPanelAt(target);
      const isMovingTarget = startPanel !== null && startPanel.isValid && startPanel.element.isConnected && startPanel.element.closest(".sb-moving-target, [data-sb-moving-target]") !== null;

      // Keep stationary thumb taps reliable on moving world markers even if the projected reticle drifted during the tap.
      if (travel <= 16 && isMovingTarget && tappedPanel !== startPanel) {
        target = startPanel.element;
        tappedPanel = startPanel;
      }

      const modifiers = modifiersOf(e);
      this.queueInput("up", 0, target, Vector2.zero, modifiers, true);

      // Synthesize double-tap -> ondoubleclick on touch UI panels (mobile browsers suppress dblclick under touch-action: none).
      const now = performance.now();
      if (travel <= 16 && tappedPanel) {
        const maxTapDrift = isMovingTarget ? 48 : 32;
        const samePanel = (this.lastTapPanel !== null && this.lastTapPanel === tappedPanel) || this.lastTapTarget === target;
        if (now - this.lastTapAt < 360 && Math.hypot(e.clientX - this.lastTapX, e.clientY - this.lastTapY) <= maxTapDrift && samePanel) {
          this.lastTapAt = 0;
          this.lastTapTarget = null;
          this.lastTapPanel = null;
          this.queueInput("double", 0, target, Vector2.zero, modifiers);
        } else {
          this.lastTapAt = now;
          this.lastTapX = e.clientX;
          this.lastTapY = e.clientY;
          this.lastTapTarget = target;
          this.lastTapPanel = tappedPanel;
        }
      } else {
        this.lastTapAt = 0;
        this.lastTapTarget = null;
        this.lastTapPanel = null;
      }
    };

    window.addEventListener("pointerup", (e) => {
      if (e.pointerType === "touch") {
        endTouchPointer(e, false);
        return;
      }

      this.mouse.position = new Vector2(e.clientX, e.clientY);
      this.queueInput("up", e.button, e.target, Vector2.zero, modifiersOf(e));
    }, options);

    window.addEventListener("pointercancel", (e) => {
      if (e.pointerType === "touch")
        endTouchPointer(e, true);
    }, options);

    window.addEventListener("dblclick", (e) => {
      if (e.button === 0)
        this.queueInput("double", 0, e.target, Vector2.zero, modifiersOf(e));
    }, options);

    window.addEventListener("wheel", (e) => {
      const panel = this.uiPanelAt(e.target);
      if (!panel)
        return;

      const scale = e.deltaMode === 1 ? 1 / 3 : e.deltaMode === 2 ? 1 : 1 / 100;
      if (this.wheelHandledByPanel(panel, e.deltaY))
        e.preventDefault();

      this.queueInput("wheel", 0, e.target, new Vector2(e.deltaX * scale, e.deltaY * scale), modifiersOf(e));
    }, { capture: true, passive: false });

    window.addEventListener("contextmenu", (e) => {
      if (this.uiPanelAt(e.target))
        e.preventDefault();
    }, options);

    // Engine has no native drag and drop: a press and move over UI is the panels' own drag (item drags, window drags,
    // drag scrolling). The browser would otherwise start dragging an image or selected text and cancel the pointer.
    window.addEventListener("dragstart", (e) => {
      const target = e.target instanceof Node && !(e.target instanceof Element) ? e.target.parentElement : e.target;
      if (this.uiPanelAt(target))
        e.preventDefault();
    }, options);

    window.addEventListener("keydown", (e) => this.keyboard(e, true), options);
    window.addEventListener("keyup", (e) => this.keyboard(e, false), options);

    const onViewportChange = () => this.refreshViewportMetrics();
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("orientationchange", onViewportChange);
    window.addEventListener("focusin", onViewportChange);
    window.addEventListener("focusout", onViewportChange);
    window.visualViewport?.addEventListener("resize", onViewportChange);
    window.visualViewport?.addEventListener("scroll", onViewportChange);
    this.refreshViewportMetrics();
  }

  /**
   * The element under the pointer that engine would hit: `PanelInput.CheckHover` skips a panel it does not draw
   * (`IsVisible`: opacity 0 or display none, unless a transition is running) together with its children, so a faded
   * out window never takes clicks meant for what is beneath it. The browser hits opacity-0 elements, so every undrawn
   * element from `target` up is marked `sb-invisible` (base.css drops its subtree from hit testing) and the point is
   * tested again. Marks are checked each frame and cleared once the panel draws again.
   */
  private visibleTarget(target: EventTarget | null, x: number, y: number): EventTarget | null {
    for (let attempt = 0; attempt < 4 && target instanceof Element; attempt++) {
      let marked = false;
      for (let e: Element | null = target; e && !e.classList.contains("vast-ui-root"); e = e.parentElement) {
        if (isUndrawn(e)) {
          e.classList.add("sb-invisible");
          this.undrawn.add(e);
          marked = true;
        }
      }

      if (!marked || typeof document.elementFromPoint !== "function") {
        if (marked)
          this.markMouseInputDirty();
        return target;
      }

      this.markMouseInputDirty();
      target = document.elementFromPoint(x, y);
    }

    return target;
  }

  /** Clear the marks of elements that are drawn again (or gone). */
  private revealDrawn(): void {
    if (this.undrawn.size === 0)
      return;

    let changed = false;
    for (const e of this.undrawn) {
      if (!e.isConnected || !isUndrawn(e)) {
        e.classList.remove("sb-invisible");
        this.undrawn.delete(e);
        changed = true;
      }
    }
    if (changed)
      this.markMouseInputDirty();
  }

  /** Queue a pointer event for the next frame. */
  private queueInput(kind: InputRecord["kind"], button: number, target: EventTarget | null, delta: Vector2, modifiers: KeyboardModifiers, clearHover = false): void {
    this.inputQueue.push({ kind, button, target, delta, modifiers, clearHover });
  }

  /** The UI panel for a DOM event target, or null when the target is not UI (the game canvas). */
  private uiPanelAt(target: EventTarget | null): Panel | null {
    if (!target || !(target instanceof Element) || !target.closest(".vast-ui-root, .vast-world-panel"))
      return null;

    return panelFromElement(target);
  }

  /**
   * Whether a panel along the chain from `panel` overrides `onMouseWheel` before a natively scrollable element
   * would take the wheel; then the browser's scroll is cancelled and the override gets it.
   */
  private wheelHandledByPanel(panel: Panel, deltaY: number): boolean {
    const base = basePanelPrototype;
    for (let p: Panel | null = panel; p; p = p.parent) {
      if (base && (p as { onMouseWheel: unknown }).onMouseWheel !== base.onMouseWheel)
        return true;

      const e = p.element;
      if (e.scrollHeight > e.clientHeight && (deltaY > 0 ? e.scrollTop < e.scrollHeight - e.clientHeight : e.scrollTop > 0)) {
        const overflow = getComputedStyle(e).overflowY;
        if (overflow === "auto" || overflow === "scroll")
          return false;
      }
    }

    return false;
  }

  /** Route a key to the focused panel as a ButtonEvent (engine `OnButtonEvent` / `OnButtonTyped`, `onescape`). */
  private keyboard(e: KeyboardEvent, pressed: boolean): void {
    if (pressed && e.key === "Escape" && this.cancelDrag())
      return;

    const focused = this.focused;
    if (!focused || !focused.isValid)
      return;

    // A panel redirecting its buttons to the game gets only the releases (engine `InputContext.OnButton`).
    if (pressed && focused.buttonInput === PanelInputType.Game)
      return;

    const name = keyName(e.key);
    const event = new ButtonEvent(name, pressed, modifiersOf(e));
    focused.onButtonEvent(event);
    if (pressed) {
      focused.onButtonTyped(event);
      if (name === "escape")
        focused.createEvent(new PanelEvent("onescape", focused));
    }
  }

  /** Route this frame's pointer input (engine `PanelInput.UpdateMouse`). */
  private processInput(): void {
    if (this.pointerMoved) {
      this.pointerMoved = false;
      const position = this.mouse.position;
      this.mouse.delta = position.sub(this.lastMouse);
      this.lastMouse = position;
      const raw = this.rawPointerTarget;
      if (raw !== this.lastVisibleRawTarget || this.undrawn.size > 0 || (raw instanceof Element && !raw.isConnected)) {
        this.lastVisibleRawTarget = raw;
        this.pointerTarget = this.visibleTarget(raw, position.x, position.y);
      }
      this.setHovered(this.uiPanelAt(this.pointerTarget));
      const receiver = this.activePanel ?? this.hovered;
      if (receiver)
        receiver.createEvent(new MousePanelEvent("onmousemove", receiver, "none"));
    } else if (this.mouse.delta !== Vector2.zero) {
      this.mouse.delta = Vector2.zero;
    }

    const delta = this.mouse.delta;
    const velocity = this.mouse.velocity;
    if (delta !== Vector2.zero || velocity !== Vector2.zero) {
      const next = new Vector2((velocity.x * 2 + delta.x) / 3, (velocity.y * 2 + delta.y) / 3);
      this.mouse.velocity = Math.abs(next.x) < 0.001 && Math.abs(next.y) < 0.001 ? Vector2.zero : next;
    }

    if (delta !== Vector2.zero)
      this.watchDrags();

    const queue = this.inputQueue;
    for (let i = 0; i < queue.length; i++) {
      const record = queue[i];
      const target = this.uiPanelAt(record.target);
      switch (record.kind) {
        case "down":
          this.setHovered(target);
          this.buttonDown(record.button, record.modifiers);
          break;
        case "up":
          this.setHovered(target);
          this.buttonUp(record.button, record.modifiers);
          if (record.clearHover) {
            this.setHovered(null);
            this.dismissTooltip();
          }
          break;
        case "cancel":
          this.cancelButton(record.button, record.modifiers);
          if (record.clearHover) {
            this.setHovered(null);
            this.dismissTooltip();
          }
          break;
        case "double":
          if (target) {
            const event = new MousePanelEvent("ondoubleclick", target, "mouseleft");
            event.clickCount = 2;
            event.keyboardModifiers = record.modifiers;
            target.createEvent(event);
          }
          break;
        case "wheel":
          target?.onMouseWheel(record.delta);
          break;
      }
    }

    queue.length = 0;
  }

  /**
   * The cursor moved: a press held on a panel that wants drag events becomes a drag once the cursor is more than 5
   * pixels from where it went down (`ondragstart`, after which the pressed panel gets its `onmouseup` and no click),
   * and every move after that is an `ondrag` (engine `MouseButtonState.Update`). A press whose `onmousedown` a handler
   * stopped never drags.
   */
  private watchDrags(): void {
    for (let slot = 0; slot < BUTTON_SLOTS; slot++) {
      const drag = this.drags[slot];
      const target = drag.target;
      if (!drag.held || !target || !drag.downEvent?.propagate)
        continue;

      if (!target.isValid) {
        resetDrag(drag, true);
        continue;
      }

      if (!drag.dragged) {
        const local = target.mousePosition.add(target.scrollOffset.mul(target.scaleToScreen));
        if (drag.grabLocal.sub(local).length <= DRAG_THRESHOLD)
          continue;

        drag.dragged = true;
        target.createEvent(new DragEvent("ondragstart", target, drag.grabLocal, drag.grabScreen, this.mouse.position));

        // Dragging, not clicking: the pressed panel lets go now and gets no click.
        const active = this.pressed[slot];
        this.pressed[slot] = null;
        if (active && active.isValid) {
          const name = drag.downEvent.button ?? "mouseleft";
          this.switchChain(active, ACTIVE, false, null);
          this.switchChain(active, HOVER, false, null);
          active.createEvent(new MousePanelEvent("onmouseup", active, name));
          active.onButtonEvent(new ButtonEvent(name, false));
          this.restoreActive();
        }
      }

      const event = new DragEvent("ondrag", target, drag.grabLocal, drag.grabScreen, this.mouse.position);
      event.mouseDelta = this.mouse.delta;
      target.createEvent(event);
    }
  }

  /** Panels still held by another button keep `:active` (engine `RestoreActive`). */
  private restoreActive(): void {
    for (let i = 0; i < BUTTON_SLOTS; i++) {
      const held = this.pressed[i];
      if (held && held.isValid)
        this.switchChain(held, ACTIVE, true, null);
    }
  }

  /** The panel under the cursor changed (engine `SetHovered`). */
  private setHovered(current: Panel | null): void {
    if (current === this.hovered)
      return;

    const old = this.hovered;
    const active = this.activePanel;
    const applyNewHover = current !== null && (active === null || active === current);

    // Phase 1 (READ): capture baseline sound states for both chains before mutating any classes,
    // preventing interleaved read-write-read-write style recalculations along the ancestor chain.
    const oldChain = this.switchScratchA;
    const newChain = this.switchScratchB;
    oldChain.length = 0;
    newChain.length = 0;
    if (old && old.isValid)
      this.collectAndTrackChain(old, HOVER, false, current, oldChain);
    if (applyNewHover)
      this.collectAndTrackChain(current, HOVER, true, null, newChain);

    // Phase 2 (WRITE): apply all pseudo-class switches together.
    for (let i = 0; i < oldChain.length; i++)
      oldChain[i].switch(HOVER, false);
    oldChain.length = 0;
    for (let i = 0; i < newChain.length; i++)
      newChain[i].switch(HOVER, true);
    newChain.length = 0;

    if (old && old.isValid)
      old.createEvent(new MousePanelEvent("onmouseout", old, "none"));

    this.hovered = current;
    if (current)
      current.createEvent(new MousePanelEvent("onmouseover", current, "none"));

    this.tooltipHovered(current);
  }

  /** A mouse button went down over the hovered panel. */
  private buttonDown(button: number, modifiers: KeyboardModifiers): void {
    this.dismissTooltip();
    const slot = slotOf(button);
    const hovered = this.hovered;
    if (slot < 0) {
      hovered?.onButtonEvent(new ButtonEvent(MOUSE_BUTTON_NAMES[button] ?? `mouse${button}`, true, modifiers));
      return;
    }

    this.pressed[slot] = hovered;
    // A press on the 3D world never reaches the engine's UI input (game popups dismiss themselves on world clicks).
    if (hovered)
      this.closePopups?.(hovered);
    const drag = this.drags[slot];
    resetDrag(drag, true);
    if (!hovered) {
      if (slot === 0)
        this.setFocus(null);
      return;
    }

    this.switchChain(hovered, ACTIVE, true, null);
    if (slot === 0 || slot === 2) {
      const target = hovered.findDragTarget();
      if (target) {
        drag.target = target;
        drag.grabLocal = target.mousePosition.add(target.scrollOffset.mul(target.scaleToScreen));
        drag.grabScreen = this.mouse.position;
      }
    }

    if (slot === 0)
      this.focusFromClick(hovered);

    const event = new MousePanelEvent("onmousedown", hovered, MOUSE_BUTTON_NAMES[button]);
    event.keyboardModifiers = modifiers;
    drag.downEvent = event;
    hovered.createEvent(event);
    hovered.onButtonEvent(new ButtonEvent(MOUSE_BUTTON_NAMES[button], true, modifiers));
  }

  /** Abort an active button press/drag (e.g. touch switched to pinch or long-press context menu) without firing a click. */
  private cancelButton(button: number, modifiers: KeyboardModifiers): void {
    const slot = slotOf(button);
    if (slot < 0)
      return;

    const drag = this.drags[slot];
    if (drag.dragged && drag.target && drag.target.isValid)
      drag.target.createEvent(new DragEvent("ondragend", drag.target, drag.grabLocal, drag.grabScreen, this.mouse.position));
    resetDrag(drag, false);

    const active = this.pressed[slot];
    if (!active || !active.isValid) {
      this.pressed[slot] = null;
      return;
    }

    const name = MOUSE_BUTTON_NAMES[button];
    const up = new MousePanelEvent("onmouseup", active, name);
    up.keyboardModifiers = modifiers;
    active.createEvent(up);
    this.switchChain(active, HOVER, false, null);
    this.switchChain(active, ACTIVE, false, null);
    active.onButtonEvent(new ButtonEvent(name, false, modifiers));
    this.pressed[slot] = null;
  }

  /** A mouse button came up: mouseup on the pressed panel, and a click when still over it (engine rules). */
  private buttonUp(button: number, modifiers: KeyboardModifiers): void {
    const slot = slotOf(button);
    if (slot < 0) {
      this.hovered?.onButtonEvent(new ButtonEvent(MOUSE_BUTTON_NAMES[button] ?? `mouse${button}`, false, modifiers));
      return;
    }

    const drag = this.drags[slot];
    if (drag.dragged && drag.target && drag.target.isValid)
      drag.target.createEvent(new DragEvent("ondragend", drag.target, drag.grabLocal, drag.grabScreen, this.mouse.position));
    resetDrag(drag, false);

    const active = this.pressed[slot];
    if (!active || !active.isValid) {
      this.pressed[slot] = null;
      return;
    }

    const name = MOUSE_BUTTON_NAMES[button];
    const up = new MousePanelEvent("onmouseup", active, name);
    up.keyboardModifiers = modifiers;
    active.createEvent(up);

    if (this.hovered === active) {
      const click = new MousePanelEvent(slot === 0 ? "onclick" : slot === 1 ? "onmiddleclick" : "onrightclick", active, name);
      click.keyboardModifiers = modifiers;
      active.createEvent(click);
    } else {
      this.switchChain(active, HOVER, false, this.hovered);
    }

    this.switchChain(active, ACTIVE, false, null);
    active.onButtonEvent(new ButtonEvent(name, false, modifiers));
    this.pressed[slot] = null;

    // Another button still held keeps its panel active.
    this.restoreActive();

    // Hover catches up with whatever is under the cursor now that nothing is pressed.
    if (this.hovered && this.activePanel === null)
      this.switchChain(this.hovered, HOVER, true, null);
  }

  /** Focus the first panel up from `panel` that takes focus on click, else clear focus. */
  private focusFromClick(panel: Panel): void {
    for (let p: Panel | null = panel; p; p = p.parent) {
      if (p.acceptsFocus && (p as Panel & { focusOnClick?: boolean }).focusOnClick !== false) {
        this.setFocus(p);
        return;
      }
    }

    this.setFocus(null);
  }

  /** Collect panels whose `flag` bit will change and read their baseline sound state before any DOM writes. */
  private collectAndTrackChain(panel: Panel, flag: number, state: boolean, unlessAncestorOf: Panel | null, out: Panel[]): void {
    for (let p: Panel | null = panel; p; p = p.parent) {
      if (unlessAncestorOf && unlessAncestorOf.isAncestor(p))
        continue;

      if (state === ((p.pseudoClass & flag) !== 0))
        continue;

      this.trackSound(p);
      out.push(p);
    }
  }

  /** Switch a pseudo-class on `panel` and its ancestors, skipping ancestors of `unlessAncestorOf`. */
  private switchChain(panel: Panel, flag: number, state: boolean, unlessAncestorOf: Panel | null): void {
    const chain = this.switchScratchA;
    chain.length = 0;
    this.collectAndTrackChain(panel, flag, state, unlessAncestorOf, chain);
    for (let i = 0; i < chain.length; i++)
      chain[i].switch(flag, state);
    chain.length = 0;
  }

  /** Start tracking a panel's sound rules before its state changes (reads the current values as the baseline). */
  private trackSound(panel: Panel): void {
    if (panel.soundState !== null || panel.hasIntro || !panel.element.isConnected)
      return;

    panel.soundState = readSounds(panel.element);
  }

  /** Play `sound-in` / `sound-out` for panels whose matching sound rule changed this frame. */
  private checkSounds(): void {
    if (this.soundCandidates.size === 0)
      return;

    for (const panel of this.soundCandidates) {
      const state = panel.soundState;
      if (!state || !panel.isValid || !panel.element.isConnected)
        continue;

      const next = readSounds(panel.element);
      if (next.in !== state.in && next.in !== "")
        this.playSound(soundName(next.in), panel);
      if (state.out !== "" && next.out !== state.out)
        this.playSound(soundName(state.out), panel);

      panel.soundState = next;
    }

    this.soundCandidates.clear();
  }

  /** Tooltip: the hovered panel changed; find the first ancestor with a tooltip (engine `TooltipSystem.SetHovered`). */
  private tooltipHovered(current: Panel | null): void {
    while (current && !current.hasTooltip)
      current = current.parent;

    if (current === this.tooltipOwner)
      return;

    this.hideTooltip(false);
    this.tooltipOwner = current;
    this.tooltipHoverStart = RealTime.now;
    if (this.tooltipSuppressed !== current)
      this.tooltipSuppressed = null;
  }

  /** Tooltip: a press takes the tooltip down until the cursor leaves the panel. */
  private dismissTooltip(): void {
    this.hideTooltip(false);
    this.tooltipSuppressed = this.tooltipOwner;
  }

  /** Tooltip: take it down. */
  private hideTooltip(immediate: boolean): void {
    const tooltip = this.tooltipPanel;
    if (!tooltip)
      return;

    this.tooltipPanel = null;
    this.tooltipLastHidden = RealTime.now;
    if (tooltip.isValid)
      tooltip.delete(immediate);
  }

  /** Tooltip: show, position and refresh (engine `TooltipSystem.Frame` with the root host). */
  private updateTooltip(): void {
    if (!this.mouse.visible || this.lastPointerWasTouch) {
      this.hideTooltip(false);
      this.tooltipOwner = null;
      return;
    }

    const owner = this.tooltipOwner;
    const tooltip = this.tooltipPanel;
    if (tooltip) {
      if (!owner || !owner.isValid || !owner.hasTooltip) {
        this.hideTooltip(false);
        return;
      }

      this.positionTooltip(tooltip);
      owner.updateTooltip(tooltip);
      return;
    }

    if (!owner || owner === this.tooltipSuppressed)
      return;

    if (!owner.isValid) {
      this.tooltipOwner = null;
      return;
    }

    const delay = RealTime.now - this.tooltipLastHidden < this.tooltipGrace ? 0 : this.tooltipDelay;
    if (RealTime.now - this.tooltipHoverStart < delay)
      return;

    const created = owner.createTooltipPanel();
    if (!created) {
      this.tooltipSuppressed = owner;
      return;
    }

    this.tooltipPanel = created;
    if (!created.parent)
      created.parent = owner.findRootPanel();

    this.positionTooltip(created);
  }

  /** Put the tooltip beside the cursor, kept on screen (the engine's `RootHost.UpdateTooltip`). */
  private positionTooltip(tooltip: Panel): void {
    const size = this.screenSize;
    const cursor = this.mouse.position;
    tooltip.setAbsolutePosition(cursor.x >= size.x * 0.7, cursor.y > size.y * 0.1, cursor, 20);
  }
}

/** The tracked slot for a DOM button (left 0, middle 1, right 2), or -1 for side buttons. */
function slotOf(button: number): number {
  return button >= 0 && button < BUTTON_SLOTS ? button : -1;
}

/** Drag tracking with nothing pressed. */
function newDragState(): DragState {
  return { held: false, target: null, dragged: false, grabLocal: Vector2.zero, grabScreen: Vector2.zero, downEvent: null };
}

/** Forget a drag; `held` says whether the button is still down. */
function resetDrag(drag: DragState, held: boolean): void {
  drag.held = held;
  drag.target = null;
  drag.dragged = false;
  drag.downEvent = null;
}

/** Read a panel element's current sound custom properties. */
function readSounds(element: HTMLElement): { in: string; out: string } {
  const style = getComputedStyle(element);
  return { in: normalizeSound(style.getPropertyValue("--sb-sound-in")), out: normalizeSound(style.getPropertyValue("--sb-sound-out")) };
}

/** A computed sound property as `name|rule`, or "" for none. */
function normalizeSound(value: string): string {
  const trimmed = value.trim().replace(/^(["'])(.*)\1$/, "$2");
  return trimmed === "none" ? "" : trimmed;
}

/** The sound name part of `name|rule`. */
function soundName(value: string): string {
  const bar = value.lastIndexOf("|");
  return bar >= 0 ? value.slice(0, bar) : value;
}

/** Panel lookup, injected by panel.ts to avoid a circular import at evaluation. */
let panelFromElement: (element: EventTarget) => Panel | null = () => null;

/** Panel.prototype, injected by panel.ts, to detect `onMouseWheel` overrides. */
let basePanelPrototype: { onMouseWheel: unknown } | null = null;

/** @internal Wire the Panel class in (called once by panel.ts). */
export function bindPanelClass(fromElement: (element: EventTarget) => Panel | null, prototype: { onMouseWheel: unknown }): void {
  panelFromElement = fromElement;
  basePanelPrototype = prototype;
}

/**
 * Whether `animation` is a running author CSS transition, ignoring engine-internal properties (`z-index` from
 * `sibling-index()` stacking and `--sb-*` layout flags) that engine never transitions under `transition: all`.
 */
export function isActiveUiTransition(animation: Animation): boolean {
  if (typeof CSSTransition !== "undefined" && !(animation instanceof CSSTransition))
    return false;

  if (animation.playState !== "running")
    return false;

  const property = (animation as { transitionProperty?: unknown }).transitionProperty;
  if (typeof property === "string" && (property === "z-index" || property.startsWith("--sb-")))
    return false;

  return true;
}

/**
 * Whether engine would leave an element's panel undrawn (`Styles.CalcVisible`): opacity 0 with no transition running
 * (`HasActiveTransitions` keeps a fading panel drawn). Display none never reaches a hit test.
 */
function isUndrawn(e: Element): boolean {
  if (getComputedStyle(e).opacity !== "0")
    return false;

  return typeof e.getAnimations !== "function" || !e.getAnimations().some((a) => isActiveUiTransition(a));
}

/** The UI system. */
export const UISystem = new UISystemImpl();

/** The cursor (engine `Mouse`): screen position, movement this frame and visibility. */
export const Mouse = {
  /** Cursor position in screen pixels. */
  get position(): Vector2 {
    return UISystem.mouse.position;
  },
  /** Cursor movement since the previous UI frame. */
  get delta(): Vector2 {
    return UISystem.mouse.delta;
  },
  /** Whether the cursor is visible (not pointer-locked). */
  get visible(): boolean {
    return UISystem.mouse.visible;
  },
};

/** Cached viewport dimensions and device media-query flags (updated on resize / orientationchange / media change). */
let _screenMetricsInit = false;
let _screenWidth = 1920;
let _screenHeight = 1080;
let _screenSize = new Vector2(1920, 1080);
let _isMobile = false;
let _isPortrait = false;
let _isLandscapeCompact = false;
let _coarsePointer = false;
let _touchDevice = false;
let _coarseMediaQuery: MediaQueryList | null = null;

/** Refresh cached viewport size and coarse-pointer / touch flags from `window`. */
function syncScreenMetrics(): void {
  if (typeof window === "undefined") {
    _screenWidth = 1920;
    _screenHeight = 1080;
    _screenSize = new Vector2(1920, 1080);
    _isMobile = false;
    _isPortrait = false;
    _isLandscapeCompact = false;
    _coarsePointer = false;
    _touchDevice = false;
    return;
  }

  const w = window.innerWidth;
  const h = window.innerHeight;
  if (w !== _screenWidth || h !== _screenHeight) {
    _screenWidth = w;
    _screenHeight = h;
    _screenSize = new Vector2(w, h);
  }
  _isMobile = Math.min(w, h) < 620 || w < 780;
  _isPortrait = h > w;
  _isLandscapeCompact = !_isPortrait && h < 560;
  _coarsePointer = window.matchMedia?.("(pointer: coarse)")?.matches === true;
  _touchDevice = _coarsePointer || (typeof navigator !== "undefined" && navigator.maxTouchPoints > 0 && Math.min(w, h) < 1024);
}

/** Lazily initialize cached screen metrics and attach resize / fullscreen / MediaQueryList listeners once. */
function ensureScreenMetrics(): void {
  if (_screenMetricsInit)
    return;
  if (typeof window === "undefined")
    return;

  _screenMetricsInit = true;
  _coarseMediaQuery = window.matchMedia?.("(pointer: coarse)") ?? null;
  syncScreenMetrics();
  window.addEventListener("resize", syncScreenMetrics, { passive: true });
  window.addEventListener("orientationchange", syncScreenMetrics, { passive: true });
  window.visualViewport?.addEventListener("resize", syncScreenMetrics, { passive: true });
  if (typeof document !== "undefined")
    document.addEventListener("fullscreenchange", syncScreenMetrics, { passive: true });
  if (_coarseMediaQuery) {
    if (typeof _coarseMediaQuery.addEventListener === "function")
      _coarseMediaQuery.addEventListener("change", syncScreenMetrics);
    else if (typeof _coarseMediaQuery.addListener === "function")
      _coarseMediaQuery.addListener(syncScreenMetrics);
  }
}

/** The window (engine `Screen`): size in screen pixels and responsive device queries. */
export const Screen = {
  /** Re-read viewport dimensions and device media-query flags immediately (for tests or manual sync). */
  refresh(): void {
    ensureScreenMetrics();
    syncScreenMetrics();
  },
  /** Width and height. */
  get size(): Vector2 {
    return UISystem.screenSize;
  },
  /** Width. */
  get width(): number {
    ensureScreenMetrics();
    return _screenWidth;
  },
  /** Height. */
  get height(): number {
    ensureScreenMetrics();
    return _screenHeight;
  },
  /** Width over height. */
  get aspect(): number {
    ensureScreenMetrics();
    return _screenWidth / Math.max(1, _screenHeight);
  },
  /** True on compact phone/small-tablet viewports. */
  get isMobile(): boolean {
    ensureScreenMetrics();
    return _isMobile;
  },
  /** True when height exceeds width. */
  get isPortrait(): boolean {
    ensureScreenMetrics();
    return _isPortrait;
  },
  /** True on landscape phone viewports (wide aspect, compact height). */
  get isLandscapeCompact(): boolean {
    ensureScreenMetrics();
    return _isLandscapeCompact;
  },
  /** True when the active input device is touch / coarse pointer. */
  get isTouch(): boolean {
    if (Input.isTouch)
      return true;
    ensureScreenMetrics();
    return _touchDevice;
  },
  /** Estimated virtual keyboard height in CSS pixels (0 when closed). */
  get keyboardInset(): number {
    return UISystem.keyboardInset;
  },
  /** True when a mobile virtual keyboard is currently occupying viewport space. */
  get isKeyboardOpen(): boolean {
    return UISystem.keyboardInset > 100;
  },
};

if (typeof window !== "undefined")
  Hotload.listen(() => UISystem.hotloaded());
