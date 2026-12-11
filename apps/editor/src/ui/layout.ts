import { signal } from "@preact/signals";

/** Panel sizes in pixels. */
export interface PanelLayout {
  /** Hierarchy width. */
  left: number;
  /** Inspector width. */
  right: number;
  /** Browser/console height. */
  bottom: number;
}

/** Sizes the editor starts with before any splitter is dragged. */
export const DEFAULT_LAYOUT: PanelLayout = { left: 260, right: 340, bottom: 260 };

/** The storage key panel sizes persist under. */
const LAYOUT_KEY = "vast.editor.layout";

/** The storage key UI preferences (browser view, bottom tab) persist under. */
const PREFS_KEY = "vast.editor.prefs";

/** Read a JSON value from local storage, or null when it is missing or storage is unavailable. */
function load<T>(key: string): Partial<T> | null {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null") as Partial<T> | null;
    return value && typeof value === "object" ? value : null;
  } catch {
    // Storage can be unavailable (private mode); fall back to defaults.
    return null;
  }
}

/** Write a JSON value to local storage, ignoring failures. */
function store(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Non-essential.
  }
}

/** Panel sizes, persisted per browser. */
export const layout = signal<PanelLayout>(loadLayout());

/** Saved panel sizes merged over the defaults. */
function loadLayout(): PanelLayout {
  const saved = load<PanelLayout>(LAYOUT_KEY);
  const pick = (key: keyof PanelLayout) => (typeof saved?.[key] === "number" ? saved[key] : DEFAULT_LAYOUT[key]);
  return { left: pick("left"), right: pick("right"), bottom: pick("bottom") };
}

/** Persist the current panel sizes. */
export function saveLayout(): void {
  store(LAYOUT_KEY, layout.value);
}

/** Put every panel back to its default size. */
export function resetLayout(): void {
  layout.value = { ...DEFAULT_LAYOUT };
  saveLayout();
}

/** UI preferences that persist per browser. */
interface Prefs {
  /** The bottom panel's tab. */
  bottomTab: "browser" | "console";
  /** The asset browser's item layout. */
  browserView: "grid" | "list";
  /** The platform Publish packages the dedicated server for, or "" for the backend's default. */
  publishTarget: string;
}

/** Saved preferences. */
const prefs = load<Prefs>(PREFS_KEY);

/** The bottom panel's tab. */
export const bottomTab = signal<Prefs["bottomTab"]>(prefs?.bottomTab === "console" ? "console" : "browser");

/** The asset browser's item layout. */
export const browserView = signal<Prefs["browserView"]>(prefs?.browserView === "list" ? "list" : "grid");

/** The platform Publish packages the dedicated server for ("" until chosen: the backend's default). */
export const publishTarget = signal<string>(typeof prefs?.publishTarget === "string" ? prefs.publishTarget : "");

/** Persist the preferences whenever they change. */
function savePrefs(): void {
  store(PREFS_KEY, { bottomTab: bottomTab.value, browserView: browserView.value, publishTarget: publishTarget.value });
}

bottomTab.subscribe(savePrefs);
browserView.subscribe(savePrefs);
publishTarget.subscribe(savePrefs);

/** Whether the editor is in browser fullscreen. */
export const fullscreen = signal(typeof document !== "undefined" && !!document.fullscreenElement);

if (typeof document !== "undefined")
  document.addEventListener("fullscreenchange", () => (fullscreen.value = !!document.fullscreenElement));

/** Enter or leave browser fullscreen. */
export function toggleFullscreen(): void {
  if (document.fullscreenElement)
    void document.exitFullscreen();
  else
    void document.documentElement.requestFullscreen().catch(() => {});
}
