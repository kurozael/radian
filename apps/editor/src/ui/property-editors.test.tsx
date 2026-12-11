import { Window } from "happy-dom";
import { render } from "preact";
import { signal } from "@preact/signals";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  BBox,
  Color,
  Component,
  Curve,
  GameObject,
  Gradient,
  MissingComponent,
  ParticleFloat,
  ParticleFloatType,
  RenderOptions,
  Rotation,
  Scene,
  SceneVolume,
  TagSet,
  Vector3,
  VolumetricFogVolume,
  register,
} from "@radianengine/engine";
import { editor } from "../state/editor.ts";
import type { EditorDocument } from "../state/document.ts";
import { Inspector, TransformSection, filterExtraFields } from "./Inspector.tsx";
import {
  NumberInput,
  ValueEditor,
  bboxToCenterSize,
  centerSizeToBBox,
  formatColorHex,
  formatCompactExtent,
  formatDisplayNumber,
  formatEditNumber,
  parseBBoxValue,
  parseColorInput,
  serializeBBoxValue,
  type Binding,
} from "./PropertyEditors.tsx";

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
    HTMLTextAreaElement: domWindow.HTMLTextAreaElement,
    HTMLSelectElement: domWindow.HTMLSelectElement,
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

function mount(vnode: preact.ComponentChild): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  render(vnode, container);
  return container;
}

function makeBinding<T>(initial: T) {
  let current: unknown = initial;
  const sets: Array<{ value: unknown; continuous: boolean }> = [];
  const begin = vi.fn();
  const end = vi.fn();

  const binding: Binding = {
    get: () => current,
    set: (value, continuous = false) => {
      current = value;
      sets.push({ value, continuous });
    },
    begin,
    end,
  };

  return {
    binding,
    sets,
    begin,
    end,
    get current(): T {
      return current as T;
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

afterEach(() => {
  if (container) {
    render(null, container);
    container.remove();
    container = null;
  }
  editor.active.value = null;
});

describe("BBox helpers and editor", () => {
  it("parses and serializes BBox instances, PascalCase JSON strings, and camelCase shapes", () => {
    const fogJson = { Mins: "-30000,-30000,-30000", Maxs: "30000,30000,30000" };
    const parsedJson = parseBBoxValue(fogJson);
    expect(parsedJson).not.toBeNull();
    expect(parsedJson!.shape).toBe("pascalString");
    expect(parsedJson!.mins).toEqual(new Vector3(-30000, -30000, -30000));
    expect(parsedJson!.maxs).toEqual(new Vector3(30000, 30000, 30000));

    const roundtripJson = serializeBBoxValue(new Vector3(-100, -200, -300), new Vector3(100, 200, 300), parsedJson!.shape, fogJson);
    expect(roundtripJson).toEqual({ Mins: "-100,-200,-300", Maxs: "100,200,300" });

    const inst = new BBox(new Vector3(-5, -10, -15), new Vector3(5, 10, 15));
    const parsedInst = parseBBoxValue(inst);
    expect(parsedInst!.shape).toBe("instance");
    const emittedInst = serializeBBoxValue(new Vector3(-1, -2, -3), new Vector3(1, 2, 3), parsedInst!.shape, inst);
    expect(emittedInst).toBeInstanceOf(BBox);
    expect((emittedInst as BBox).mins).toEqual(new Vector3(-1, -2, -3));
    expect((emittedInst as BBox).maxs).toEqual(new Vector3(1, 2, 3));

    const camel = { mins: new Vector3(0, 1, 2), maxs: new Vector3(10, 20, 30) };
    const parsedCamel = parseBBoxValue(camel);
    expect(parsedCamel!.shape).toBe("camelVector");
    expect(serializeBBoxValue(new Vector3(1, 2, 3), new Vector3(4, 5, 6), parsedCamel!.shape, camel)).toEqual({
      mins: new Vector3(1, 2, 3),
      maxs: new Vector3(4, 5, 6),
    });
  });

  it("roundtrips Center/Size conversion accurately", () => {
    const mins = new Vector3(-30000, -15000, -500);
    const maxs = new Vector3(30000, 25000, 1500);
    const { center, size } = bboxToCenterSize(mins, maxs);
    expect(center).toEqual(new Vector3(0, 5000, 500));
    expect(size).toEqual(new Vector3(60000, 40000, 2000));

    const rebuilt = centerSizeToBBox(center, size);
    expect(rebuilt.mins).toEqual(mins);
    expect(rebuilt.maxs).toEqual(maxs);
  });

  it("renders VolumetricFogVolume Bounds in Center/Size mode by default with Center-at-Origin, uniform lock, and Min/Max mode", async () => {
    const fog = new VolumetricFogVolume();
    fog.boundsJson = { Mins: "-30000,-30000,-30000", Maxs: "30000,30000,30000" };
    const state = makeBinding(fog.boundsJson);

    const root = mount(<ValueEditor options={{ kind: "json", serializedName: "Bounds", title: "Bounds" }} value={state.current} binding={state.binding} />);

    // Must never fall back to a raw JSON textarea.
    expect(root.querySelector("textarea")).toBeNull();
    expect(root.querySelector(".pe-bbox")).not.toBeNull();

    // Compact extent readout shows "60k x 60k x 60k".
    expect(formatCompactExtent(60000)).toBe("60k");
    expect(formatCompactExtent(600)).toBe("600");
    expect(root.querySelector(".pe-bbox-meta")?.textContent?.trim()).toBe("60k x 60k x 60k");

    // Defaults to Center / Size mode.
    const centerX = root.querySelector('input[aria-label="Center X"]') as HTMLInputElement;
    const sizeX = root.querySelector('input[aria-label="Size X"]') as HTMLInputElement;
    expect(centerX.value).toBe("0");
    expect(sizeX.value).toBe("60000");

    // Center at Origin button is disabled when already centered at (0,0,0).
    const centerBtn = root.querySelector('button[aria-label="Center at Origin"]') as HTMLButtonElement;
    expect(centerBtn.disabled).toBe(true);

    // Move Center X to 5000 -> Mins X = -25000, Maxs X = 35000.
    await setInputAndCommit(centerX, "5000");
    expect(state.current).toEqual({ Mins: "-25000,-30000,-30000", Maxs: "35000,30000,30000" });

    // Re-render and verify Center at Origin resets Center back to (0,0,0) keeping Size.
    render(<ValueEditor options={{ kind: "json", serializedName: "Bounds", title: "Bounds" }} value={state.current} binding={state.binding} />, root);
    await flush();
    const enabledCenterBtn = root.querySelector('button[aria-label="Center at Origin"]') as HTMLButtonElement;
    expect(enabledCenterBtn.disabled).toBe(false);
    enabledCenterBtn.click();
    await flush();
    expect(state.current).toEqual({ Mins: "-30000,-30000,-30000", Maxs: "30000,30000,30000" });

    // Re-render, lock uniform size, and edit Size X to 20000 -> all 3 axes become 20000.
    render(<ValueEditor options={{ kind: "json", serializedName: "Bounds", title: "Bounds" }} value={state.current} binding={state.binding} />, root);
    await flush();
    const lockBtn = root.querySelector('button[aria-label="Lock uniform size"]') as HTMLButtonElement;
    lockBtn.click();
    await flush();
    const lockedSizeX = root.querySelector('input[aria-label="Size X"]') as HTMLInputElement;
    await setInputAndCommit(lockedSizeX, "20000");
    expect(state.current).toEqual({ Mins: "-10000,-10000,-10000", Maxs: "10000,10000,10000" });

    // Re-render and switch to Min / Max mode.
    render(<ValueEditor options={{ kind: "json", serializedName: "Bounds", title: "Bounds" }} value={state.current} binding={state.binding} />, root);
    await flush();
    const minMaxBtn = [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Min / Max") as HTMLButtonElement;
    expect(minMaxBtn).toBeTruthy();
    minMaxBtn.click();
    await flush();

    const minX = root.querySelector('input[aria-label="Min X"]') as HTMLInputElement;
    const maxZ = root.querySelector('input[aria-label="Max Z"]') as HTMLInputElement;
    expect(minX.value).toBe("-10000");
    expect(maxZ.value).toBe("10000");

    // Edit Min X and verify serialized PascalCase shape is preserved.
    await setInputAndCommit(minX, "-15000");
    expect(state.current).toEqual({ Mins: "-15000,-10000,-10000", Maxs: "10000,10000,10000" });
  });
});

describe("Color editor", () => {
  it("formats clean uppercase hex and preserves alpha on hex edits", () => {
    const original = new Color(0.2619178, 0.34053677, 0.65, 0.8);
    expect(formatColorHex(original)).toBe("#4357A6");

    const parsedHex = parseColorInput("#ff8800", 0.8);
    expect(parsedHex).not.toBeNull();
    expect(formatColorHex(parsedHex!)).toBe("#FF8800");
    expect(parsedHex!.a).toBeCloseTo(0.8, 5);

    const parsedWithAlpha = parseColorInput("#11223380", 1);
    expect(parsedWithAlpha).not.toBeNull();
    expect(parsedWithAlpha!.a).toBeCloseTo(128 / 255, 4);

    const parsedFloats = parseColorInput("0.25,0.5,0.75,0.4", 1);
    expect(parsedFloats).toEqual(new Color(0.25, 0.5, 0.75, 0.4));
  });

  it("renders custom ColorPickerSwatch with zero native color inputs and roundtrips hex + alpha edits", async () => {
    const initial = new Color(0.2619178, 0.34053677, 0.65, 0.8);
    const state = makeBinding(initial);
    const root = mount(<ValueEditor options={{ kind: "color" }} value={state.current} binding={state.binding} />);

    // Custom swatch trigger must be used instead of native <input type="color">.
    expect(root.querySelector('input[type="color"]')).toBeNull();
    const swatchBtn = root.querySelector('button.cp-swatch-btn[aria-label="Color Picker"]') as HTMLButtonElement;
    expect(swatchBtn).not.toBeNull();
    expect(swatchBtn.getAttribute("aria-haspopup")).toBe("dialog");

    const hexInput = root.querySelector('input[aria-label="Color Hex"]') as HTMLInputElement;
    const alphaInput = root.querySelector('input[aria-label="Color Alpha"]') as HTMLInputElement;
    expect(hexInput.value).toBe("#4357A6");
    expect(hexInput.value).not.toContain("0.2619");
    expect(alphaInput.value).toBe("80");

    // Edit hex -> keeps alpha 0.8.
    await setInputAndCommit(hexInput, "#336699");
    expect(state.current).toBeInstanceOf(Color);
    expect(formatColorHex(state.current)).toBe("#336699");
    expect(state.current.a).toBeCloseTo(0.8, 5);

    // Re-render and edit alpha -> keeps RGB.
    render(<ValueEditor options={{ kind: "color" }} value={state.current} binding={state.binding} />, root);
    await flush();
    const updatedAlpha = root.querySelector('input[aria-label="Color Alpha"]') as HTMLInputElement;
    await setInputAndCommit(updatedAlpha, "50");
    expect(formatColorHex(state.current)).toBe("#336699");
    expect(state.current.a).toBeCloseTo(0.5, 5);
  });
});

describe("Smart number display precision", () => {
  it("rounds cleanly when blurred, reveals exact precision on focus, and avoids spurious edits on blur", async () => {
    expect(formatDisplayNumber(32.7459, false)).toBe("32.75");
    expect(formatDisplayNumber(-91.4632, false)).toBe("-91.46");
    expect(formatDisplayNumber(-3.7125, false)).toBe("-3.71");
    expect(formatDisplayNumber(-100, false)).toBe("-100");
    expect(formatDisplayNumber(0, false)).toBe("0");
    expect(formatDisplayNumber(0.005, false)).toBe("0.005");
    expect(formatEditNumber(32.7459, false)).toBe("32.7459");

    const state = makeBinding(32.7459);
    const root = mount(
      <NumberInput value={state.current} binding={state.binding} ariaLabel="Angle" onChange={(v, c) => state.binding.set(v, c)} />,
    );

    const input = root.querySelector('input[aria-label="Angle"]') as HTMLInputElement;
    expect(input.value).toBe("32.75");

    // Focusing shows exact value.
    input.focus();
    input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await flush();
    expect(input.value).toBe("32.7459");

    // Blurring without typing restores rounded display without writing to binding.
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    input.blur();
    await flush();
    expect(input.value).toBe("32.75");
    expect(state.sets.length).toBe(0);

    // Typing a new exact value commits it and displays cleanly on blur.
    await setInputAndCommit(input, "45.6789");
    expect(state.current).toBe(45.6789);
    expect(input.value).toBe("45.68");
    render(
      <NumberInput value={state.current} binding={state.binding} ariaLabel="Angle" onChange={(v, c) => state.binding.set(v, c)} />,
      root,
    );
    await flush();
    expect((root.querySelector('input[aria-label="Angle"]') as HTMLInputElement).value).toBe("45.68");
  });

  it("renders degree unit suffix on rotation vector inputs", () => {
    const state = makeBinding(Rotation.from(32.7459, -91.4632, -3.7125));
    const root = mount(<ValueEditor options={{ kind: "rotation" }} value={state.current} binding={state.binding} />);

    const units = [...root.querySelectorAll(".axis-unit")].map((el) => el.textContent);
    expect(units).toEqual(["°", "°", "°"]);

    const inputs = [...root.querySelectorAll(".axis input")] as HTMLInputElement[];
    expect(inputs.map((i) => i.value)).toEqual(["32.75", "-91.46", "-3.71"]);
  });
});

describe("Vector3 scrubbing and math parsing", () => {
  it("scrubs X axis continuously with Shift (fine) and Alt (coarse) modifiers and parses math expressions", async () => {
    const state = makeBinding(new Vector3(10, 20, 30));
    const root = mount(<ValueEditor options={{ kind: "vector3" }} value={state.current} binding={state.binding} />);

    const axes = root.querySelectorAll(".axis");
    expect(axes.length).toBe(3);
    expect(axes[0].classList.contains("x")).toBe(true);
    expect(axes[1].classList.contains("y")).toBe(true);
    expect(axes[2].classList.contains("z")).toBe(true);

    // Scrub X chip horizontally by 10px with Shift (fine = 0.1x).
    const xChip = axes[0].querySelector("span") as HTMLSpanElement;
    xChip.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 100, pointerId: 1, bubbles: true }));
    xChip.dispatchEvent(new PointerEvent("pointermove", { clientX: 110, shiftKey: true, pointerId: 1, bubbles: true }));
    expect(state.begin).toHaveBeenCalledTimes(1);
    expect(state.sets.at(-1)?.continuous).toBe(true);
    const fineVal = (state.current as Vector3).x;
    expect(fineVal).toBeCloseTo(10 + 10 * 0.1 * 0.1, 4);

    // Move with Alt (coarse = 10x) -> 10 + 10 * 0.1 * 10 = 20.
    xChip.dispatchEvent(new PointerEvent("pointermove", { clientX: 110, altKey: true, pointerId: 1, bubbles: true }));
    expect((state.current as Vector3).x).toBeCloseTo(20, 4);

    xChip.dispatchEvent(new PointerEvent("pointerup", { clientX: 110, pointerId: 1, bubbles: true }));
    expect(state.end).toHaveBeenCalledTimes(1);

    // Re-render and type a math expression in Y input.
    render(<ValueEditor options={{ kind: "vector3" }} value={state.current} binding={state.binding} />, root);
    await flush();
    const yInput = axes[1].querySelector("input") as HTMLInputElement;
    await setInputAndCommit(yInput, "10 + 5 * 2");
    expect((state.current as Vector3).y).toBe(20);
  });
});

describe("TagSet editor", () => {
  it("renders removable chips and adds/removes tags cleanly", async () => {
    const state = makeBinding(new TagSet("solid, player"));
    const root = mount(<ValueEditor options={{ kind: "tags" }} value={state.current} binding={state.binding} />);

    const chips = [...root.querySelectorAll(".pe-tag-text")].map((el) => el.textContent);
    expect(chips).toEqual(["solid", "player"]);

    // Add a new tag via Enter.
    const addInput = root.querySelector('input[aria-label="Add Tag"]') as HTMLInputElement;
    addInput.value = "Enemy";
    addInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    addInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
    expect(state.current).toBeInstanceOf(TagSet);
    expect([...state.current]).toEqual(["solid", "player", "enemy"]);

    // Re-render and remove "player".
    render(<ValueEditor options={{ kind: "tags" }} value={state.current} binding={state.binding} />, root);
    await flush();
    const removePlayer = root.querySelector('button[aria-label="Remove tag player"]') as HTMLButtonElement;
    removePlayer.click();
    await flush();
    expect([...state.current]).toEqual(["solid", "enemy"]);
  });
});

describe("Engine value editors and unknown JSON fallback", () => {
  it("renders dedicated controls for ParticleFloat, Curve, Gradient, RenderOptions, and SceneVolume without raw JSON textareas", () => {
    const pfState = makeBinding(ParticleFloat.constant(2));
    const pfRoot = mount(<ValueEditor options={{ kind: "value", codec: ParticleFloat.codec }} value={pfState.current} binding={pfState.binding} />);
    expect(pfRoot.querySelector("textarea")).toBeNull();
    const rangeBtn = [...pfRoot.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Range") as HTMLButtonElement;
    rangeBtn.click();
    expect(pfState.current).toBeInstanceOf(ParticleFloat);
    expect(pfState.current.type).toBe(ParticleFloatType.Range);

    render(null, pfRoot);
    pfRoot.remove();
    container = null;

    const curveState = makeBinding(new Curve([Curve.frame(0, 0), Curve.frame(1, 1)]));
    const curveRoot = mount(<ValueEditor options={{ kind: "value" }} value={curveState.current} binding={curveState.binding} />);
    expect(curveRoot.querySelector("textarea")).toBeNull();
    expect(curveRoot.querySelector("svg polyline")).not.toBeNull();

    render(null, curveRoot);
    curveRoot.remove();
    container = null;

    const gradState = makeBinding(Gradient.fromColors(Color.red, Color.blue));
    const gradRoot = mount(<ValueEditor options={{ kind: "value" }} value={gradState.current} binding={gradState.binding} />);
    expect(gradRoot.querySelector("textarea")).toBeNull();
    const gradBar = gradRoot.querySelector(".pe-gradient-bar") as HTMLButtonElement;
    expect(gradBar).not.toBeNull();
    gradBar.click();
    expect(gradRoot.querySelector('input[type="color"]')).toBeNull();

    render(null, gradRoot);
    gradRoot.remove();
    container = null;

    const roState = makeBinding(new RenderOptions());
    const roRoot = mount(<ValueEditor options={{ kind: "value", codec: RenderOptions.codec }} value={roState.current} binding={roState.binding} />);
    expect(roRoot.querySelector("textarea")).toBeNull();
    const bloomBtn = [...roRoot.querySelectorAll("button")].find((b) => b.textContent?.includes("Bloom")) as HTMLButtonElement;
    bloomBtn.click();
    expect(roState.current).toBeInstanceOf(RenderOptions);
    expect(roState.current.bloom).toBe(true);

    render(null, roRoot);
    roRoot.remove();
    container = null;

    const volState = makeBinding(SceneVolume.defaultJson());
    const volRoot = mount(<ValueEditor options={{ kind: "json" }} value={volState.current} binding={volState.binding} />);
    expect(volRoot.querySelector("textarea")).toBeNull();
    expect(volRoot.querySelector(".pe-bbox")).not.toBeNull();
  });

  it("renders a collapsed JSON fallback for truly unknown nested objects and validates before applying", async () => {
    const custom = { nested: { items: [1, 2, 3], meta: { tag: "custom" } } };
    const state = makeBinding<unknown>(custom);
    const root = mount(<ValueEditor options={{ kind: "json" }} value={state.current} binding={state.binding} />);

    // Collapsed by default.
    expect(root.querySelector("textarea")).toBeNull();
    const toggle = root.querySelector(".pe-json-toggle") as HTMLButtonElement;
    expect(toggle).not.toBeNull();
    toggle.click();
    await flush();

    const textarea = root.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();

    // Invalid JSON disables Apply and shows error status.
    textarea.value = "{ invalid json";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    const applyBtn = [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Apply") as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(true);
    expect(root.querySelector(".pe-json-status.error")?.textContent).toBe("Invalid JSON");

    // Valid JSON enables Apply and commits parsed object.
    textarea.value = '{"nested":{"items":[4,5],"meta":{"tag":"ok"}}}';
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    expect(applyBtn.disabled).toBe(false);
    applyBtn.click();
    await flush();
    expect(state.current).toEqual({ nested: { items: [4, 5], meta: { tag: "ok" } } });
  });
});

@register("EditorTest.ExtraDataStub")
class ExtraDataStub extends Component {}

function makeFakeDoc(scene: Scene, selected: GameObject[]) {
  const revision = signal(0);
  const selection = signal<GameObject[]>(selected);
  const doc = {
    scene,
    revision,
    selection,
    edit: (_label: string, mutate: () => void) => {
      mutate();
      revision.value++;
    },
    beginContinuous: () => {},
    updateContinuous: (mutate: () => void) => {
      mutate();
      revision.value++;
    },
    endContinuous: () => {},
    select: (next: GameObject[]) => {
      selection.value = next;
    },
  } as unknown as EditorDocument;
  return doc;
}

describe("TransformSection", () => {
  it("supports uniform scale lock, proportional scaling, aligned per-row reset buttons, and copy/paste transform", async () => {
    const scene = new Scene({ isEditor: true });
    const go = scene.createObject(true, "Cube");
    go.localPosition = new Vector3(-100, -85, 60);
    go.localScale = new Vector3(1, 1, 1);

    const target = scene.createObject(true, "Target");
    editor.active.value = makeFakeDoc(scene, [go]);

    const root = mount(<TransformSection go={go} />);

    // All three rows render with aligned action tracks.
    const rows = root.querySelectorAll(".transform-row");
    expect(rows.length).toBe(3);
    expect(root.querySelectorAll(".transform-row-action").length).toBe(3);

    // Position is modified -> its reset button lives in the dedicated right column.
    const resetPos = rows[0].querySelector(".transform-row-action button[aria-label='Reset Position']") as HTMLButtonElement;
    expect(resetPos).not.toBeNull();
    // Scale is (1,1,1) -> no reset button in row 2 action track, but track still exists.
    expect(rows[2].querySelector(".transform-row-action button")).toBeNull();

    // Scale lock defaults to locked when x === y === z.
    const lockBtn = root.querySelector('button[aria-label="Unlock uniform scale"]') as HTMLButtonElement;
    expect(lockBtn).not.toBeNull();
    expect(lockBtn.getAttribute("aria-pressed")).toBe("true");

    // Editing Scale X while locked updates all 3 axes uniformly.
    const scaleX = root.querySelector('input[aria-label="Scale X"]') as HTMLInputElement;
    await setInputAndCommit(scaleX, "2.5");
    expect(go.localScale).toEqual(new Vector3(2.5, 2.5, 2.5));

    // Re-render and unlock scale, then edit Scale X independently.
    render(<TransformSection go={go} />, root);
    await flush();
    const unlockBtn = root.querySelector('button[aria-label="Unlock uniform scale"]') as HTMLButtonElement;
    unlockBtn.click();
    await flush();
    const scaleXUnlocked = root.querySelector('input[aria-label="Scale X"]') as HTMLInputElement;
    await setInputAndCommit(scaleXUnlocked, "5");
    expect(go.localScale).toEqual(new Vector3(5, 2.5, 2.5));

    // Re-lock on non-uniform scale (5, 2.5, 2.5) and scale X to 10 -> proportional (10, 5, 5).
    render(<TransformSection go={go} />, root);
    await flush();
    const relockBtn = root.querySelector('button[aria-label="Lock uniform scale"]') as HTMLButtonElement;
    relockBtn.click();
    await flush();
    const scaleXRelocked = root.querySelector('input[aria-label="Scale X"]') as HTMLInputElement;
    await setInputAndCommit(scaleXRelocked, "10");
    expect(go.localScale).toEqual(new Vector3(10, 5, 5));

    // Copy Transform and paste onto target object.
    const copyBtn = root.querySelector('button[aria-label="Copy Transform"]') as HTMLButtonElement;
    copyBtn.click();
    await flush();

    render(<TransformSection go={target} />, root);
    await flush();
    const pasteBtn = root.querySelector('button[aria-label="Paste Transform"]') as HTMLButtonElement;
    expect(pasteBtn.disabled).toBe(false);
    pasteBtn.click();
    await flush();
    expect(target.localPosition).toEqual(new Vector3(-100, -85, 60));
    expect(target.localScale).toEqual(new Vector3(10, 5, 5));

    // Clicking per-row Reset Position resets only position.
    render(<TransformSection go={target} />, root);
    await flush();
    const resetTargetPos = root.querySelector('button[aria-label="Reset Position"]') as HTMLButtonElement;
    resetTargetPos.click();
    await flush();
    expect(target.localPosition).toEqual(Vector3.zero);
    expect(target.localScale).toEqual(new Vector3(10, 5, 5));
  });
});

describe("Inspector additional data and missing component copy", () => {
  it("hides empty Visualizer metadata and renders remaining keys as clean collapsed Additional Data without Unported Fields jargon", async () => {
    expect(filterExtraFields({ Visualizer: {} })).toEqual([]);
    expect(filterExtraFields({ Contribution: "Diffuse, Specular", Visualizer: {} })).toEqual([
      ["Contribution", "Diffuse, Specular"],
    ]);

    const scene = new Scene({ isEditor: true });
    const go = scene.createObject(true, "Light");

    const emptyOnly = go.addComponent(ExtraDataStub);
    emptyOnly.extraJson = { Visualizer: {} };

    const withData = go.addComponent(ExtraDataStub);
    withData.extraJson = { Contribution: "Diffuse, Specular", Visualizer: {} };

    const missing = go.addComponent(MissingComponent);
    missing.json = { __type: "Custom.UnknownThing", Foo: 42 };

    editor.active.value = makeFakeDoc(scene, [go]);
    const root = mount(<Inspector />);
    await flush();

    const fullText = root.textContent ?? "";
    expect(fullText).not.toContain("Unported Fields");
    expect(fullText).not.toContain("not been ported yet");
    expect(fullText).toContain("Unknown component type. Its saved data is preserved.");

    // Only the second ExtraDataStub renders an Additional Data disclosure (emptyOnly hides Visualizer: {}).
    const disclosures = root.querySelectorAll(".extra-fields-toggle");
    expect(disclosures.length).toBe(1);
    expect(disclosures[0].textContent).toContain("Additional Data (1)");
    // Collapsed by default.
    expect(root.querySelector(".extra-data-list")).toBeNull();

    // Expand to view clean key/value rows and Copy JSON button.
    (disclosures[0] as HTMLButtonElement).click();
    await flush();

    const rows = root.querySelectorAll(".extra-data-row");
    expect(rows.length).toBe(1);
    expect(rows[0].querySelector(".extra-data-key")?.textContent).toBe("Contribution");
    expect(rows[0].querySelector(".extra-data-val")?.textContent).toBe("Diffuse, Specular");
    expect(root.querySelector(".extra-copy-btn")?.textContent).toContain("Copy JSON");
  });
});
