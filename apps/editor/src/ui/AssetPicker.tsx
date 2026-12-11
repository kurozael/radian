import { signal } from "@preact/signals";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { editor } from "../state/editor.ts";
import { getIndexedFiles } from "../state/asset-index.ts";
import { assetColor, assetIcon, assetKind } from "./icons.ts";
import { EditorPortal } from "./dialog.tsx";

interface PickerState {
  extensions: string[];
  onPick: (path: string) => void;
}

const picker = signal<PickerState | null>(null);

/** Maximum matching assets rendered at once inside the picker modal. */
const PICKER_LIMIT = 500;

/** Open a modal listing every asset with one of `extensions` (all files when empty). */
export function showAssetPicker(extensions: string[], onPick: (path: string) => void): void {
  picker.value = { extensions: extensions.map((ext) => ext.toLowerCase()), onPick };
}

/** Close the asset picker modal if open. */
export function closeAssetPicker(): void {
  picker.value = null;
}

/** Split an asset path into its basename and parent directory for display. */
function splitAssetPath(path: string): { name: string; dir: string } {
  const slash = path.lastIndexOf("/");
  if (slash < 0)
    return { name: path, dir: "" };
  return { name: path.slice(slash + 1), dir: path.slice(0, slash) };
}

/** Mount once at the app root; renders into a top-level portal strictly above Playmode. */
export function AssetPickerHost() {
  const state = picker.value;
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!state)
      return;
    setQuery("");
    setActiveIndex(0);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [state]);

  const tree = editor.tree.value;
  const { files, total } = useMemo(() => {
    if (!state)
      return { files: [], total: 0 };

    const indexed = getIndexedFiles(tree, "assets");
    const extSet = state.extensions.length > 0 ? new Set(state.extensions) : null;
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matched = [];
    for (let i = 0; i < indexed.length; i++) {
      const item = indexed[i];
      if (extSet && !extSet.has(item.ext))
        continue;
      if (terms.length > 0 && !terms.every((t) => item.lowerPath.includes(t)))
        continue;
      matched.push(item.entry);
    }

    return { files: matched.slice(0, PICKER_LIMIT), total: matched.length };
  }, [state, tree, query]);

  if (!state)
    return null;

  const clampedIndex = files.length ? Math.min(activeIndex, files.length - 1) : 0;

  const close = () => {
    picker.value = null;
    setQuery("");
  };

  const pickAt = (index: number) => {
    const file = files[index];
    if (!file)
      return;
    state.onPick(file.path);
    close();
  };

  const scrollRowIntoView = (nextIndex: number) => {
    requestAnimationFrame(() => {
      const row = listRef.current?.children[nextIndex] as HTMLElement | undefined;
      row?.scrollIntoView({ block: "nearest" });
    });
  };

  return (
    <EditorPortal>
      <div
        class="modal-backdrop asset-picker-backdrop"
        style={{ zIndex: "var(--z-modal, 10000)" }}
        onMouseDown={(e) => e.target === e.currentTarget && close()}
      >
        <div class="modal asset-picker-modal" role="dialog" aria-modal="true" aria-label="Select Asset">
          <div class="modal-header">
            <span class="icon">folder_open</span>
            <span>Select Asset</span>
            {state.extensions.length > 0 && (
              <div class="asset-picker-ext-pills">
                {state.extensions.map((ext) => (
                  <span class="asset-picker-ext-pill" key={ext}>
                    {ext}
                  </span>
                ))}
              </div>
            )}
            <span class="spacer" />
            <span class="modal-count">{total > files.length ? `${files.length} of ${total}` : `${total} shown`}</span>
            <button type="button" class="icon-button" title="Close (Esc)" onClick={close}>
              <span class="icon">close</span>
            </button>
          </div>
          <div class="asset-picker-search-wrap">
            <div class="search-field">
              <span class="icon">search</span>
              <input
                ref={inputRef}
                placeholder="Search assets by name or folder..."
                value={query}
                onInput={(e) => {
                  setQuery((e.currentTarget as HTMLInputElement).value);
                  setActiveIndex(0);
                }}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Escape") {
                    close();
                  } else if (e.key === "ArrowDown" && files.length > 0) {
                    e.preventDefault();
                    const next = (clampedIndex + 1) % files.length;
                    setActiveIndex(next);
                    scrollRowIntoView(next);
                  } else if (e.key === "ArrowUp" && files.length > 0) {
                    e.preventDefault();
                    const next = (clampedIndex - 1 + files.length) % files.length;
                    setActiveIndex(next);
                    scrollRowIntoView(next);
                  } else if (e.key === "Home" && files.length > 0) {
                    e.preventDefault();
                    setActiveIndex(0);
                    scrollRowIntoView(0);
                  } else if (e.key === "End" && files.length > 0) {
                    e.preventDefault();
                    setActiveIndex(files.length - 1);
                    scrollRowIntoView(files.length - 1);
                  } else if (e.key === "Enter" && files[clampedIndex]) {
                    e.preventDefault();
                    pickAt(clampedIndex);
                  }
                }}
              />
              {query && (
                <button
                  type="button"
                  class="search-clear"
                  title="Clear Search"
                  onClick={() => {
                    setQuery("");
                    setActiveIndex(0);
                    inputRef.current?.focus();
                  }}
                >
                  <span class="icon">close</span>
                </button>
              )}
            </div>
          </div>
          <div class="modal-body" ref={listRef}>
            {files.map((f, i) => {
              const { name, dir } = splitAssetPath(f.path);
              return (
                <div
                  key={f.path}
                  class={`asset-picker-row${i === clampedIndex ? " selected" : ""}`}
                  title={f.path}
                  onMouseEnter={() => setActiveIndex(i)}
                  onClick={() => pickAt(i)}
                >
                  <span class="icon type-icon" style={{ color: assetColor(f.path) }}>
                    {assetIcon(f.path)}
                  </span>
                  <span class="asset-picker-name">{name}</span>
                  {dir && <span class="asset-picker-dir">{dir}</span>}
                  <span class="asset-picker-kind">{assetKind(f.path)}</span>
                </div>
              );
            })}
            {files.length === 0 && (
              <div class="empty-state">
                <span class="icon">search_off</span>
                <div class="empty-title">No Matching Assets</div>
                <div>{query ? `Nothing matched "${query.trim()}"` : "No assets of this type were found in the project"}</div>
              </div>
            )}
          </div>
          <div class="asset-picker-footer">
            <div class="asset-picker-hints">
              <span>
                <kbd>Up/Down</kbd> Navigate
              </span>
              <span>
                <kbd>Enter</kbd> Select
              </span>
              <span>
                <kbd>Esc</kbd> Close
              </span>
            </div>
            <span>{total} total</span>
          </div>
        </div>
      </div>
    </EditorPortal>
  );
}
