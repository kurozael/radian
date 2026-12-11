import { signal } from "@preact/signals";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { GameObject } from "@radianengine/engine";
import { editor } from "../state/editor.ts";
import { getIndexedFiles } from "../state/asset-index.ts";
import { exportCurrentProjectZip, IS_WEB_SANDBOX, supportsLocalFolderPicker, webProjectOpen } from "../state/sandbox-api.ts";
import { IconColors, assetColor, assetIcon, objectIcon } from "./icons.ts";
import { bottomTab, resetLayout, toggleFullscreen } from "./layout.ts";
import { infoModal, publishProject } from "./menus.tsx";
import { newDocument, newScript, promptNewLocalProject, revealAsset } from "./actions.tsx";
import { openProjectSettings } from "./ProjectSettings.tsx";
import { openDeployDialog } from "./DeployDialog.tsx";
import { frameSelection } from "./Viewport.tsx";
import { EditorPortal } from "./dialog.tsx";

/** Which mode the command palette is open in, or null when closed. */
export const paletteMode = signal<"all" | "commands" | "files" | null>(null);

/** Open the command palette in the given mode. */
export function openCommandPalette(mode: "all" | "commands" | "files" = "all"): void {
  paletteMode.value = mode;
}

/** Close the command palette. */
export function closeCommandPalette(): void {
  paletteMode.value = null;
}

/** Highlight matched query tokens inside a label. */
function HighlightTokens({ text, tokens }: { text: string; tokens: string[] }) {
  if (tokens.length === 0)
    return <>{text}</>;

  const lower = text.toLowerCase();
  const ranges: Array<[number, number]> = [];
  for (const token of tokens) {
    if (!token)
      continue;
    let idx = lower.indexOf(token);
    while (idx !== -1) {
      ranges.push([idx, idx + token.length]);
      idx = lower.indexOf(token, idx + token.length);
    }
  }
  if (ranges.length === 0)
    return <>{text}</>;

  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [ranges[0]];
  for (let i = 1; i < ranges.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = ranges[i];
    if (curr[0] <= prev[1])
      prev[1] = Math.max(prev[1], curr[1]);
    else
      merged.push(curr);
  }

  const parts: ComponentChildren[] = [];
  let cursor = 0;
  for (let i = 0; i < merged.length; i++) {
    const [start, end] = merged[i];
    if (start > cursor)
      parts.push(text.slice(cursor, start));
    parts.push(
      <mark
        key={i}
        style={{
          background: "var(--accent-bg, rgba(229, 163, 64, 0.24))",
          color: "var(--accent-soft, #f3c170)",
          borderRadius: "2px",
          padding: "0 1px",
        }}
      >
        {text.slice(start, end)}
      </mark>,
    );
    cursor = end;
  }
  if (cursor < text.length)
    parts.push(text.slice(cursor));
  return <>{parts}</>;
}

/** One selectable item shown inside the command palette. */
interface PaletteEntry {
  /** Stable unique key. */
  key: string;
  /** Group badge shown on the right. */
  group: "Command" | "Scene Object" | "Scene" | "Prefab" | "Asset" | "Code";
  /** Primary display title. */
  label: string;
  /** Secondary path or subtitle. */
  detail?: string;
  /** Material Symbols icon name. */
  icon: string;
  /** Optional icon tint. */
  iconColor?: string;
  /** Optional keyboard shortcut badge. */
  shortcut?: string;
  /** Priority boost for ranking exact/common actions first. */
  priority: number;
  /** Pre-lowercased label for fast token scoring. */
  lowerLabel: string;
  /** Pre-lowercased detail for fast token scoring. */
  lowerDetail: string;
  /** Pre-lowercased combined text for fast token filtering. */
  searchText: string;
  /** Runs when selected. */
  run: () => void;
}

/** Build a {@link PaletteEntry} with pre-computed lowercase search fields. */
function makeEntry(entry: Omit<PaletteEntry, "lowerLabel" | "lowerDetail" | "searchText">): PaletteEntry {
  const lowerLabel = entry.label.toLowerCase();
  const lowerDetail = (entry.detail ?? "").toLowerCase();
  const lowerGroup = entry.group.toLowerCase();
  return {
    ...entry,
    lowerLabel,
    lowerDetail,
    searchText: `${lowerLabel} ${lowerDetail} ${lowerGroup}`,
  };
}

/** Flatten all GameObjects in a document's top-level roots. */
function collectObjects(roots: readonly GameObject[], out: GameObject[] = []): GameObject[] {
  for (const root of roots) {
    root.traverse((go) => {
      if (!go.isScene)
        out.push(go);
    });
  }
  return out;
}

/** Score an entry against space-separated query tokens (-1 when it does not match). */
function matchScore(entry: PaletteEntry, tokens: string[]): number {
  if (tokens.length === 0)
    return entry.priority;

  let score = entry.priority;

  for (const token of tokens) {
    if (!entry.searchText.includes(token))
      return -1;

    if (entry.lowerLabel === token) score += 90;
    else if (entry.lowerLabel.startsWith(token)) score += 55;
    else if (entry.lowerLabel.includes(token)) score += 30;
    else if (entry.lowerDetail.includes(token)) score += 12;
    else score += 5;
  }

  return score;
}

/** Build the live list of commands, scene objects, assets and scripts. */
function buildEntries(mode: "all" | "commands" | "files"): PaletteEntry[] {
  const doc = editor.active.value;
  const playing = !!editor.playing.value;
  const startup = editor.project.value?.startupScene;
  const entries: PaletteEntry[] = [];

  if (mode !== "files") {
    const commands: Array<Omit<PaletteEntry, "group" | "priority" | "lowerLabel" | "lowerDetail" | "searchText"> & { when?: boolean; priority?: number }> = [
      {
        key: "cmd:play",
        label: playing ? "Stop Play Session" : "Play Active Scene",
        icon: playing ? "stop" : "play_arrow",
        iconColor: playing ? "var(--danger)" : "var(--play)",
        shortcut: "F5",
        when: playing || !!doc,
        priority: 45,
        run: () => editor.togglePlay(),
      },
      {
        key: "cmd:startup",
        label: "Open Startup Scene",
        detail: startup ?? undefined,
        icon: "home",
        iconColor: IconColors.scene,
        when: !!startup,
        priority: 44,
        run: () => startup && void editor.open(startup),
      },
      {
        key: "cmd:save",
        label: "Save Active Document",
        icon: "save",
        shortcut: "Ctrl+S",
        when: !!doc && !doc.isPlaySession,
        priority: 42,
        run: () => void editor.save(),
      },
      {
        key: "cmd:save-all",
        label: "Save All Modified Documents",
        icon: "save_as",
        shortcut: "Ctrl+Shift+S",
        when: editor.documents.value.some((d) => d.dirty.value),
        priority: 40,
        run: () => void editor.saveAll(),
      },
      {
        key: "cmd:frame",
        label: "Frame Selection in Viewport",
        icon: "center_focus_strong",
        shortcut: "F",
        when: !!doc,
        priority: 38,
        run: () => frameSelection(),
      },
      {
        key: "cmd:open-local-folder",
        label: "Open Project Folder from Disk",
        icon: "folder_open",
        iconColor: IconColors.folder,
        when: IS_WEB_SANDBOX && supportsLocalFolderPicker(),
        priority: 46,
        run: () => void editor.openLocalFolder(),
      },
      {
        key: "cmd:new-local-project",
        label: "New Local Project",
        icon: "create_new_folder",
        iconColor: IconColors.scene,
        when: IS_WEB_SANDBOX && supportsLocalFolderPicker(),
        priority: 45,
        run: () => void promptNewLocalProject(),
      },
      {
        key: "cmd:export-local-zip",
        label: "Export Project as ZIP",
        icon: "download",
        when: IS_WEB_SANDBOX && webProjectOpen.value,
        priority: 38,
        run: () => void exportCurrentProjectZip(),
      },
      {
        key: "cmd:close-local-project",
        label: "Close Project",
        icon: "eject",
        when: IS_WEB_SANDBOX && webProjectOpen.value,
        priority: 37,
        run: () => void editor.closeLocalProject(),
      },
      {
        key: "cmd:new-scene",
        label: "New Scene",
        icon: "landscape",
        iconColor: IconColors.scene,
        when: !IS_WEB_SANDBOX || webProjectOpen.value,
        priority: 36,
        run: () => void newDocument("scene"),
      },
      {
        key: "cmd:new-prefab",
        label: "New Prefab",
        icon: "deployed_code",
        iconColor: IconColors.prefab,
        when: !IS_WEB_SANDBOX || webProjectOpen.value,
        priority: 35,
        run: () => void newDocument("prefab"),
      },
      {
        key: "cmd:new-script",
        label: "New Script",
        icon: "code",
        iconColor: IconColors.code,
        when: (!IS_WEB_SANDBOX || webProjectOpen.value) && !!editor.codeTree.value?.root,
        priority: 34,
        run: () => void newScript(),
      },
      {
        key: "cmd:settings",
        label: "Open Project Settings",
        icon: "tune",
        priority: 33,
        run: () => openProjectSettings(),
      },
      {
        key: "cmd:grid",
        label: editor.showGrid.value ? "Hide Viewport Grid" : "Show Viewport Grid",
        icon: "grid_4x4",
        priority: 30,
        run: () => (editor.showGrid.value = !editor.showGrid.value),
      },
      {
        key: "cmd:gizmos",
        label: editor.showGizmos.value ? "Hide Component Gizmos" : "Show Component Gizmos",
        icon: "category",
        priority: 30,
        run: () => (editor.showGizmos.value = !editor.showGizmos.value),
      },
      {
        key: "cmd:space",
        label: editor.localSpace.value ? "Switch Gizmo to World Space" : "Switch Gizmo to Local Space",
        icon: editor.localSpace.value ? "public" : "my_location",
        shortcut: "X",
        priority: 29,
        run: () => (editor.localSpace.value = !editor.localSpace.value),
      },
      {
        key: "cmd:snap",
        label: editor.snapping.value ? "Disable Grid Snapping" : "Enable Grid Snapping",
        icon: "straighten",
        priority: 28,
        run: () => (editor.snapping.value = !editor.snapping.value),
      },
      {
        key: "cmd:view-scene",
        label: "Switch to Scene View",
        icon: "grid_on",
        priority: 27,
        run: () => editor.setView("scene"),
      },
      {
        key: "cmd:view-game",
        label: "Switch to Game View",
        icon: "sports_esports",
        priority: 27,
        run: () => editor.setView("game"),
      },
      {
        key: "cmd:console",
        label: "Show Console Panel",
        icon: "terminal",
        priority: 26,
        run: () => (bottomTab.value = "console"),
      },
      {
        key: "cmd:browser",
        label: "Show Asset Browser",
        icon: "folder_open",
        priority: 26,
        run: () => (bottomTab.value = "browser"),
      },
      {
        key: "cmd:clear-console",
        label: "Clear Console Output",
        icon: "delete_sweep",
        priority: 24,
        run: () => editor.clearLogs(),
      },
      {
        key: "cmd:server",
        label: editor.server.value?.running ? "Stop Local Dedicated Server" : "Start Local Dedicated Server",
        icon: "dns",
        when: !IS_WEB_SANDBOX,
        priority: 24,
        run: () => void editor.toggleServer(),
      },
      {
        key: "cmd:deploy",
        label: "Deploy Build",
        icon: "cloud_sync",
        when: !IS_WEB_SANDBOX,
        priority: 23,
        run: () => openDeployDialog("deploy"),
      },
      {
        key: "cmd:publish",
        label: "Publish Build",
        icon: "rocket_launch",
        when: !IS_WEB_SANDBOX,
        priority: 23,
        run: publishProject,
      },
      {
        key: "cmd:reset-layout",
        label: "Reset Panel Layout",
        icon: "dashboard_customize",
        priority: 20,
        run: resetLayout,
      },
      {
        key: "cmd:fullscreen",
        label: "Toggle Fullscreen",
        icon: "fullscreen",
        priority: 20,
        run: toggleFullscreen,
      },
      {
        key: "cmd:shortcuts",
        label: "Show Keyboard Shortcuts",
        icon: "keyboard",
        priority: 20,
        run: () => (infoModal.value = "shortcuts"),
      },
    ];

    for (const cmd of commands) {
      if (cmd.when === false)
        continue;
      entries.push(makeEntry({ ...cmd, group: "Command", priority: cmd.priority ?? 25 }));
    }
  }

  if (mode !== "commands" && doc) {
    for (const go of collectObjects(doc.topLevel)) {
      const spec = objectIcon(go);
      entries.push(
        makeEntry({
          key: `obj:${go.id}`,
          group: "Scene Object",
          label: go.name,
          detail: go.parent && !go.parent.isScene ? go.parent.name : doc.title,
          icon: spec.icon,
          iconColor: spec.color,
          priority: 22,
          run: () => {
            editor.select([go]);
            frameSelection();
          },
        }),
      );
    }
  }

  if (mode !== "commands") {
    for (const indexed of getIndexedFiles(editor.tree.value, "assets")) {
      const file = indexed.entry;
      const isScene = indexed.ext === ".scene";
      const isPrefab = indexed.ext === ".prefab";
      entries.push({
        key: `asset:${file.path}`,
        group: isScene ? "Scene" : isPrefab ? "Prefab" : "Asset",
        label: file.name,
        detail: file.path,
        icon: assetIcon(file.path),
        iconColor: assetColor(file.path),
        priority: isScene ? 32 : isPrefab ? 26 : 12,
        lowerLabel: indexed.lowerName,
        lowerDetail: indexed.lowerPath,
        searchText: `${indexed.lowerName} ${indexed.lowerPath} ${isScene ? "scene" : isPrefab ? "prefab" : "asset"}`,
        run: () => {
          if (isScene || isPrefab)
            void editor.open(file.path);
          else
            revealAsset(file.path);
        },
      });
    }

    const codeTree = editor.codeTree.value;
    if (codeTree?.entries.length) {
      const rootPrefix = `${codeTree.root}/`.toLowerCase();
      for (const indexed of getIndexedFiles(codeTree.entries, "code")) {
        const file = indexed.entry;
        const lowerDetail = `${rootPrefix}${indexed.lowerPath}`;
        entries.push({
          key: `code:${file.path}`,
          group: "Code",
          label: file.name,
          detail: `${codeTree.root}/${file.path}`,
          icon: assetIcon(file.path),
          iconColor: assetColor(file.path),
          priority: 10,
          lowerLabel: indexed.lowerName,
          lowerDetail,
          searchText: `${indexed.lowerName} ${lowerDetail} code`,
          run: () => {
            if (codeTree.absolute)
              window.location.href = `vscode://file/${codeTree.absolute}/${file.path}`;
          },
        });
      }
    }
  }

  return entries;
}

/** Fuzzy quick-open and command palette overlay (Ctrl+K / Ctrl+P). */
export function CommandPaletteHost() {
  const mode = paletteMode.value;
  const [rawQuery, setRawQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!mode)
      return;
    setRawQuery(mode === "commands" ? ">" : "");
    setActiveIndex(0);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [mode]);

  useEffect(() => {
    if (!mode)
      return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeCommandPalette();
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [mode]);

  const commandPrefix = rawQuery.trimStart().startsWith(">");
  const effectiveMode = mode ? (commandPrefix ? "commands" : mode) : null;
  const cleaned = (commandPrefix ? rawQuery.trimStart().slice(1) : rawQuery).trim().toLowerCase();
  const tokens = useMemo(() => (cleaned ? cleaned.split(/\s+/) : []), [cleaned]);

  // Subscribe only while open so background tree/document edits do not trigger work while hidden.
  const activeDoc = mode ? editor.active.value : null;
  const activeRev = activeDoc ? activeDoc.revision.value : 0;
  const tree = mode ? editor.tree.value : null;
  const codeTree = mode ? editor.codeTree.value : null;
  const playing = mode ? !!editor.playing.value : false;
  const showGrid = mode ? editor.showGrid.value : false;
  const showGizmos = mode ? editor.showGizmos.value : false;
  const localSpace = mode ? editor.localSpace.value : false;
  const snapping = mode ? editor.snapping.value : false;
  const serverRunning = mode ? !!editor.server.value?.running : false;

  const allEntries = useMemo(
    () => (effectiveMode ? buildEntries(effectiveMode) : []),
    [effectiveMode, activeDoc, activeRev, tree, codeTree, playing, showGrid, showGizmos, localSpace, snapping, serverRunning],
  );

  const matches = useMemo(() => {
    if (!effectiveMode)
      return [];

    return allEntries
      .map((entry) => ({ entry, score: matchScore(entry, tokens) }))
      .filter((m) => m.score >= 0)
      .sort((a, b) => b.score - a.score || a.entry.label.localeCompare(b.entry.label))
      .slice(0, 60)
      .map((m) => m.entry);
  }, [effectiveMode, allEntries, tokens]);

  if (!mode)
    return null;

  const clampedIndex = matches.length ? Math.min(activeIndex, matches.length - 1) : 0;

  const runSelected = (index: number) => {
    const item = matches[index];
    if (!item)
      return;
    closeCommandPalette();
    item.run();
  };

  const scrollRowIntoView = (nextIndex: number) => {
    requestAnimationFrame(() => {
      const row = listRef.current?.children[nextIndex] as HTMLElement | undefined;
      row?.scrollIntoView({ block: "nearest" });
    });
  };

  const switchMode = (nextMode: "all" | "commands" | "files") => {
    paletteMode.value = nextMode;
    if (nextMode === "commands" && !rawQuery.trimStart().startsWith(">"))
      setRawQuery(`>${cleaned}`);
    else if (nextMode !== "commands" && rawQuery.trimStart().startsWith(">"))
      setRawQuery(cleaned);
    setActiveIndex(0);
    inputRef.current?.focus();
  };

  return (
    <EditorPortal>
      <div
        class="modal-backdrop palette-backdrop"
        style={{ zIndex: "calc(var(--z-modal, 10000) + 20)" }}
        onMouseDown={(e) => e.target === e.currentTarget && closeCommandPalette()}
      >
        <div class="palette" role="dialog" aria-modal="true" aria-label="Command Palette" onKeyDown={(e) => e.stopPropagation()}>
          <div class="palette-input-row">
            <span class="icon">{effectiveMode === "commands" ? "terminal" : "search"}</span>
            <input
              ref={inputRef}
              class="palette-input"
              placeholder={effectiveMode === "commands" ? "Type a command..." : "Jump to scene, prefab, object, or type > for commands..."}
              value={rawQuery}
              onInput={(e) => {
                setRawQuery((e.currentTarget as HTMLInputElement).value);
                setActiveIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  closeCommandPalette();
                } else if (e.key === "ArrowDown") {
                  e.preventDefault();
                  const next = matches.length ? (clampedIndex + 1) % matches.length : 0;
                  setActiveIndex(next);
                  scrollRowIntoView(next);
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  const next = matches.length ? (clampedIndex - 1 + matches.length) % matches.length : 0;
                  setActiveIndex(next);
                  scrollRowIntoView(next);
                } else if (e.key === "Home" && matches.length > 0) {
                  e.preventDefault();
                  setActiveIndex(0);
                  scrollRowIntoView(0);
                } else if (e.key === "End" && matches.length > 0) {
                  e.preventDefault();
                  const next = matches.length - 1;
                  setActiveIndex(next);
                  scrollRowIntoView(next);
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  runSelected(clampedIndex);
                }
              }}
            />
            {rawQuery && (
              <button
                class="icon-button small"
                title="Clear"
                aria-label="Clear search"
                onClick={() => {
                  setRawQuery(mode === "commands" ? ">" : "");
                  inputRef.current?.focus();
                }}
              >
                <span class="icon">close</span>
              </button>
            )}
            <kbd>Esc</kbd>
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "4px",
              padding: "5px 10px",
              borderBottom: "1px solid var(--border)",
              background: "rgba(0, 0, 0, 0.16)",
            }}
          >
            {(
              [
                ["all", "All"],
                ["files", "Files & Objects"],
                ["commands", "Commands"],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                class={`filter-pill${effectiveMode === m ? " active" : ""}`}
                onClick={() => switchMode(m)}
              >
                {label}
              </button>
            ))}
            <span class="spacer" />
            <span class="mono" style={{ color: "var(--text-faint)", fontSize: "10.5px" }}>
              {matches.length} {matches.length === 1 ? "result" : "results"}
            </span>
          </div>
          <div class="palette-list" ref={listRef} role="listbox">
            {matches.map((item, i) => (
              <button
                key={item.key}
                role="option"
                aria-selected={i === clampedIndex}
                class={`palette-row${i === clampedIndex ? " active" : ""}`}
                onMouseEnter={() => setActiveIndex(i)}
                onClick={() => runSelected(i)}
              >
                <span class="icon" style={item.iconColor ? { color: item.iconColor } : undefined}>
                  {item.icon}
                </span>
                <span class="palette-label">
                  <HighlightTokens text={item.label} tokens={tokens} />
                </span>
                {item.detail && <span class="palette-detail">{item.detail}</span>}
                <span class="palette-group">{item.group}</span>
                {item.shortcut && <kbd>{item.shortcut}</kbd>}
              </button>
            ))}
            {matches.length === 0 && (
              <div class="empty-state">
                <span class="icon">search_off</span>
                <div class="empty-title">No Matching Results</div>
                <div>Try a different term or prefix with &gt; for editor commands</div>
              </div>
            )}
          </div>
          <div class="palette-footer">
            <span><kbd>Up/Down</kbd> navigate</span>
            <span><kbd>Enter</kbd> open</span>
            <span><kbd>&gt;</kbd> commands</span>
            <span class="spacer" />
            <span class="mono">{matches.length} shown</span>
          </div>
        </div>
      </div>
    </EditorPortal>
  );
}
