import { signal } from "@preact/signals";
import { editor } from "../state/editor.ts";
import { exportCurrentProjectZip, IS_WEB_SANDBOX, webProjectOpen } from "../state/sandbox-api.ts";
import { createObjectItems, newDocument, newFolder, newScript, openDocumentPicker, promptNewLocalProject, saveAsPrefab } from "./actions.tsx";
import { bottomTab, fullscreen, publishTarget, resetLayout, toggleFullscreen } from "./layout.ts";
import { IconColors } from "./icons.ts";
import { closePopup, popupKey, showMenuAt, type MenuItem } from "./popup.tsx";
import { EditorPortal } from "./dialog.tsx";
import { startRename } from "./Hierarchy.tsx";
import { openProjectSettings } from "./ProjectSettings.tsx";
import { deployMenuItems } from "./DeployDialog.tsx";
import { openCommandPalette } from "./CommandPalette.tsx";

/** One title in the menu bar. */
interface MenuDefinition {
  /** Title shown in the bar. */
  label: string;
  /** Builds the items when the menu opens, so enabled and checked states are current. */
  items: () => MenuItem[];
}

/** The URL of the browser client started by `npm run dev:client`. */
export const CLIENT_URL = "http://localhost:5173/";

/** The modal opened from the Help and Game menus. */
export const infoModal = signal<"shortcuts" | "about" | "publish-log" | null>(null);

/** The publish target in use: the one picked in the Publish menu, else the backend's default. */
export function currentPublishTarget(): { id: string; label: string } | null {
  const list = editor.buildTargets.value;
  if (!list)
    return null;

  return list.targets.find((t) => t.id === publishTarget.value) ?? list.targets.find((t) => t.id === list.defaultTarget) ?? null;
}

/** Publish for the chosen target. */
export function publishProject(): void {
  void editor.publish(currentPublishTarget()?.id);
}

/** The Publish target picker: one checked entry per platform the dedicated server can be packaged for. */
export function publishTargetItems(): MenuItem[] {
  const current = currentPublishTarget()?.id;
  return (editor.buildTargets.value?.targets ?? []).map((target) => ({
    label: target.label,
    icon: target.id.startsWith("win32") ? "desktop_windows" : "dns",
    hint: target.id,
    checked: target.id === current,
    action: () => (publishTarget.value = target.id),
  }));
}

/** File: documents, saving and publishing. */
function fileMenu(): MenuItem[] {
  const doc = editor.active.value;
  const startup = editor.project.value?.startupScene;
  const hasProject = !IS_WEB_SANDBOX || webProjectOpen.value;
  const items: MenuItem[] = [];

  if (IS_WEB_SANDBOX) {
    items.push(
      { label: "Open Project Folder...", icon: "folder_open", iconColor: IconColors.folder, action: () => void editor.openLocalFolder() },
      { label: "New Project...", icon: "create_new_folder", iconColor: IconColors.scene, action: () => void promptNewLocalProject() },
      { label: "Export Project (.zip)", icon: "download", disabled: !webProjectOpen.value, action: () => void exportCurrentProjectZip() },
      { label: "Close Project", icon: "eject", disabled: !webProjectOpen.value, action: () => void editor.closeLocalProject() },
      { separator: true },
    );
  }

  items.push(
    { label: "New Scene", icon: "landscape", iconColor: IconColors.scene, disabled: !hasProject, action: () => void newDocument("scene") },
    { label: "New Prefab", icon: "deployed_code", iconColor: IconColors.prefab, disabled: !hasProject, action: () => void newDocument("prefab") },
    { label: "New Script", icon: "code", iconColor: IconColors.code, disabled: !hasProject || !editor.codeTree.value?.root, action: () => void newScript() },
    { label: "New Folder", icon: "create_new_folder", iconColor: IconColors.folder, disabled: !hasProject, action: () => void newFolder() },
    { separator: true },
    { label: "Quick Open", icon: "search", hint: "Ctrl+P", disabled: !hasProject, action: () => openCommandPalette("files") },
    { label: "Command Palette", icon: "terminal", hint: "Ctrl+K", action: () => openCommandPalette("commands") },
    { separator: true },
    { label: "Open", icon: "folder_open", hint: "Scene or Prefab", disabled: !hasProject, action: openDocumentPicker },
    { label: "Open Startup Scene", icon: "home", disabled: !startup, action: () => startup && void editor.open(startup) },
    { separator: true },
    { label: "Save", icon: "save", hint: "Ctrl+S", disabled: !doc || doc.isPlaySession || !doc.dirty.value, action: () => void editor.save() },
    { label: "Save All", icon: "save_as", hint: "Ctrl+Shift+S", disabled: !editor.documents.value.some((d) => d.dirty.value), action: () => void editor.saveAll() },
    { label: "Close", icon: "close", disabled: !doc, action: () => doc && editor.close(doc.playSource ?? doc) },
  );

  if (!IS_WEB_SANDBOX) {
    items.push(
      { separator: true },
      { label: "Publish", icon: "rocket_launch", hint: currentPublishTarget()?.label, disabled: editor.build.value?.status === "running", action: publishProject },
    );
  }

  return items;
}

/** Edit: history, clipboard and selection. */
function editMenu(): MenuItem[] {
  const doc = editor.active.value;
  const selection = editor.selection.value;
  const removable = selection.filter((go) => go !== doc?.root);
  return [
    { label: doc?.undoLabel ? `Undo ${doc.undoLabel}` : "Undo", icon: "undo", hint: "Ctrl+Z", disabled: !doc?.canUndo, action: () => editor.undo() },
    { label: "Redo", icon: "redo", hint: "Ctrl+Y", disabled: !doc?.canRedo, action: () => editor.redo() },
    { separator: true },
    { label: "Copy", icon: "file_copy", hint: "Ctrl+C", disabled: selection.length === 0, action: () => editor.copySelection() },
    { label: "Paste", icon: "content_paste", hint: "Ctrl+V", disabled: !doc, action: () => editor.paste() },
    { label: "Duplicate", icon: "content_copy", hint: "Ctrl+D", disabled: removable.length === 0, action: () => editor.duplicateSelection() },
    { label: "Rename", icon: "edit", hint: "F2", disabled: selection.length !== 1, action: () => startRename(selection[0]) },
    { label: "Delete", icon: "delete", hint: "Del", disabled: removable.length === 0, action: () => editor.deleteSelection() },
    { separator: true },
    { label: "Select All", icon: "select_all", hint: "Ctrl+A", disabled: !doc, action: () => editor.selectAll() },
    { label: "Select None", icon: "deselect", disabled: selection.length === 0, action: () => doc?.select([]) },
    { separator: true },
    { label: "Project Settings", icon: "tune", action: () => openProjectSettings() },
  ];
}

/** View: the centre view, viewport toggles and panels. */
function viewMenu(): MenuItem[] {
  const view = editor.view.value;
  return [
    { label: "Scene View", icon: "grid_view", checked: view === "scene", action: () => editor.setView("scene") },
    { label: "Game View", icon: "sports_esports", checked: view === "game", action: () => editor.setView("game") },
    { separator: true },
    { label: "Grid", icon: "grid_4x4", checked: editor.showGrid.value, action: () => (editor.showGrid.value = !editor.showGrid.value) },
    { label: "Gizmos", icon: "category", checked: editor.showGizmos.value, action: () => (editor.showGizmos.value = !editor.showGizmos.value) },
    { label: "Local Space", icon: "my_location", hint: "X", checked: editor.localSpace.value, action: () => (editor.localSpace.value = !editor.localSpace.value) },
    { label: "Grid Snapping", icon: "straighten", checked: editor.snapping.value, action: () => (editor.snapping.value = !editor.snapping.value) },
    { separator: true },
    { label: "Browser", icon: "folder_open", checked: bottomTab.value === "browser", action: () => (bottomTab.value = "browser") },
    { label: "Console", icon: "terminal", checked: bottomTab.value === "console", action: () => (bottomTab.value = "console") },
    { separator: true },
    { label: "Fullscreen", icon: fullscreen.value ? "fullscreen_exit" : "fullscreen", hint: "F11", checked: fullscreen.value, action: toggleFullscreen },
    { label: "Reset Layout", icon: "dashboard_customize", action: resetLayout },
  ];
}

/** Scene: create objects and prefabs in the active document. */
function sceneMenu(): MenuItem[] {
  const doc = editor.active.value;
  const selection = editor.selection.value;
  const parent = selection.length === 1 ? selection[0] : null;
  const items = createObjectItems(parent).map((item) => ({ ...item, disabled: !doc }));
  return [
    ...items,
    { separator: true },
    { label: "Save Selection As Prefab", icon: "deployed_code", iconColor: IconColors.prefab, disabled: selection.length !== 1, action: () => void saveAsPrefab(selection[0]) },
  ];
}

/** Game: play mode, the local dedicated server and publishing. */
function gameMenu(): MenuItem[] {
  const playing = !!editor.playing.value;
  const server = editor.server.value?.running ?? false;
  const build = editor.build.value;
  const items: MenuItem[] = [
    { label: playing ? "Stop" : "Play", icon: playing ? "stop" : "play_arrow", iconColor: playing ? undefined : "var(--play)", hint: "F5", disabled: !playing && !editor.active.value, action: () => editor.togglePlay() },
    { label: "Pause", icon: "pause", checked: editor.paused.value, disabled: !playing, action: () => (editor.paused.value = !editor.paused.value) },
    { label: "Eject", icon: "eject", hint: "F8", checked: editor.ejected.value, disabled: !playing, action: () => editor.toggleEject() },
  ];

  if (!IS_WEB_SANDBOX) {
    items.push(
      { separator: true },
      { label: server ? "Stop Dedicated Server" : "Start Dedicated Server", icon: "dns", action: () => void editor.toggleServer() },
      { label: "Open Client", icon: "open_in_new", disabled: !server, action: () => window.open(CLIENT_URL, "_blank") },
      { separator: true },
      { label: "Publish", icon: "rocket_launch", hint: currentPublishTarget()?.label, disabled: build?.status === "running", action: publishProject },
      { label: "Publish Log", icon: "receipt_long", disabled: !build, action: () => (infoModal.value = "publish-log") },
      { separator: true },
      ...deployMenuItems(),
    );
  }

  return items;
}

/** Help: shortcuts and project information. */
function helpMenu(): MenuItem[] {
  return [
    { label: "Keyboard Shortcuts", icon: "keyboard", action: () => (infoModal.value = "shortcuts") },
    { label: `About ${editor.project.value?.title ?? "Project"}`, icon: "info", action: () => (infoModal.value = "about") },
  ];
}

/** The menu bar's menus, in order. */
const MENUS: MenuDefinition[] = [
  { label: "File", items: fileMenu },
  { label: "Edit", items: editMenu },
  { label: "View", items: viewMenu },
  { label: "Scene", items: sceneMenu },
  { label: "Game", items: gameMenu },
  { label: "Help", items: helpMenu },
];

/** File, Edit, View, Scene, Game and Help. Click a title to open its menu; hover the others to switch. */
export function MenuBar() {
  const open = popupKey.value;

  const show = (menu: MenuDefinition, anchor: Element) => showMenuAt(anchor, menu.items(), `menu:${menu.label}`);

  return (
    <div class="menubar">
      {MENUS.map((menu) => {
        const key = `menu:${menu.label}`;
        return (
          <button
            key={menu.label}
            class={`menubar-item${open === key ? " open" : ""}`}
            onMouseDown={(e) => {
              e.preventDefault();
              if (open === key) closePopup();
              else show(menu, e.currentTarget);
            }}
            onMouseEnter={(e) => open?.startsWith("menu:") && open !== key && show(menu, e.currentTarget)}
          >
            {menu.label}
          </button>
        );
      })}
    </div>
  );
}

/** Keyboard shortcuts listed in Help > Keyboard Shortcuts, organized by workflow. */
const SHORTCUT_GROUPS: Array<{ title: string; items: Array<[string, string]> }> = [
  {
    title: "Navigation and Files",
    items: [
      ["Ctrl+K", "Command Palette"],
      ["Ctrl+P", "Quick Open Asset or Object"],
      ["Ctrl+S", "Save Active Document"],
      ["Ctrl+Shift+S", "Save All Documents"],
      ["Ctrl+F", "Filter Focused Panel"],
    ],
  },
  {
    title: "Editing and Hierarchy",
    items: [
      ["Ctrl+Z / Ctrl+Y", "Undo / Redo"],
      ["Ctrl+C / Ctrl+V", "Copy / Paste"],
      ["Ctrl+D", "Duplicate Selection"],
      ["Ctrl+A", "Select All"],
      ["F2", "Rename Selected Object"],
      ["Delete", "Delete Selection"],
    ],
  },
  {
    title: "Play Mode",
    items: [
      ["F5", "Play / Stop"],
      ["F8", "Eject / Return to Game Camera"],
    ],
  },
  {
    title: "Viewport and Camera",
    items: [
      ["W / E / R", "Move / Rotate / Scale"],
      ["X", "Toggle Local / World Space"],
      ["F", "Frame Selection"],
      ["Right Mouse + WASD", "Fly Camera"],
      ["Right Mouse + Wheel", "Adjust Camera Fly Speed"],
      ["Ctrl While Dragging", "Invert Grid Snapping"],
      ["Alt+Click", "Pick Inside a Prefab"],
    ],
  },
];

/** Keyboard shortcuts, project information or the publish log, in a top-level portal modal. */
export function InfoModalHost() {
  const kind = infoModal.value;
  if (!kind)
    return null;

  const close = () => (infoModal.value = null);
  const project = editor.project.value;
  const build = editor.build.value;

  return (
    <EditorPortal>
      <div class="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()} onKeyDown={(e) => e.key === "Escape" && close()}>
        <div class="modal">
          <div class="modal-header">
            <span class="icon">{kind === "shortcuts" ? "keyboard" : kind === "about" ? "info" : "receipt_long"}</span>
            {kind === "shortcuts" ? "Keyboard Shortcuts" : kind === "about" ? `About ${project?.title ?? "Project"}` : `Publish Log${build ? ` - ${build.version}` : ""}`}
            <span class="spacer" />
            <button class="icon-button" title="Close (Esc)" onClick={close} ref={(el) => el?.focus()}>
              <span class="icon">close</span>
            </button>
          </div>
          <div class="modal-body">
            {kind === "shortcuts" && (
              <div class="shortcut-groups">
                {SHORTCUT_GROUPS.map((group) => (
                  <div key={group.title} class="shortcut-group">
                    <div class="shortcut-group-title">{group.title}</div>
                    <div class="shortcut-list">
                      {group.items.map(([keys, label]) => (
                        <div key={keys} class="shortcut">
                          <span>{label}</span>
                          <kbd>{keys}</kbd>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
            {kind === "about" && (
              project ? (
                <div class="about">
                  <div class="prop"><div class="prop-label">Title</div><div>{project.title}</div></div>
                  <div class="prop"><div class="prop-label">Package</div><div>{project.org}.{project.ident}</div></div>
                  <div class="prop"><div class="prop-label">Project File</div><div class="mono">{project.file}</div></div>
                  <div class="prop"><div class="prop-label">Assets</div><div class="mono">{project.assets}</div></div>
                  <div class="prop"><div class="prop-label">Code</div><div class="mono">{editor.codeTree.value?.root ?? "None"}</div></div>
                  <div class="prop"><div class="prop-label">Startup Scene</div><div class="mono">{project.startupScene ?? "None"}</div></div>
                </div>
              ) : (
                <div class="about">
                  <div class="prop"><div class="prop-label">Engine</div><div>Radian Engine</div></div>
                  <div class="prop"><div class="prop-label">Workspace</div><div>Open a local project folder to load and save files directly on disk.</div></div>
                </div>
              )
            )}
            {kind === "publish-log" && (
              <div class="console publish-log">
                {build ? (
                  build.log.map((line, i) => (
                    <div key={i} class={`line ${line.level}`}>
                      <span>{line.text}</span>
                    </div>
                  ))
                ) : (
                  <div class="empty-state">Nothing published yet</div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </EditorPortal>
  );
}
