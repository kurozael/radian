import { useEffect } from "preact/hooks";
import { editor } from "../state/editor.ts";
import { Toolbar } from "./Toolbar.tsx";
import { Hierarchy } from "./Hierarchy.tsx";
import { Inspector } from "./Inspector.tsx";
import { CenterPanel } from "./CenterPanel.tsx";
import { AssetBrowser } from "./AssetBrowser.tsx";
import { Console } from "./Console.tsx";
import { PopupHost } from "./popup.tsx";
import { AssetPickerHost } from "./AssetPicker.tsx";
import { DialogHost } from "./dialog.tsx";
import { InfoModalHost } from "./menus.tsx";
import { ProjectSettingsHost } from "./ProjectSettings.tsx";
import { CommandPaletteHost, openCommandPalette, paletteMode } from "./CommandPalette.tsx";
import { StatusBar } from "./StatusBar.tsx";
import { DEFAULT_LAYOUT, bottomTab, layout, saveLayout } from "./layout.ts";

/** A draggable panel edge; sizes persist when the drag ends and double-click resets to default. */
function Splitter({ edge }: { edge: "left" | "right" | "bottom" }) {
  const vertical = edge !== "bottom";

  const onPointerDown = (e: PointerEvent) => {
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    target.classList.add("dragging");
    const start = { x: e.clientX, y: e.clientY, ...layout.value };

    const move = (ev: PointerEvent) => {
      const next = { ...layout.value };
      if (edge === "left") next.left = Math.max(160, Math.min(600, start.left + ev.clientX - start.x));
      if (edge === "right") next.right = Math.max(240, Math.min(700, start.right - (ev.clientX - start.x)));
      if (edge === "bottom") next.bottom = Math.max(120, Math.min(window.innerHeight - 200, start.bottom - (ev.clientY - start.y)));
      layout.value = next;
    };

    const up = () => {
      target.classList.remove("dragging");
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      target.removeEventListener("pointercancel", up);
      saveLayout();
    };

    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
    target.addEventListener("pointercancel", up);
  };

  const onDblClick = () => {
    layout.value = { ...layout.value, [edge]: DEFAULT_LAYOUT[edge] };
    saveLayout();
  };

  return (
    <div
      class={`splitter ${vertical ? "v" : "h"} ${edge}`}
      title="Drag to resize, double-click to reset"
      onPointerDown={onPointerDown}
      onDblClick={onDblClick}
    />
  );
}

/** True while focus is in a text field, where shortcuts must not fire. */
function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement;
}

/**
 * Global shortcuts. Viewport-only keys (W/E/R/F) live in the viewport. While playing with the game view
 * focused (not ejected), keys belong to the game - only F5 (stop) and F8 (eject) stay with the editor.
 */
function useShortcuts(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      if (key === "f5") {
        e.preventDefault();
        editor.togglePlay();
        return;
      }

      if (key === "f8" && editor.playing.value) {
        e.preventDefault();
        editor.toggleEject();
        return;
      }

      const gameFocused = editor.playing.value && !editor.ejected.value && (e.target as HTMLElement | null)?.closest?.(".viewport");
      if (gameFocused)
        return;

      if (mod && key === "k") {
        e.preventDefault();
        openCommandPalette(paletteMode.value ? (paletteMode.value === "commands" ? "all" : "commands") : "all");
        return;
      }

      if (mod && key === "p") {
        e.preventDefault();
        openCommandPalette(e.shiftKey ? "commands" : "files");
        return;
      }

      if (mod && key === "s") {
        e.preventDefault();
        void (e.shiftKey ? editor.saveAll() : editor.save());
        return;
      }

      if (isTyping(e.target))
        return;

      if (mod && key === "z" && !e.shiftKey) editor.undo();
      else if (mod && (key === "y" || (key === "z" && e.shiftKey))) editor.redo();
      else if (mod && key === "d") editor.duplicateSelection();
      else if (mod && key === "c") editor.copySelection();
      else if (mod && key === "v") editor.paste();
      else if (mod && key === "a" && editor.active.value) editor.selectAll();
      else if (key === "delete") editor.deleteSelection();
      else return;

      e.preventDefault();
    };

    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (editor.documents.value.some((d) => d.dirty.value))
        e.preventDefault();
    };

    window.addEventListener("keydown", onKey);
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, []);
}

/** The Browser and Console tabs under the viewport. */
function BottomPanel() {
  const tab = bottomTab.value;
  const { error: errors, warning: warnings } = editor.logCounts.value;

  return (
    <div class="bottom panel">
      <div class="panel-header tabs">
        <button class={`panel-title${tab === "browser" ? "" : " inactive"}`} onClick={() => (bottomTab.value = "browser")}>
          <span class="icon">folder_open</span>
          Browser
        </button>
        <button class={`panel-title${tab === "console" ? "" : " inactive"}`} onClick={() => (bottomTab.value = "console")}>
          <span class="icon">terminal</span>
          Console
          {errors > 0 && <span class="badge error">{errors}</span>}
          {errors === 0 && warnings > 0 && <span class="badge warn">{warnings}</span>}
        </button>
      </div>
      {tab === "browser" ? <AssetBrowser /> : <Console />}
    </div>
  );
}

/** The editor window. */
export function App() {
  useShortcuts();
  const { left, right, bottom } = layout.value;

  return (
    <div class="editor">
      <Toolbar />
      <div class="workspace" style={{ "--left": `${left}px`, "--right": `${right}px`, "--bottom": `${bottom}px` }}>
        <Hierarchy />
        <Splitter edge="left" />
        <CenterPanel />
        <Splitter edge="bottom" />
        <BottomPanel />
        <Splitter edge="right" />
        <Inspector />
      </div>
      <StatusBar />
      <PopupHost />
      <AssetPickerHost />
      <CommandPaletteHost />
      <InfoModalHost />
      <ProjectSettingsHost />
      <DialogHost />
    </div>
  );
}
