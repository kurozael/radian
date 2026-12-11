// @vitest-environment happy-dom
/** @jsxImportSource @radianengine/engine */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Panel, PanelInputType, RootPanel, TextEntry, UISystem, type MousePanelEvent } from "../ui/index.ts";
import { GameRootPanel, computeResponsiveScale } from "../ui/screen-panel.ts";
import { Input } from "./input.ts";
import { bindDomInput } from "./input-dom.ts";
import { Mouse } from "./mouse.ts";

/** The game view the binder is attached to. */
let canvas: HTMLCanvasElement;

/** A screen UI root over the canvas, beside it in the document as in the client. */
let root: RootPanel;

/** Undoes the binder's listeners. */
let unbind: () => void;

beforeEach(() => {
  UISystem.autoTick = false;
  document.body.innerHTML = "";
  canvas = document.createElement("canvas");
  document.body.appendChild(canvas);
  root = new RootPanel();
  root.mount(document.body);
  unbind = bindDomInput(Input, canvas);
  Input.mouseVisibility = 1;
  Input.beginFrame();
});

afterEach(() => {
  unbind();
  Input._blur();
  Input.endFrame();
  Input.mouseVisibility = 0;
  UISystem.setFocus(null);
  root.delete(true);
});

/** Run a UI frame. */
function frame(): void {
  UISystem.frame();
}

/** Press and release the left button on `target` as the browser does: pointer then mouse events. */
function press(target: Element, type: "down" | "up"): void {
  target.dispatchEvent(new PointerEvent(`pointer${type}`, { bubbles: true, button: 0, clientX: 5, clientY: 5 }));
  target.dispatchEvent(new MouseEvent(`mouse${type}`, { bubbles: true, button: 0, clientX: 5, clientY: 5 }));
}

describe("routing browser presses between the game and its UI", () => {
  it("a click on a pointer-events panel is the UI's, a click on the canvas is Attack1", () => {
    const button = new Panel(root, "button");
    button.style.set("pointer-events: all");
    const clicks: string[] = [];
    button.addEventListener("onclick", () => clicks.push("button"));
    frame();

    press(button.element, "down");
    expect(Input.pressed("Attack1")).toBe(false);
    press(button.element, "up");
    frame();
    expect(clicks).toEqual(["button"]);
    expect(Input.released("Attack1")).toBe(false);

    press(canvas, "down");
    expect(Input.pressed("Attack1")).toBe(true);
    press(canvas, "up");
    expect(Input.released("Attack1")).toBe(true);
  });

  it("a panel set to send its buttons to the game passes the press on", () => {
    const pad = new Panel(root, "pad");
    pad.style.set("pointer-events: all");
    pad.buttonInput = PanelInputType.Game;
    frame();
    press(pad.element, "down");
    expect(Input.pressed("Attack1")).toBe(true);
  });

  it("a press that starts on the canvas stays down while the cursor is over UI", () => {
    const window = new Panel(root, "window");
    window.style.set("pointer-events: all");
    frame();
    press(canvas, "down");
    window.element.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 6, clientY: 6 }));
    frame();
    Input.endFrame();
    expect(Input.down("Attack1")).toBe(true);
    press(window.element, "up");
    expect(Input.released("Attack1")).toBe(true);
  });

  it("keys do not reach the game while a panel has focus", () => {
    const field = new Panel(root, "field");
    field.acceptsFocus = true;
    field.focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", key: "w" }));
    expect(Input.pressed("Forward")).toBe(false);
    UISystem.setFocus(null);
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyA", key: "a" }));
    expect(Input.pressed("Left")).toBe(true);
  });
});

describe("TextEntry keeps its press (engine TextEntry.OnMouseDown)", () => {
  /** A HUD that drops keyboard focus on any press that reaches it, as Vast's HUD does for the chat. */
  class Hud extends Panel {
    /** Presses that bubbled up to the HUD. */
    presses = 0;

    /** Blur everything, like `HUD.OnMouseDown` calling `ChatWindow.BlurInput`. */
    protected override onMouseDown(_event: MousePanelEvent): void {
      this.presses++;
      UISystem.setFocus(null);
    }
  }

  it("clicking the entry focuses it and the press never bubbles to the HUD", () => {
    const hud = root.addChild(new Hud());
    hud.style.set("pointer-events: all");
    const entry = hud.addChild(new TextEntry());
    entry.style.set("pointer-events: all");
    frame();

    press(entry.element, "down");
    frame();
    press(entry.element, "up");
    frame();
    expect(hud.presses).toBe(0);
    expect(entry.hasFocus).toBe(true);
    expect(Input.pressed("Attack1")).toBe(false);

    // A press on the HUD itself still reaches it.
    press(hud.element, "down");
    frame();
    expect(hud.presses).toBe(1);
    expect(entry.hasFocus).toBe(false);
  });
});

describe("mobile touch gestures and responsive scaling", () => {
  /** Synthesize a DOM TouchEvent with explicit touch coordinates. */
  function fireTouch(target: Element, type: "touchstart" | "touchmove" | "touchend", touches: Array<{ id: number; x: number; y: number }>, changed?: Array<{ id: number; x: number; y: number }>): void {
    const mk = (t: { id: number; x: number; y: number }) => ({ identifier: t.id, clientX: t.x, clientY: t.y, target } as unknown as Touch);
    const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as { touches: Touch[]; changedTouches: Touch[] };
    ev.touches = touches.map(mk);
    ev.changedTouches = (changed ?? touches).map(mk);
    target.dispatchEvent(ev as unknown as Event);
  }

  it("1-finger canvas drag engages touch orbit and 2-finger pinch zooms via mouseWheel", () => {
    fireTouch(canvas, "touchstart", [{ id: 1, x: 100, y: 100 }]);
    expect(Input.isTouch).toBe(true);
    expect(Input.touchOrbit).toBe(false);

    // Drag past the 8px threshold -> enters touch orbit (Attack2 + cursor delta).
    fireTouch(canvas, "touchmove", [{ id: 1, x: 130, y: 112 }]);
    Input.beginFrame();
    expect(Input.touchOrbit).toBe(true);
    expect(Input.down("Attack2")).toBe(true);
    expect(Input.cursorDelta.x).toBeGreaterThan(0);

    // Second finger lands -> exits orbit and enters pinch zoom.
    fireTouch(canvas, "touchstart", [{ id: 1, x: 100, y: 100 }, { id: 2, x: 200, y: 100 }]);
    expect(Input.touchOrbit).toBe(false);
    expect(Input.down("Attack2")).toBe(false);

    // Spread fingers apart -> positive mouseWheel.y (zoom in).
    fireTouch(canvas, "touchmove", [{ id: 1, x: 70, y: 100 }, { id: 2, x: 230, y: 100 }]);
    Input.beginFrame();
    expect(Input.mouseWheel.y).toBeGreaterThan(0);

    fireTouch(canvas, "touchend", [], [{ id: 1, x: 70, y: 100 }, { id: 2, x: 230, y: 100 }]);
  });

  it("stationary canvas tap synthesizes an Attack1 pulse for selection and double-tap-to-fly", () => {
    fireTouch(canvas, "touchstart", [{ id: 7, x: 120, y: 120 }]);
    fireTouch(canvas, "touchend", [], [{ id: 7, x: 121, y: 120 }]);
    expect(Input.pressed("Attack1")).toBe(true);
  });

  it("keeps desktop scaling unchanged while raising legible floors on mobile viewports", () => {
    expect(computeResponsiveScale(1920, 1080)).toBeCloseTo(1, 5);
    expect(computeResponsiveScale(1600, 900)).toBeCloseTo(900 / 1080, 5);

    // Landscape phone (844x390): raised above raw 0.36x so text and buttons stay tappable.
    const landscapePhone = computeResponsiveScale(844, 390);
    expect(landscapePhone).toBeGreaterThan(0.55);
    expect(landscapePhone).toBeLessThan(0.75);

    // Portrait phone (390x844): logical width fits comfortably around 540px.
    const portraitPhone = computeResponsiveScale(390, 844);
    expect(390 / portraitPhone).toBeCloseTo(540, 0);

    // Portrait tablet (768x1024): capped at 1.0 so UI never bloats past native 1080p size.
    expect(computeResponsiveScale(768, 1024)).toBeLessThanOrEqual(1);
  });

  it("flushes pending tap release so rapid double-taps on open space both fire Attack1", () => {
    fireTouch(canvas, "touchstart", [{ id: 10, x: 140, y: 140 }]);
    fireTouch(canvas, "touchend", [], [{ id: 10, x: 140, y: 140 }]);
    expect(Input.pressed("Attack1")).toBe(true);
    Input.endFrame();
    Input.beginFrame();

    // Second tap arrives within < 32ms before the synthetic release timer has fired.
    fireTouch(canvas, "touchstart", [{ id: 11, x: 142, y: 141 }]);
    fireTouch(canvas, "touchend", [], [{ id: 11, x: 142, y: 141 }]);
    expect(Input.pressed("Attack1")).toBe(true);
  });

  it("lifting one finger from a two-finger pinch never snaps the camera or fires an accidental tap", () => {
    fireTouch(canvas, "touchstart", [{ id: 1, x: 100, y: 100 }, { id: 2, x: 200, y: 100 }]);
    expect(Input.touchPinching).toBe(true);

    // Spread fingers apart -> smooth zoom in.
    fireTouch(canvas, "touchmove", [{ id: 1, x: 60, y: 100 }, { id: 2, x: 240, y: 100 }]);
    Input.beginFrame();
    expect(Input.mouseWheel.y).toBeGreaterThan(0);
    Input.endFrame();

    // Lift finger 2 while finger 1 remains down -> exits pinch with zero delta and zero tap.
    fireTouch(canvas, "touchend", [{ id: 1, x: 60, y: 100 }], [{ id: 2, x: 240, y: 100 }]);
    expect(Input.touchPinching).toBe(false);
    expect(Input.touchOrbit).toBe(false);

    // Slight drift on finger 1 as it lifts -> zero camera jump, zero Attack1 tap.
    fireTouch(canvas, "touchmove", [{ id: 1, x: 74, y: 112 }]);
    Input.beginFrame();
    expect(Input.cursorDelta.x).toBe(0);
    expect(Input.cursorDelta.y).toBe(0);
    expect(Input.touchOrbit).toBe(false);
    Input.endFrame();

    fireTouch(canvas, "touchend", [], [{ id: 1, x: 74, y: 112 }]);
    expect(Input.pressed("Attack1")).toBe(false);
  });

  it("keeps Mouse.position live while dragging a finger over a UI panel such as RadialMenu", () => {
    const marker = new Panel(root, "box");
    marker.style.set("pointer-events: all");
    frame();

    Input.touchOrbitBlocked = true;
    try {
      fireTouch(marker.element, "touchstart", [{ id: 3, x: 180, y: 200 }]);
      expect(Mouse.position.x).toBe(180);
      expect(Mouse.position.y).toBe(200);

      fireTouch(marker.element, "touchmove", [{ id: 3, x: 260, y: 150 }]);
      expect(Mouse.position.x).toBe(260);
      expect(Mouse.position.y).toBe(150);
      expect(Input.touchOrbit).toBe(false);
      fireTouch(marker.element, "touchend", [], [{ id: 3, x: 260, y: 150 }]);
    } finally {
      Input.touchOrbitBlocked = false;
    }
  });

  it("promotes an immediate drag on a world marker into 3D orbit while keeping stationary taps clickable", () => {
    const marker = new Panel(root, "box sb-world-orbit sb-moving-target");
    marker.style.set("pointer-events: all");
    const clicks: number[] = [];
    marker.addEventListener("onclick", () => clicks.push(1));
    frame();

    // Dragging past 14px before RadialMenu opens cancels the marker press and starts 3D orbit.
    marker.element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 20, pointerType: "touch", clientX: 120, clientY: 120 }));
    fireTouch(marker.element, "touchstart", [{ id: 20, x: 120, y: 120 }]);
    frame();
    fireTouch(marker.element, "touchmove", [{ id: 20, x: 155, y: 125 }]);
    expect(Input.touchOrbit).toBe(true);
    fireTouch(marker.element, "touchend", [], [{ id: 20, x: 155, y: 125 }]);
    marker.element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 20, pointerType: "touch", clientX: 155, clientY: 125 }));
    frame();
    expect(Input.touchOrbit).toBe(false);
    expect(clicks).toHaveLength(0);

    // Stationary tap on the moving marker still fires onclick even if release target shifted to canvas.
    marker.element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 21, pointerType: "touch", clientX: 120, clientY: 120 }));
    frame();
    canvas.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 21, pointerType: "touch", clientX: 124, clientY: 122 }));
    frame();
    expect(clicks).toHaveLength(1);
  });

  it("preserves portrait orientation and exposes scale vars when a soft keyboard shrinks height", () => {
    const host = document.createElement("div");
    let hostW = 390;
    let hostH = 844;
    Object.defineProperty(host, "clientWidth", { get: () => hostW, configurable: true });
    Object.defineProperty(host, "clientHeight", { get: () => hostH, configurable: true });
    document.body.appendChild(host);

    const gameRoot = new GameRootPanel();
    gameRoot.mount(host);
    const inputEl = document.createElement("input");
    host.appendChild(inputEl);

    Input.isTouch = true;
    try {
      UISystem.frame();
      expect(gameRoot.element.classList.contains("sb-portrait")).toBe(true);
      expect(gameRoot.element.classList.contains("sb-landscape-compact")).toBe(false);
      const initialScale = gameRoot.scale;
      expect(gameRoot.element.style.getPropertyValue("--sb-scale")).toBe(String(initialScale));

      // Simulate Android soft keyboard shrinking viewport height below width while an input is focused.
      inputEl.focus();
      hostH = 340;
      // The keyboard resizes the window (which fires resize) and so the host, which is then measured again.
      window.dispatchEvent(new Event("resize"));
      UISystem.frame();
      expect(gameRoot.element.classList.contains("sb-portrait")).toBe(true);
      expect(gameRoot.element.classList.contains("sb-landscape-compact")).toBe(false);
      expect(gameRoot.element.classList.contains("sb-keyboard-open")).toBe(true);
      expect(gameRoot.scale).toBeCloseTo(initialScale, 5);
    } finally {
      inputEl.blur();
      gameRoot.delete(true);
      host.remove();
    }
  });

  it("keeps Mouse.position in CSS pixels when the canvas backing store is scaled by renderScale", () => {
    canvas.width = 750;
    canvas.height = 450;
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);

    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 580, clientY: 240 }));
    expect(Mouse.pixelScale).toBe(1);
    expect(Mouse.position.x).toBe(580);
    expect(Mouse.position.y).toBe(240);
  });
});
