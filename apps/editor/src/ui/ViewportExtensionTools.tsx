import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Color,
  EditorExtensions,
  type EditorColorPickerOptions,
  type EditorViewportChipPatch,
  type EditorViewportContext,
  type EditorViewportTool,
  type EditorViewportToolControls,
  type GameObject,
} from "@radianengine/engine";
import type { EditorDocument } from "../state/document.ts";
import { editor } from "../state/editor.ts";
import { ColorPickerPopover } from "./ColorPicker.tsx";
import type { Binding } from "./PropertyEditors.tsx";
import "./viewport-extensions.css";

/** Per-frame input handed from Viewport's animation loop to {@link ViewportExtensionTools}. */
export interface ViewportExtensionFrameInput {
  doc: EditorDocument;
  selection: readonly GameObject[];
  showGame: boolean;
  dt: number;
}

/** Imperative per-frame updater called from Viewport right before rendering. */
export type ViewportExtensionSync = (frame: ViewportExtensionFrameInput) => void;

/** Props for {@link ViewportExtensionTools}. */
export interface ViewportExtensionToolsProps {
  doc: EditorDocument;
  activeToolId: string | null;
  onActiveToolChange: (toolId: string | null) => void;
  syncRef: { current: ViewportExtensionSync | null };
}

interface ChipOverride {
  label?: string;
  active?: boolean;
  swatchBackground?: string | null;
  icon?: string;
  title?: string;
}

interface ActiveColorPickerState {
  anchorEl: HTMLElement;
  color: Color;
  initialColor: Color;
  hdr: boolean;
  onChange: (color: Color) => void;
  onClose?: () => void;
}

function buildViewportContext(
  doc: EditorDocument,
  selection: readonly GameObject[],
  showGame: boolean,
): EditorViewportContext {
  return {
    scene: doc.scene,
    docKind: doc.kind,
    docTitle: doc.title,
    docPath: doc.path,
    topLevel: doc.topLevel,
    selection,
    isPlaySession: doc.isPlaySession,
    showGame,
  };
}

function applyChipPatch(prev: ChipOverride | undefined, patch: EditorViewportChipPatch): ChipOverride | null {
  const next: ChipOverride = { ...prev };
  let changed = false;

  if (patch.label !== undefined) {
    const val = patch.label === null ? undefined : patch.label;
    if (next.label !== val) {
      if (val === undefined) delete next.label;
      else next.label = val;
      changed = true;
    }
  }
  if (patch.active !== undefined && next.active !== patch.active) {
    next.active = patch.active;
    changed = true;
  }
  if (patch.swatchBackground !== undefined && next.swatchBackground !== patch.swatchBackground) {
    if (patch.swatchBackground === null) delete next.swatchBackground;
    else next.swatchBackground = patch.swatchBackground;
    changed = true;
  }
  if (patch.icon !== undefined) {
    const val = patch.icon === null ? undefined : patch.icon;
    if (next.icon !== val) {
      if (val === undefined) delete next.icon;
      else next.icon = val;
      changed = true;
    }
  }
  if (patch.title !== undefined) {
    const val = patch.title === null ? undefined : patch.title;
    if (next.title !== val) {
      if (val === undefined) delete next.title;
      else next.title = val;
      changed = true;
    }
  }

  return changed ? next : null;
}

function safeDeactivate(tool: EditorViewportTool): void {
  try {
    tool.onDeactivate?.();
  } catch (err) {
    console.error(`[EditorExtensions] Tool "${tool.id}" onDeactivate failed:`, err);
  }
}

function ViewportToolPopover({
  tool,
  doc,
  ctx,
  controls,
}: {
  tool: EditorViewportTool;
  doc: EditorDocument;
  ctx: EditorViewportContext;
  controls: EditorViewportToolControls;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const controlsRef = useRef(controls);
  controlsRef.current = controls;
  const mountedRef = useRef(false);
  const lastNotifiedCtxRef = useRef<EditorViewportContext | null>(null);

  // Mount the addon's DOM inside `host` whenever the popover opens, the document switches, or hotload replaces `tool`.
  useEffect(() => {
    const host = hostRef.current;
    if (!host)
      return;

    host.replaceChildren();
    mountedRef.current = true;
    lastNotifiedCtxRef.current = ctxRef.current;
    let cleanup: (() => void) | void;
    try {
      cleanup = tool.mount(host, ctxRef.current, controlsRef.current);
    } catch (err) {
      console.error(`[EditorExtensions] Tool "${tool.id}" mount failed:`, err);
    }

    return () => {
      mountedRef.current = false;
      lastNotifiedCtxRef.current = null;
      if (typeof cleanup === "function") {
        try {
          cleanup();
        } catch (err) {
          console.error(`[EditorExtensions] Tool "${tool.id}" unmount cleanup failed:`, err);
        }
      }
      host.replaceChildren();
    };
  }, [tool, doc]);

  // Notify mounted addons when selection or scene revision updates while the popover stays open.
  useEffect(() => {
    if (!mountedRef.current || !tool.onContextChange || lastNotifiedCtxRef.current === ctx)
      return;
    lastNotifiedCtxRef.current = ctx;
    try {
      tool.onContextChange(ctx, controlsRef.current);
    } catch (err) {
      console.error(`[EditorExtensions] Tool "${tool.id}" onContextChange failed:`, err);
    }
  }, [tool, ctx]);

  return (
    <div
      class="ext-tool-popover"
      role="dialog"
      aria-label={tool.label}
      style={tool.width ? { width: `${tool.width}px` } : undefined}
    >
      <div ref={hostRef} class="ext-tool-host" />
    </div>
  );
}

/**
 * Renders all game-registered {@link EditorExtensions} viewport tools as native HUD chips
 * in `.viewport-hud-right`, manages popover lifecycle, Escape-to-close, per-frame `onFrame`
 * hooks, hotload re-sync, and clean `onDeactivate` teardown.
 */
export function ViewportExtensionTools({
  doc,
  activeToolId,
  onActiveToolChange,
  syncRef,
}: ViewportExtensionToolsProps) {
  const codeRevision = editor.codeRevision.value;
  const [tools, setTools] = useState<readonly EditorViewportTool[]>(() => EditorExtensions.getViewportTools());
  const [chipOverrides, setChipOverrides] = useState<Record<string, ChipOverride>>({});
  const [colorPicker, setColorPicker] = useState<ActiveColorPickerState | null>(null);

  const toolsRef = useRef(tools);
  toolsRef.current = tools;
  const prevToolMapRef = useRef<Map<string, EditorViewportTool>>(new Map());
  const activeToolIdRef = useRef(activeToolId);
  activeToolIdRef.current = activeToolId;
  const onActiveToolChangeRef = useRef(onActiveToolChange);
  onActiveToolChangeRef.current = onActiveToolChange;
  const colorPickerOpenRef = useRef(false);
  colorPickerOpenRef.current = colorPicker !== null;
  const controlsCacheRef = useRef<Map<string, EditorViewportToolControls>>(new Map());

  // Re-sync registered viewport tools on registry events and code hotload.
  useEffect(() => {
    setTools(EditorExtensions.getViewportTools());
    return EditorExtensions.subscribe(() => setTools(EditorExtensions.getViewportTools()));
  }, [codeRevision]);

  // Deactivate tools that were unregistered or replaced via hotload.
  useEffect(() => {
    const nextMap = new Map<string, EditorViewportTool>();
    for (const tool of tools)
      nextMap.set(tool.id, tool);

    const removedOrReplaced: string[] = [];
    for (const [id, prevTool] of prevToolMapRef.current) {
      if (nextMap.get(id) !== prevTool) {
        safeDeactivate(prevTool);
        removedOrReplaced.push(id);
      }
    }
    prevToolMapRef.current = nextMap;

    if (removedOrReplaced.length > 0) {
      setChipOverrides((prev) => {
        let changed = false;
        const copy = { ...prev };
        for (const id of removedOrReplaced) {
          if (id in copy) {
            delete copy[id];
            changed = true;
          }
        }
        return changed ? copy : prev;
      });
    }
  }, [tools]);

  // Deactivate all tools when switching documents or unmounting (play mode, Game view, doc close).
  useEffect(() => {
    return () => {
      setChipOverrides({});
      setColorPicker(null);
      for (const tool of toolsRef.current)
        safeDeactivate(tool);
    };
  }, [doc]);

  // Close any open native color picker when the active tool popover closes or switches.
  useEffect(() => {
    setColorPicker(null);
  }, [activeToolId]);

  const getControls = useCallback((toolId: string): EditorViewportToolControls => {
    let controls = controlsCacheRef.current.get(toolId);
    if (!controls) {
      controls = {
        setChip(patch: EditorViewportChipPatch) {
          setChipOverrides((prev) => {
            const next = applyChipPatch(prev[toolId], patch);
            if (!next)
              return prev;
            return { ...prev, [toolId]: next };
          });
        },
        close() {
          if (activeToolIdRef.current === toolId)
            onActiveToolChangeRef.current(null);
        },
        openColorPicker(
          anchor: HTMLElement,
          initial: Color,
          onChange: (color: Color) => void,
          options?: EditorColorPickerOptions,
        ) {
          const safeInitial = initial instanceof Color ? initial : new Color(1, 1, 1, 1);
          setColorPicker({
            anchorEl: anchor,
            color: safeInitial,
            initialColor: safeInitial,
            hdr: options?.hdr ?? false,
            onChange,
            onClose: options?.onClose,
          });
        },
      };
      controlsCacheRef.current.set(toolId, controls);
    }
    return controls;
  }, []);

  // Close the active extension popover on Escape (unless a nested ColorPickerPopover handles it first).
  useEffect(() => {
    if (!activeToolId)
      return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape")
        return;
      if (colorPickerOpenRef.current)
        return;
      e.preventDefault();
      e.stopPropagation();
      onActiveToolChangeRef.current(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [activeToolId]);

  // Register imperative per-frame hook invoked by Viewport right before renderer.render.
  useEffect(() => {
    syncRef.current = (input: ViewportExtensionFrameInput) => {
      const currentTools = toolsRef.current;
      if (currentTools.length === 0)
        return;

      const baseCtx = buildViewportContext(input.doc, input.selection, input.showGame);
      for (const tool of currentTools) {
        if (!tool.onFrame)
          continue;
        if (tool.isAvailable) {
          try {
            if (!tool.isAvailable(baseCtx))
              continue;
          } catch (err) {
            console.error(`[EditorExtensions] Tool "${tool.id}" isAvailable failed:`, err);
            continue;
          }
        }
        try {
          tool.onFrame({
            ...baseCtx,
            dt: input.dt,
            controls: getControls(tool.id),
          });
        } catch (err) {
          console.error(`[EditorExtensions] Tool "${tool.id}" onFrame failed:`, err);
        }
      }
    };

    return () => {
      syncRef.current = null;
    };
  }, [syncRef, getControls]);

  const selection = doc.selection.value;
  const revision = doc.revision.value;
  const ctx = useMemo(
    () => buildViewportContext(doc, selection, false),
    [doc, selection, revision],
  );

  const availableTools = useMemo(
    () =>
      tools.filter((tool) => {
        if (!tool.isAvailable)
          return true;
        try {
          return tool.isAvailable(ctx);
        } catch (err) {
          console.error(`[EditorExtensions] Tool "${tool.id}" isAvailable failed:`, err);
          return false;
        }
      }),
    [tools, ctx],
  );

  // Close active popover if its tool is no longer registered or available.
  useEffect(() => {
    if (activeToolId && !availableTools.some((t) => t.id === activeToolId))
      onActiveToolChange(null);
  }, [activeToolId, availableTools, onActiveToolChange]);

  const colorPickerBinding = useMemo<Binding>(() => {
    return {
      get: () => colorPicker?.color ?? new Color(1, 1, 1, 1),
      set: (val) => {
        const next = val as Color;
        setColorPicker((prev) => (prev ? { ...prev, color: next } : null));
        colorPicker?.onChange(next);
      },
      begin: () => {},
      end: () => {},
    };
  }, [colorPicker]);

  if (availableTools.length === 0)
    return null;

  return (
    <>
      {availableTools.map((tool) => {
        const open = activeToolId === tool.id;
        const override = chipOverrides[tool.id];
        const label = override?.label ?? tool.label;
        const active = override?.active ?? false;
        const swatchBackground = override?.swatchBackground ?? null;
        const icon = override?.icon ?? tool.icon ?? "extension";
        const title = override?.title ?? tool.title ?? tool.label;
        const controls = getControls(tool.id);

        return (
          <div
            key={tool.id}
            class="ext-tool-control"
            data-tool-id={tool.id}
            onPointerDown={(e) => e.stopPropagation()}
            onWheel={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              class={`hud-chip ext-tool-chip${open ? " open" : ""}${active ? " active" : ""}`}
              title={title}
              aria-expanded={open}
              aria-haspopup="dialog"
              onClick={() => onActiveToolChange(open ? null : tool.id)}
            >
              {swatchBackground ? (
                <span class="ext-tool-chip-swatch" style={{ background: swatchBackground }} />
              ) : (
                <span class="icon">{icon}</span>
              )}
              <span class="ext-tool-chip-label">{label}</span>
              <span class="icon chevron">{open ? "expand_less" : "expand_more"}</span>
            </button>

            {open && (
              <ViewportToolPopover
                tool={tool}
                doc={doc}
                ctx={ctx}
                controls={controls}
              />
            )}
          </div>
        );
      })}

      {colorPicker && (
        <ColorPickerPopover
          anchorEl={colorPicker.anchorEl}
          color={colorPicker.color}
          initialColor={colorPicker.initialColor}
          binding={colorPickerBinding}
          hdrProp={colorPicker.hdr}
          onChange={(next) => {
            setColorPicker((prev) => (prev ? { ...prev, color: next } : null));
            colorPicker.onChange(next);
          }}
          onClose={() => {
            const onClose = colorPicker.onClose;
            setColorPicker(null);
            onClose?.();
          }}
        />
      )}
    </>
  );
}
