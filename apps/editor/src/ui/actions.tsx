import { Log, type GameObject } from "@radianengine/engine";
import { editor } from "../state/editor.ts";
import { EditorApi, type AssetEntry } from "../state/api-client.ts";
import { supportsDirectDiskAccess } from "../state/sandbox-api.ts";
import { askText } from "./dialog.tsx";
import { showAssetPicker } from "./AssetPicker.tsx";
import { IconColors } from "./icons.ts";
import type { MenuItem } from "./popup.tsx";
import { bottomTab } from "./layout.ts";

/** True when the assets tree has a folder at `path`. */
function hasFolder(entries: AssetEntry[], path: string): boolean {
  for (const entry of entries) {
    if (entry.type !== "dir")
      continue;

    if (entry.path === path || (path.startsWith(`${entry.path}/`) && hasFolder(entry.children ?? [], path)))
      return true;
  }

  return false;
}

/** The assets folder new files go into: the browsed one, else a conventional folder such as `scenes/`. */
function targetAssetFolder(fallback: string): string {
  if (editor.browserRoot.value === "assets")
    return editor.assetFolder.value;

  return hasFolder(editor.tree.value, fallback) ? fallback : "";
}

/** "My Ship" -> "my_ship", the asset naming the project uses. */
function assetName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, "_");
}

/** Show an assets folder in the browser and highlight a file in it. */
export function revealAsset(path: string): void {
  editor.browserRoot.value = "assets";
  editor.assetFolder.value = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  editor.assetSelection.value = path;
}

/** Ask for a project title, then scaffold and open a new Radian project (on disk in Chrome/Edge or in browser storage in Firefox/Safari). */
export async function promptNewLocalProject(): Promise<void> {
  const direct = supportsDirectDiskAccess();
  const title = await askText({
    title: direct ? "New Local Project" : "New Project",
    icon: "create_new_folder",
    message: direct
      ? "Choose a name for your project, then select the destination folder on your disk."
      : "Choose a name for your project. Files persist locally in your browser and can be downloaded as a .zip anytime.",
    placeholder: "My Radian Game",
    value: "My Radian Game",
    confirmLabel: direct ? "Choose Folder..." : "Create Project",
  });
  if (title)
    await editor.createLocalProject(title);
}

/** Ask for a name, then create and open an empty scene or prefab. */
export async function newDocument(kind: "prefab" | "scene"): Promise<void> {
  const folder = targetAssetFolder(kind === "prefab" ? "prefabs" : "scenes");
  const name = await askText({
    title: kind === "prefab" ? "New Prefab" : "New Scene",
    icon: kind === "prefab" ? "deployed_code" : "landscape",
    message: `Created in ${folder ? `${folder}/` : "the assets folder"}`,
    value: kind === "prefab" ? "new_prefab" : "new_scene",
    confirmLabel: "Create",
  });
  if (!name)
    return;

  const path = `${folder ? `${folder}/` : ""}${assetName(name)}.${kind}`;
  const guid = crypto.randomUUID();
  const json =
    kind === "prefab"
      ? { RootObject: { __guid: guid, __version: 2, Flags: 0, Name: name, Position: "0,0,0", Rotation: "0,0,0,1", Scale: "1,1,1", Tags: "", Enabled: true, Components: [], Children: [] }, ResourceVersion: 2, __version: 2 }
      : { __guid: guid, GameObjects: [], SceneProperties: {}, Title: name, ResourceVersion: 3, __version: 3 };

  try {
    await EditorApi.writeText(path, `${JSON.stringify(json, null, 2)}\n`);
    await editor.refreshTree();
    revealAsset(path);
    await editor.open(path);
  } catch (error) {
    Log.error(`Failed to create ${path}`, error);
  }
}

/** Ask for a name, then create a folder in the browsed assets folder. */
export async function newFolder(): Promise<void> {
  const folder = targetAssetFolder("");
  const name = await askText({ title: "New Folder", icon: "create_new_folder", message: `Created in ${folder ? `${folder}/` : "the assets folder"}`, value: "new_folder", confirmLabel: "Create" });
  if (!name)
    return;

  const path = `${folder ? `${folder}/` : ""}${assetName(name)}`;
  try {
    await EditorApi.mkdir(path);
    await editor.refreshTree();
    editor.browserRoot.value = "assets";
    editor.assetFolder.value = path;
  } catch (error) {
    Log.error(`Failed to create ${path}`, error);
  }
}

/**
 * New Script: ask for a component name and write it into the browsed code folder (the code folder's root when the
 * browser shows assets). The project's code hotloads, so the component shows in Add Component straight away.
 */
export async function newScript(): Promise<void> {
  const code = editor.codeTree.value;
  if (!code?.root) {
    Log.warning(`${editor.project.value?.title ?? "This project"} has no code entries - add Code.Shared to its project file to write scripts`);
    return;
  }

  const folder = editor.browserRoot.value === "code" ? editor.assetFolder.value : "";
  const name = await askText({
    title: "New Script",
    icon: "code",
    message: `A TypeScript component in ${code.root}${folder ? `/${folder}` : ""}. Each class that extends Component becomes a component.`,
    placeholder: "MyComponent",
    value: "MyComponent",
    confirmLabel: "Create",
  });
  if (!name)
    return;

  const path = await editor.createScript(folder, name);
  if (!path)
    return;

  editor.browserRoot.value = "code";
  editor.assetFolder.value = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  editor.assetSelection.value = path;
  bottomTab.value = "browser";
}

/** Ask for a path, then save an object and its children as a new prefab. */
export async function saveAsPrefab(go: GameObject): Promise<void> {
  const path = await askText({
    title: "Save As Prefab",
    icon: "deployed_code",
    message: "Path of the new prefab, relative to the assets folder.",
    value: `prefabs/${assetName(go.name)}.prefab`,
    confirmLabel: "Save",
  });
  if (path)
    await editor.saveAsPrefab(go, path);
}

/** Pick a scene or prefab from every asset and open it. */
export function openDocumentPicker(): void {
  showAssetPicker([".scene", ".prefab"], (path) => void editor.open(path));
}

/** The "create object" entries shared by the hierarchy's + button, its context menu and the Scene menu. */
export function createObjectItems(parent: GameObject | null): MenuItem[] {
  return [
    { label: "Create Empty", icon: "check_box_outline_blank", iconColor: IconColors.neutral, action: () => editor.createObject(parent) },
    { label: "Create Model", icon: "view_in_ar", iconColor: IconColors.model, action: () => editor.createWithComponent(parent, "Model", "Sandbox.ModelRenderer") },
    { label: "Create Camera", icon: "videocam", iconColor: IconColors.camera, action: () => editor.createWithComponent(parent, "Camera", "Sandbox.CameraComponent") },
    { label: "Create Directional Light", icon: "light_mode", iconColor: IconColors.light, action: () => editor.createWithComponent(parent, "Sun", "Sandbox.DirectionalLight") },
    { label: "Create Point Light", icon: "lightbulb", iconColor: IconColors.light, action: () => editor.createWithComponent(parent, "Point Light", "Sandbox.PointLight") },
    { label: "Create Spot Light", icon: "flashlight_on", iconColor: IconColors.light, action: () => editor.createWithComponent(parent, "Spot Light", "Sandbox.SpotLight") },
    { label: "Create Particle Effect", icon: "auto_awesome", iconColor: IconColors.effect, action: () => editor.createWithComponent(parent, "Particles", "Sandbox.ParticleEffect") },
  ];
}
