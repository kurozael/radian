import { Window } from "happy-dom";
import { render } from "preact";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Color } from "@radianengine/engine";
import type { Binding } from "./PropertyEditors.tsx";
import {
  ColorPickerSwatch,
  CURATED_SWATCHES,
  clearRecentColors,
  colorToHsv,
  formatHexRgb,
  getRecentColors,
  hsvToColor,
  hsvToRgb,
  parseHexRgb,
  rgbToHsv,
} from "./ColorPicker.tsx";

let domWindow: Window;
let container: HTMLDivElement | null = null;

/** Flush Preact microtask re-renders and effects. */
async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

beforeAll(() => {
  domWindow = new Window({ url: "http://127.0.0.1:5180/" });
  Object.assign(globalThis, {
    window: domWindow,
    document: domWindow.document,
    Node: domWindow.Node,
    Element: domWindow.Element,
    HTMLElement: domWindow.HTMLElement,
    HTMLInputElement: domWindow.HTMLInputElement,
    HTMLButtonElement: domWindow.HTMLButtonElement,
    HTMLDivElement: domWindow.HTMLDivElement,
    Event: domWindow.Event,
    FocusEvent: domWindow.FocusEvent,
    MouseEvent: domWindow.MouseEvent,
    PointerEvent: domWindow.PointerEvent,
    KeyboardEvent: domWindow.KeyboardEvent,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
  });
});

afterAll(() => {
  void domWindow?.close();
});

beforeEach(() => {
  clearRecentColors();
});

afterEach(() => {
  if (container) {
    render(null, container);
    container.remove();
    container = null;
  }
  // Clean up any leftover portal nodes if any.
  document.body.innerHTML = "";
  delete (window as unknown as { EyeDropper?: unknown }).EyeDropper;
});

function mount(vnode: preact.ComponentChild): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  render(vnode, container);
  return container;
}

function makeBinding(initial: Color) {
  let current = initial;
  const begin = vi.fn();
  const end = vi.fn();
  const onChange = vi.fn((next: Color, _continuous: boolean) => {
    current = next;
  });

  const binding: Binding = {
    get: () => current,
    set: (value, continuous = false) => {
      current = value as Color;
      onChange(current, continuous);
    },
    begin,
    end,
  };

  return {
    binding,
    begin,
    end,
    onChange,
    get current(): Color {
      return current;
    },
  };
}

async function setInputAndCommit(input: HTMLInputElement, nextValue: string): Promise<void> {
  input.focus();
  input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  input.value = nextValue;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await flush();
  input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  input.blur();
  await flush();
}

describe("HSV <-> RGB and HDR Color math", () => {
  it("roundtrips edge cases: black, white, pure red, green, blue, and arbitrary colors", () => {
    const cases = [
      { name: "black", c: new Color(0, 0, 0, 1), expectedH: 0, expectedS: 0, expectedV: 0 },
      { name: "white", c: new Color(1, 1, 1, 1), expectedH: 0, expectedS: 0, expectedV: 1 },
      { name: "pure red", c: new Color(1, 0, 0, 1), expectedH: 0, expectedS: 1, expectedV: 1 },
      { name: "pure green", c: new Color(0, 1, 0, 1), expectedH: 120, expectedS: 1, expectedV: 1 },
      { name: "pure blue", c: new Color(0, 0, 1, 1), expectedH: 240, expectedS: 1, expectedV: 1 },
      { name: "cyan", c: new Color(0, 1, 1, 0.5), expectedH: 180, expectedS: 1, expectedV: 1 },
      { name: "amber", c: new Color(229 / 255, 163 / 255, 64 / 255, 0.8), expectedH: null, expectedS: null, expectedV: null },
    ];

    for (const tc of cases) {
      const hsv = colorToHsv(tc.c);
      if (tc.expectedH !== null) expect(hsv.h).toBeCloseTo(tc.expectedH, 4);
      if (tc.expectedS !== null) expect(hsv.s).toBeCloseTo(tc.expectedS, 4);
      if (tc.expectedV !== null) expect(hsv.v).toBeCloseTo(tc.expectedV, 4);
      expect(hsv.intensity).toBe(1);
      expect(hsv.a).toBeCloseTo(tc.c.a, 5);

      const roundtripped = hsvToColor(hsv);
      expect(roundtripped.r).toBeCloseTo(tc.c.r, 5);
      expect(roundtripped.g).toBeCloseTo(tc.c.g, 5);
      expect(roundtripped.b).toBeCloseTo(tc.c.b, 5);
      expect(roundtripped.a).toBeCloseTo(tc.c.a, 5);
    }
  });

  it("roundtrips HDR colors with channels > 1 without losing chroma or intensity", () => {
    const hdrColor = new Color(4, 2, 0.5, 0.75);
    const hsv = colorToHsv(hdrColor);

    expect(hsv.intensity).toBeCloseTo(4, 5);
    expect(hsv.v).toBeCloseTo(1, 5);
    expect(hsv.s).toBeCloseTo(0.875, 5);
    expect(hsv.a).toBeCloseTo(0.75, 5);

    const rebuilt = hsvToColor(hsv);
    expect(rebuilt.r).toBeCloseTo(4, 5);
    expect(rebuilt.g).toBeCloseTo(2, 5);
    expect(rebuilt.b).toBeCloseTo(0.5, 5);
    expect(rebuilt.a).toBeCloseTo(0.75, 5);
  });

  it("preserves fallback hue and saturation for achromatic colors", () => {
    const black = colorToHsv(new Color(0, 0, 0, 1), 215, 0.65);
    expect(black.h).toBeCloseTo(215, 5);
    expect(black.s).toBeCloseTo(0.65, 5);
    expect(black.v).toBe(0);

    const white = colorToHsv(new Color(1, 1, 1, 1), 140, 0.5);
    expect(white.h).toBeCloseTo(140, 5);
    expect(white.s).toBe(0);
    expect(white.v).toBe(1);
  });

  it("converts rgbToHsv, hsvToRgb, formatHexRgb, and parseHexRgb accurately", () => {
    const hsv = rgbToHsv(0.25, 0.5, 1);
    const rgb = hsvToRgb(hsv.h, hsv.s, hsv.v);
    expect(rgb.r).toBeCloseTo(0.25, 5);
    expect(rgb.g).toBeCloseTo(0.5, 5);
    expect(rgb.b).toBeCloseTo(1, 5);

    expect(formatHexRgb(1, 0.5, 0)).toBe("#FF8000");
    expect(parseHexRgb("#f80")).toEqual({ r: 1, g: 136 / 255, b: 0 });
    expect(parseHexRgb("3DD68C")).toEqual({ r: 61 / 255, g: 214 / 255, b: 140 / 255 });
    expect(parseHexRgb("#3DD68C80")).toEqual({
      r: 61 / 255,
      g: 214 / 255,
      b: 140 / 255,
      a: 128 / 255,
    });
    expect(parseHexRgb("not-a-hex")).toBeNull();
  });
});

describe("ColorPickerSwatch & ColorPickerPopover UI", () => {
  it("opens a custom portaled popover on click and never renders <input type='color'>", async () => {
    const initial = new Color(0.2, 0.6, 0.9, 0.8);
    const state = makeBinding(initial);

    mount(
      <ColorPickerSwatch
        color={initial}
        binding={state.binding}
        onChange={state.onChange}
        ariaLabel="Light Color"
      />,
    );
    await flush();

    // Never uses native color input before or after opening.
    expect(document.querySelector('input[type="color"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    const trigger = document.querySelector('button[aria-label="Light Color"]') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    trigger.click();
    await flush();

    const dialog = document.querySelector('[role="dialog"][aria-label="Color Picker"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.parentElement).toBe(document.body);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector('input[type="color"]')).toBeNull();
  });

  it("updates onChange when editing Hex, RGB 0-255, RGB 0-1, HSV, Alpha %, and Swatches", async () => {
    const initial = new Color(1, 1, 1, 1);
    const state = makeBinding(initial);

    mount(
      <ColorPickerSwatch
        color={initial}
        binding={state.binding}
        onChange={state.onChange}
      />,
    );
    await flush();

    (document.querySelector('button[aria-label="Color Picker"]') as HTMLButtonElement).click();
    await flush();

    // 1. Edit Hex input
    const hexInput = document.querySelector('input[aria-label="Hex Color"]') as HTMLInputElement;
    expect(hexInput.value).toBe("#FFFFFF");
    await setInputAndCommit(hexInput, "#3366CC");

    expect(state.onChange).toHaveBeenCalled();
    expect(state.current.r).toBeCloseTo(0x33 / 255, 3);
    expect(state.current.g).toBeCloseTo(0x66 / 255, 3);
    expect(state.current.b).toBeCloseTo(0xcc / 255, 3);
    expect(state.current.a).toBeCloseTo(1, 3);

    // 2. Edit RGB 0-255 Red channel
    const red255 = document.querySelector('input[aria-label="Red (0-255)"]') as HTMLInputElement;
    await setInputAndCommit(red255, "255");
    expect(state.current.r).toBeCloseTo(1, 3);

    // 3. Switch to RGB 0-1 mode and edit Green channel
    const rgb01Tab = Array.from(document.querySelectorAll('[role="tab"]')).find(
      (el) => el.textContent === "RGB 0-1",
    ) as HTMLButtonElement;
    rgb01Tab.click();
    await flush();

    const green01 = document.querySelector('input[aria-label="Green (0-1)"]') as HTMLInputElement;
    await setInputAndCommit(green01, "0.25");
    expect(state.current.g).toBeCloseTo(0.25, 3);

    // 4. Switch to HSV mode and edit Hue channel
    const hsvTab = Array.from(document.querySelectorAll('[role="tab"]')).find(
      (el) => el.textContent === "HSV",
    ) as HTMLButtonElement;
    hsvTab.click();
    await flush();

    const hueInput = document.querySelector('input[aria-label="Hue (0-360)"]') as HTMLInputElement;
    await setInputAndCommit(hueInput, "120");
    const hsvCheck = colorToHsv(state.current);
    expect(hsvCheck.h).toBeCloseTo(120, 1);

    // 5. Edit Alpha %
    const alphaInput = document.querySelector('input[aria-label="Alpha (%)"]') as HTMLInputElement;
    await setInputAndCommit(alphaInput, "40");
    expect(state.current.a).toBeCloseTo(0.4, 3);

    // 6. Click a curated swatch (Emerald #3DD68C)
    const emeraldPreset = CURATED_SWATCHES.find((s) => s.name === "Emerald")!;
    const swatchBtn = document.querySelector(
      `button[aria-label="Preset ${emeraldPreset.name} (${emeraldPreset.hex})"]`,
    ) as HTMLButtonElement;
    expect(swatchBtn).not.toBeNull();
    swatchBtn.click();
    await flush();

    expect(state.current.r).toBeCloseTo(0x3d / 255, 3);
    expect(state.current.g).toBeCloseTo(0xd6 / 255, 3);
    expect(state.current.b).toBeCloseTo(0x8c / 255, 3);
    // Preserves current non-zero alpha
    expect(state.current.a).toBeCloseTo(0.4, 3);
    expect(getRecentColors().length).toBeGreaterThan(0);
  });

  it("reverts to the original color when clicking the Before comparison half", async () => {
    const initial = new Color(0.1, 0.2, 0.3, 0.9);
    const state = makeBinding(initial);

    mount(
      <ColorPickerSwatch
        color={initial}
        binding={state.binding}
        onChange={state.onChange}
      />,
    );
    await flush();

    (document.querySelector('button[aria-label="Color Picker"]') as HTMLButtonElement).click();
    await flush();

    // Change color to pure red
    const hexInput = document.querySelector('input[aria-label="Hex Color"]') as HTMLInputElement;
    await setInputAndCommit(hexInput, "#FF0000");
    expect(state.current.r).toBeCloseTo(1, 3);
    expect(state.current.g).toBeCloseTo(0, 3);

    // Click Before button to revert
    const beforeBtn = document.querySelector('button[aria-label="Revert to Before Color"]') as HTMLButtonElement;
    expect(beforeBtn).not.toBeNull();
    beforeBtn.click();
    await flush();

    expect(state.current.r).toBeCloseTo(0.1, 4);
    expect(state.current.g).toBeCloseTo(0.2, 4);
    expect(state.current.b).toBeCloseTo(0.3, 4);
    expect(state.current.a).toBeCloseTo(0.9, 4);
  });

  it("closes on Escape and on outside mousedown", async () => {
    const initial = new Color(0.5, 0.5, 0.5, 1);
    const state = makeBinding(initial);

    mount(
      <ColorPickerSwatch
        color={initial}
        binding={state.binding}
        onChange={state.onChange}
      />,
    );
    await flush();

    const trigger = document.querySelector('button[aria-label="Color Picker"]') as HTMLButtonElement;
    trigger.click();
    await flush();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    // Escape closes cleanly
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Re-open and close via outside mousedown
    trigger.click();
    await flush();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("groups continuous pointer drag with binding.begin()/end() and cancels gracefully on Escape", async () => {
    const initial = new Color(1, 0, 0, 1);
    const state = makeBinding(initial);

    mount(
      <ColorPickerSwatch
        color={initial}
        binding={state.binding}
        onChange={state.onChange}
      />,
    );
    await flush();

    (document.querySelector('button[aria-label="Color Picker"]') as HTMLButtonElement).click();
    await flush();

    const svField = document.querySelector('[aria-label="Saturation and Value"]') as HTMLDivElement;
    vi.spyOn(svField, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 200,
      bottom: 150,
      width: 200,
      height: 150,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Full drag lifecycle: pointerdown -> pointermove -> pointerup
    svField.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 75, bubbles: true }));
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 50, clientY: 30, bubbles: true }));
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    await flush();

    expect(state.begin).toHaveBeenCalledTimes(1);
    expect(state.end).toHaveBeenCalledTimes(1);
    expect(state.onChange).toHaveBeenCalledWith(expect.any(Color), true);

    const committedAfterDrag = state.current;

    // Start a second drag and cancel mid-drag with Escape
    svField.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 10, clientY: 140, bubbles: true }));
    await flush();
    expect(state.begin).toHaveBeenCalledTimes(2);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();

    expect(state.end).toHaveBeenCalledTimes(2);
    // Reverted back to pre-drag color and popover stayed cleanly open
    expect(state.current.r).toBeCloseTo(committedAfterDrag.r, 4);
    expect(state.current.g).toBeCloseTo(committedAfterDrag.g, 4);
    expect(state.current.b).toBeCloseTo(committedAfterDrag.b, 4);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("auto-shows HDR intensity controls when any channel > 1 and renders Eyedropper only when supported", async () => {
    const hdrInitial = new Color(3, 1.5, 0.5, 1);
    const state = makeBinding(hdrInitial);

    mount(
      <ColorPickerSwatch
        color={hdrInitial}
        binding={state.binding}
        onChange={state.onChange}
      />,
    );
    await flush();

    const trigger = document.querySelector('button[aria-label="Color Picker"]') as HTMLButtonElement;
    trigger.click();
    await flush();

    // HDR slider auto-enabled for HDR color
    expect(document.querySelector('[aria-label="HDR Intensity"]')).not.toBeNull();
    // Eyedropper not rendered when unsupported
    expect(document.querySelector('button[aria-label="Pick Color from Screen"]')).toBeNull();

    // Close, add mock EyeDropper to window, re-open
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();

    (window as unknown as { EyeDropper?: unknown }).EyeDropper = class {
      async open() {
        return { sRGBHex: "#00FF88" };
      }
    };

    trigger.click();
    await flush();

    const eyeBtn = document.querySelector('button[aria-label="Pick Color from Screen"]') as HTMLButtonElement;
    expect(eyeBtn).not.toBeNull();
    eyeBtn.click();
    await flush();

    // Preserved 3x HDR intensity with picked sRGB chroma
    expect(state.current.g).toBeCloseTo(3, 2);
  });
});
