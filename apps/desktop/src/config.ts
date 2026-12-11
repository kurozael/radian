import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Saved display mode for the native desktop window. */
export type DesktopDisplayMode = "windowed" | "borderless" | "fullscreen";

/** Saved desktop shell preferences stored in `userData/settings.json`. */
export interface DesktopSettings {
  /** Whether Chromium VSync is enabled (false passes `--disable-frame-rate-limit` and `--disable-gpu-vsync`). */
  vsync: boolean;
  /** Whether the window starts in native fullscreen (kept in sync with {@link displayMode}). */
  fullscreen: boolean;
  /** Active display mode (`"windowed"`, `"borderless"`, or `"fullscreen"`). */
  displayMode: DesktopDisplayMode;
  /** Remembered windowed dimensions when not fullscreen. */
  width: number;
  /** Remembered windowed height when not fullscreen. */
  height: number;
  /**
   * Steam builds only: keep Chromium DirectComposition enabled instead of passing `--disable-direct-composition`.
   * Defaults to `false` to preserve legacy Steam Overlay / Steam Wallet popup compatibility on Windows; enabling it
   * restores DXGI Flip-Model / Independent Flip / tearing present for lower presentation latency.
   */
  steamDirectComposition?: boolean;
}

/** Distribution channel for a desktop build (`"standalone"` uses the Cloudflare updater; `"steam"` uses SteamPipe + Steamworks; `"msstore"` is a Microsoft Store MSIX package). */
export type DesktopDistribution = "standalone" | "steam" | "msstore";

/** Parsed command-line and environment options for one desktop launch. */
export interface DesktopLaunchOptions {
  /** Optional Vite dev server URL (`--dev-url` or `VAST_DESKTOP_URL`); when null, serves from {@link clientDir}. */
  readonly devUrl: string | null;
  /** Directory containing the built web client (`index.html`, assets). */
  readonly clientDir: string | null;
  /** Optional HTTPS origin serving `desktop-manifest.json` and client files (`--update-url` or `VAST_DESKTOP_UPDATE_URL`). */
  readonly updateUrl: string | null;
  /** Skip checking the remote update server and boot the local copy directly (`--skip-update`). */
  readonly skipUpdate: boolean;
  /** Optional game server address appended as `?server=...`. */
  readonly serverUrl: string | null;
  /** Explicit VSync override from CLI (`--vsync=0` / `--vsync=1` / `--uncapped`), or null to use saved settings. */
  readonly vsyncOverride: boolean | null;
  /** Explicit fullscreen override from CLI (`--fullscreen` / `--windowed` / `--borderless`), or null to use saved settings. */
  readonly fullscreenOverride: boolean | null;
  /** Explicit display mode override from CLI (`--fullscreen` / `--borderless` / `--windowed`), or null to use saved settings. */
  readonly displayModeOverride: DesktopDisplayMode | null;
  /** Open Chromium DevTools on startup (`--devtools`). */
  readonly devTools: boolean;
  /** Allow running alongside another desktop instance (`--multi`). */
  readonly allowMulti: boolean;
  /** Optional project file path (`--project`) for reading the window title and defaults. */
  readonly projectPath: string | null;
  /** Force Steam build mode (`--steam` or `VAST_STEAM_MODE=1`). */
  readonly steamMode: boolean;
  /** Optional Steam App ID override (`--steam-app-id` or `VAST_STEAM_APP_ID`). */
  readonly steamAppId: number | null;
  /**
   * Explicit Steam DirectComposition override (`--steam-direct-composition[=0|1]`, `--steam-legacy-overlay`, or
   * `VAST_STEAM_DIRECT_COMPOSITION=0|1`), or null to use saved settings (default `false` for Steam Overlay safety).
   */
  readonly steamDirectCompositionOverride: boolean | null;
  /** Force Microsoft Store build mode (`--msstore` or `VAST_MSSTORE_MODE=1`). */
  readonly msStoreMode: boolean;
}

/** Default settings for a fresh desktop install (uncapped frame rate and fullscreen enabled by default). */
export function defaultDesktopSettings(): DesktopSettings {
  return { vsync: false, fullscreen: true, displayMode: "fullscreen", width: 1600, height: 900 };
}

/** Validate a persisted display mode value, returning null when missing or unrecognized. */
export function normalizeDisplayMode(raw: unknown): DesktopDisplayMode | null {
  return raw === "windowed" || raw === "borderless" || raw === "fullscreen" ? raw : null;
}

/** Read a flag value from `argv`: supports `--flag=value` and `--flag value`. */
function readFlag(argv: readonly string[], name: string): string | null {
  const prefix = `${name}=`;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith(prefix))
      return arg.slice(prefix.length) || null;
    if (arg === name && i + 1 < argv.length && !argv[i + 1].startsWith("--"))
      return argv[i + 1];
  }
  return null;
}

/** Parse CLI arguments and environment variables into {@link DesktopLaunchOptions}. */
export function parseDesktopArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>> = {}): DesktopLaunchOptions {
  const devUrl = readFlag(argv, "--dev-url") ?? env.VAST_DESKTOP_URL ?? null;
  const clientDir = readFlag(argv, "--client-dir") ?? env.VAST_DESKTOP_CLIENT_DIR ?? null;
  const updateUrl = readFlag(argv, "--update-url") ?? env.VAST_DESKTOP_UPDATE_URL ?? null;
  const serverUrl = readFlag(argv, "--server") ?? env.VAST_SERVER_URL ?? null;
  const projectPath = readFlag(argv, "--project") ?? env.VAST_PROJECT ?? null;

  const vsyncFlag = readFlag(argv, "--vsync") ?? env.VAST_DESKTOP_VSYNC ?? null;
  let vsyncOverride: boolean | null = null;
  if (argv.includes("--uncapped") || vsyncFlag === "0" || vsyncFlag === "false")
    vsyncOverride = false;
  else if (vsyncFlag === "1" || vsyncFlag === "true")
    vsyncOverride = true;

  let fullscreenOverride: boolean | null = null;
  let displayModeOverride: DesktopDisplayMode | null = null;
  if (argv.includes("--windowed")) {
    fullscreenOverride = false;
    displayModeOverride = "windowed";
  } else if (argv.includes("--borderless")) {
    fullscreenOverride = true;
    displayModeOverride = "borderless";
  } else if (argv.includes("--fullscreen")) {
    fullscreenOverride = true;
    displayModeOverride = "fullscreen";
  }

  const steamAppIdRaw = readFlag(argv, "--steam-app-id") ?? env.VAST_STEAM_APP_ID ?? null;
  const parsedSteamAppId = steamAppIdRaw !== null && /^\d+$/.test(steamAppIdRaw.trim()) ? Number(steamAppIdRaw.trim()) : null;
  const steamAppId = parsedSteamAppId !== null && parsedSteamAppId > 0 ? parsedSteamAppId : null;
  const steamMode = argv.includes("--steam") || env.VAST_STEAM_MODE === "1" || env.VAST_STEAM_MODE === "true";
  const steamDCompFlag = readFlag(argv, "--steam-direct-composition") ?? env.VAST_STEAM_DIRECT_COMPOSITION ?? null;
  let steamDirectCompositionOverride: boolean | null = null;
  if (argv.includes("--steam-legacy-overlay") || steamDCompFlag === "0" || steamDCompFlag === "false")
    steamDirectCompositionOverride = false;
  else if (argv.includes("--steam-direct-composition") || steamDCompFlag === "1" || steamDCompFlag === "true")
    steamDirectCompositionOverride = true;
  const msStoreMode = argv.includes("--msstore") || env.VAST_MSSTORE_MODE === "1" || env.VAST_MSSTORE_MODE === "true";

  return {
    devUrl,
    clientDir,
    updateUrl: updateUrl ? updateUrl.replace(/\/+$/, "") : null,
    skipUpdate: argv.includes("--skip-update"),
    serverUrl,
    vsyncOverride,
    fullscreenOverride,
    displayModeOverride,
    devTools: argv.includes("--devtools"),
    allowMulti: argv.includes("--multi"),
    projectPath,
    steamMode,
    steamAppId,
    steamDirectCompositionOverride,
    msStoreMode,
  };
}

/** Load saved desktop settings from `filePath`, merging with defaults when missing or corrupt. */
export function loadDesktopSettings(filePath: string, options: { preferFullscreenIfUnset?: boolean } = {}): DesktopSettings {
  const defaults = defaultDesktopSettings();
  if (!existsSync(filePath))
    return defaults;

  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<DesktopSettings>;
    const explicitMode = normalizeDisplayMode(parsed.displayMode);
    const displayMode: DesktopDisplayMode = explicitMode
      ?? (options.preferFullscreenIfUnset
        ? "fullscreen"
        : typeof parsed.fullscreen === "boolean"
          ? (parsed.fullscreen ? "fullscreen" : "windowed")
          : defaults.displayMode);
    return {
      vsync: typeof parsed.vsync === "boolean" ? parsed.vsync : defaults.vsync,
      fullscreen: displayMode !== "windowed",
      displayMode,
      width: typeof parsed.width === "number" && parsed.width >= 640 ? Math.round(parsed.width) : defaults.width,
      height: typeof parsed.height === "number" && parsed.height >= 480 ? Math.round(parsed.height) : defaults.height,
      ...(typeof parsed.steamDirectComposition === "boolean" ? { steamDirectComposition: parsed.steamDirectComposition } : {}),
    };
  } catch {
    return defaults;
  }
}

/** Persist desktop settings to `filePath`, creating parent folders as needed. */
export function saveDesktopSettings(filePath: string, settings: DesktopSettings): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(settings, null, 2) + "\n", "utf8");
}

/** Read a project's display title from a `.project.json` file, falling back to `"Vast"`. */
export function readProjectTitle(projectPath: string | null): string {
  if (!projectPath || !existsSync(projectPath))
    return "Vast";

  try {
    const data = JSON.parse(readFileSync(projectPath, "utf8")) as { title?: unknown; Title?: unknown };
    const title = typeof data.title === "string" ? data.title : typeof data.Title === "string" ? data.Title : "";
    return title.trim() || "Vast";
  } catch {
    return "Vast";
  }
}

/**
 * Resolve a project's app icon from a `.project.json` file (`Icon` relative to its `Assets` folder).
 * On Windows, prefers a sibling `.ico` next to a `.png` when present so taskbar and titlebar icons use
 * dedicated multi-size mipmaps.
 */
export function readProjectIcon(projectPath: string | null, platform: NodeJS.Platform = process.platform): string | null {
  if (!projectPath || !existsSync(projectPath))
    return null;

  try {
    const data = JSON.parse(readFileSync(projectPath, "utf8")) as { icon?: unknown; Icon?: unknown; assets?: unknown; Assets?: unknown };
    const rawIcon = typeof data.icon === "string" ? data.icon : typeof data.Icon === "string" ? data.Icon : "";
    const iconRel = rawIcon.trim().replace(/^\/+/, "");
    if (!iconRel)
      return null;

    const rawAssets = typeof data.assets === "string" ? data.assets : typeof data.Assets === "string" ? data.Assets : "assets";
    const assetsDir = path.resolve(path.dirname(projectPath), rawAssets);
    const resolved = path.resolve(assetsDir, iconRel);

    if (platform === "win32" && resolved.toLowerCase().endsWith(".png")) {
      const ico = resolved.slice(0, -4) + ".ico";
      if (existsSync(ico))
        return ico;
    }

    return existsSync(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

/**
 * Resolve Chromium command-line switches for Linux so WebGPU runs on hardware Vulkan (bypassing Chromium's Linux
 * Mesa/AMD/Intel GPU blocklist so Dawn does not fall back to SwiftShader CPU rendering) and defaults to X11/XWayland
 * (avoiding known Chromium/Dawn Wayland Vulkan swapchain errors on GNOME/Mutter and preserving Steam Overlay
 * injection) unless the user explicitly opts into native Wayland (`--native-wayland`, `VAST_NATIVE_WAYLAND=1`,
 * or an explicit `--ozone-platform` flag).
 */
export function resolveLinuxGpuSwitches(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {},
): Array<[flag: string, value?: string]> {
  const switches: Array<[flag: string, value?: string]> = [
    ["ignore-gpu-blocklist"],
    ["enable-features", "Vulkan"],
  ];
  const explicitOzone = argv.some(
    (arg) =>
      arg === "--ozone-platform"
      || arg.startsWith("--ozone-platform=")
      || arg === "--ozone-platform-hint"
      || arg.startsWith("--ozone-platform-hint="),
  );
  const nativeWayland =
    argv.includes("--native-wayland")
    || env.VAST_NATIVE_WAYLAND === "1"
    || env.VAST_NATIVE_WAYLAND === "true";

  if (!explicitOzone && !nativeWayland)
    switches.push(["ozone-platform", "x11"]);
  return switches;
}

/** Optional build-time desktop config file bundled beside packaged resources (`desktop-config.json`). */
export interface BundledDesktopConfig {
  /** Display title for the launcher and window. */
  readonly title?: string;
  /** Remote HTTPS origin serving `desktop-manifest.json` and client files. */
  readonly updateUrl?: string;
  /** Custom OS URL scheme for browser sign-in callbacks (defaults to `"vast"`). */
  readonly authScheme?: string;
  /** Distribution channel (`"standalone"`, `"steam"`, or `"msstore"`). Store builds disable self-updating. */
  readonly distribution?: DesktopDistribution;
  /** Steam App ID for Steam builds (positive integer). */
  readonly steamAppId?: number;
}

/** Read an optional bundled `desktop-config.json` file, returning an empty object when absent or invalid. */
export function loadBundledDesktopConfig(filePath: string): BundledDesktopConfig {
  if (!existsSync(filePath))
    return {};

  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<BundledDesktopConfig>;
    const steamAppId = typeof parsed.steamAppId === "number" && Number.isInteger(parsed.steamAppId) && parsed.steamAppId > 0
      ? parsed.steamAppId
      : undefined;
    const distribution: DesktopDistribution | undefined =
      parsed.distribution === "steam" || parsed.distribution === "msstore" || parsed.distribution === "standalone"
        ? parsed.distribution
        : undefined;
    return {
      title: typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : undefined,
      updateUrl: typeof parsed.updateUrl === "string" && parsed.updateUrl.trim() ? parsed.updateUrl.trim().replace(/\/+$/, "") : undefined,
      authScheme: typeof parsed.authScheme === "string" && /^[a-z][a-z0-9+.-]*$/i.test(parsed.authScheme.trim()) ? parsed.authScheme.trim().toLowerCase() : undefined,
      distribution,
      steamAppId,
    };
  } catch {
    return {};
  }
}
