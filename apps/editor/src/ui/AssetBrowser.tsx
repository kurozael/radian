import { computed, signal, useComputed } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import { Log } from "@radianengine/engine";
import { editor, type BrowserRoot } from "../state/editor.ts";
import { EditorApi, type AssetEntry } from "../state/api-client.ts";
import { sandboxAssetUrl } from "../state/sandbox-api.ts";
import { countTreeFiles, findFolderEntries, getIndexedFiles, getIndexedSubtree, getSubfolders } from "../state/asset-index.ts";
import { showContextMenu, showMenuAt, type MenuItem } from "./popup.tsx";
import { askConfirm, askText } from "./dialog.tsx";
import { IconColors, assetColor, assetIcon, assetKind } from "./icons.ts";
import { ASSET_DRAG } from "./Hierarchy.tsx";
import { newDocument, newFolder, newScript } from "./actions.tsx";
import { browserView } from "./layout.ts";

/** Expanded folders in the tree, as `root:path` ("assets:" and "code:" are the roots themselves). */
const openFolders = signal(new Set<string>(["assets:"]));

/** The browser's search text. */
const search = signal("");

/** Quick file-kind filter inside the asset browser. */
type TypeFilter = "all" | "scene" | "prefab" | "model" | "material" | "image";

/** Active asset type filter. */
const typeFilter = signal<TypeFilter>("all");

/** Page size for incremental item rendering in large folders or search results. */
const PAGE_SIZE = 400;

/** Maximum items currently rendered; incremented via "Show More" and reset on navigation/filter changes. */
const displayLimit = signal(PAGE_SIZE);

/** Filter pills for narrowing down large asset libraries in one click. */
const TYPE_FILTERS: Array<{ id: TypeFilter; label: string; color?: string; exts?: ReadonlySet<string> }> = [
  { id: "all", label: "All" },
  { id: "scene", label: "Scenes", color: IconColors.scene, exts: new Set([".scene"]) },
  { id: "prefab", label: "Prefabs", color: IconColors.prefab, exts: new Set([".prefab"]) },
  { id: "model", label: "Models", color: IconColors.model, exts: new Set([".model", ".glb"]) },
  { id: "material", label: "Materials", color: IconColors.material, exts: new Set([".mat"]) },
  { id: "image", label: "Textures", color: IconColors.image, exts: new Set([".png", ".jpg", ".jpeg"]) },
];

/** Lookup table for active extension sets by filter id. */
const FILTER_EXTS: Record<TypeFilter, ReadonlySet<string> | undefined> = {
  all: undefined,
  scene: TYPE_FILTERS[1].exts,
  prefab: TYPE_FILTERS[2].exts,
  model: TYPE_FILTERS[3].exts,
  material: TYPE_FILTERS[4].exts,
  image: TYPE_FILTERS[5].exts,
};

/** Shared date formatter so list rows never construct a new Intl formatter per row. */
const DATE_FORMATTER = new Intl.DateTimeFormat();

/** One item in the file list: an entry and which tree it came from. */
interface BrowserItem {
  /** The file or folder. */
  entry: AssetEntry;
  /** The tree it belongs to. */
  root: "assets" | "code";
}

/** Labels of the tree roots. */
const ROOT_LABELS: Record<BrowserRoot, string> = { all: "Everything", assets: "Project", code: "Code" };

/** Icons of the tree roots. */
const ROOT_ICONS: Record<BrowserRoot, { icon: string; color: string }> = {
  all: { icon: "language", color: IconColors.prefab },
  assets: { icon: "inventory_2", color: IconColors.folder },
  code: { icon: "code", color: IconColors.code },
};

/** Icons for conventional folder names, so a project's top-level folders read at a glance. */
const FOLDER_ICONS: Record<string, { icon: string; color: string }> = {
  models: { icon: "view_in_ar", color: IconColors.model },
  materials: { icon: "palette", color: IconColors.material },
  scenes: { icon: "landscape", color: IconColors.scene },
  prefabs: { icon: "deployed_code", color: IconColors.prefab },
  sound: { icon: "volume_up", color: IconColors.audio },
  sounds: { icon: "volume_up", color: IconColors.audio },
  textures: { icon: "image", color: IconColors.image },
  shaders: { icon: "gradient", color: IconColors.post },
  particles: { icon: "auto_awesome", color: IconColors.effect },
  ui: { icon: "dashboard", color: IconColors.ui },
  fonts: { icon: "font_download", color: IconColors.data },
  localization: { icon: "translate", color: IconColors.data },
  config: { icon: "settings", color: IconColors.data },
  client: { icon: "computer", color: IconColors.code },
  server: { icon: "dns", color: IconColors.code },
};

/** Show a folder of a tree. */
function navigate(root: BrowserRoot, path: string): void {
  editor.browserRoot.value = root;
  editor.assetFolder.value = path;
  displayLimit.value = PAGE_SIZE;
}

/** Clear search and type filters back to default. */
function resetFilters(): void {
  search.value = "";
  typeFilter.value = "all";
  displayLimit.value = PAGE_SIZE;
}

/** Expand the folder tree down to a folder, so the shown folder is always visible in it. */
function expandTo(root: BrowserRoot, path: string): void {
  if (root === "all")
    return;

  const parts = path ? path.split("/") : [];
  const keys = [`${root}:`, ...parts.slice(0, -1).map((_, i) => `${root}:${parts.slice(0, i + 1).join("/")}`)];
  if (keys.every((key) => openFolders.value.has(key)))
    return;

  openFolders.value = new Set([...openFolders.value, ...keys]);
}

/** Expand or collapse a folder in the tree. */
function toggleFolder(key: string): void {
  const next = new Set(openFolders.value);
  if (next.has(key))
    next.delete(key);
  else
    next.add(key);

  openFolders.value = next;
}

/** An `vscode://` link that opens a code file in VS Code, or null when the code folder's location is unknown. */
function codeEditorUrl(path: string): string | null {
  const absolute = editor.codeTree.value?.absolute;
  return absolute ? `vscode://file/${absolute}/${path}` : null;
}

/** A ref for a tree row that scrolls it into view when it becomes the selected folder. */
function useRevealWhenSelected(selected: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected)
      ref.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  return ref;
}

/** Memoized filtered browser items using the cached flat index so typing and selection clicks stay instant. */
const filteredBrowserItems = computed<{ all: BrowserItem[]; total: number }>(() => {
  const assets = editor.tree.value;
  const code = editor.codeTree.value?.entries ?? [];
  const root = editor.browserRoot.value;
  const folder = editor.assetFolder.value;
  const query = search.value.trim().toLowerCase();
  const exts = root === "code" ? undefined : FILTER_EXTS[typeFilter.value];

  // Fast path: direct folder browsing without recursive search or type filter.
  if (root !== "all" && !query && !exts) {
    const dirEntries = findFolderEntries(root === "code" ? code : assets, folder);
    const items = dirEntries.map((entry): BrowserItem => ({ entry, root }));
    return { all: items, total: items.length };
  }

  // Indexed path: iterate cached pre-lowercased flat file lists without re-traversing the tree.
  const sources =
    root === "all"
      ? [getIndexedFiles(assets, "assets"), getIndexedFiles(code, "code")]
      : [
          folder
            ? getIndexedSubtree(findFolderEntries(root === "code" ? code : assets, folder), root)
            : getIndexedFiles(root === "code" ? code : assets, root),
        ];

  const items: BrowserItem[] = [];
  for (const list of sources) {
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (exts && !exts.has(item.ext))
        continue;
      if (query && !item.lowerPath.includes(query))
        continue;
      items.push(item);
    }
  }

  return { all: items, total: items.length };
});

/** A folder in the tree with its file count; expands into its subfolders. */
function FolderRow({ entry, root, depth }: { entry: AssetEntry; root: "assets" | "code"; depth: number }) {
  const key = `${root}:${entry.path}`;
  const isOpen = useComputed(() => openFolders.value.has(key)).value;
  const selected = useComputed(() => editor.browserRoot.value === root && editor.assetFolder.value === entry.path).value;
  const children = entry.children ?? [];
  const subfolders = getSubfolders(children);
  const special = depth === 1 ? FOLDER_ICONS[entry.name.toLowerCase()] : undefined;
  const ref = useRevealWhenSelected(selected);

  const guideCount = Math.max(0, depth - 1);

  return (
    <>
      <div ref={ref} class={`tree-row${selected ? " selected" : ""}`} style={{ paddingLeft: `${4 + depth * 12}px` }} onClick={() => navigate(root, entry.path)} title={entry.path}>
        {guideCount > 0 &&
          Array.from({ length: guideCount }, (_, i) => (
            <span key={i} class="tree-guide" style={{ left: `${11 + i * 12}px` }} />
          ))}
        <span class="twisty icon" onClick={(e) => (e.stopPropagation(), toggleFolder(key))}>
          {subfolders.length ? (isOpen ? "expand_more" : "chevron_right") : ""}
        </span>
        <span class="icon type-icon" style={{ color: special?.color ?? IconColors.folder }}>
          {special?.icon ?? (isOpen && subfolders.length ? "folder_open" : "folder")}
        </span>
        <span class="label">{entry.name}</span>
        <span class="count">{countTreeFiles(children)}</span>
      </div>
      {isOpen && subfolders.map((child) => <FolderRow key={child.path} entry={child} root={root} depth={depth + 1} />)}
    </>
  );
}

/** A top-level entry of the folder tree: Everything, Project or Code. */
function RootRow({ root, count, folders }: { root: BrowserRoot; count: number; folders?: readonly AssetEntry[] }) {
  const key = `${root}:`;
  const isOpen = useComputed(() => openFolders.value.has(key)).value;
  const selected = useComputed(() => editor.browserRoot.value === root && (root === "all" || editor.assetFolder.value === "")).value;
  const icon = ROOT_ICONS[root];
  const ref = useRevealWhenSelected(selected);

  return (
    <>
      <div ref={ref} class={`tree-row root-row${selected ? " selected" : ""}`} onClick={() => navigate(root, "")}>
        <span class="twisty icon" onClick={(e) => (e.stopPropagation(), toggleFolder(key))}>
          {folders?.length ? (isOpen ? "expand_more" : "chevron_right") : ""}
        </span>
        <span class="icon type-icon" style={{ color: icon.color }}>
          {icon.icon}
        </span>
        <span class="label">{ROOT_LABELS[root]}</span>
        <span class="count">{count}</span>
      </div>
      {isOpen && root !== "all" && folders?.map((entry) => <FolderRow key={entry.path} entry={entry} root={root} depth={1} />)}
    </>
  );
}

/** The + New menu (also the context menu of empty space). */
function newItems(): MenuItem[] {
  return [
    { label: "New Folder", icon: "create_new_folder", iconColor: IconColors.folder, disabled: editor.browserRoot.value === "code", action: () => void newFolder() },
    { label: "New Scene", icon: "landscape", iconColor: IconColors.scene, action: () => void newDocument("scene") },
    { label: "New Prefab", icon: "deployed_code", iconColor: IconColors.prefab, action: () => void newDocument("prefab") },
    { label: "New Script", icon: "code", iconColor: IconColors.code, disabled: !editor.codeTree.value?.root, action: () => void newScript() },
    { separator: true },
    { label: "Refresh", icon: "refresh", action: () => void Promise.all([editor.refreshTree(), editor.refreshCode()]) },
  ];
}

/** Open an item: enter a folder, open a scene or prefab, or open a script in VS Code. */
function openItem(item: BrowserItem): void {
  const { entry, root } = item;
  if (entry.type === "dir") {
    navigate(root, entry.path);
    search.value = "";
  } else if (root === "assets" && (entry.path.endsWith(".prefab") || entry.path.endsWith(".scene"))) {
    void editor.open(entry.path);
  } else if (root === "code") {
    const url = codeEditorUrl(entry.path);
    if (url)
      window.location.href = url;
  }
}

/** Right-click menu for an item. */
function itemMenu(e: MouseEvent, item: BrowserItem): void {
  const { entry, root } = item;
  editor.assetSelection.value = entry.path;
  const items: MenuItem[] = [];

  if (entry.type === "dir")
    items.push({ label: "Open", icon: "folder_open", action: () => openItem(item) });

  if (root === "assets" && (entry.path.endsWith(".prefab") || entry.path.endsWith(".scene")))
    items.push({ label: "Open", icon: "open_in_new", action: () => void editor.open(entry.path) });

  if (root === "assets" && entry.path.endsWith(".prefab"))
    items.push({ label: "Add to Scene", icon: "add_circle", disabled: !editor.active.value, action: () => editor.instantiatePrefab(entry.path) });

  if (root === "code" && entry.type === "file")
    items.push({ label: "Open in VS Code", icon: "code", disabled: !codeEditorUrl(entry.path), action: () => openItem(item) });

  items.push({ label: "Copy Path", icon: "link", action: () => void navigator.clipboard.writeText(root === "code" ? `${editor.codeTree.value?.root}/${entry.path}` : entry.path) });

  if (root === "assets") {
    items.push(
      { separator: true },
      {
        label: "Rename",
        icon: "edit",
        action: async () => {
          const name = await askText({ title: "Rename", icon: "edit", value: entry.name, confirmLabel: "Rename" });
          if (!name || name === entry.name)
            return;

          const to = entry.path.slice(0, entry.path.length - entry.name.length) + name;
          try {
            await EditorApi.rename(entry.path, to);
            await editor.refreshTree();
          } catch (error) {
            Log.error("Rename failed", error);
          }
        },
      },
      {
        label: "Delete",
        icon: "delete",
        action: async () => {
          const ok = await askConfirm({ title: `Delete ${entry.name}?`, icon: "delete", message: `${entry.path} is removed from disk. This cannot be undone.`, confirmLabel: "Delete", danger: true });
          if (!ok)
            return;

          await EditorApi.remove(entry.path);
          await editor.refreshTree();
        },
      },
    );
  }

  items.push({ separator: true }, ...newItems());
  showContextMenu(e, items);
}

/** Drag a file out of the browser (onto the hierarchy, the viewport or a resource field). */
function onDragStart(e: DragEvent, item: BrowserItem): void {
  if (item.root === "assets" && item.entry.type === "file")
    e.dataTransfer?.setData(ASSET_DRAG, item.entry.path);
}

/** A file or folder as a grid tile; uses a scoped computed signal so selection changes only re-render the affected tiles. */
function Tile({ item }: { item: BrowserItem }) {
  const { entry } = item;
  const isImage = item.root === "assets" && /\.(png|jpe?g)$/i.test(entry.path);
  const selected = useComputed(() => editor.assetSelection.value === entry.path).value;
  const dot = entry.type === "file" ? entry.name.lastIndexOf(".") : -1;
  const ext = dot > 0 ? entry.name.slice(dot + 1).toLowerCase() : "";

  return (
    <div
      class={`asset-tile${selected ? " selected" : ""}`}
      title={entry.path}
      draggable={item.root === "assets" && entry.type === "file"}
      onDragStart={(e) => onDragStart(e, item)}
      onClick={() => (editor.assetSelection.value = entry.path)}
      onDblClick={() => openItem(item)}
      onContextMenu={(e) => itemMenu(e, item)}
    >
      <div class={`thumb${isImage ? " image" : ""}`}>
        {isImage ? (
          <img src={sandboxAssetUrl(entry.path)} loading="lazy" alt="" />
        ) : (
          <span class="icon" style={{ color: assetColor(entry.path, entry.type === "dir") }}>
            {assetIcon(entry.path, entry.type === "dir")}
          </span>
        )}
        {ext && <span class="tile-ext">{ext}</span>}
      </div>
      <span class="name">{entry.name}</span>
    </div>
  );
}

/** "1 item", "3 items". */
function itemCount(count: number): string {
  return `${count} ${count === 1 ? "item" : "items"}`;
}

/** Format a byte count for the list view. */
function formatSize(bytes: number | undefined): string {
  if (bytes === undefined)
    return "";

  if (bytes < 1024)
    return `${bytes} B`;

  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A file or folder as a list row; `showFolder` adds its folder, for search results from several folders. */
function ListRow({ item, showFolder }: { item: BrowserItem; showFolder: boolean }) {
  const { entry } = item;
  const folder = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "";
  const dir = entry.type === "dir";
  const selected = useComputed(() => editor.assetSelection.value === entry.path).value;

  return (
    <div
      class={`asset-row${selected ? " selected" : ""}`}
      title={entry.path}
      draggable={item.root === "assets" && !dir}
      onDragStart={(e) => onDragStart(e, item)}
      onClick={() => (editor.assetSelection.value = entry.path)}
      onDblClick={() => openItem(item)}
      onContextMenu={(e) => itemMenu(e, item)}
    >
      <span class="icon" style={{ color: assetColor(entry.path, dir) }}>
        {assetIcon(entry.path, dir)}
      </span>
      <span class="name">
        {entry.name}
        {showFolder && folder && <span class="folder">{item.root === "code" ? `code/${folder}` : folder}</span>}
      </span>
      <span class="kind-badge">{assetKind(entry.path, dir)}</span>
      <span class="size">{dir ? itemCount(countTreeFiles(entry.children ?? [])) : formatSize(entry.size)}</span>
      <span class="date">{entry.mtime ? DATE_FORMATTER.format(entry.mtime) : ""}</span>
    </div>
  );
}

/** What an empty list says, distinguishing empty folders from filtered-out queries. */
function EmptyState({ searching, filtered }: { searching: boolean; filtered: boolean }) {
  const root = editor.browserRoot.value;
  const activeFilter = TYPE_FILTERS.find((f) => f.id === typeFilter.value);
  return (
    <div class="empty-state">
      <span class="icon">{searching || filtered ? "search_off" : "folder_off"}</span>
      <div class="empty-title">{searching || filtered ? "No Matching Assets" : "This Folder Is Empty"}</div>
      <div>
        {searching
          ? `Nothing here matches "${search.value.trim()}"`
          : filtered
            ? `No ${activeFilter?.label.toLowerCase() ?? "matching"} files in this folder.`
            : root === "code"
              ? "Make one with New > New Script: each class that extends Component becomes a component."
              : "Make one with New, or add files to the folder on disk."}
      </div>
      {(searching || filtered) && (
        <button class="btn" style={{ marginTop: "6px" }} onClick={resetFilters}>
          <span class="icon">filter_alt_off</span>
          Reset Filters
        </button>
      )}
    </div>
  );
}

/** Folder tree plus file list for the project's assets and code, with search, grid and list views. */
export function AssetBrowser() {
  const searchRef = useRef<HTMLInputElement>(null);
  const assets = editor.tree.value;
  const code = editor.codeTree.value?.entries ?? [];
  const hasCode = !!editor.codeTree.value?.root;
  const root = editor.browserRoot.value;
  const folder = editor.assetFolder.value;
  const crumbs = root !== "all" && folder ? folder.split("/") : [];
  const { all, total } = filteredBrowserItems.value;
  const limit = displayLimit.value;
  const items = all.length > limit ? all.slice(0, limit) : all;
  const searching = !!search.value.trim();
  const filtered = root !== "code" && typeFilter.value !== "all";
  const view = browserView.value;

  // Whatever shows a folder (navigation, New Script, revealing an asset), the tree opens down to it.
  useEffect(() => expandTo(root, folder), [root, folder]);

  const onBrowserKeyDown = (e: KeyboardEvent) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      e.stopPropagation();
      searchRef.current?.focus();
      searchRef.current?.select();
      return;
    }

    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)
      return;

    if (e.key === "Backspace" && crumbs.length > 0) {
      e.preventDefault();
      navigate(root, crumbs.slice(0, -1).join("/"));
    }
  };

  return (
    <div class="browser" tabIndex={-1} onKeyDown={onBrowserKeyDown}>
      <div class="browser-tree">
        <RootRow root="all" count={countTreeFiles(assets) + countTreeFiles(code)} />
        <RootRow root="assets" count={countTreeFiles(assets)} folders={getSubfolders(assets)} />
        {hasCode && <RootRow root="code" count={countTreeFiles(code)} folders={getSubfolders(code)} />}
      </div>
      <div class="browser-main">
        <div class="browser-toolbar">
          <button class="btn ghost accent" onClick={(e) => showMenuAt(e.currentTarget, newItems(), "browser:new")}>
            <span class="icon">add</span>
            New
          </button>
          <button class="icon-button" title="Up One Folder (Backspace)" disabled={!crumbs.length} onClick={() => navigate(root, crumbs.slice(0, -1).join("/"))}>
            <span class="icon">arrow_upward</span>
          </button>
          <div class="breadcrumbs" aria-label="Folder breadcrumbs">
            <button type="button" class={`crumb${crumbs.length ? "" : " current"}`} onClick={() => navigate(root, "")}>
              <span class="icon" style={{ color: ROOT_ICONS[root].color }}>{ROOT_ICONS[root].icon}</span>
              {ROOT_LABELS[root]}
            </button>
            {crumbs.map((part, i) => (
              <span key={i} class="crumb-part">
                <span class="icon sep">chevron_right</span>
                <button
                  type="button"
                  class={`crumb${i === crumbs.length - 1 ? " current" : ""}`}
                  onClick={() => navigate(root, crumbs.slice(0, i + 1).join("/"))}
                >
                  {part}
                </button>
              </span>
            ))}
          </div>
          <span class="spacer" />
          <div class="search-field">
            <span class="icon">search</span>
            <input
              ref={searchRef}
              placeholder="Search assets..."
              value={search.value}
              onInput={(e) => {
                search.value = (e.currentTarget as HTMLInputElement).value;
                displayLimit.value = PAGE_SIZE;
              }}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Escape") {
                  search.value = "";
                  displayLimit.value = PAGE_SIZE;
                }
              }}
            />
            {search.value && (
              <button
                class="search-clear"
                title="Clear search (Esc)"
                onClick={() => {
                  search.value = "";
                  displayLimit.value = PAGE_SIZE;
                }}
              >
                <span class="icon">close</span>
              </button>
            )}
          </div>
          <div class="segmented">
            <button class={`tool-button${view === "grid" ? " active" : ""}`} title="Grid View" onClick={() => (browserView.value = "grid")}>
              <span class="icon">grid_view</span>
            </button>
            <button class={`tool-button${view === "list" ? " active" : ""}`} title="List View" onClick={() => (browserView.value = "list")}>
              <span class="icon">view_list</span>
            </button>
          </div>
        </div>
        {root !== "code" && (
          <div class="browser-filters">
            {TYPE_FILTERS.map((f) => (
              <button
                key={f.id}
                class={`filter-pill${typeFilter.value === f.id ? " active" : ""}`}
                onClick={() => {
                  typeFilter.value = f.id;
                  displayLimit.value = PAGE_SIZE;
                }}
              >
                {f.color && <span class="filter-dot" style={{ background: f.color }} />}
                {f.label}
              </button>
            ))}
          </div>
        )}
        <div
          class={`browser-content ${view}`}
          onContextMenu={(e) => showContextMenu(e, newItems())}
          onClick={(e) => e.target === e.currentTarget && (editor.assetSelection.value = null)}
        >
          {items.length === 0 ? (
            assets.length === 0 && root === "assets" ? (
              <div class="empty-state">
                <span class="icon">inventory_2</span>
                <div class="empty-title">No Assets Yet</div>
                <div>Add or import assets to populate the assets folder.</div>
              </div>
            ) : (
              <EmptyState searching={searching} filtered={filtered} />
            )
          ) : view === "grid" ? (
            items.map((item) => <Tile key={`${item.root}:${item.entry.path}`} item={item} />)
          ) : (
            <>
              <div class="asset-list-header">
                <span />
                <span>Name</span>
                <span>Type</span>
                <span class="size">Size</span>
                <span>Modified</span>
              </div>
              {items.map((item) => <ListRow key={`${item.root}:${item.entry.path}`} item={item} showFolder={searching || filtered || root === "all"} />)}
            </>
          )}
        </div>
        <div class="browser-status">
          <span>
            {total > items.length ? `Showing ${items.length} of ${total} items - search to narrow down` : itemCount(total)}
            {". Double-click to use or edit, right-click for more."}
          </span>
          {total > items.length && (
            <button class="status-inline-btn" onClick={() => (displayLimit.value = limit + PAGE_SIZE)}>
              Show {Math.min(PAGE_SIZE, total - items.length)} More
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
