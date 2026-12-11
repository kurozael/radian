import { computed, signal } from "@preact/signals";
import {
  Component,
  FileSystem,
  Game,
  GameObject,
  Hotload,
  Input,
  Json,
  Language,
  Log,
  Physics,
  PrefabFile,
  Project,
  ResourceLibrary,
  Rotation,
  Sound,
  TypeLibrary,
  Vector3,
  applyComponentJson,
  deserializeObject,
  serializeObject,
  type GameObjectJson,
  type HotloadResult,
  type InputAction,
  type LogEntry,
  type LogLevel,
} from "@radianengine/engine/client";
import { EditorApi, type AssetEntry, type BuildJob, type BuildTargetList, type CodeTree, type ProjectInfo, type ServerStatus } from "./api-client.ts";
import {
  IS_WEB_SANDBOX,
  closeLocalFolderWorkspace,
  createNewLocalProject,
  openLocalFolderWorkspace,
  openRecentLocalProject,
  refreshRecentProjects,
  webProjectOpen,
} from "./sandbox-api.ts";
import { EditorDocument } from "./document.ts";

/** The viewport's transform gizmo mode. */
export type TransformTool = "move" | "rotate" | "scale";

/** What the centre view shows: the editor camera, or the game through the scene's main camera. */
export type ViewMode = "scene" | "game";

/** Which tree the asset browser shows: every file, the assets folder, or the project's code folder. */
export type BrowserRoot = "all" | "assets" | "code";

/** Clipboard contents for copy/paste of objects and components. */
type Clipboard = { kind: "objects"; json: GameObjectJson[] } | { kind: "component"; json: Record<string, unknown> };

const LOG_LIMIT = 1000;

/** Monotonic id generator for stable console log keys across ring-buffer trims. */
let nextLogEntryId = 1;
const logEntryIds = new WeakMap<LogEntry, number>();

/** Return a stable unique numeric key for a console {@link LogEntry}. */
export function logEntryId(entry: LogEntry): number {
  let id = logEntryIds.get(entry);
  if (id === undefined) {
    id = nextLogEntryId++;
    logEntryIds.set(entry, id);
  }

  return id;
}

/** Per-level counts of console log entries. */
export type LogCounts = Record<LogLevel, number>;

/**
 * Global editor state: the open project, documents, selection, tools, asset tree, console, play mode,
 * the local dedicated server and builds.
 */
class EditorState {
  /** The open project, from the backend. */
  readonly project = signal<ProjectInfo | null>(null);
  /** Whether the project's code loaded; false shows its components as missing. */
  readonly codeLoaded = signal(false);
  /** Open scene and prefab documents (play sessions are not listed). */
  readonly documents = signal<EditorDocument[]>([]);
  /** The document the panels show: an open document or the play session. */
  readonly active = signal<EditorDocument | null>(null);
  /** The assets folder tree. */
  readonly tree = signal<AssetEntry[]>([]);
  /** Console lines. */
  readonly logs = signal<LogEntry[]>([]);
  /** Gizmo mode. */
  readonly tool = signal<TransformTool>("move");
  /** Gizmos in local rather than world space. */
  readonly localSpace = signal(false);
  /** Grid snapping while dragging gizmos. */
  readonly snapping = signal(false);
  /** The latest publish job. */
  readonly build = signal<BuildJob | null>(null);
  /** The platforms Publish can package the dedicated server for, from the backend. */
  readonly buildTargets = signal<BuildTargetList | null>(null);
  /** The local dedicated server, for multiplayer testing with real clients. */
  readonly server = signal<ServerStatus | null>(null);
  /** The running play session, if any (engine play mode). */
  readonly playing = signal<EditorDocument | null>(null);
  /** While playing: the play scene stops ticking. */
  readonly paused = signal(false);
  /**
   * The centre view: "scene" is the editor camera with gizmos and picking, "game" renders through the scene's main
   * camera. Play mode switches to "game"; switching back while playing is the engine's eject (F8).
   */
  readonly view = signal<ViewMode>("scene");
  /** While playing: the viewport uses the editor camera and editor input instead of the game's (engine F8). */
  readonly ejected = computed(() => !!this.playing.value && this.view.value === "scene");
  /** Draw the ground grid in the scene view. */
  readonly showGrid = signal(true);
  /** Draw components' gizmos in the scene view (engine `Gizmo.Settings.GizmosEnabled`). */
  readonly showGizmos = signal(true);
  /** Bumped after every hotload so pickers re-read the TypeLibrary. */
  readonly codeRevision = signal(0);
  /** The tree the asset browser shows. */
  readonly browserRoot = signal<BrowserRoot>("assets");
  /** Folder shown in the asset browser, relative to {@link browserRoot}. */
  readonly assetFolder = signal("");
  /** The project's code folder, for the asset browser's Code view and New Script. */
  readonly codeTree = signal<CodeTree | null>(null);
  /** File highlighted in the asset browser. */
  readonly assetSelection = signal<string | null>(null);

  /** The active document's selection (empty when nothing is open). */
  readonly selection = computed(() => this.active.value?.selection.value ?? []);

  /** Per-level counts of {@link logs}, computed once per log update for Console, StatusBar, and BottomPanel. */
  readonly logCounts = computed<LogCounts>(() => {
    const counts: LogCounts = { info: 0, warning: 0, error: 0, trace: 0 };
    for (const entry of this.logs.value)
      counts[entry.level]++;
    return counts;
  });

  /** Queued log entries waiting to flush in a single microtask batch. */
  private pendingLogs: LogEntry[] = [];
  /** Whether a microtask flush for {@link pendingLogs} is already scheduled. */
  private logFlushScheduled = false;

  /** Copied objects or component. */
  private clipboard: Clipboard | null = null;

  /** Paths this editor just wrote, so the file watcher does not reload our own saves. */
  private readonly recentlySaved = new Map<string, number>();

  /** Type names of scripts made with New Script that have not hotloaded yet. */
  private readonly pendingScripts = new Set<string>();

  /** The view to return to when play mode stops. */
  private viewBeforePlay: ViewMode = "scene";

  /** In-flight or completed load of localization tables, mounted JSON files, and prefabs needed by play mode. */
  private playDataReady: Promise<void> | null = null;

  /** Load the project, its code and its asset tree, and start listening for file changes and hotloads. */
  async init(): Promise<void> {
    Game.isEditor = true;
    Log.listen((entry) => {
      logEntryId(entry);
      this.pendingLogs.push(entry);
      if (!this.logFlushScheduled) {
        this.logFlushScheduled = true;
        queueMicrotask(() => this.flushPendingLogs());
      }
    });

    this.project.value = await EditorApi.project();
    document.title = IS_WEB_SANDBOX ? (webProjectOpen.value ? `${this.project.value.title} - Radian Editor` : "Radian Editor") : `${this.project.value.title} - Editor`;
    Hotload.listen((result) => this.onHotload(result));
    if (!IS_WEB_SANDBOX)
      await this.loadCode();
    // Play mode's saves (`FileSystem.Data`) persist per project, as the engine editor keeps them in its data folder.
    if (Project.current)
      await FileSystem.preloadData(`vast.data.${Project.current.fullIdent}`).catch((error) => Log.error("Saved data failed to load", error));
    if (IS_WEB_SANDBOX)
      await refreshRecentProjects();
    await this.refreshTree();
    if (!IS_WEB_SANDBOX || webProjectOpen.value)
      this.playDataReady = this.loadPlayData();
    void this.refreshCode();
    if (!IS_WEB_SANDBOX || webProjectOpen.value)
      void this.loadInputConfig();
    EditorApi.onChanged((paths) => void this.onFilesChanged(paths), () => void this.refreshCode());
    if (!IS_WEB_SANDBOX) {
      this.server.value = await EditorApi.serverStatus().catch(() => null);
      this.buildTargets.value = await EditorApi.buildTargets().catch(() => null);
    }

    if (!IS_WEB_SANDBOX && !this.project.value.hasAssets)
      Log.warning("No assets found in the project's assets folder yet.");
  }

  /** Open an existing local project folder from the user's disk via File System Access API. */
  async openLocalFolder(): Promise<void> {
    if (!IS_WEB_SANDBOX)
      return;

    try {
      await openLocalFolderWorkspace();
      await this.reloadLocalProjectWorkspace();
      Log.info(`Opened local project: ${this.project.value?.title ?? "Local Folder"}`);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError")
        return;
      Log.error("Failed to open local project folder", error);
    }
  }

  /** Reopen a previously opened local project from IndexedDB recent handles. */
  async openRecentProject(id: string): Promise<void> {
    if (!IS_WEB_SANDBOX)
      return;

    try {
      await openRecentLocalProject(id);
      await this.reloadLocalProjectWorkspace();
      Log.info(`Reopened local project: ${this.project.value?.title ?? "Local Folder"}`);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError")
        return;
      Log.error("Failed to reopen recent project", error);
    }
  }

  /** Pick a local folder on disk, scaffold a new Radian project into it, and open it. */
  async createLocalProject(title: string): Promise<void> {
    if (!IS_WEB_SANDBOX)
      return;

    try {
      await createNewLocalProject(title);
      await this.reloadLocalProjectWorkspace();
      Log.info(`Created local project: ${this.project.value?.title ?? title}`);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError")
        return;
      Log.error("Failed to create local project", error);
    }
  }

  /** Close the mounted local project and return to the Project Launcher. */
  async closeLocalProject(): Promise<void> {
    if (!IS_WEB_SANDBOX)
      return;

    closeLocalFolderWorkspace();
    await this.reloadLocalProjectWorkspace();
    Log.info("Closed local project");
  }

  private async reloadLocalProjectWorkspace(): Promise<void> {
    if (this.playing.value)
      this.togglePlay();

    for (const doc of [...this.documents.value])
      this.close(doc);

    this.project.value = await EditorApi.project();
    document.title = webProjectOpen.value ? `${this.project.value.title} - Radian Editor` : "Radian Editor";
    await this.refreshTree();
    void this.refreshCode();
    if (webProjectOpen.value) {
      this.playDataReady = this.loadPlayData();
      void this.loadInputConfig();
      if (this.project.value.startupScene)
        await this.open(this.project.value.startupScene).catch((error) => Log.error("Failed to open startup scene", error));
    }
  }

  /**
   * Ensure the asset manifest includes every file currently on disk in the assets tree, then load localization phrase
   * tables, mounted JSON data files, and prefabs so play mode matches the standalone client.
   */
  private async loadPlayData(): Promise<void> {
    try {
      await ResourceLibrary.ensureManifest();
      this.syncManifestWithTree();
      const manifest = ResourceLibrary.manifest;
      await Promise.all([
        Language.load(Language.code).catch((error) => Log.error("Localization failed to load", error)),
        FileSystem.preloadMounted(manifest.filter((path) => path.endsWith(".json") && !path.startsWith("localization/"))),
        ResourceLibrary.preload(PrefabFile, manifest.filter((path) => path.endsWith(".prefab"))),
      ]);
    } catch (error) {
      Log.error("Play mode data failed to load", error);
    }
  }

  /** Merge live asset tree files into `ResourceLibrary.manifest` so newly added disk files (such as localization JSONs) are visible. */
  private syncManifestWithTree(): void {
    const known = new Set(ResourceLibrary.manifest);
    const added: string[] = [];
    const visit = (entries: readonly AssetEntry[]): void => {
      for (const entry of entries) {
        if (entry.type === "dir") {
          if (entry.children)
            visit(entry.children);
          continue;
        }

        const path = ResourceLibrary.normalizePath(entry.path);
        if (!known.has(path)) {
          known.add(path);
          added.push(path);
        }
      }
    };

    visit(this.tree.value);
    if (added.length > 0)
      ResourceLibrary.manifest = [...ResourceLibrary.manifest, ...added];
  }

  /**
   * Evaluate the project's shared and client code so its components are real types. Failure is logged and
   * the editor keeps working with those components shown as missing; fixing the code reloads the page.
   */
  private async loadCode(): Promise<void> {
    const project = this.project.value;
    if (!project?.code.shared && !project?.code.client)
      return;

    const before = [...TypeLibrary.all()].length;
    try {
      await import("virtual:vast-project");
      this.codeLoaded.value = true;
      Log.info(`Loaded ${project.title} code: ${[...TypeLibrary.all()].length - before} types (${[project.code.shared, project.code.client].filter(Boolean).join(", ")})`);
    } catch (error) {
      Log.error(`${project.title} code failed to load - its components show as missing until it is fixed`, error);
    }
  }

  /** Use the project's input actions for play mode (`config/input.json`), like the client does. */
  private async loadInputConfig(): Promise<void> {
    try {
      Input.loadConfig(await ResourceLibrary.readJson<{ Actions?: InputAction[] }>("config/input.json"));
    } catch {
      // The engine's built-in defaults apply.
    }
  }

  /** Flush batched console log arrivals in a single signal update. */
  private flushPendingLogs(): void {
    this.logFlushScheduled = false;
    if (this.pendingLogs.length === 0)
      return;

    const batch = this.pendingLogs;
    this.pendingLogs = [];
    const current = this.logs.value;
    const total = current.length + batch.length;
    if (total > LOG_LIMIT) {
      const keep = Math.max(0, LOG_LIMIT / 2 - batch.length);
      const next = keep > 0 ? current.slice(-keep) : [];
      next.push(...(batch.length > LOG_LIMIT ? batch.slice(-LOG_LIMIT) : batch));
      this.logs.value = next;
    } else {
      const next = current.slice();
      next.push(...batch);
      this.logs.value = next;
    }
  }

  /** Clear all console output, including any log entries queued in the current microtask. */
  clearLogs(): void {
    this.pendingLogs.length = 0;
    this.logs.value = [];
  }

  /** Re-read the assets folder tree. */
  async refreshTree(): Promise<void> {
    this.tree.value = await EditorApi.tree();
  }

  /** Re-read the project's code folder. */
  async refreshCode(): Promise<void> {
    try {
      this.codeTree.value = await EditorApi.code();
    } catch (error) {
      Log.warning("Could not list the project's code folder", error);
    }
  }

  /**
   * New Script: write a component class into `folder` of the code folder and export it from the entry module that
   * owns that folder. The dev server hotloads it, and the component shows in Add Component without a reload.
   * Returns the new file's path relative to the code folder, or null when it failed.
   */
  async createScript(folder: string, name: string): Promise<string | null> {
    try {
      const created = await EditorApi.createScript(folder, name);
      Log.info(`Created ${created.className} in ${created.path}, exported from ${created.entryPath}`);
      // The dev server can hotload the new file before this response arrives.
      this.pendingScripts.add(created.typeName);
      this.announceScripts();
      await this.refreshCode();
      if (created.entry === "server")
        Log.warning(`${created.className} is server code, which the editor does not load - it will not show in Add Component`);

      return created.path;
    } catch (error) {
      Log.error(`New Script failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** Switch the centre view; while playing, "scene" ejects to the editor camera. */
  setView(view: ViewMode): void {
    this.view.value = view;
  }

  /** While playing: toggle between the game's camera and input and the editor camera (engine F8). */
  toggleEject(): void {
    if (this.playing.value)
      this.view.value = this.view.value === "game" ? "scene" : "game";
  }

  /** Open (or focus) a scene or prefab. */
  async open(path: string): Promise<void> {
    const existing = this.documents.value.find((d) => d.path === path);
    if (existing) {
      this.active.value = existing;
      return;
    }

    try {
      const doc = await EditorDocument.open(path);
      this.documents.value = [...this.documents.value, doc];
      this.active.value = doc;
    } catch (error) {
      Log.error(`Failed to open ${path}`, error);
    }
  }

  /** Show a document's tab: the play session when it is the one being played. */
  focus(doc: EditorDocument): void {
    const playing = this.playing.value;
    this.active.value = playing && playing.playSource === doc ? playing : doc;
  }

  /** Close a document, asking first when it has unsaved changes. */
  close(doc: EditorDocument): void {
    if (this.playing.value?.playSource === doc)
      this.stopPlay();

    if (doc.dirty.value && !confirm(`${doc.title} has unsaved changes. Close anyway?`))
      return;

    const docs = this.documents.value.filter((d) => d !== doc);
    this.documents.value = docs;
    if (this.active.value === doc)
      this.active.value = docs.at(-1) ?? null;

    doc.dispose();
  }

  /** Save a document (the active one by default). */
  async save(doc = this.active.value): Promise<void> {
    if (!doc)
      return;

    if (doc.isPlaySession) {
      Log.warning("Changes made while playing are not saved - stop playing to edit the scene");
      return;
    }

    try {
      this.recentlySaved.set(doc.path, Date.now());
      await doc.save();
      await ResourceLibrary.reload(doc.path);
    } catch (error) {
      Log.error(`Failed to save ${doc.path}`, error);
    }
  }

  /** Save every dirty document. */
  async saveAll(): Promise<void> {
    for (const doc of this.documents.value)
      if (doc.dirty.value) await this.save(doc);
  }

  /** Select objects in the active document; `additive` toggles them in the current selection. */
  select(objects: GameObject[], additive = false): void {
    const doc = this.active.value;
    if (!doc)
      return;

    if (!additive) {
      doc.select(objects);
      return;
    }

    const current = new Set(doc.selection.value);
    for (const go of objects) {
      if (current.has(go))
        current.delete(go);
      else
        current.add(go);
    }

    doc.select([...current]);
  }

  /** Create an empty object under `parent` (or the scene/prefab root). */
  createObject(parent: GameObject | null = null, name = "Object"): GameObject | null {
    const doc = this.active.value;
    if (!doc)
      return null;

    let created: GameObject | null = null;
    doc.edit(`Create ${name}`, () => {
      const target = parent ?? (doc.kind === "prefab" ? doc.root : null) ?? doc.scene;
      created = new GameObject(true, name, target);
    });

    if (created)
      doc.select([created]);

    return created;
  }

  /** Create an object carrying one component, e.g. a camera or light. */
  createWithComponent(parent: GameObject | null, name: string, typeName: string): void {
    const doc = this.active.value;
    const info = TypeLibrary.get(typeName);
    if (!doc || !info)
      return;

    let created: GameObject | null = null;
    doc.edit(`Create ${name}`, () => {
      const target = parent ?? (doc.kind === "prefab" ? doc.root : null) ?? doc.scene;
      created = new GameObject(true, name, target);
      created.addComponent(info.ctor as new () => Component);
    });

    if (created)
      doc.select([created]);
  }

  /** Write `go` (and its children) to a new prefab file at `name` (relative to the assets folder). */
  async saveAsPrefab(go: GameObject, name: string): Promise<void> {
    if (!name)
      return;

    const path = ResourceLibrary.normalizePath(name.endsWith(".prefab") ? name : `${name}.prefab`);
    const root = serializeObject(go);
    root.Position = "0,0,0";
    root.Rotation = "0,0,0,1";

    try {
      await EditorApi.writeText(path, Json.stringify({ RootObject: root, ShowInMenu: false, MenuPath: null, MenuIcon: null, DontBreakAsTemplate: false, ResourceVersion: 1, __references: [], __version: 1 }));
      await this.refreshTree();
      Log.info(`Saved prefab ${path}`);
    } catch (error) {
      Log.error(`Failed to save prefab ${path}`, error);
    }
  }

  /** Select every object in the active document. */
  selectAll(): void {
    const doc = this.active.value;
    if (!doc)
      return;

    const all: GameObject[] = [];
    for (const go of doc.topLevel)
      go.traverse((child) => void all.push(child));

    doc.select(all);
  }

  /** Delete the selected objects. */
  deleteSelection(): void {
    const doc = this.active.value;
    const targets = this.selection.value.filter((go) => go !== doc?.root);
    if (!doc || targets.length === 0)
      return;

    doc.edit(targets.length === 1 ? `Delete ${targets[0].name}` : `Delete ${targets.length} Objects`, () => {
      for (const go of targets)
        go.destroyImmediate();
    });
    doc.select([]);
  }

  /** Duplicate the selected objects next to the originals. */
  duplicateSelection(): void {
    const doc = this.active.value;
    const targets = this.selection.value.filter((go) => go !== doc?.root);
    if (!doc || targets.length === 0)
      return;

    const copies: GameObject[] = [];
    doc.edit("Duplicate", () => {
      for (const go of targets) {
        const copy = go.clone({ parent: go.parent });
        copy.name = go.name;
        copy.setSiblingIndex(go.parent ? go.parent.children.indexOf(go) + 1 : 0);
        copies.push(copy);
      }
    });
    doc.select(copies);
  }

  /** Copy the selected objects. */
  copySelection(): void {
    const targets = this.selection.value;
    if (targets.length)
      this.clipboard = { kind: "objects", json: targets.map((go) => serializeObject(go)) };
  }

  /** Paste copied objects under `parent` (or the root). */
  paste(parent: GameObject | null = null): void {
    const doc = this.active.value;
    const clip = this.clipboard;
    if (!doc || clip?.kind !== "objects")
      return;

    const pasted: GameObject[] = [];
    doc.edit("Paste", () => {
      const target = parent ?? (doc.kind === "prefab" ? doc.root : null) ?? doc.scene;
      for (const json of clip.json)
        pasted.push(deserializeObject(json, target, { newIds: true }));
    });
    doc.select(pasted);
  }

  /** Rename an object. */
  rename(go: GameObject, name: string): void {
    const doc = this.active.value;
    if (!doc || !name.trim() || go.name === name)
      return;

    doc.edit(`Rename ${go.name}`, () => {
      go.name = name.trim();
    });
  }

  /** Enable or disable an object. */
  setEnabled(go: GameObject, enabled: boolean): void {
    this.active.value?.edit(`${enabled ? "Enable" : "Disable"} ${go.name}`, () => {
      go.enabled = enabled;
    });
  }

  /** Move `go` under `parent` at `index` among its new siblings, keeping its world transform. */
  reparent(go: GameObject, parent: GameObject | null, index?: number): void {
    const doc = this.active.value;
    if (!doc || go === doc.root)
      return;

    const target = parent ?? (doc.kind === "prefab" ? doc.root : null) ?? doc.scene;
    if (target === go || target.isDescendantOf(go))
      return;

    doc.edit(`Move ${go.name}`, () => {
      go.setParent(target, true);
      if (index !== undefined)
        go.setSiblingIndex(index);
    });
  }

  /**
   * Add a registered component type to an object, then {@link Component.reset} it so it can size its defaults to
   * the object (the engine's `Reset`, which Vast's collision shapes use to fit the model).
   */
  addComponent(go: GameObject, typeName: string): void {
    const info = TypeLibrary.get(typeName);
    if (!info)
      return;

    this.active.value?.edit(`Add ${info.options.title ?? info.className}`, () => {
      const component = go.addComponent(info.ctor as new () => Component);
      resetComponent(component);
    });
  }

  /** The component menu's Reset: every property back to its default, through the component's own `reset` (engine). */
  resetComponent(component: Component): void {
    const name = TypeLibrary.getType(component.constructor)?.className ?? component.constructor.name;
    this.active.value?.edit(`Reset ${name}`, () => resetComponent(component));
  }

  /** Remove a component. */
  removeComponent(component: Component): void {
    this.active.value?.edit(`Remove ${component.constructor.name}`, () => {
      component.destroyImmediate();
    });
  }

  /** Copy a component's values. */
  copyComponent(component: Component): void {
    const json = serializeObject(component.gameObject).Components?.find((c) => c.__guid === component.id);
    if (json)
      this.clipboard = { kind: "component", json };
  }

  /** Add the copied component to an object. */
  pasteComponent(go: GameObject): void {
    const clip = this.clipboard;
    const info = clip?.kind === "component" ? TypeLibrary.get(String(clip.json.__type)) : undefined;
    if (!clip || clip.kind !== "component" || !info)
      return;

    this.active.value?.edit(`Paste ${info.className}`, () => {
      const component = go.addComponent(info.ctor as new () => Component);
      applyComponentJson(component, clip.json, null);
    });
  }

  /** Spawn a prefab into the active document. */
  instantiatePrefab(path: string, parent: GameObject | null = null, position?: Vector3): void {
    const doc = this.active.value;
    if (!doc)
      return;

    const prefab = PrefabFile.load(path);
    void prefab.ready.then(() => {
      let spawned: GameObject | null = null;
      doc.edit(`Instantiate ${prefab.resourceName}`, () => {
        const target = parent ?? (doc.kind === "prefab" ? doc.root : null) ?? doc.scene;
        spawned = prefab.instantiate({ parent: target, position, rotation: Rotation.identity });
      });

      if (spawned)
        doc.select([spawned]);
    });
  }

  /** Undo in the active document. */
  undo(): void {
    this.active.value?.undo();
  }

  /** Redo in the active document. */
  redo(): void {
    this.active.value?.redo();
  }

  /**
   * Build the project's client and server into builds/<ident>/<version>/, with the dedicated server packaged for
   * `target` (a {@link buildTargets} id; the backend's default, linux-x64, when omitted).
   */
  async publish(target?: string): Promise<void> {
    if (this.build.value?.status === "running")
      return;

    await this.saveAll();
    let job: BuildJob;
    try {
      job = await EditorApi.startBuild(target || undefined);
    } catch (error) {
      Log.error("Publish failed to start", error);
      return;
    }

    this.build.value = job;
    Log.info(`Publishing build ${job.version} for ${job.target}`);

    while (job.status === "running") {
      await new Promise((r) => setTimeout(r, 1000));
      job = await EditorApi.build(job.id);
      this.build.value = job;
    }

    if (job.status === "succeeded")
      Log.info(`Build ${job.version} (${job.target}) published to ${job.archive ?? job.outputDir}`);
    else
      Log.error(`Build ${job.version} failed: ${job.log.at(-1)?.text ?? "unknown error"}`);
  }

  /**
   * Play the active document in the viewport (engine play mode): a live copy of its current state, with
   * the project's code running. The edit document is untouched; {@link stopPlay} returns to it.
   */
  async play(): Promise<void> {
    const source = this.active.value;
    if (!source || source.isPlaySession || this.playing.value)
      return;

    try {
      await Promise.all([Physics.init(), this.playDataReady ?? (this.playDataReady = this.loadPlayData())]);
      const session = await EditorDocument.startPlay(source, Project.current?.tickRate ?? 50);
      Game.isPlaying = true;
      this.paused.value = false;
      this.viewBeforePlay = this.view.value;
      this.view.value = "game";
      this.playing.value = session;
      this.active.value = session;
      Log.info(`Playing ${source.title}`);
    } catch (error) {
      Sound.stopAll(0);
      Sound.update();
      Game.activeScene = null;
      Log.error(`Failed to play ${source.title}`, error);
    }
  }

  /** End the play session, destroying its scene, and return to the edit document with the same selection. */
  stopPlay(): void {
    const session = this.playing.value;
    if (!session)
      return;

    const source = session.playSource!;
    const selection = session.selection.value.map((go) => go.id);
    this.playing.value = null;
    this.view.value = this.viewBeforePlay;
    session.dispose();
    // Cut every sound started during play mode (including 2D music/UI loops that survive scene destruction).
    Sound.stopAll(0);
    Sound.update();
    Game.isPlaying = false;
    Game.activeScene = null;
    Input.suppressed = false;

    source.selectIds(selection);
    if (this.active.value === session)
      this.active.value = this.documents.value.includes(source) ? source : this.documents.value.at(-1) ?? null;

    Log.info(`Stopped playing ${source.title}`);
  }

  /** Play or stop (F5). */
  togglePlay(): void {
    if (this.playing.value)
      this.stopPlay();
    else
      void this.play();
  }

  /** Start or stop the local dedicated server for multiplayer testing with real clients. */
  async toggleServer(): Promise<void> {
    const running = this.server.value?.running ?? false;
    try {
      this.server.value = running ? await EditorApi.serverStop() : await EditorApi.serverStart();
      Log.info(running ? "Stopped the dedicated server" : `Started the ${this.project.value?.title ?? ""} dedicated server on port 7777`);
    } catch (error) {
      Log.error("Dedicated server request failed", error);
    }
  }

  /** Hotload swapped classes: refresh every document's snapshot and the panels. */
  private onHotload(result: HotloadResult): void {
    for (const doc of this.documents.value)
      doc.afterHotload();

    this.playing.value?.afterHotload();
    this.codeRevision.value++;
    if (result.types.length || result.added.length)
      this.codeLoaded.value = true;

    this.announceScripts();
  }

  /** Log each New Script component that is now registered, so the user knows it is in Add Component. */
  private announceScripts(): void {
    for (const name of this.pendingScripts) {
      const info = TypeLibrary.get(name);
      if (!info)
        continue;

      this.pendingScripts.delete(name);
      Log.info(`${info.options.title ?? info.className} is ready - find it in Add Component`);
    }
  }

  /** Refresh the tree and reload documents and resources changed on disk by something else. */
  private async onFilesChanged(paths: string[]): Promise<void> {
    await this.refreshTree();
    this.syncManifestWithTree();

    let reloadLocalization = false;
    const mountedJson: string[] = [];

    for (const path of paths) {
      const normalized = ResourceLibrary.normalizePath(path);
      if (normalized.startsWith("localization/") && normalized.endsWith(".json"))
        reloadLocalization = true;
      else if (normalized.endsWith(".json"))
        mountedJson.push(normalized);

      const savedAt = this.recentlySaved.get(path);
      if (savedAt !== undefined && Date.now() - savedAt < 3000)
        continue;

      await ResourceLibrary.reload(path);

      const doc = this.documents.value.find((d) => d.path === path);
      if (doc && !doc.dirty.value)
        await doc.reloadFromDisk();
    }

    if (reloadLocalization)
      await Language.load(Language.code).catch((error) => Log.error("Localization failed to reload", error));
    if (mountedJson.length > 0)
      await FileSystem.preloadMounted(mountedJson).catch((error) => Log.warning("Mounted JSON failed to reload", error));
  }
}

/** Run a component's `reset`, logging what it throws, then let it validate the new values like an inspector edit. */
function resetComponent(component: Component): void {
  try {
    component.reset();
  } catch (error) {
    Log.error(`${component.constructor.name}.reset threw`, error);
  }

  component._validate();
}

export const editor = new EditorState();
