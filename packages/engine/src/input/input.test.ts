import { describe, expect, it } from "vitest";
import { InputImpl, InputState, PanelInputType, type InputPanel } from "./input.ts";

/** A screen panel that takes the mouse, as the UI system reports one under the cursor. */
const BUTTON: InputPanel = { wantsPointerEvents: true, buttonInput: PanelInputType.UI };

/** A panel under the cursor that lets the mouse through (`pointer-events: none`). */
const PASS_THROUGH: InputPanel = { wantsPointerEvents: false, buttonInput: PanelInputType.UI };

/** A panel that redirects its buttons to the game (engine `ButtonInput = PanelInputType.Game`). */
const GAME_PANEL: InputPanel = { wantsPointerEvents: true, buttonInput: PanelInputType.Game };

/** Input with the cursor in UI mode (Vast's `Mouse.Visibility = Visible`) and `focus` under the cursor. */
function uiInput(focus: InputPanel | null = null): InputImpl {
  const input = new InputImpl();
  input.mouseVisibility = 1;
  input.mouseFocusPanel = focus;
  return input;
}

/** End the frame (clearing pressed and released edges) and start the next. */
function frame(input: InputImpl): void {
  input.endFrame();
  input.beginFrame();
}

describe("mouse buttons between UI and game (engine InputContext.OnMouseButton)", () => {
  it("a click on a panel that wants the mouse is not Attack1", () => {
    const input = uiInput(BUTTON);
    input.beginFrame();
    input._mouseButton("mouse1", true);
    expect(input.pressed("Attack1")).toBe(false);
    expect(input.down("Attack1")).toBe(false);
    frame(input);
    input._mouseButton("mouse1", false);
    expect(input.released("Attack1")).toBe(false);
  });

  it("a click on empty screen is Attack1, pressed then released", () => {
    const input = uiInput(null);
    input.beginFrame();
    input._mouseButton("mouse1", true);
    expect(input.pressed("Attack1")).toBe(true);
    expect(input.down("Attack1")).toBe(true);
    frame(input);
    expect(input.pressed("Attack1")).toBe(false);
    expect(input.down("Attack1")).toBe(true);
    input._mouseButton("mouse1", false);
    expect(input.released("Attack1")).toBe(true);
    expect(input.down("Attack1")).toBe(false);
  });

  it("a press over a pass-through panel, or one redirecting to the game, is the game's", () => {
    const through = uiInput(PASS_THROUGH);
    through._mouseButton("mouse2", true);
    expect(through.pressed("Attack2")).toBe(true);

    const redirected = uiInput(GAME_PANEL);
    redirected._mouseButton("mouse1", true);
    expect(redirected.pressed("Attack1")).toBe(true);
  });

  it("a drag that starts in the world stays held across UI and is released over it", () => {
    const input = uiInput(null);
    input._mouseButton("mouse2", true);
    frame(input);

    // The cursor crosses a window while the button is held.
    input._mouseMove(40, 0, 400, 300);
    input.updateInputFromUI(true, BUTTON, false, InputState.Game, null);
    frame(input);
    expect(input.down("Attack2")).toBe(true);

    input._mouseButton("mouse2", false);
    expect(input.released("Attack2")).toBe(true);
    expect(input.down("Attack2")).toBe(false);
  });

  it("a press on UI released over the world never reaches the game", () => {
    const input = uiInput(BUTTON);
    input._mouseButton("mouse1", true);
    input.mouseFocusPanel = null;
    frame(input);
    input._mouseButton("mouse1", false);
    expect(input.down("Attack1")).toBe(false);
    expect(input.released("Attack1")).toBe(false);
  });

  it("with the mouse in game mode every press is the game's", () => {
    const input = new InputImpl();
    input.mouseVisibility = 2;
    input.mouseFocusPanel = BUTTON;
    expect(input.mouseState).toBe(InputState.Game);
    input._mouseButton("mouse1", true);
    expect(input.pressed("Attack1")).toBe(true);
  });

  it("an Auto cursor is the UI's only while a screen panel wants the mouse", () => {
    const input = new InputImpl();
    expect(input.mouseState).toBe(InputState.Game);
    input.updateInputFromUI(true, null, false, InputState.Game, null);
    expect(input.mouseState).toBe(InputState.UI);
  });

  it("ignores the click that activates the window unless the mouse is the UI's", () => {
    const game = new InputImpl();
    game._windowActivated();
    game._mouseButton("mouse1", true);
    expect(game.pressed("Attack1")).toBe(false);

    const ui = uiInput(null);
    ui._windowActivated();
    ui._mouseButton("mouse1", true);
    expect(ui.pressed("Attack1")).toBe(true);
  });
});

describe("mouse movement and wheel", () => {
  it("Input.mouseDelta is the game's only while the mouse is; the cursor delta always moves", () => {
    const ui = uiInput(BUTTON);
    ui._mouseMove(3, 4, 10, 10);
    ui.beginFrame();
    expect(ui.mouseDelta.x).toBe(0);
    expect(ui.cursorDelta.x).toBe(3);
    expect(ui.cursorDelta.y).toBe(4);

    const game = new InputImpl();
    game._mouseMove(3, 4, 10, 10);
    game.beginFrame();
    expect(game.mouseDelta.x).toBe(3);
    expect(game.cursorDelta.x).toBe(3);
  });

  it("a panel's mouse capture sends movement to the game in UI mode", () => {
    const input = uiInput(BUTTON);
    input.updateInputFromUI(true, BUTTON, true, InputState.Game, null);
    input._mouseMove(5, -2, 10, 10);
    input.beginFrame();
    expect(input.mouseDelta.x).toBe(5);
    expect(input.mouseDelta.y).toBe(-2);
  });

  it("the wheel over a panel that wants the mouse is the UI's, elsewhere the game's", () => {
    const over = uiInput(BUTTON);
    over._wheel(0, 1);
    over.beginFrame();
    expect(over.mouseWheel.y).toBe(0);

    const world = uiInput(PASS_THROUGH);
    world._wheel(0, 1);
    world.beginFrame();
    expect(world.mouseWheel.y).toBe(1);
  });
});

describe("keyboard focus (engine InputContext.OnButton)", () => {
  it("suppresses key presses while a panel has focus, but lets releases and Escape through", () => {
    const input = new InputImpl();
    input._key("w", true);
    expect(input.pressed("Forward")).toBe(true);
    frame(input);

    input.updateInputFromUI(false, null, false, InputState.UI, BUTTON);
    input._key("a", true);
    expect(input.pressed("Left")).toBe(false);
    input._key("w", false);
    expect(input.released("Forward")).toBe(true);
    input._key("escape", true);
    input.beginFrame();
    expect(input.escapePressed).toBe(true);
  });

  it("a panel redirecting its buttons to the game leaves the keys with the game", () => {
    const input = new InputImpl();
    input.updateInputFromUI(false, null, false, InputState.Game, GAME_PANEL);
    input._key("space", true);
    expect(input.pressed("Jump")).toBe(true);
  });

  it("blocks text from keys held when focus moved until they come up", () => {
    const input = new InputImpl();
    input._key("w", true);
    input._mouseButton("mouse1", true);
    input.updateInputFromUI(false, null, false, InputState.UI, BUTTON);
    // The held key repeats into the newly focused field: its text is blocked.
    expect(input._key("w", true, true)).toBe(true);
    // A key pressed after the focus change types as usual.
    expect(input._key("h", true, true)).toBe(false);
    input._key("w", false);
    expect(input._key("w", true, true)).toBe(false);
  });

  it("keys aimed at a native text field never reach the game", () => {
    const input = new InputImpl();
    input._key("w", true, true);
    expect(input.pressed("Forward")).toBe(false);
  });
});
