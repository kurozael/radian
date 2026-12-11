import { Window } from "happy-dom";
import { options, render } from "preact";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  Color,
  EditorExtensions,
  Scene,
  type EditorViewportContext,
  type EditorViewportFrame,
  type EditorViewportTool,
  type EditorViewportToolControls,
  type GameObject,
} from "@radianengine/engine";
import { signal } from "@preact/signals";
import type { EditorDocument } from "../state/document.ts";
import { ViewportExtensionTools, type ViewportExtensionSync } from "./ViewportExtensionTools.tsx";

let domWindow: Window;
let container: HTMLDivElement | null = null;
let previousTools: readonly EditorViewportTool[] = [];
let previousRaf: typeof options.requestAnimationFrame;

async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  await Promise.resolve();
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
  });
  previousTools = EditorExtensions.getViewportTools();
  previousRaf = options.requestAnimationFrame;
  options.requestAnimationFrame = (cb) => {
    setTimeout(cb, 0);
  };
});

afterEach(() => {
  if (container) {
    render(null, container);
    container.remove();
    container = null;
  }
  EditorExtensions.clearViewportTools();
  for (const tool of previousTools)
    EditorExtensions.registerViewportTool(tool);
});

afterAll(() => {
  options.requestAnimationFrame = previousRaf;
  domWindow.close();
});

function makeDoc(kind: "prefab" | "scene", scene: Scene, selected: GameObject[] = []): EditorDocument {
  return {
    kind,
    title: kind === "prefab" ? "prop_crate.prefab" : "sandbox.scene",
    path: kind === "prefab" ? "prefabs/prop_crate.prefab" : "scenes/sandbox.scene",
    scene,
    isPlaySession: false,
    dirty: signal(false),
    revision: signal(0),
    selection: signal(selected),
    get topLevel() {
      return scene.children;
    },
  } as unknown as EditorDocument;
}

describe("EditorExtensions & ViewportExtensionTools", () => {
  it("registers tools sorted by order, supports hotload replacement, and guards stale unregister callbacks", () => {
    EditorExtensions.clearViewportTools();

    const unregB = EditorExtensions.registerViewportTool({
      id: "tool-b",
      label: "Beta",
      order: 20,
      mount: () => {},
    });
    const unregA = EditorExtensions.registerViewportTool({
      id: "tool-a",
      label: "Alpha",
      order: -10,
      mount: () => {},
    });
    const unregC = EditorExtensions.registerViewportTool({
      id: "tool-c",
      label: "Gamma",
      mount: () => {},
    });

    expect(EditorExtensions.getViewportTools().map((t) => t.id)).toEqual(["tool-a", "tool-c", "tool-b"]);

    // Hotload replacement keeps id and ignores stale unregister callback from prior instance.
    const unregA2 = EditorExtensions.registerViewportTool({
      id: "tool-a",
      label: "Alpha v2",
      order: -10,
      mount: () => {},
    });
    unregA();
    expect(EditorExtensions.getViewportTool("tool-a")?.label).toBe("Alpha v2");

    unregA2();
    expect(EditorExtensions.getViewportTool("tool-a")).toBeUndefined();

    unregB();
    unregC();
    expect(EditorExtensions.getViewportTools()).toHaveLength(0);
  });

  it("renders chips in order, filters with isAvailable, and handles mount/unmount + onContextChange", async () => {
    EditorExtensions.clearViewportTools();

    const mountSpy = vi.fn();
    const unmountSpy = vi.fn();
    const ctxChangeSpy = vi.fn();
    let capturedControls: EditorViewportToolControls | null = null;

    EditorExtensions.registerViewportTool({
      id: "prefab-only",
      label: "Prefab Tool",
      icon: "tune",
      order: 1,
      isAvailable: (ctx) => ctx.docKind === "prefab",
      mount(host, ctx, controls) {
        mountSpy(ctx);
        capturedControls = controls;
        const el = document.createElement("div");
        el.className = "test-addon-body";
        el.textContent = `Mounted:${ctx.docTitle}`;
        host.appendChild(el);
        return () => unmountSpy();
      },
      onContextChange(ctx) {
        ctxChangeSpy(ctx);
      },
    });

    EditorExtensions.registerViewportTool({
      id: "scene-only",
      label: "Scene Tool",
      order: 2,
      isAvailable: (ctx) => ctx.docKind === "scene",
      mount: () => {},
    });

    const scene = new Scene({ activate: false, createSystems: false, isEditor: true });
    try {
      const obj = scene.createObject(true, "Crate");
      const doc = makeDoc("prefab", scene, []);
      const syncRef: { current: ViewportExtensionSync | null } = { current: null };
      let activeId: string | null = null;

      container = document.createElement("div");
      document.body.appendChild(container);

      const rerender = () =>
        render(
          <ViewportExtensionTools
            doc={doc}
            activeToolId={activeId}
            onActiveToolChange={(next) => {
              activeId = next;
              rerender();
            }}
            syncRef={syncRef}
          />,
          container!,
        );

      rerender();
      await flush();

      // Only the prefab-available tool should render.
      const chips = [...container.querySelectorAll<HTMLButtonElement>(".ext-tool-chip")];
      expect(chips).toHaveLength(1);
      expect(chips[0].textContent).toContain("Prefab Tool");

      // Open the popover by clicking its HUD chip.
      chips[0].click();
      await flush();

      expect(activeId).toBe("prefab-only");
      expect(mountSpy).toHaveBeenCalledTimes(1);
      expect(ctxChangeSpy).toHaveBeenCalledTimes(0);
      expect(container.querySelector(".test-addon-body")?.textContent).toBe("Mounted:prop_crate.prefab");

      // Selection update notifies onContextChange without remounting.
      doc.selection.value = [obj];
      await flush();
      expect(mountSpy).toHaveBeenCalledTimes(1);
      expect(ctxChangeSpy).toHaveBeenCalledTimes(1);
      const changedCtx = ctxChangeSpy.mock.calls[0][0] as EditorViewportContext;
      expect(changedCtx.selection).toEqual([obj]);
      expect(changedCtx.topLevel).toEqual([obj]);

      // Imperative setChip updates chip label, active class, and swatch background.
      capturedControls!.setChip({
        label: "Preset A",
        active: true,
        swatchBackground: "rgb(20, 180, 220)",
      });
      await flush();

      const updatedChip = container.querySelector<HTMLButtonElement>(".ext-tool-chip")!;
      expect(updatedChip.classList.contains("active")).toBe(true);
      expect(updatedChip.querySelector(".ext-tool-chip-label")?.textContent).toBe("Preset A");
      expect(updatedChip.querySelector<HTMLElement>(".ext-tool-chip-swatch")?.style.background).toContain("rgb(20, 180, 220)");

      // Closing via controls.close() invokes mount cleanup while preserving chip override.
      capturedControls!.close();
      await flush();

      expect(activeId).toBeNull();
      expect(unmountSpy).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".ext-tool-popover")).toBeNull();
      expect(container.querySelector(".ext-tool-chip-label")?.textContent).toBe("Preset A");
      expect(container.querySelector(".ext-tool-chip")?.classList.contains("active")).toBe(true);

      // Clearing chip patch restores default label and icon.
      capturedControls!.setChip({ label: null, active: false, swatchBackground: null });
      await flush();
      expect(container.querySelector(".ext-tool-chip-label")?.textContent).toBe("Prefab Tool");
      expect(container.querySelector(".ext-tool-chip-swatch")).toBeNull();
      expect(container.querySelector(".ext-tool-chip")?.classList.contains("active")).toBe(false);
    } finally {
      scene.destroyImmediate();
    }
  });

  it("closes on Escape and lets nested native ColorPickerPopover consume the first Escape", async () => {
    EditorExtensions.clearViewportTools();

    let controlsRef: EditorViewportToolControls | null = null;
    let anchorBtn: HTMLButtonElement | null = null;
    const onColorChange = vi.fn();

    EditorExtensions.registerViewportTool({
      id: "color-tool",
      label: "Look",
      mount(host, _ctx, controls) {
        controlsRef = controls;
        anchorBtn = document.createElement("button");
        anchorBtn.textContent = "Pick";
        host.appendChild(anchorBtn);
      },
    });

    const scene = new Scene({ activate: false, createSystems: false, isEditor: true });
    try {
      const doc = makeDoc("prefab", scene);
      const syncRef: { current: ViewportExtensionSync | null } = { current: null };
      let activeId: string | null = "color-tool";

      container = document.createElement("div");
      document.body.appendChild(container);

      const rerender = () =>
        render(
          <ViewportExtensionTools
            doc={doc}
            activeToolId={activeId}
            onActiveToolChange={(next) => {
              activeId = next;
              rerender();
            }}
            syncRef={syncRef}
          />,
          container!,
        );

      rerender();
      await flush();

      const activeControls = controlsRef as EditorViewportToolControls | null;
      const activeAnchor = anchorBtn as HTMLButtonElement | null;
      expect(activeControls?.openColorPicker).toBeTypeOf("function");
      activeControls!.openColorPicker!(activeAnchor!, new Color(0.2, 0.5, 0.8, 1), onColorChange);
      await flush();

      // ColorPickerPopover renders into document.body via EditorPortal.
      expect(document.body.querySelector(".cp-popover")).not.toBeNull();

      // First Escape closes only the color picker, keeping the tool popover open.
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await flush();
      expect(document.body.querySelector(".cp-popover")).toBeNull();
      expect(activeId).toBe("color-tool");

      // Second Escape closes the tool popover.
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await flush();
      expect(activeId).toBeNull();
    } finally {
      scene.destroyImmediate();
    }
  });

  it("runs onFrame every edit frame without dirtying the document and calls onDeactivate on doc switch or unmount", async () => {
    EditorExtensions.clearViewportTools();

    const frames: EditorViewportFrame[] = [];
    const deactivateSpy = vi.fn();

    EditorExtensions.registerViewportTool({
      id: "preview-tool",
      label: "Preview",
      mount: () => {},
      onFrame(frame) {
        frames.push(frame);
        frame.controls.setChip({ active: true, label: `Objects: ${frame.topLevel.length}` });
      },
      onDeactivate() {
        deactivateSpy();
      },
    });

    const sceneA = new Scene({ activate: false, createSystems: false, isEditor: true });
    const sceneB = new Scene({ activate: false, createSystems: false, isEditor: true });
    try {
      const objA = sceneA.createObject(true, "MeshA");
      const docA = makeDoc("prefab", sceneA, [objA]);
      const docB = makeDoc("scene", sceneB, []);
      const syncRef: { current: ViewportExtensionSync | null } = { current: null };

      container = document.createElement("div");
      document.body.appendChild(container);

      render(
        <ViewportExtensionTools
          doc={docA}
          activeToolId={null}
          onActiveToolChange={() => {}}
          syncRef={syncRef}
        />,
        container,
      );
      await flush();

      expect(syncRef.current).toBeTypeOf("function");
      syncRef.current!({ doc: docA, selection: [objA], showGame: false, dt: 0.016 });
      await flush();

      expect(frames).toHaveLength(1);
      expect(frames[0].scene).toBe(sceneA);
      expect(frames[0].docKind).toBe("prefab");
      expect(frames[0].docPath).toBe("prefabs/prop_crate.prefab");
      expect(frames[0].selection).toEqual([objA]);
      expect(frames[0].dt).toBeCloseTo(0.016, 5);
      expect(docA.dirty.value).toBe(false);
      expect(container.querySelector(".ext-tool-chip-label")?.textContent).toBe("Objects: 1");

      // Switching documents triggers onDeactivate on the previous document and resets chip overrides.
      render(
        <ViewportExtensionTools
          doc={docB}
          activeToolId={null}
          onActiveToolChange={() => {}}
          syncRef={syncRef}
        />,
        container,
      );
      await flush();
      expect(deactivateSpy).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".ext-tool-chip-label")?.textContent).toBe("Preview");

      // Unmounting (e.g. play mode / Game view / doc close) calls onDeactivate cleanly.
      render(null, container);
      await flush();
      expect(deactivateSpy).toHaveBeenCalledTimes(2);
      expect(syncRef.current).toBeNull();
    } finally {
      sceneA.destroyImmediate();
      sceneB.destroyImmediate();
    }
  });

  it("remounts cleanly and deactivates the old instance when hotload replaces an open tool", async () => {
    EditorExtensions.clearViewportTools();

    const cleanupV1 = vi.fn();
    const deactivateV1 = vi.fn();
    const mountV2 = vi.fn();

    EditorExtensions.registerViewportTool({
      id: "hot-tool",
      label: "Tool v1",
      mount(host) {
        const el = document.createElement("div");
        el.textContent = "v1";
        host.appendChild(el);
        return cleanupV1;
      },
      onDeactivate: deactivateV1,
    });

    const scene = new Scene({ activate: false, createSystems: false, isEditor: true });
    try {
      const doc = makeDoc("prefab", scene);
      const syncRef: { current: ViewportExtensionSync | null } = { current: null };

      container = document.createElement("div");
      document.body.appendChild(container);

      render(
        <ViewportExtensionTools
          doc={doc}
          activeToolId="hot-tool"
          onActiveToolChange={() => {}}
          syncRef={syncRef}
        />,
        container,
      );
      await flush();
      expect(container.querySelector(".ext-tool-host")?.textContent).toBe("v1");

      // Simulate hotload replacing the tool under the same stable id.
      EditorExtensions.registerViewportTool({
        id: "hot-tool",
        label: "Tool v2",
        mount(host) {
          mountV2();
          const el = document.createElement("div");
          el.textContent = "v2";
          host.appendChild(el);
        },
      });
      await flush();

      expect(deactivateV1).toHaveBeenCalledTimes(1);
      expect(cleanupV1).toHaveBeenCalledTimes(1);
      expect(mountV2).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".ext-tool-chip-label")?.textContent).toBe("Tool v2");
      expect(container.querySelector(".ext-tool-host")?.textContent).toBe("v2");
    } finally {
      scene.destroyImmediate();
    }
  });
});
