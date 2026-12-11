import type { Color } from "../math/color.ts";
import type { GameObject } from "./gameobject.ts";
import type { Scene } from "./scene.ts";

/** Minimal DOM-compatible element fallback when compiling isomorphic engine code without DOM lib types. */
export interface EditorDomElementLike {
  innerHTML: string;
  textContent: string | null;
  className: string;
  readonly ownerDocument: unknown;
  appendChild<T>(node: T): T;
  replaceChildren(...nodes: unknown[]): void;
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number };
}

/**
 * Host DOM element handed to viewport tool addons.
 * Resolves to `HTMLElement` in browser/editor targets and {@link EditorDomElementLike} in Node-only targets.
 */
export type EditorHostElement = typeof globalThis extends { HTMLElement: { prototype: infer E } }
  ? E
  : EditorDomElementLike;

/** Kind of open document in the editor viewport. */
export type EditorDocumentKind = "scene" | "prefab";

/** Read-only snapshot of the active editor viewport state. */
export interface EditorViewportContext {
  /** Active document scene. */
  readonly scene: Scene;
  /** Whether the open document edits a scene or a prefab. */
  readonly docKind: EditorDocumentKind;
  /** Display title of the open document (file name). */
  readonly docTitle: string;
  /** Project-relative path of the open document. */
  readonly docPath: string;
  /** Non-hidden top-level GameObjects in the open document. */
  readonly topLevel: readonly GameObject[];
  /** Currently selected GameObjects in edit mode. */
  readonly selection: readonly GameObject[];
  /** True when the active document is a live play session. */
  readonly isPlaySession: boolean;
  /** True when the viewport is showing the Game camera rather than the Scene camera. */
  readonly showGame: boolean;
}

/** Partial visual update for a viewport tool's HUD chip button. */
export interface EditorViewportChipPatch {
  /** Override chip label text (`null` restores the tool's default {@link EditorViewportTool.label}). */
  label?: string | null;
  /** Highlight the chip as actively modifying or previewing the viewport. */
  active?: boolean;
  /** Optional CSS `background` swatch shown in place of the icon (`null` restores the icon). */
  swatchBackground?: string | null;
  /** Override Material Symbols icon name (`null` restores the tool's default {@link EditorViewportTool.icon}). */
  icon?: string | null;
  /** Override tooltip text (`null` restores the tool's default {@link EditorViewportTool.title}). */
  title?: string | null;
}

/** Optional configuration for {@link EditorViewportToolControls.openColorPicker}. */
export interface EditorColorPickerOptions {
  /** Enable HDR intensity controls in the color picker popover. */
  hdr?: boolean;
  /** Called when the color picker popover closes. */
  onClose?: () => void;
}

/** Imperative host controls handed to a viewport tool addon without coupling it to the editor's UI framework. */
export interface EditorViewportToolControls {
  /** Update the tool's HUD chip label, active highlight, icon, tooltip, or color swatch. */
  setChip(patch: EditorViewportChipPatch): void;
  /** Close the tool's popover panel. */
  close(): void;
  /** Open the editor's native HSV/RGBA/Hex/EyeDropper color picker anchored to `anchor`. */
  openColorPicker?(
    anchor: EditorHostElement,
    initial: Color,
    onChange: (color: Color) => void,
    options?: EditorColorPickerOptions,
  ): void;
}

/** Per-frame payload handed to {@link EditorViewportTool.onFrame} right before the viewport renders. */
export interface EditorViewportFrame extends EditorViewportContext {
  /** Frame delta time in seconds. */
  readonly dt: number;
  /** Imperative controls for updating the tool's HUD chip or closing its popover. */
  readonly controls: EditorViewportToolControls;
}

/**
 * A pluggable viewport HUD tool contributed by a game project or addon package.
 * Register via {@link EditorExtensions.registerViewportTool}.
 */
export interface EditorViewportTool {
  /** Unique stable identifier (re-registering the same id replaces the tool cleanly on hotload). */
  readonly id: string;
  /** Default label shown on the viewport HUD chip. */
  readonly label: string;
  /** Optional Material Symbols icon name (e.g. `"tune"`, `"palette"`, `"layers"`). */
  readonly icon?: string;
  /** Optional tooltip shown on hover over the HUD chip. */
  readonly title?: string;
  /** Optional sort order among registered viewport tools (lower appears first; defaults to `0`). */
  readonly order?: number;
  /** Optional popover width in CSS pixels (defaults to `324`). */
  readonly width?: number;
  /** Optional predicate to hide this tool for certain document types or states. */
  isAvailable?(ctx: EditorViewportContext): boolean;
  /**
   * Mount the tool's UI inside `host` when its viewport popover opens.
   * Return an optional cleanup callback invoked when the popover closes or the tool unmounts.
   */
  mount(
    host: EditorHostElement,
    ctx: EditorViewportContext,
    controls: EditorViewportToolControls,
  ): (() => void) | void;
  /** Optional callback invoked when the open document, selection, or scene revision changes while mounted. */
  onContextChange?(ctx: EditorViewportContext, controls: EditorViewportToolControls): void;
  /**
   * Optional per-frame hook invoked during edit-mode rendering right before the scene is drawn.
   * Ideal for non-destructive visual previews or time-based preview pulses.
   */
  onFrame?(frame: EditorViewportFrame): void;
  /**
   * Optional cleanup hook invoked when the tool unmounts, the document closes or changes,
   * or play mode / Game view starts, so addons can cleanly restore non-destructive state.
   */
  onDeactivate?(): void;
}

type ExtensionListener = () => void;

/** Process-wide registry connecting game projects and addon packages with the generic editor. */
class EditorExtensionsRegistry {
  private readonly viewportTools = new Map<string, EditorViewportTool>();
  private readonly listeners = new Set<ExtensionListener>();

  /**
   * Register (or replace after hotload) a viewport HUD tool.
   * Returns an unregister callback that removes this registration if it is still active.
   */
  registerViewportTool(tool: EditorViewportTool): () => void {
    this.viewportTools.set(tool.id, tool);
    this.notify();
    return () => {
      if (this.viewportTools.get(tool.id) === tool) {
        this.viewportTools.delete(tool.id);
        this.notify();
      }
    };
  }

  /** Remove a registered viewport tool by id. Returns true if a tool was removed. */
  unregisterViewportTool(id: string): boolean {
    if (!this.viewportTools.delete(id))
      return false;
    this.notify();
    return true;
  }

  /** Look up a registered viewport tool by id. */
  getViewportTool(id: string): EditorViewportTool | undefined {
    return this.viewportTools.get(id);
  }

  /** All registered viewport tools sorted by {@link EditorViewportTool.order} (ascending). */
  getViewportTools(): readonly EditorViewportTool[] {
    return [...this.viewportTools.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }

  /** Remove all registered viewport tools (primarily for tests or workspace resets). */
  clearViewportTools(): void {
    if (this.viewportTools.size === 0)
      return;
    this.viewportTools.clear();
    this.notify();
  }

  /** Subscribe to extension registration changes (returns an unsubscribe callback). */
  subscribe(listener: ExtensionListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners)
      listener();
  }
}

/** Shared editor extensions registry. */
export const EditorExtensions = new EditorExtensionsRegistry();
