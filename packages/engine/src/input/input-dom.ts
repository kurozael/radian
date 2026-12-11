import { InputImpl } from "./input.ts";
import { Mouse } from "./mouse.ts";

/** DOM `KeyboardEvent.code` to the engine key names used in Input.config (lowercase). */
function keyName(code: string): string {
  if (code.startsWith("Key"))
    return code.slice(3).toLowerCase();

  if (code.startsWith("Digit"))
    return code.slice(5);

  if (code.startsWith("Numpad"))
    return `kp_${code.slice(6).toLowerCase()}`;

  if (/^F\d+$/.test(code))
    return code.toLowerCase();

  switch (code) {
    case "Space": return "space";
    case "ShiftLeft": case "ShiftRight": return "shift";
    case "ControlLeft": case "ControlRight": return "ctrl";
    case "AltLeft": case "AltRight": return "alt";
    case "Enter": return "enter";
    case "Tab": return "tab";
    case "Escape": return "escape";
    case "Backspace": return "backspace";
    case "Delete": return "del";
    case "Insert": return "ins";
    case "Home": return "home";
    case "End": return "end";
    case "PageUp": return "pgup";
    case "PageDown": return "pgdn";
    case "ArrowUp": return "uparrow";
    case "ArrowDown": return "downarrow";
    case "ArrowLeft": return "leftarrow";
    case "ArrowRight": return "rightarrow";
    case "Backquote": return "`";
    case "Minus": return "-";
    case "Equal": return "=";
    case "BracketLeft": return "[";
    case "BracketRight": return "]";
    case "Semicolon": return "semicolon";
    case "Quote": return "'";
    case "Comma": return ",";
    case "Period": return ".";
    case "Slash": return "/";
    case "Backslash": return "\\";
    case "CapsLock": return "capslock";
    default: return code.toLowerCase();
  }
}

/** Map Numpad0..Numpad9 to their matching top-row digit key so hotbar bindings work on numpad too. */
function numpadDigitAlias(code: string): string | null {
  return /^Numpad[0-9]$/.test(code) ? code.slice(6) : null;
}

/** Mouse button index (DOM `MouseEvent.button`) to the engine key names. */
const MOUSE_NAMES = ["mouse1", "mouse3", "mouse2", "mouse4", "mouse5"];

/** Whether keyboard events aimed at `target` belong to a text field rather than the game. */
function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName)
    return false;

  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable;
}

/** the engine key name of a DOM mouse button. */
function mouseName(button: number): string {
  return MOUSE_NAMES[button] ?? `mouse${button + 1}`;
}

/**
 * The browser's {@link InputImpl.binder}: keys, mouse buttons, movement and the wheel from the window, routed between
 * the game and its UI by the input context's rules (engine `InputRouter`): see {@link InputImpl._mouseButton}. A press
 * or wheel counts when it lands on the attached element or on the game's UI drawn over it (which, in the browser, sits
 * beside the canvas rather than inside it); the UI runtime then says which panel it is on. Installed by
 * `@radianengine/engine/client`.
 */
export function bindDomInput(input: InputImpl, target: unknown): () => void {
  const element = target as HTMLElement;
  input.isTouch = window.matchMedia?.("(pointer: coarse)")?.matches === true || (navigator.maxTouchPoints > 0 && window.innerWidth < 1024);

  /** Whether a pointer event at `node` is on the game view: the element itself or the game's UI over it. */
  const inView = (node: EventTarget | null): boolean => {
    if (!(node instanceof Node))
      return false;

    return element.contains(node) || (input.uiRouting?.isGameUi(node) ?? false);
  };

  /** Refresh the panel under the cursor for an event (engine keeps the hovered panel as `MouseFocusPanel`). */
  const refreshMouseFocus = (e: MouseEvent): void => {
    input.mouseFocusPanel = input.uiRouting?.panelAt(e.target, e.clientX, e.clientY) ?? null;
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const key = keyName(e.code);
    const alias = numpadDigitAlias(e.code);
    const typing = isTypingTarget(e.target);
    // A key held from before keyboard focus moved types nothing into the newly focused field until it comes up.
    const blockedPrimary = input._key(key, true, typing);
    const blockedAlias = alias !== null ? input._key(alias, true, typing) : false;
    if (blockedPrimary || blockedAlias) {
      if (e.key.length === 1)
        e.preventDefault();
      return;
    }

    if (typing)
      return;

    if (key === "tab" || key === "space" || (key === "s" && e.ctrlKey))
      e.preventDefault();
  };

  const onKeyUp = (e: KeyboardEvent) => {
    input._key(keyName(e.code), false);
    const alias = numpadDigitAlias(e.code);
    if (alias !== null)
      input._key(alias, false);
  };

  /** Timestamp of the last touch event, used to ignore browser-synthesized compatibility mouse events. */
  let lastTouchAt = -Infinity;

  /** Active single-finger canvas touch state (orbit drag vs tap / double-tap). */
  let canvasTouchId: number | null = null;
  /** Touch started on a world marker that may transition to 3D camera orbit if dragged before RadialMenu opens. */
  let deferredOrbitTouchId: number | null = null;
  let touchStartX = 0;
  let touchStartY = 0;
  let touchLastX = 0;
  let touchLastY = 0;
  let touchStartAt = 0;
  let touchOrbiting = false;
  let pendingTapTimer: ReturnType<typeof setTimeout> | null = null;
  let lastCanvasTapStartAt = -Infinity;
  let lastCanvasTapX = 0;
  let lastCanvasTapY = 0;
  let pendingSecondTap = false;

  /** Active two-finger pinch state over the 3D canvas. */
  let pinchActive = false;
  let pinchIdA: number | null = null;
  let pinchIdB: number | null = null;
  let pinchLastDist = 0;

  /** Find a touch in `list` by its pointer identifier. */
  const findTouch = (list: TouchList, id: number | null): Touch | null => {
    if (id === null)
      return null;
    for (let i = 0; i < list.length; i++) {
      if (list[i].identifier === id)
        return list[i];
    }
    return null;
  };

  /** Cached viewport origin of `element`, refreshed on resize/scroll instead of calling getBoundingClientRect on every mousemove. */
  let cachedRectLeft = 0;
  let cachedRectTop = 0;
  let rectDirty = true;
  const markRectDirty = () => { rectDirty = true; };
  const rectObserver = typeof ResizeObserver === "function" ? new ResizeObserver(markRectDirty) : null;
  rectObserver?.observe(element);

  /** Sync Input.mousePosition in CSS pixels so Mouse.position agrees with Screen.size, Panel.box, and CameraComponent.screenSize at any renderScale or DPR. */
  const syncPointerPos = (clientX: number, clientY: number, dx: number, dy: number): void => {
    if (rectDirty || rectObserver === null) {
      const rect = element.getBoundingClientRect();
      cachedRectLeft = rect.left;
      cachedRectTop = rect.top;
      if (rectObserver !== null)
        rectDirty = false;
    }
    input._mouseMove(dx, dy, clientX - cachedRectLeft, clientY - cachedRectTop);
    Mouse.pixelScale = 1;
  };

  /** Release any pending synthetic tap pulse immediately so rapid double-taps are never swallowed. */
  const flushPendingTap = (): void => {
    if (pendingTapTimer !== null) {
      clearTimeout(pendingTapTimer);
      pendingTapTimer = null;
      input._mouseButton("mouse1", false);
    }
  };

  /** Release any active touch orbit state cleanly. */
  const endTouchOrbit = (): void => {
    if (touchOrbiting) {
      touchOrbiting = false;
      input.touchOrbit = false;
      input._mouseButton("mouse2", false);
    }
    canvasTouchId = null;
    deferredOrbitTouchId = null;
  };

  /** End two-finger 3D pinch cleanly without triggering any orbit jump or tap. */
  const endPinch = (): void => {
    pinchActive = false;
    input.touchPinching = false;
    pinchIdA = null;
    pinchIdB = null;
    pinchLastDist = 0;
  };

  const onMouseDown = (e: MouseEvent) => {
    if (performance.now() - lastTouchAt < 650)
      return;
    if (!inView(e.target))
      return;

    input.isTouch = false;
    refreshMouseFocus(e);
    input._mouseButton(mouseName(e.button), true);
  };

  const onMouseUp = (e: MouseEvent) => {
    if (performance.now() - lastTouchAt < 650)
      return;
    input._mouseButton(mouseName(e.button), false);
  };

  const onMouseMove = (e: MouseEvent) => {
    if (performance.now() - lastTouchAt < 650)
      return;
    syncPointerPos(e.clientX, e.clientY, e.movementX, e.movementY);
  };

  const onTouchStart = (e: TouchEvent) => {
    lastTouchAt = performance.now();
    input.isTouch = true;
    flushPendingTap();

    // Two-finger pinch on the 3D canvas (or over world markers) zooms without moving UI or triggering page zoom.
    if (e.touches.length >= 2) {
      if (pinchActive) {
        e.preventDefault();
        return;
      }
      const a = e.touches[0];
      const b = e.touches[1];
      const midX = (a.clientX + b.clientX) * 0.5;
      const midY = (a.clientY + b.clientY) * 0.5;
      const hitTarget = (typeof document.elementFromPoint === "function" ? document.elementFromPoint(midX, midY) : null) ?? e.target;
      const panel = input.uiRouting?.panelAt(hitTarget, midX, midY) ?? null;
      const markerEligible = panel !== null && input.uiRouting?.allowsWorldTouchOrbit?.(hitTarget) === true;
      const canWorldPinch = !input.touchOrbitBlocked && (canvasTouchId !== null || deferredOrbitTouchId !== null || ((!panel || markerEligible) && inView(e.target)));
      if (canWorldPinch) {
        endTouchOrbit();
        input.uiRouting?.cancelActiveTouch?.();
        pinchActive = true;
        input.touchPinching = true;
        pinchIdA = a.identifier;
        pinchIdB = b.identifier;
        pinchLastDist = Math.max(10, Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY));
        input.mouseFocusPanel = null;
        syncPointerPos(midX, midY, 0, 0);
        e.preventDefault();
      }
      return;
    }

    if (e.touches.length !== 1 || !inView(e.target))
      return;

    const touch = e.touches[0];
    const panel = input.uiRouting?.panelAt(e.target, touch.clientX, touch.clientY) ?? null;
    input.mouseFocusPanel = panel;
    syncPointerPos(touch.clientX, touch.clientY, 0, 0);

    // UI panels receive touch via PointerEvents in UISystem. World markers allow seamless drag-to-orbit before
    // RadialMenu opens, while regular HUD/window panels keep their own touch gestures untouched.
    if (panel) {
      if (!input.touchOrbitBlocked && input.uiRouting?.allowsWorldTouchOrbit?.(e.target) === true) {
        deferredOrbitTouchId = touch.identifier;
        canvasTouchId = null;
        touchStartX = touchLastX = touch.clientX;
        touchStartY = touchLastY = touch.clientY;
        touchStartAt = lastTouchAt;
        touchOrbiting = false;
      }
      return;
    }

    canvasTouchId = touch.identifier;
    deferredOrbitTouchId = null;
    touchStartX = touchLastX = touch.clientX;
    touchStartY = touchLastY = touch.clientY;
    touchStartAt = lastTouchAt;
    touchOrbiting = false;
    // Measure double-tap cadence from touchstart so finger hold duration on tap 2 never swallows double-tap-to-fly.
    pendingSecondTap =
      lastTouchAt - lastCanvasTapStartAt <= 550 &&
      Math.hypot(touch.clientX - lastCanvasTapX, touch.clientY - lastCanvasTapY) <= 56;
    endPinch();
    e.preventDefault();
  };

  const onTouchMove = (e: TouchEvent) => {
    lastTouchAt = performance.now();

    if (pinchActive) {
      if (e.touches.length < 2) {
        endPinch();
        if (e.touches.length === 1)
          syncPointerPos(e.touches[0].clientX, e.touches[0].clientY, 0, 0);
        return;
      }

      let a = findTouch(e.touches, pinchIdA);
      let b = findTouch(e.touches, pinchIdB);
      if (!a || !b) {
        // Finger set changed (e.g. 3rd finger lifted): re-anchor smoothly with zero jump.
        a = e.touches[0];
        b = e.touches[1];
        pinchIdA = a.identifier;
        pinchIdB = b.identifier;
        pinchLastDist = Math.max(10, Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY));
        syncPointerPos((a.clientX + b.clientX) * 0.5, (a.clientY + b.clientY) * 0.5, 0, 0);
        e.preventDefault();
        return;
      }

      const dist = Math.max(10, Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY));
      const diff = dist - pinchLastDist;
      if (Math.abs(diff) > 0.25) {
        const wheel = Math.max(-3.5, Math.min(3.5, Math.log(dist / pinchLastDist) * 10.5));
        pinchLastDist = dist;
        input.mouseFocusPanel = null;
        input._wheel(0, wheel);
      }
      syncPointerPos((a.clientX + b.clientX) * 0.5, (a.clientY + b.clientY) * 0.5, 0, 0);
      e.preventDefault();
      return;
    }

    if (deferredOrbitTouchId !== null) {
      const touch = findTouch(e.touches, deferredOrbitTouchId);
      if (!touch)
        return;

      // Always keep Mouse.position live during marker/RadialMenu touch drags.
      syncPointerPos(touch.clientX, touch.clientY, 0, 0);
      if (input.touchOrbitBlocked) {
        deferredOrbitTouchId = null;
        return;
      }

      const travel = Math.hypot(touch.clientX - touchStartX, touch.clientY - touchStartY);
      if (travel >= 14) {
        // Immediate drag off a world marker before RadialMenu matures transitions cleanly into 3D camera orbit.
        input.uiRouting?.cancelActiveTouch?.();
        canvasTouchId = deferredOrbitTouchId;
        deferredOrbitTouchId = null;
        touchLastX = touch.clientX;
        touchLastY = touch.clientY;
        touchOrbiting = true;
        input.touchOrbit = true;
        input.mouseFocusPanel = null;
        input._mouseButton("mouse2", true);
        e.preventDefault();
      }
      return;
    }

    if (canvasTouchId === null) {
      // Keep Input.mousePosition (and Mouse.position) live for UI controls like RadialMenu drag-and-release
      // without injecting phantom camera deltas.
      if (e.touches.length === 1)
        syncPointerPos(e.touches[0].clientX, e.touches[0].clientY, 0, 0);
      return;
    }

    const touch = findTouch(e.touches, canvasTouchId);
    if (!touch)
      return;

    const dx = touch.clientX - touchLastX;
    const dy = touch.clientY - touchLastY;
    touchLastX = touch.clientX;
    touchLastY = touch.clientY;

    if (!touchOrbiting) {
      const travel = Math.hypot(touch.clientX - touchStartX, touch.clientY - touchStartY);
      const orbitThreshold = pendingSecondTap ? 12 : 8;
      if (travel >= orbitThreshold) {
        touchOrbiting = true;
        pendingSecondTap = false;
        input.touchOrbit = true;
        input.mouseFocusPanel = null;
        input._mouseButton("mouse2", true);
      }
    }

    // Scale touch drag delta slightly so a single thumb swipe orbits comfortably across 180+ degrees.
    syncPointerPos(touch.clientX, touch.clientY, touchOrbiting ? dx * 1.45 : dx, touchOrbiting ? dy * 1.45 : dy);
    e.preventDefault();
  };

  const onTouchEnd = (e: TouchEvent) => {
    lastTouchAt = performance.now();

    if (pinchActive) {
      if (e.touches.length < 2) {
        endPinch();
        canvasTouchId = null;
        deferredOrbitTouchId = null;
        if (e.touches.length === 1)
          syncPointerPos(e.touches[0].clientX, e.touches[0].clientY, 0, 0);
      } else if (!findTouch(e.touches, pinchIdA) || !findTouch(e.touches, pinchIdB)) {
        const a = e.touches[0];
        const b = e.touches[1];
        pinchIdA = a.identifier;
        pinchIdB = b.identifier;
        pinchLastDist = Math.max(10, Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY));
      }
      return;
    }

    if (deferredOrbitTouchId !== null) {
      if (findTouch(e.changedTouches, deferredOrbitTouchId))
        deferredOrbitTouchId = null;
      return;
    }

    if (canvasTouchId === null)
      return;

    const ended = findTouch(e.changedTouches, canvasTouchId);
    if (!ended)
      return;

    const wasOrbiting = touchOrbiting;
    const wasSecondTap = pendingSecondTap;
    const startedAt = touchStartAt;
    const elapsed = lastTouchAt - startedAt;
    pendingSecondTap = false;
    endTouchOrbit();

    // Quick stationary tap on open space synthesizes a left-click pulse (supports tap-clear & double-tap-to-fly).
    if (!wasOrbiting && elapsed < 420 && !input.touchOrbitBlocked) {
      if (wasSecondTap) {
        lastCanvasTapStartAt = -Infinity;
      } else {
        lastCanvasTapStartAt = startedAt;
        lastCanvasTapX = ended.clientX;
        lastCanvasTapY = ended.clientY;
      }
      flushPendingTap();
      input.mouseFocusPanel = null;
      syncPointerPos(ended.clientX, ended.clientY, 0, 0);
      input._mouseButton("mouse1", true);
      pendingTapTimer = setTimeout(() => {
        pendingTapTimer = null;
        input._mouseButton("mouse1", false);
      }, 32);
    } else {
      lastCanvasTapStartAt = -Infinity;
    }
  };

  const onTouchCancel = () => {
    lastTouchAt = performance.now();
    flushPendingTap();
    endPinch();
    endTouchOrbit();
  };

  const onWheel = (e: WheelEvent) => {
    if (!inView(e.target))
      return;

    refreshMouseFocus(e);
    const scale = e.deltaMode === 1 ? 1 : e.deltaMode === 2 ? 10 : 1 / 100;
    input._wheel(e.deltaX * scale, -e.deltaY * scale);
  };

  const onBlur = () => {
    flushPendingTap();
    endPinch();
    endTouchOrbit();
    input._blur();
  };
  const onFocus = () => input._windowActivated();
  const onContextMenu = (e: Event) => e.preventDefault();

  // Capture phase: the UI may stop a press from bubbling (the editor keeps the viewport's own handlers off panels),
  // but routing, not bubbling, decides what the game sees.
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);
  window.addEventListener("blur", onBlur);
  window.addEventListener("focus", onFocus);
  window.addEventListener("mousedown", onMouseDown, { capture: true });
  window.addEventListener("mouseup", onMouseUp);
  window.addEventListener("mousemove", onMouseMove);
  window.addEventListener("touchstart", onTouchStart, { capture: true, passive: false });
  window.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
  window.addEventListener("touchend", onTouchEnd, { capture: true });
  window.addEventListener("touchcancel", onTouchCancel, { capture: true });
  window.addEventListener("wheel", onWheel, { capture: true, passive: true });
  window.addEventListener("resize", markRectDirty, { passive: true });
  window.addEventListener("scroll", markRectDirty, { capture: true, passive: true });
  element.addEventListener("contextmenu", onContextMenu);

  input.pointerLock = {
    lock: () => void element.requestPointerLock?.(),
    unlock: () => {
      if (document.pointerLockElement)
        document.exitPointerLock();
    },
    get locked() {
      return document.pointerLockElement === element;
    },
  };

  return () => {
    flushPendingTap();
    endPinch();
    endTouchOrbit();
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("keyup", onKeyUp);
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("mousedown", onMouseDown, { capture: true });
    window.removeEventListener("mouseup", onMouseUp);
    window.removeEventListener("mousemove", onMouseMove);
    window.removeEventListener("touchstart", onTouchStart, { capture: true });
    window.removeEventListener("touchmove", onTouchMove, { capture: true });
    window.removeEventListener("touchend", onTouchEnd, { capture: true });
    window.removeEventListener("touchcancel", onTouchCancel, { capture: true });
    window.removeEventListener("wheel", onWheel, { capture: true });
    window.removeEventListener("resize", markRectDirty);
    window.removeEventListener("scroll", markRectDirty, { capture: true });
    rectObserver?.disconnect();
    element.removeEventListener("contextmenu", onContextMenu);
    input.pointerLock = null;
  };
}

InputImpl.binder = bindDomInput;
