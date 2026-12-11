import { editor } from "../state/editor.ts";
import { IS_WEB_SANDBOX, sandboxFolderName, sandboxSource, webProjectOpen } from "../state/sandbox-api.ts";
import { bottomTab } from "./layout.ts";
import { infoModal } from "./menus.tsx";
import { openCommandPalette } from "./CommandPalette.tsx";

/** Human-readable name for the active transform gizmo tool. */
const TOOL_LABELS = { move: "Move", rotate: "Rotate", scale: "Scale" } as const;

/** Slim global status bar docked along the bottom of the editor window. */
export function StatusBar() {
  const doc = editor.active.value;
  void doc?.revision.value;
  const selection = editor.selection.value;
  const playing = editor.playing.value;
  const paused = editor.paused.value;
  const serverRunning = editor.server.value?.running ?? false;
  const codeLoaded = editor.codeLoaded.value;
  const codeRev = editor.codeRevision.value;
  const { error: errors, warning: warnings } = editor.logCounts.value;

  const selectionText =
    selection.length === 0
      ? "No selection"
      : selection.length === 1
        ? selection[0].name
        : `${selection.length} objects selected`;

  return (
    <div class="statusbar">
      <div class="statusbar-left">
        {playing && (
          <>
            <span class={`status-item ${paused ? "warn" : "good"}`} title="Active play session">
              <span class={`status-dot ${paused ? "warn" : "good"}`} />
              {paused ? "Paused" : "Playing"}
            </span>
            <span class="status-sep" />
          </>
        )}
        {doc ? (
          <button
            class={`status-item doc${doc.dirty.value ? " dirty" : ""}`}
            title={doc.dirty.value ? `Unsaved changes in ${doc.path} (Ctrl+S to save)` : doc.path}
            onClick={() => doc.dirty.value && !doc.isPlaySession && void editor.save()}
          >
            <span class="icon">{doc.kind === "prefab" ? "deployed_code" : "landscape"}</span>
            <span class="mono">{doc.path}</span>
            {doc.dirty.value && <span class="status-dot" title="Unsaved changes" />}
          </button>
        ) : (
          <span class="status-item muted">
            <span class="status-dot muted" />
            Ready
          </span>
        )}
        <span class="status-sep" />
        <span class="status-item muted tabular" title="Current selection">
          <span class="icon">ads_click</span>
          {selectionText}
        </span>
        {doc?.undoLabel && (
          <>
            <span class="status-sep" />
            <button class="status-item muted" title="Undo last edit (Ctrl+Z)" onClick={() => editor.undo()}>
              <span class="icon">undo</span>
              {doc.undoLabel}
            </button>
          </>
        )}
      </div>

      <div class="statusbar-right">
        {doc && editor.view.value === "scene" && (
          <>
            <button
              class="status-item"
              title="Cycle Transform Tool (W / E / R)"
              onClick={() => {
                const order = ["move", "rotate", "scale"] as const;
                const next = order[(order.indexOf(editor.tool.value) + 1) % order.length];
                editor.tool.value = next;
              }}
            >
              <span class="icon">{editor.tool.value === "move" ? "open_with" : editor.tool.value === "rotate" ? "rotate_right" : "open_in_full"}</span>
              {TOOL_LABELS[editor.tool.value]}
            </button>
            <button
              class={`status-item${editor.localSpace.value ? " active" : ""}`}
              title="Toggle Local / World Space (X)"
              onClick={() => (editor.localSpace.value = !editor.localSpace.value)}
            >
              <span class="icon">{editor.localSpace.value ? "my_location" : "public"}</span>
              {editor.localSpace.value ? "Local" : "World"}
            </button>
            <button
              class={`status-item${editor.snapping.value ? " active" : ""}`}
              title="Toggle Grid Snapping"
              onClick={() => (editor.snapping.value = !editor.snapping.value)}
            >
              <span class="icon">straighten</span>
              {editor.snapping.value ? "Snap On" : "Snap Off"}
            </button>
            <span class="status-sep" />
          </>
        )}
        {IS_WEB_SANDBOX ? (
          <button
            class={`status-item${webProjectOpen.value ? " good" : " muted"}`}
            title={
              !webProjectOpen.value
                ? "No project open (click to open a project folder from disk)"
                : sandboxSource.value === "browser-storage"
                  ? `Editing '${sandboxFolderName.value}' in local browser storage (use Export .zip to save to disk)`
                  : `Editing local project folder '${sandboxFolderName.value}' directly on disk (click to switch folder)`
            }
            onClick={() => void editor.openLocalFolder()}
          >
            <span class={`status-dot ${webProjectOpen.value ? "good" : "muted"}`} />
            {!webProjectOpen.value
              ? "No Project Open"
              : sandboxSource.value === "browser-storage"
                ? `Browser Storage: ${sandboxFolderName.value}`
                : `Local Disk: ${sandboxFolderName.value}`}
          </button>
        ) : (
          <button
            class={`status-item${serverRunning ? " good" : " muted"}`}
            title={serverRunning ? "Local dedicated server running on port 7777 (click to stop)" : "Local dedicated server stopped (click to start)"}
            onClick={() => void editor.toggleServer()}
          >
            <span class={`status-dot ${serverRunning ? "good" : "muted"}`} />
            {serverRunning ? "Server :7777" : "Server Off"}
          </button>
        )}
        {codeLoaded && (
          <>
            <span class="status-sep" />
            <span class="status-item muted tabular" title={codeRev > 0 ? `Project code hotloaded (${codeRev} reloads)` : "Project code loaded"}>
              <span class="status-dot good" />
              {codeRev > 0 ? `Hotload #${codeRev}` : "Code Ready"}
            </span>
          </>
        )}
        <span class="status-sep" />
        <button
          class={`status-item tabular${errors > 0 ? " danger" : warnings > 0 ? " warn" : " muted"}`}
          title="Open Console"
          onClick={() => (bottomTab.value = "console")}
        >
          <span class="icon">{errors > 0 ? "error" : warnings > 0 ? "warning" : "terminal"}</span>
          <span class="mono">{errors}</span>
          <span class="icon small-warn">warning</span>
          <span class="mono">{warnings}</span>
        </button>
        <span class="status-sep" />
        <button class="status-item muted" title="Command Palette (Ctrl+K)" onClick={() => openCommandPalette("all")}>
          <span class="icon">search</span>
          Ctrl+K
        </button>
        <button class="status-item muted" title="Keyboard Shortcuts" onClick={() => (infoModal.value = "shortcuts")}>
          <span class="icon">keyboard</span>
        </button>
      </div>
    </div>
  );
}
