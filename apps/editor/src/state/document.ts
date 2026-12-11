import { signal } from "@preact/signals";
import {
  AmbientLight,
  Color,
  DirectionalLight,
  Game,
  GameObjectFlags,
  Json,
  GameObject,
  Log,
  Rotation,
  Scene,
  deserializeObject,
  loadSceneJson,
  saveSceneJson,
  serializeObject,
  type GameObjectJson,
} from "@radianengine/engine";
import { EditorApi } from "./api-client.ts";

/** What a document edits. */
export type DocumentKind = "scene" | "prefab";

/** One undo step: the whole document as it was before an edit. */
interface UndoEntry {
  /** Shown in the Undo tooltip. */
  label: string;
  /** The serialized document. */
  json: string;
  /** Selected object ids. */
  selection: string[];
}

/** Settings for a play session document. */
interface PlaySettings {
  /** The document being played. */
  source: EditorDocument;
  /** Fixed ticks per second (the project's tick rate). */
  tickRate: number;
}

const UNDO_LIMIT = 200;

/**
 * An open scene or prefab. Edits go through {@link edit}, which snapshots the document so undo/redo
 * is a plain JSON restore - simple and exact for the scene sizes Vast uses (a few hundred objects).
 *
 * A play session is a document too (engine `GameEditorSession`): a running, non-editor copy of another
 * document's scene. Hierarchy, inspector and viewport work on it unchanged; its edits apply live with no
 * undo, it never saves, and stopping discards it.
 */
export class EditorDocument {
  /** The scene holding the document's objects. */
  readonly scene: Scene;

  /** Set on play sessions: the document this session was started from. */
  readonly playSource: EditorDocument | null;

  /** Bumped on every change; UI reads it to re-render. */
  readonly revision = signal(0);
  readonly dirty = signal(false);
  readonly selection = signal<GameObject[]>([]);

  /** Prefab documents: the prefab's root object. */
  root: GameObject | null = null;

  /** File keys other than the object tree (prefab menu settings, scene properties...). */
  private fileJson: Record<string, unknown> = {};
  private readonly undoStack: UndoEntry[] = [];
  private readonly redoStack: UndoEntry[] = [];
  private lastSnapshot = "";

  /** The document as last saved or loaded; dirty means the current snapshot differs from it. */
  private savedSnapshot = "";
  private continuous: { label: string; before: string; selection: string[] } | null = null;

  private constructor(readonly path: string, readonly kind: DocumentKind, play: PlaySettings | null = null) {
    this.playSource = play?.source ?? null;
    const previous = Game.activeScene;
    this.scene = new Scene({ isEditor: !play, activate: false, tickRate: play?.tickRate });
    Game.activeScene = previous;
  }

  /** True for a play session. */
  get isPlaySession(): boolean {
    return this.playSource !== null;
  }

  /** File name for tabs. */
  get title(): string {
    return this.path.slice(this.path.lastIndexOf("/") + 1);
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  get undoLabel(): string | null {
    return this.undoStack.at(-1)?.label ?? null;
  }

  /** Objects shown at the top of the hierarchy (editor-internal objects are hidden). */
  get topLevel(): readonly GameObject[] {
    return this.scene.children.filter((go) => !(go.flags & GameObjectFlags.Hidden));
  }

  /** Load a scene or prefab file. */
  static async open(path: string): Promise<EditorDocument> {
    const kind: DocumentKind = path.endsWith(".prefab") ? "prefab" : "scene";
    const doc = new EditorDocument(path, kind);
    const json = Json.parse<Record<string, unknown>>(await EditorApi.readText(path));
    doc.load(json);
    doc.lastSnapshot = doc.savedSnapshot = JSON.stringify(doc.serialize());
    return doc;
  }

  /**
   * Start a play session from `source`: a live (non-editor) scene built from its current, unsaved state,
   * with the project's code running. The new scene is the active scene, so objects that game code
   * creates while loading land in it; the caller restores `Game.activeScene` when the session stops.
   * Selection carries over by guid.
   */
  static async startPlay(source: EditorDocument, tickRate: number): Promise<EditorDocument> {
    const doc = new EditorDocument(source.path, source.kind, { source, tickRate });
    const previous = Game.activeScene;
    Game.activeScene = doc.scene;

    try {
      doc.load(source.serialize());
      await doc.scene.finishLoading();
    } catch (error) {
      doc.dispose();
      Game.activeScene = previous;
      throw error;
    }

    doc.selectIds(source.selection.value.map((go) => go.id));
    return doc;
  }

  /** The document as file JSON (engine layout). */
  serialize(): Record<string, unknown> {
    if (this.kind === "scene")
      return saveSceneJson(this.scene);

    return { ...this.fileJson, RootObject: this.root ? serializeObject(this.root) : null };
  }

  /**
   * Apply a change with undo support. `mutate` edits the scene directly; the document is snapshotted
   * before and after, and nothing is recorded when the JSON did not change.
   */
  edit(label: string, mutate: () => void): void {
    if (this.isPlaySession) {
      try {
        mutate();
      } finally {
        this.touch();
      }

      return;
    }

    const before = this.lastSnapshot;
    const selection = this.selection.value.map((go) => go.id);

    try {
      mutate();
    } finally {
      this.commit(label, before, selection);
    }
  }

  /** Start an edit spread over many frames (gizmo drags, number scrubbing). */
  beginContinuous(label: string): void {
    if (!this.continuous && !this.isPlaySession)
      this.continuous = { label, before: this.lastSnapshot, selection: this.selection.value.map((go) => go.id) };
  }

  /** Apply one frame of a continuous edit without recording undo. */
  updateContinuous(mutate: () => void): void {
    mutate();
    this.revision.value++;
  }

  /** Finish a continuous edit as a single undo step. */
  endContinuous(): void {
    const pending = this.continuous;
    this.continuous = null;
    if (pending)
      this.commit(pending.label, pending.before, pending.selection);
  }

  /** Step back one edit. */
  undo(): void {
    const entry = this.undoStack.pop();
    if (!entry)
      return;

    this.redoStack.push({ label: entry.label, json: this.lastSnapshot, selection: this.selection.value.map((go) => go.id) });
    this.restore(entry);
  }

  /** Re-apply the last undone edit. */
  redo(): void {
    const entry = this.redoStack.pop();
    if (!entry)
      return;

    this.undoStack.push({ label: entry.label, json: this.lastSnapshot, selection: this.selection.value.map((go) => go.id) });
    this.restore(entry);
  }

  /** Write the document to its file. */
  async save(): Promise<void> {
    if (this.isPlaySession)
      throw new Error("Play sessions are not saved - stop playing to keep editing the scene");

    const text = Json.stringify(this.serialize());
    await EditorApi.writeText(this.path, text);
    this.savedSnapshot = this.lastSnapshot;
    this.dirty.value = false;
    Log.info(`Saved ${this.path}`);
  }

  /** Reload from disk, dropping unsaved changes (used when the file changed externally). */
  async reloadFromDisk(): Promise<void> {
    const json = Json.parse<Record<string, unknown>>(await EditorApi.readText(this.path));
    const selection = this.selection.value.map((go) => go.id);
    this.load(json);
    this.lastSnapshot = this.savedSnapshot = JSON.stringify(this.serialize());
    this.selectIds(selection);
    this.dirty.value = false;
    this.revision.value++;
  }

  /** Replace the selection. */
  select(objects: GameObject[]): void {
    this.selection.value = objects.filter((go) => go.isValid);
  }

  /** Whether `go` is selected. */
  isSelected(go: GameObject): boolean {
    return this.selection.value.includes(go);
  }

  /** Destroy the document's scene. */
  dispose(): void {
    this.scene.destroyImmediate();
  }

  /** Drop destroyed objects from the selection and re-render panels (play sessions change on their own). */
  touch(): void {
    if (this.selection.value.some((go) => !go.isValid))
      this.selection.value = this.selection.value.filter((go) => go.isValid);

    this.revision.value++;
  }

  /**
   * Hotload replaced classes behind this document's components. Re-snapshot so the next edit's undo step
   * does not include the format change, keeping a clean document clean.
   */
  afterHotload(): void {
    if (!this.isPlaySession) {
      const wasClean = this.lastSnapshot === this.savedSnapshot;
      this.lastSnapshot = JSON.stringify(this.serialize());
      if (wasClean)
        this.savedSnapshot = this.lastSnapshot;
    }

    this.touch();
  }

  /** Select objects by guid, skipping ones that no longer exist. */
  selectIds(ids: string[]): void {
    this.selection.value = ids.map((id) => this.scene.findObject(id)).filter((go): go is GameObject => !!go);
  }

  private commit(label: string, before: string, selection: string[]): void {
    const after = JSON.stringify(this.serialize());
    if (after !== before) {
      this.undoStack.push({ label, json: before, selection });
      if (this.undoStack.length > UNDO_LIMIT)
        this.undoStack.shift();

      this.redoStack.length = 0;
      this.lastSnapshot = after;
      this.dirty.value = after !== this.savedSnapshot;
    }

    this.selection.value = this.selection.value.filter((go) => go.isValid);
    this.revision.value++;
  }

  private restore(entry: UndoEntry): void {
    this.load(Json.parse<Record<string, unknown>>(entry.json));
    this.lastSnapshot = entry.json;
    this.selectIds(entry.selection);
    this.dirty.value = entry.json !== this.savedSnapshot;
    this.revision.value++;
  }

  private load(json: Record<string, unknown>): void {
    if (this.kind === "scene") {
      loadSceneJson(this.scene, json);
    } else {
      const { RootObject, ...rest } = json as { RootObject?: GameObjectJson; [key: string]: unknown };
      this.fileJson = rest;
      this.scene.clear();
      this.root = RootObject ? deserializeObject(RootObject, this.scene) : new GameObject(true, "Prefab", this.scene);
    }

    this.addPreviewLighting();
  }

  /**
   * Documents without their own sun (every prefab, most test scenes) get a hidden, never-saved key light
   * and ambient term so models are readable, like the engine prefab editor's preview environment.
   */
  private addPreviewLighting(): void {
    if (this.scene.getAllComponents(DirectionalLight, true).length > 0)
      return;

    const rig = new GameObject(true, "Editor Preview Lighting", this.scene);
    rig.flags = GameObjectFlags.Hidden | GameObjectFlags.NotSaved;
    // Shines down and away from the default camera's side so the front three-quarter view is lit.
    rig.worldRotation = Rotation.from(50, -120, 0);
    rig.addComponent(DirectionalLight).lightColor = new Color(1.6, 1.55, 1.45, 1);

    if (this.scene.getAllComponents(AmbientLight, true).length === 0)
      rig.addComponent(AmbientLight).color = new Color(0.22, 0.24, 0.28, 1);
  }
}
