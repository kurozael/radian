import { signal } from "@preact/signals";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { GameObject } from "@radianengine/engine";
import { editor } from "../state/editor.ts";
import type { EditorDocument } from "../state/document.ts";
import { showContextMenu, showMenuAt } from "./popup.tsx";
import { IconColors, objectIcon } from "./icons.ts";
import { createObjectItems, saveAsPrefab } from "./actions.tsx";
import { frameSelection } from "./Viewport.tsx";

/** Collapsed object ids (objects are expanded by default). */
const collapsed = signal(new Set<string>());

/** The object currently being renamed inline. */
const renaming = signal<string | null>(null);

/** The hierarchy's search text. */
const search = signal("");

/** Drag payload type for hierarchy objects (comma-separated ids). */
const OBJECT_DRAG = "application/x-vast-objects";

/** Drag payload type for asset browser files (an asset path). */
export const ASSET_DRAG = "application/x-vast-asset";

/** Where a drop lands relative to the row under the mouse. */
type DropZone = "before" | "inside" | "after";

/** Start renaming an object inline in the hierarchy (F2, Edit > Rename). */
export function startRename(go: GameObject | undefined): void {
  if (go)
    renaming.value = go.id;
}

/** Expand or collapse an object's children. */
function toggle(id: string): void {
  const next = new Set(collapsed.value);
  if (next.has(id))
    next.delete(id);
  else
    next.add(id);

  collapsed.value = next;
}

/** Flattened visible rows, used for shift-click range selection. */
function visibleObjects(roots: readonly GameObject[], filter: Set<GameObject> | null, into: GameObject[] = []): GameObject[] {
  for (const go of roots) {
    if (filter && !filter.has(go))
      continue;

    into.push(go);
    if (filter || !collapsed.value.has(go.id))
      visibleObjects(go.children, filter, into);
  }

  return into;
}

/** Objects whose name matches `query`, plus their ancestors so the matches stay in context. */
function matching(roots: readonly GameObject[], query: string): Set<GameObject> {
  const lower = query.toLowerCase();
  const found = new Set<GameObject>();
  for (const root of roots) {
    root.traverse((go) => {
      if (!go.name.toLowerCase().includes(lower))
        return;

      for (let p: GameObject | null = go; p && !p.isScene && !found.has(p); p = p.parent)
        found.add(p);
    });
  }

  return found;
}

/** Right-click menu for an object, or for empty space when `go` is null. */
function objectMenu(event: MouseEvent, go: GameObject | null) {
  const doc = editor.active.value;
  if (!doc)
    return;

  if (go && !doc.isSelected(go))
    doc.select([go]);

  showContextMenu(event, [
    ...createObjectItems(go),
    { separator: true },
    { label: "Focus in Viewport", icon: "center_focus_strong", hint: "F", disabled: !go, action: () => frameSelection() },
    { label: "Save As Prefab", icon: "deployed_code", iconColor: IconColors.prefab, disabled: !go, action: () => go && void saveAsPrefab(go) },
    { separator: true },
    { label: "Rename", icon: "edit", hint: "F2", disabled: !go, action: () => startRename(go ?? undefined) },
    { label: "Duplicate", icon: "content_copy", hint: "Ctrl+D", disabled: !go, action: () => editor.duplicateSelection() },
    { label: "Copy", icon: "file_copy", hint: "Ctrl+C", disabled: !go, action: () => editor.copySelection() },
    { label: "Paste", icon: "content_paste", hint: "Ctrl+V", action: () => editor.paste(go) },
    { separator: true },
    { label: "Delete", icon: "delete", hint: "Del", disabled: !go || go === doc.root, action: () => editor.deleteSelection() },
  ]);
}

/** Handle a drop of hierarchy objects or a prefab onto `go` (null: the document root). */
function dropOn(e: DragEvent, doc: EditorDocument, go: GameObject | null, zone: DropZone): void {
  const asset = e.dataTransfer?.getData(ASSET_DRAG);
  if (asset?.endsWith(".prefab")) {
    editor.instantiatePrefab(asset, go && zone === "inside" ? go : go?.parent && !go.parent.isScene ? go.parent : null);
    return;
  }

  const ids = e.dataTransfer?.getData(OBJECT_DRAG);
  if (!ids)
    return;

  for (const id of ids.split(",")) {
    const moving = doc.scene.findObject(id);
    if (!moving || moving === go)
      continue;

    if (!go) {
      editor.reparent(moving, null);
    } else if (zone === "inside") {
      editor.reparent(moving, go);
    } else {
      const parent = go.parent;
      const siblings = parent?.children ?? [];
      const index = siblings.indexOf(go) + (zone === "after" ? 1 : 0);
      const adjusted = moving.parent === parent && siblings.indexOf(moving) < index ? index - 1 : index;
      editor.reparent(moving, parent && !parent.isScene ? parent : null, adjusted);
    }
  }
}

/** One object row and, unless collapsed, its children. */
function Row({
  go,
  depth,
  ordered,
  filter,
  selectedSet,
  primarySelection,
}: {
  go: GameObject;
  depth: number;
  ordered: GameObject[];
  filter: Set<GameObject> | null;
  selectedSet: ReadonlySet<GameObject>;
  primarySelection: GameObject | null;
}) {
  const doc = editor.active.value!;
  const [drop, setDrop] = useState<DropZone | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const cancelRename = useRef(false);
  const selected = selectedSet.has(go);
  const isPrimary = primarySelection === go;
  const isCollapsed = !filter && collapsed.value.has(go.id);
  const children = filter ? go.children.filter((c) => filter.has(c)) : go.children;
  const icon = objectIcon(go);

  useEffect(() => {
    if (isPrimary)
      rowRef.current?.scrollIntoView({ block: "nearest" });
  }, [isPrimary]);

  const onClick = (e: MouseEvent) => {
    if (e.shiftKey && doc.selection.value.length) {
      const anchor = ordered.indexOf(doc.selection.value[doc.selection.value.length - 1]);
      const target = ordered.indexOf(go);
      const [a, b] = anchor < target ? [anchor, target] : [target, anchor];
      doc.select(ordered.slice(a, b + 1));
      return;
    }

    editor.select([go], e.ctrlKey || e.metaKey);
  };

  const zoneFor = (e: DragEvent): DropZone => {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const y = (e.clientY - rect.top) / rect.height;
    return y < 0.25 ? "before" : y > 0.75 ? "after" : "inside";
  };

  const guideCount = Math.max(0, depth - 1);

  return (
    <>
      <div
        ref={rowRef}
        class={`tree-row${selected ? " selected" : ""}${go.active ? "" : " disabled"}${go.enabled ? "" : " self-disabled"}${drop ? ` drop-${drop}` : ""}`}
        style={{ paddingLeft: `${4 + depth * 12}px` }}
        draggable={renaming.value !== go.id}
        onClick={onClick}
        onDblClick={() => (renaming.value = go.id)}
        onContextMenu={(e) => objectMenu(e, go)}
        onDragStart={(e) => {
          const ids = selected ? doc.selection.value.map((s) => s.id) : [go.id];
          e.dataTransfer?.setData(OBJECT_DRAG, ids.join(","));
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setDrop(zoneFor(e));
        }}
        onDragLeave={() => setDrop(null)}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setDrop(null);
          dropOn(e, doc, go, zoneFor(e));
        }}
      >
        {guideCount > 0 &&
          Array.from({ length: guideCount }, (_, i) => (
            <span key={i} class="tree-guide" style={{ left: `${11 + i * 12}px` }} />
          ))}
        <span class="twisty icon" onClick={(e) => (e.stopPropagation(), toggle(go.id))}>
          {children.length ? (isCollapsed ? "chevron_right" : "expand_more") : ""}
        </span>
        <span class="icon type-icon" style={{ color: icon.color }}>
          {icon.icon}
        </span>
        {renaming.value === go.id ? (
          <input
            class="rename"
            value={go.name}
            ref={(el) => {
              if (el) {
                cancelRename.current = false;
                el.focus();
                el.select();
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
              if (e.key === "Escape") {
                cancelRename.current = true;
                renaming.value = null;
              }
              e.stopPropagation();
            }}
            onBlur={(e) => {
              if (!cancelRename.current)
                editor.rename(go, (e.currentTarget as HTMLInputElement).value);
              cancelRename.current = false;
              renaming.value = null;
            }}
          />
        ) : (
          <span class={`label${go.prefabSource ? " prefab" : ""}`}>{go.name}</span>
        )}
        <button
          class={`row-vis${go.enabled ? "" : " off"}`}
          title={go.enabled ? "Disable Object" : "Enable Object"}
          onClick={(e) => {
            e.stopPropagation();
            editor.setEnabled(go, !go.enabled);
          }}
        >
          <span class="icon">{go.enabled ? "visibility" : "visibility_off"}</span>
        </button>
      </div>
      {!isCollapsed &&
        children.map((child) => (
          <Row
            key={child.id}
            go={child}
            depth={depth + 1}
            ordered={ordered}
            filter={filter}
            selectedSet={selectedSet}
            primarySelection={primarySelection}
          />
        ))}
    </>
  );
}

/** The root row: the open scene or prefab, which holds every top-level object. */
function DocumentRow({ doc }: { doc: EditorDocument }) {
  const [over, setOver] = useState(false);
  const name = doc.title.replace(/\.(scene|prefab)$/, "");

  return (
    <div
      class={`tree-row doc-row${over ? " drop-inside" : ""}`}
      title={doc.path}
      onClick={() => doc.select([])}
      onContextMenu={(e) => objectMenu(e, null)}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setOver(false);
        dropOn(e, doc, null, "inside");
      }}
    >
      <span class="twisty icon">expand_more</span>
      <span class="icon type-icon" style={{ color: doc.kind === "scene" ? IconColors.scene : IconColors.prefab }}>
        {doc.kind === "scene" ? "landscape" : "deployed_code"}
      </span>
      <span class="label">{name}</span>
      {doc.isPlaySession && <span class="row-tag play">Playing</span>}
    </div>
  );
}

/** Collapse every expandable node in `roots`. */
function collapseAll(roots: readonly GameObject[]): void {
  const next = new Set<string>();
  for (const root of roots) {
    root.traverse((go) => {
      if (go.children.length > 0)
        next.add(go.id);
    });
  }
  collapsed.value = next;
}

/** Expand every node in the hierarchy. */
function expandAll(): void {
  collapsed.value = new Set();
}

/** Count all GameObjects under `roots`. */
function countObjects(roots: readonly GameObject[]): number {
  let count = 0;
  for (const root of roots)
    root.traverse(() => {
      count++;
    });
  return count;
}

/** The panel's title row. */
function Header({ roots, total = 0 }: { roots?: readonly GameObject[]; total?: number }) {
  return (
    <div class="panel-header">
      <div class="panel-title">
        <span class="icon">account_tree</span>
        Hierarchy
        {total > 0 && <span class="header-count">{total}</span>}
      </div>
      <span class="spacer" />
      {roots && roots.length > 0 && (
        <div class="header-actions">
          <button class="icon-button small" title="Expand All" onClick={expandAll}>
            <span class="icon">unfold_more</span>
          </button>
          <button class="icon-button small" title="Collapse All" onClick={() => collapseAll(roots)}>
            <span class="icon">unfold_less</span>
          </button>
        </div>
      )}
    </div>
  );
}

/** The GameObject tree of the active document, with a create menu and a name filter. */
export function Hierarchy() {
  const searchRef = useRef<HTMLInputElement>(null);
  const doc = editor.active.value;
  // Subscribe to document changes.
  const rev = doc?.revision.value ?? 0;
  const selection = doc?.selection.value ?? [];
  const collapsedSet = collapsed.value;
  const query = search.value.trim();

  const roots = useMemo(() => (doc ? doc.topLevel : []), [doc, rev]);
  const totalObjects = useMemo(() => countObjects(roots), [roots]);
  const filter = useMemo(() => (query ? matching(roots, query) : null), [roots, query]);
  const ordered = useMemo(() => visibleObjects(roots, filter), [roots, filter, collapsedSet]);
  const shown = useMemo(() => (filter ? roots.filter((go) => filter.has(go)) : roots), [roots, filter]);
  const selectedSet = useMemo(() => new Set(selection), [selection]);
  const primarySelection = selection.length === 1 ? selection[0] : null;

  if (!doc)
    return (
      <div class="panel hierarchy">
        <Header />
        <div class="empty-state">
          <span class="icon">account_tree</span>
          <div class="empty-title">No Scene Open</div>
          <div>Open a scene or prefab to inspect its object tree</div>
        </div>
      </div>
    );

  const onTreeKeyDown = (e: KeyboardEvent) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      e.stopPropagation();
      searchRef.current?.focus();
      searchRef.current?.select();
      return;
    }

    if (e.target instanceof HTMLInputElement)
      return;

    const current = selection[0];
    if (e.key === "Escape" && search.value) {
      e.preventDefault();
      search.value = "";
      return;
    }

    if (e.key === "F2" && current) {
      e.preventDefault();
      renaming.value = current.id;
      return;
    }

    if (!mod && !e.altKey && e.key.toLowerCase() === "f" && current) {
      e.preventDefault();
      frameSelection();
      return;
    }

    if (e.key === "Home" && ordered.length > 0) {
      e.preventDefault();
      editor.select([ordered[0]]);
      return;
    }

    if (e.key === "End" && ordered.length > 0) {
      e.preventDefault();
      editor.select([ordered[ordered.length - 1]]);
      return;
    }

    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (ordered.length === 0)
        return;
      e.preventDefault();
      const idx = current ? ordered.indexOf(current) : -1;
      const nextIdx =
        e.key === "ArrowDown"
          ? idx < 0 ? 0 : Math.min(ordered.length - 1, idx + 1)
          : idx < 0 ? ordered.length - 1 : Math.max(0, idx - 1);
      editor.select([ordered[nextIdx]]);
      return;
    }

    if (e.key === "ArrowRight" && current) {
      const visibleChildren = filter ? current.children.filter((c) => filter.has(c)) : current.children;
      if (visibleChildren.length === 0)
        return;
      e.preventDefault();
      if (!filter && collapsedSet.has(current.id))
        toggle(current.id);
      else
        editor.select([visibleChildren[0]]);
      return;
    }

    if (e.key === "ArrowLeft" && current) {
      e.preventDefault();
      if (!filter && current.children.length > 0 && !collapsedSet.has(current.id))
        toggle(current.id);
      else if (current.parent && !current.parent.isScene)
        editor.select([current.parent]);
    }
  };

  return (
    <div class="panel hierarchy" onKeyDown={onTreeKeyDown} tabIndex={0}>
      <Header roots={roots} total={totalObjects} />
      <div class="panel-toolbar">
        <button
          class="icon-button accent"
          title="Create Object"
          onClick={(e) => {
            showMenuAt(e.currentTarget, createObjectItems(selection.length === 1 ? selection[0] : null), "hierarchy:create");
          }}
        >
          <span class="icon">add</span>
        </button>
        <div class="search-field">
          <span class="icon">search</span>
          <input
            ref={searchRef}
            placeholder="Filter objects..."
            value={search.value}
            onInput={(e) => (search.value = (e.currentTarget as HTMLInputElement).value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Escape") search.value = "";
            }}
          />
          {query && <span class="search-count">{ordered.length}/{totalObjects}</span>}
          {search.value && (
            <button class="search-clear" title="Clear search (Esc)" onClick={() => (search.value = "")}>
              <span class="icon">close</span>
            </button>
          )}
        </div>
      </div>
      <div
        class="panel-body tree"
        onContextMenu={(e) => objectMenu(e, null)}
        onClick={(e) => e.target === e.currentTarget && doc.select([])}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          if (e.target !== e.currentTarget)
            return;

          e.preventDefault();
          dropOn(e, doc, null, "inside");
        }}
      >
        <DocumentRow doc={doc} />
        {shown.map((go) => (
          <Row
            key={go.id}
            go={go}
            depth={1}
            ordered={ordered}
            filter={filter}
            selectedSet={selectedSet}
            primarySelection={primarySelection}
          />
        ))}
        {filter && shown.length === 0 && (
          <div class="empty-state">
            <span class="icon">search_off</span>
            <div class="empty-title">No Matching Objects</div>
            <div>Nothing in this scene matches "{query}"</div>
            <div class="empty-actions">
              <button class="btn" onClick={() => (search.value = "")}>
                <span class="icon">filter_alt_off</span>
                Clear Filter
              </button>
            </div>
          </div>
        )}
        {!filter && roots.length === 0 && (
          <div class="empty-state">
            <span class="icon">add_box</span>
            <div class="empty-title">Empty Scene</div>
            <div>Add objects to build out this {doc.kind}</div>
            <div class="empty-actions">
              <button class="btn accent" onClick={() => editor.createObject(null)}>
                <span class="icon">add</span>
                Create Object
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
