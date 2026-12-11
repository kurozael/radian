import { editor, type TransformTool, type ViewMode } from "../state/editor.ts";
import { Viewport, frameSelection } from "./Viewport.tsx";
import { IconColors } from "./icons.ts";
import { showMenuAt } from "./popup.tsx";

/** Gizmo mode buttons of the viewport's tool strip. */
const TOOLS: Array<{ tool: TransformTool; icon: string; label: string; title: string }> = [
  { tool: "move", icon: "open_with", label: "Move", title: "Move Tool (W)" },
  { tool: "rotate", icon: "rotate_right", label: "Rotate", title: "Rotate Tool (E)" },
  { tool: "scale", icon: "open_in_full", label: "Scale", title: "Scale Tool (R)" },
];

/** The Scene and Game tabs. */
const VIEWS: Array<{ view: ViewMode; icon: string; label: string; title: string }> = [
  { view: "scene", icon: "grid_on", label: "Scene", title: "Edit through the editor camera" },
  { view: "game", icon: "sports_esports", label: "Game", title: "See the scene through its main camera; play mode uses this view" },
];

/** Keep focus where it is (the viewport) when a header or overlay button is pressed. */
function keepFocus(e: MouseEvent): void {
  e.preventDefault();
}

/** Open documents; the one being played shows a play icon and opens the play session. */
function DocumentTabs() {
  const docs = editor.documents.value;
  const active = editor.active.value;
  const playing = editor.playing.value;

  return (
    <div class="doc-tabs" role="tablist" aria-label="Open Documents">
      {docs.map((doc) => {
        const isPlaying = playing?.playSource === doc;
        const isActive = doc === active || (isPlaying && active === playing);
        const titleParts = [doc.path];
        if (doc.dirty.value)
          titleParts.push("(Unsaved)");
        if (isPlaying)
          titleParts.push("(Playing)");

        return (
          <div
            key={doc.path}
            role="tab"
            aria-selected={isActive}
            class={`doc-tab${isActive ? " active" : ""}${isPlaying ? " playing" : ""}`}
            title={titleParts.join(" ")}
            onClick={() => editor.focus(doc)}
            onAuxClick={(e) => e.button === 1 && editor.close(doc)}
          >
            <span class="icon" style={{ color: isPlaying ? "var(--play)" : doc.kind === "prefab" ? IconColors.prefab : IconColors.scene }}>
              {isPlaying ? "play_circle" : doc.kind === "prefab" ? "deployed_code" : "landscape"}
            </span>
            <span class="label">{doc.title}</span>
            {doc.dirty.value && <span class="dirty" title="Unsaved Changes" />}
            <span
              class="icon close"
              title="Close Tab"
              aria-label={`Close ${doc.title}`}
              onClick={(e) => {
                e.stopPropagation();
                editor.close(doc);
              }}
            >
              close
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** The centre header: Scene and Game tabs, open documents, and view options, grid, undo and redo. */
function ViewHeader() {
  const doc = editor.active.value;
  void doc?.revision.value;
  const view = editor.view.value;
  const playing = !!editor.playing.value;
  const paused = editor.paused.value;
  const ejected = editor.ejected.value;

  return (
    <div class="view-header">
      <div class="view-tabs" role="tablist" aria-label="Viewport Mode">
        {VIEWS.map((v) => (
          <button
            key={v.view}
            role="tab"
            aria-selected={view === v.view}
            class={`view-tab${view === v.view ? " active" : ""}`}
            title={v.title}
            onMouseDown={keepFocus}
            onClick={() => editor.setView(v.view)}
          >
            <span class="icon">{v.icon}</span>
            {v.label}
          </button>
        ))}
      </div>
      <DocumentTabs />
      <div class="view-actions">
        {playing && (
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "5px",
              height: "20px",
              padding: "0 8px",
              marginRight: "3px",
              borderRadius: "10px",
              border: `1px solid ${paused || ejected ? "var(--warn-border, rgba(232, 176, 74, 0.4))" : "var(--good-border, rgba(61, 214, 140, 0.38))"}`,
              background: paused || ejected ? "var(--warn-soft, rgba(232, 176, 74, 0.14))" : "var(--good-soft, rgba(61, 214, 140, 0.14))",
              color: paused || ejected ? "var(--warn, #e8b04a)" : "var(--good, #3dd68c)",
              fontSize: "10px",
              fontWeight: 700,
              letterSpacing: "0.05em",
              textTransform: "uppercase",
              whiteSpace: "nowrap",
            }}
            title={paused ? "Play session is paused" : ejected ? "Ejected to editor camera (F8 to return)" : "Play session active (F5 to stop)"}
          >
            <span
              style={{
                width: "6px",
                height: "6px",
                borderRadius: "50%",
                background: "currentColor",
              }}
            />
            {paused ? "Paused" : ejected ? "Ejected" : "Playmode"}
          </span>
        )}
        <button
          class="icon-button"
          title="View Options"
          aria-label="View Options"
          onMouseDown={keepFocus}
          onClick={(e) =>
            showMenuAt(
              e.currentTarget,
              [
                { label: "Grid", icon: "grid_4x4", checked: editor.showGrid.value, action: () => (editor.showGrid.value = !editor.showGrid.value) },
                { label: "Gizmos", icon: "category", checked: editor.showGizmos.value, action: () => (editor.showGizmos.value = !editor.showGizmos.value) },
                { label: "Local Space", icon: "my_location", hint: "X", checked: editor.localSpace.value, action: () => (editor.localSpace.value = !editor.localSpace.value) },
                { label: "Grid Snapping", icon: "straighten", checked: editor.snapping.value, action: () => (editor.snapping.value = !editor.snapping.value) },
              ],
              "view:options",
              "right",
            )
          }
        >
          <span class="icon">visibility</span>
        </button>
        <button
          class={`tool-button${editor.showGrid.value ? " active" : ""}`}
          title="Toggle Grid"
          aria-label="Toggle Grid"
          aria-pressed={editor.showGrid.value}
          onMouseDown={keepFocus}
          onClick={() => (editor.showGrid.value = !editor.showGrid.value)}
        >
          <span class="icon">grid_4x4</span>
        </button>
        <button
          class={`tool-button${editor.showGizmos.value ? " active" : ""}`}
          title="Toggle Gizmos"
          aria-label="Toggle Gizmos"
          aria-pressed={editor.showGizmos.value}
          onMouseDown={keepFocus}
          onClick={() => (editor.showGizmos.value = !editor.showGizmos.value)}
        >
          <span class="icon">category</span>
        </button>
        <span class="divider" />
        <button
          class="icon-button"
          title={doc?.undoLabel ? `Undo ${doc.undoLabel} (Ctrl+Z)` : "Undo (Ctrl+Z)"}
          aria-label="Undo"
          disabled={!doc?.canUndo}
          onMouseDown={keepFocus}
          onClick={() => editor.undo()}
        >
          <span class="icon">undo</span>
        </button>
        <button
          class="icon-button"
          title="Redo (Ctrl+Y)"
          aria-label="Redo"
          disabled={!doc?.canRedo}
          onMouseDown={keepFocus}
          onClick={() => editor.redo()}
        >
          <span class="icon">redo</span>
        </button>
        {doc && !doc.isPlaySession && doc.dirty.value && (
          <>
            <span class="divider" />
            <button
              class="tool-button active"
              title="Save active document (Ctrl+S)"
              aria-label="Save Active Document"
              onMouseDown={keepFocus}
              onClick={() => void editor.save()}
            >
              <span class="icon">save</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** The floating transform tool strip at the viewport's top-left (scene view only). */
function ToolStrip() {
  if (editor.view.value === "game" || !editor.active.value)
    return null;

  return (
    <div
      class="tool-strip"
      role="toolbar"
      aria-label="Transform Tools"
      style={{ zIndex: "var(--z-overlay, 40)" }}
    >
      {TOOLS.map((t) => (
        <button
          key={t.tool}
          class={`tool-button${editor.tool.value === t.tool ? " active" : ""}`}
          title={t.title}
          aria-label={t.label}
          aria-pressed={editor.tool.value === t.tool}
          onMouseDown={keepFocus}
          onClick={() => (editor.tool.value = t.tool)}
        >
          <span class="icon">{t.icon}</span>
        </button>
      ))}
      <span class="divider" />
      <button
        class={`tool-button${editor.localSpace.value ? " active" : ""}`}
        title={editor.localSpace.value ? "Local Space (X)" : "World Space (X)"}
        aria-label={editor.localSpace.value ? "Local Space" : "World Space"}
        aria-pressed={editor.localSpace.value}
        onMouseDown={keepFocus}
        onClick={() => (editor.localSpace.value = !editor.localSpace.value)}
      >
        <span class="icon">{editor.localSpace.value ? "my_location" : "public"}</span>
      </button>
      <button
        class={`tool-button${editor.snapping.value ? " active" : ""}`}
        title="Grid Snapping (hold Ctrl to invert)"
        aria-label="Grid Snapping"
        aria-pressed={editor.snapping.value}
        onMouseDown={keepFocus}
        onClick={() => (editor.snapping.value = !editor.snapping.value)}
      >
        <span class="icon">straighten</span>
      </button>
      <span class="divider" />
      <button
        class="tool-button"
        title="Frame Selection (F)"
        aria-label="Frame Selection"
        onMouseDown={keepFocus}
        onClick={() => frameSelection()}
      >
        <span class="icon">center_focus_strong</span>
      </button>
    </div>
  );
}

/** The centre column: header, then the isolated viewport stacking context with its floating tools. */
export function CenterPanel() {
  const playing = !!editor.playing.value;

  return (
    <div class="center">
      <ViewHeader />
      <div
        class="view-area"
        data-playing={playing ? "true" : "false"}
        style={{
          isolation: "isolate",
          position: "relative",
          zIndex: "var(--z-viewport, 1)",
          contain: "layout style",
        }}
      >
        <Viewport />
        <ToolStrip />
      </div>
    </div>
  );
}
