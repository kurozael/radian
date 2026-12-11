import { app, BrowserWindow, ipcMain, Menu, protocol, shell } from "electron";
import { createReadStream, existsSync, statSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  loadBundledDesktopConfig,
  loadDesktopSettings,
  normalizeDisplayMode,
  parseDesktopArgs,
  readProjectIcon,
  readProjectTitle,
  resolveLinuxGpuSwitches,
  saveDesktopSettings,
  type DesktopDisplayMode,
  type DesktopSettings,
} from "./config.ts";
import { renderLauncherHtml } from "./launcher-html.ts";
import {
  APP_ORIGIN,
  APP_SCHEME,
  DEFAULT_AUTH_SCHEME,
  LAUNCHER_ORIGIN,
  findAuthDeepLink,
  isAllowedExternalUrl,
  isPermittedRequest,
  isSameAppOrigin,
  parseAuthDeepLink,
  resolveAppFile,
  type AuthDeepLink,
} from "./protocol.ts";
import { syncClient, type UpdateProgress } from "./updater.ts";
import { SteamRuntime, type SteamMicroTxnAuthPayload, steamLanguageToLocale } from "./steam.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const options = parseDesktopArgs(process.argv.slice(1), process.env);

/** Load optional build-time config bundled next to packaged resources or the desktop app root. */
function resolveBundledConfig() {
  const candidates = [
    path.join(process.resourcesPath, "desktop-config.json"),
    path.resolve(__dirname, "../desktop-config.json"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate))
      return loadBundledDesktopConfig(candidate);
  }
  return {};
}

const bundledConfig = resolveBundledConfig();
const authScheme = bundledConfig.authScheme ?? DEFAULT_AUTH_SCHEME;
const isMsStoreBuild = options.msStoreMode || bundledConfig.distribution === "msstore";
const steamAppId = isMsStoreBuild ? 0 : (options.steamAppId ?? bundledConfig.steamAppId ?? 0);
const isSteamBuild = !isMsStoreBuild && (options.steamMode || bundledConfig.distribution === "steam" || steamAppId > 0);
const distribution = isSteamBuild ? "steam" : isMsStoreBuild ? "msstore" : "standalone";
const steamRuntime = isSteamBuild ? new SteamRuntime() : null;

// Register the app's custom protocol before Electron initializes so WebGPU, Cache Storage and ES modules treat it
// as a secure origin.
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const settingsPath = path.join(app.getPath("userData"), "settings.json");
const settings: DesktopSettings = loadDesktopSettings(settingsPath, { preferFullscreenIfUnset: isSteamBuild || isMsStoreBuild });
const vsyncEnabled = options.vsyncOverride ?? settings.vsync;
const steamDirectComposition = options.steamDirectCompositionOverride ?? settings.steamDirectComposition ?? false;

// Performance and WebGPU switches: pick the discrete GPU on hybrid laptops/desktops, keep background timers and
// occluded windows unthrottled for steady simulation/network cadence, and allow uncapped FPS when VSync is off.
app.commandLine.appendSwitch("enable-unsafe-webgpu");
app.commandLine.appendSwitch("force_high_performance_gpu");
app.commandLine.appendSwitch("enable-smooth-scrolling");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
if (process.platform === "linux") {
  for (const [flag, value] of resolveLinuxGpuSwitches(process.argv.slice(1), process.env)) {
    if (value !== undefined)
      app.commandLine.appendSwitch(flag, value);
    else
      app.commandLine.appendSwitch(flag);
  }
}
if (isSteamBuild)
  SteamRuntime.enableOverlaySwitches((flag) => app.commandLine.appendSwitch(flag), { directComposition: steamDirectComposition });
if (!vsyncEnabled) {
  app.commandLine.appendSwitch("disable-frame-rate-limit");
  app.commandLine.appendSwitch("disable-gpu-vsync");
}

process.env.VAST_DESKTOP_VERSION = app.getVersion();
process.env.VAST_DESKTOP_DISTRIBUTION = distribution;
if (steamAppId > 0)
  process.env.VAST_STEAM_APP_ID = String(steamAppId);

if (!options.allowMulti && !app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

/** Register `<authScheme>://` with the OS so external browser sign-ins return to this desktop app. */
function registerAuthProtocol(): void {
  // Packaged MSIX builds declare the custom URL scheme in AppxManifest.xml; skip runtime registry writes.
  if (isMsStoreBuild && app.isPackaged)
    return;
  try {
    if (process.defaultApp && process.argv.length >= 2)
      app.setAsDefaultProtocolClient(authScheme, process.execPath, [path.resolve(process.argv[1])]);
    else
      app.setAsDefaultProtocolClient(authScheme);
  } catch {
    // Non-fatal on restricted environments without registry/desktop-file write access.
  }
}

/** Locate the local fallback client directory: explicit flag, packaged resources, or monorepo `apps/client/dist`. */
function resolveFallbackClientDir(): string {
  if (options.clientDir)
    return path.resolve(options.clientDir);

  const packaged = path.join(process.resourcesPath, "client");
  if (existsSync(path.join(packaged, "index.html")))
    return packaged;

  return path.resolve(__dirname, "../../client/dist");
}

/** Locate a project file for window branding when running from the monorepo. */
function resolveProjectPath(): string | null {
  if (options.projectPath)
    return path.resolve(options.projectPath);

  const defaultVast = path.resolve(__dirname, "../../../games/vast/vast.project.json");
  return existsSync(defaultVast) ? defaultVast : null;
}

/** Resolve the window title from bundled config or the project file. */
function resolveAppTitle(): string {
  return bundledConfig.title ?? readProjectTitle(resolveProjectPath());
}

/** Resolve the window/taskbar icon from packaged resources or the monorepo project file. */
function resolveAppIcon(): string | undefined {
  const candidates = process.platform === "win32"
    ? [
        path.join(process.resourcesPath, "app-icon.ico"),
        path.join(process.resourcesPath, "app-icon.png"),
      ]
    : [
        path.join(process.resourcesPath, "app-icon.png"),
        path.join(process.resourcesPath, "app-icon.ico"),
      ];

  for (const candidate of candidates) {
    if (existsSync(candidate))
      return candidate;
  }

  return readProjectIcon(resolveProjectPath()) ?? undefined;
}

/** Resolve the remote update URL when the launcher/updater should run on startup. */
function resolveUpdateUrl(): string | null {
  // Store channels (SteamPipe and Microsoft Store) deliver updates directly; store policies prohibit third-party self-updaters.
  if (isSteamBuild || isMsStoreBuild || options.devUrl || options.clientDir || options.skipUpdate)
    return null;
  return options.updateUrl ?? bundledConfig.updateUrl ?? null;
}

/** Build the entry URL, preserving an optional `--server` query override. */
function entryUrl(): string {
  const base = options.devUrl ?? `${APP_ORIGIN}/`;
  if (!options.serverUrl)
    return base;

  const url = new URL(base);
  url.searchParams.set("server", options.serverUrl);
  return url.href;
}

/** The page whose origin may stay inside the game window; everything else opens in the OS browser. */
function appEntryUrl(): string {
  return options.devUrl ?? `${APP_ORIGIN}/`;
}

const userDataClientDir = path.join(app.getPath("userData"), "client");
const fallbackClientDir = resolveFallbackClientDir();
let activeClientDir = !isSteamBuild && !isMsStoreBuild && !options.clientDir && existsSync(path.join(userDataClientDir, "index.html"))
  ? userDataClientDir
  : fallbackClientDir;

let mainWindow: BrowserWindow | null = null;
let launcherWindow: BrowserWindow | null = null;
let activeDisplayMode: DesktopDisplayMode = settings.displayMode;
let applyingDisplayMode = false;
let rendererAuthReady = false;
let rendererMicroTxnReady = false;
let pendingAuthCallback: AuthDeepLink | null = findAuthDeepLink(process.argv, authScheme);
let pendingMicroTxnResponses: SteamMicroTxnAuthPayload[] = [];

/** Broadcast the active display mode and fullscreen state to the renderer. */
function emitDisplayMode(win: BrowserWindow, mode: DesktopDisplayMode): void {
  if (win.isDestroyed())
    return;
  win.webContents.send("desktop:display-mode-changed", mode);
  win.webContents.send("desktop:fullscreen-changed", mode !== "windowed");
}

/**
 * Apply `"windowed"`, `"borderless"`, or `"fullscreen"` to `win` cleanly across Windows, macOS, and Linux.
 * Optionally persists the selection to `settings.json` and notifies the renderer.
 */
function applyDisplayMode(win: BrowserWindow, mode: DesktopDisplayMode, persist = true): DesktopDisplayMode {
  applyingDisplayMode = true;
  try {
    activeDisplayMode = mode;
    if (mode === "windowed") {
      if (process.platform === "darwin" && win.isSimpleFullScreen())
        win.setSimpleFullScreen(false);
      if (win.isFullScreen())
        win.setFullScreen(false);
      if (win.isMaximized())
        win.unmaximize();
      win.setSize(settings.width, settings.height);
    } else if (mode === "borderless") {
      if (process.platform === "darwin") {
        if (win.isFullScreen())
          win.setFullScreen(false);
        if (!win.isSimpleFullScreen())
          win.setSimpleFullScreen(true);
      } else {
        if (!win.isFullScreen())
          win.setFullScreen(true);
      }
    } else {
      if (process.platform === "darwin" && win.isSimpleFullScreen())
        win.setSimpleFullScreen(false);
      if (!win.isFullScreen())
        win.setFullScreen(true);
    }

    if (persist) {
      settings.displayMode = mode;
      settings.fullscreen = mode !== "windowed";
      persistSettings();
    }
    emitDisplayMode(win, mode);
    return mode;
  } finally {
    applyingDisplayMode = false;
  }
}

/** Persist updated desktop settings safely. */
function persistSettings(): void {
  try {
    saveDesktopSettings(settingsPath, settings);
  } catch {
    // Ignore read-only profile errors.
  }
}

/** Bring the active desktop window (game or launcher) to the foreground. */
function focusActiveWindow(): void {
  const target = mainWindow ?? launcherWindow;
  if (!target || target.isDestroyed())
    return;
  if (target.isMinimized())
    target.restore();
  target.focus();
}

/** Deliver an auth deep-link callback to the renderer immediately, or buffer it until the game subscribes. */
function deliverAuthCallback(link: AuthDeepLink): void {
  focusActiveWindow();
  if (mainWindow && !mainWindow.isDestroyed() && rendererAuthReady) {
    pendingAuthCallback = null;
    mainWindow.webContents.send("desktop:auth-callback", link);
    return;
  }
  pendingAuthCallback = link;
}

/** Create and configure the locked-down game window. */
function createMainWindow(): BrowserWindow {
  const initialMode: DesktopDisplayMode = options.displayModeOverride ?? (options.devUrl ? "windowed" : settings.displayMode);
  const startNativeFullscreen = initialMode === "fullscreen" || (initialMode === "borderless" && process.platform !== "darwin");
  const startSimpleFullscreen = initialMode === "borderless" && process.platform === "darwin";
  activeDisplayMode = initialMode;
  const title = resolveAppTitle();
  const icon = resolveAppIcon();
  rendererAuthReady = false;

  const win = new BrowserWindow({
    title,
    ...(icon ? { icon } : {}),
    width: settings.width,
    height: settings.height,
    minWidth: 960,
    minHeight: 540,
    fullscreen: startNativeFullscreen,
    simpleFullscreen: startSimpleFullscreen,
    backgroundColor: "#06080c",
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  win.setMenuBarVisibility(false);
  // Lock visual and page zoom to 1:1 so pinch gestures or persisted Chromium zoom factors cannot skew physical pixels.
  const lockZoom = () => {
    if (win.isDestroyed())
      return;
    void win.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});
    win.webContents.setZoomFactor(1);
  };
  lockZoom();
  win.webContents.on("did-finish-load", lockZoom);
  win.webContents.on("zoom-changed", () => {
    if (!win.isDestroyed())
      win.webContents.setZoomFactor(1);
  });
  win.once("ready-to-show", () => {
    win.show();
    // On Windows, combining `show: false` with `fullscreen: true` can leave the window framed; enforce after show().
    if (activeDisplayMode !== "windowed")
      applyDisplayMode(win, activeDisplayMode, false);
    if (launcherWindow && !launcherWindow.isDestroyed()) {
      launcherWindow.close();
      launcherWindow = null;
    }
  });

  const appUrl = appEntryUrl();

  // Electron grants every permission request unless told otherwise. The game needs the microphone (voice chat),
  // pointer lock, fullscreen and the clipboard, and only from its own origin; camera, geolocation, notifications,
  // MIDI, USB, HID and the rest are refused.
  win.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) => {
    const mediaTypes = "mediaTypes" in details ? details.mediaTypes : undefined;
    callback(isPermittedRequest(contents.getURL(), appUrl, permission, { mediaTypes }));
  });

  // Keep external links (Stripe Checkout, legal docs, browser sign-in) in the user's default browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url))
      void shell.openExternal(url);
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, url) => {
    if (isSameAppOrigin(url, appUrl))
      return;

    event.preventDefault();
    if (isAllowedExternalUrl(url))
      void shell.openExternal(url);
  });

  // Notify the renderer when native fullscreen changes via OS controls or F11.
  const notifyFullscreen = (value: boolean) => {
    if (applyingDisplayMode)
      return;
    const nextMode: DesktopDisplayMode = value
      ? (activeDisplayMode === "borderless" ? "borderless" : "fullscreen")
      : "windowed";
    activeDisplayMode = nextMode;
    settings.displayMode = nextMode;
    settings.fullscreen = value;
    persistSettings();
    emitDisplayMode(win, nextMode);
  };
  win.on("enter-full-screen", () => notifyFullscreen(true));
  win.on("leave-full-screen", () => notifyFullscreen(false));

  win.on("resize", () => {
    if (win.isDestroyed() || win.isFullScreen() || (process.platform === "darwin" && win.isSimpleFullScreen()) || win.isMaximized())
      return;
    const [width, height] = win.getSize();
    settings.width = width;
    settings.height = height;
    persistSettings();
  });

  win.on("closed", () => {
    if (mainWindow === win) {
      mainWindow = null;
      rendererAuthReady = false;
      rendererMicroTxnReady = false;
    }
  });

  void win.loadURL(entryUrl());
  if (options.devTools)
    win.webContents.openDevTools({ mode: "detach" });

  return win;
}

/** True when a local client copy exists on disk and can launch offline. */
function resolveOfflineClientDir(): string | null {
  if (existsSync(path.join(userDataClientDir, "index.html")))
    return userDataClientDir;
  if (existsSync(path.join(fallbackClientDir, "index.html")))
    return fallbackClientDir;
  return null;
}

/** Send an update progress payload to the launcher window if it is still open. */
function sendLauncherProgress(progress: UpdateProgress & { readonly canLaunchOffline?: boolean }): void {
  if (launcherWindow && !launcherWindow.isDestroyed())
    launcherWindow.webContents.send("launcher:progress", progress);
}

/** Run the incremental update check and launch the main game window on completion. */
let syncInFlight = false;
async function runLauncherUpdate(updateUrl: string): Promise<void> {
  if (syncInFlight)
    return;
  syncInFlight = true;
  try {
    const result = await syncClient({
      updateUrl,
      installDir: userDataClientDir,
      fallbackClientDir,
      onProgress: (progress) => sendLauncherProgress(progress),
    });
    activeClientDir = result.clientDir;
    if (!mainWindow)
      mainWindow = createMainWindow();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    sendLauncherProgress({
      phase: "error",
      message: `Update failed: ${detail}`,
      downloadedBytes: 0,
      totalBytes: 0,
      completedFiles: 0,
      totalFiles: 0,
      canLaunchOffline: resolveOfflineClientDir() !== null,
    });
  } finally {
    syncInFlight = false;
  }
}

/** Create and display the compact launcher window while updating the client. */
function createLauncherWindow(): BrowserWindow {
  const icon = resolveAppIcon();
  const win = new BrowserWindow({
    title: `${resolveAppTitle()} Launcher`,
    ...(icon ? { icon } : {}),
    width: 520,
    height: 290,
    resizable: false,
    maximizable: false,
    minimizable: true,
    center: true,
    backgroundColor: "#070a10",
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "launcher-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.setMenuBarVisibility(false);
  win.once("ready-to-show", () => win.show());
  win.on("closed", () => {
    if (launcherWindow === win)
      launcherWindow = null;
  });

  void win.loadURL(`${LAUNCHER_ORIGIN}/`);
  return win;
}

app.on("second-instance", (_event, commandLine) => {
  const link = findAuthDeepLink(commandLine, authScheme);
  if (link)
    deliverAuthCallback(link);
  else
    focusActiveWindow();
});

app.on("open-url", (event, url) => {
  event.preventDefault();
  const link = parseAuthDeepLink(url, authScheme);
  if (link)
    deliverAuthCallback(link);
});

app.whenReady().then(() => {
  // Electron installs a default application menu whose accelerators stay live even with the menu bar hidden:
  // Ctrl+R reloads the game mid-session, Ctrl+W closes it, Ctrl+Shift+I opens DevTools and Ctrl+Plus zooms the UI.
  // A packaged game has no use for any of them. macOS keeps its menu (Quit, Copy and Paste live there).
  if (app.isPackaged && !options.devUrl && process.platform !== "darwin")
    Menu.setApplicationMenu(null);

  if (steamRuntime) {
    const steamInit = steamRuntime.init(steamAppId, { requireSteamRestart: app.isPackaged && !options.devUrl });
    if (steamInit.restarted) {
      app.quit();
      return;
    }
    process.env.VAST_STEAM_AVAILABLE = steamInit.initialized ? "1" : "0";
    if (steamRuntime.activeAppId > 0)
      process.env.VAST_STEAM_APP_ID = String(steamRuntime.activeAppId);
    // The Steam client's game language, for the boot script to start the client in (preload exposes it as `locale`).
    const locale = steamLanguageToLocale(steamRuntime.getInfo()?.language);
    if (locale)
      process.env.VAST_DESKTOP_LOCALE = locale;
    if (!steamInit.initialized && steamInit.error)
      console.warn(`[Steam] Steamworks unavailable: ${steamInit.error}`);

    steamRuntime.onMicroTxnAuthorization((payload) => {
      if (mainWindow && !mainWindow.isDestroyed() && rendererMicroTxnReady) {
        mainWindow.webContents.send("desktop:steam-microtxn-auth", payload);
      } else {
        pendingMicroTxnResponses.push(payload);
      }
    });
  }

  registerAuthProtocol();
  const updateUrl = resolveUpdateUrl();

  protocol.handle(APP_SCHEME, (request) => {
    const parsed = new URL(request.url);
    if (parsed.hostname === "launcher") {
      const html = renderLauncherHtml({
        title: resolveAppTitle(),
        version: app.getVersion(),
        vsync: settings.vsync,
      });
      return new Response(html, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    const resolved = resolveAppFile(activeClientDir, parsed.pathname);
    if (!resolved)
      return new Response("Not Found", { status: 404 });

    const size = statSync(resolved.filePath).size;
    const stream = Readable.toWeb(createReadStream(resolved.filePath)) as ReadableStream;
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": resolved.contentType,
        "Content-Length": String(size),
        "Cache-Control": "no-cache",
      },
    });
  });

  ipcMain.handle("desktop:is-fullscreen", () => activeDisplayMode !== "windowed");
  ipcMain.handle("desktop:set-fullscreen", (_event, fullscreen: boolean) => {
    if (!mainWindow)
      return false;
    const target: DesktopDisplayMode = Boolean(fullscreen) ? "fullscreen" : "windowed";
    return applyDisplayMode(mainWindow, target) !== "windowed";
  });
  ipcMain.handle("desktop:toggle-fullscreen", () => {
    if (!mainWindow)
      return false;
    const target: DesktopDisplayMode = activeDisplayMode === "windowed" ? "fullscreen" : "windowed";
    return applyDisplayMode(mainWindow, target) !== "windowed";
  });
  ipcMain.handle("desktop:get-display-mode", () => activeDisplayMode);
  ipcMain.handle("desktop:set-display-mode", (_event, mode: unknown) => {
    const normalized = normalizeDisplayMode(mode) ?? "fullscreen";
    if (!mainWindow) {
      activeDisplayMode = normalized;
      settings.displayMode = normalized;
      settings.fullscreen = normalized !== "windowed";
      persistSettings();
      return normalized;
    }
    return applyDisplayMode(mainWindow, normalized);
  });
  ipcMain.handle("desktop:open-external", async (_event, url: string) => {
    if (!isAllowedExternalUrl(url))
      return false;
    await shell.openExternal(url);
    return true;
  });
  ipcMain.on("desktop:auth-listener-ready", () => {
    rendererAuthReady = true;
  });
  ipcMain.handle("desktop:take-pending-auth", () => {
    rendererAuthReady = true;
    const pending = pendingAuthCallback;
    pendingAuthCallback = null;
    return pending;
  });
  ipcMain.handle("desktop:get-vsync", () => settings.vsync);
  ipcMain.handle("desktop:set-vsync", (_event, enabled: boolean) => {
    settings.vsync = Boolean(enabled);
    persistSettings();
    return settings.vsync;
  });
  ipcMain.on("desktop:quit", () => app.quit());

  if (isSteamBuild) {
    ipcMain.handle("desktop:steam-info", () => steamRuntime?.getInfo() ?? null);
    ipcMain.handle("desktop:steam-auth-ticket", async (_event, identity?: string) => {
      if (!steamRuntime?.available)
        throw new Error("Steamworks is not available. Launch the game through Steam.");
      return steamRuntime.getAuthTicketForWebApi(identity);
    });
    ipcMain.handle("desktop:steam-overlay-url", (_event, url: string) => steamRuntime?.openOverlayWebPage(String(url)) ?? false);
    ipcMain.handle("desktop:steam-manage-subscriptions", () => steamRuntime?.openManageSubscriptions() ?? false);
    ipcMain.handle("desktop:steam-rich-presence", (_event, key: string, value: string | null) =>
      steamRuntime?.setRichPresence(String(key), value === null ? null : String(value)) ?? false,
    );
    ipcMain.on("desktop:steam-microtxn-ready", () => {
      rendererMicroTxnReady = true;
      if (mainWindow && !mainWindow.isDestroyed() && pendingMicroTxnResponses.length > 0) {
        for (const payload of pendingMicroTxnResponses)
          mainWindow.webContents.send("desktop:steam-microtxn-auth", payload);
        pendingMicroTxnResponses = [];
      }
    });
  }

  ipcMain.on("launcher:start", () => {
    if (updateUrl)
      void runLauncherUpdate(updateUrl);
  });
  ipcMain.on("launcher:retry", () => {
    if (updateUrl)
      void runLauncherUpdate(updateUrl);
  });
  ipcMain.on("launcher:launch-offline", () => {
    const offlineDir = resolveOfflineClientDir();
    if (!offlineDir)
      return;
    activeClientDir = offlineDir;
    if (!mainWindow)
      mainWindow = createMainWindow();
  });

  if (updateUrl)
    launcherWindow = createLauncherWindow();
  else
    mainWindow = createMainWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      if (updateUrl)
        launcherWindow = createLauncherWindow();
      else
        mainWindow = createMainWindow();
    }
  });
});

app.on("will-quit", () => {
  steamRuntime?.dispose();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin")
    app.quit();
});
