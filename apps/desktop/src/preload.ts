import { contextBridge, ipcRenderer } from "electron";

const distribution = process.env.VAST_DESKTOP_DISTRIBUTION === "steam"
  ? ("steam" as const)
  : process.env.VAST_DESKTOP_DISTRIBUTION === "msstore"
    ? ("msstore" as const)
    : ("standalone" as const);
const steamAppId = Number(process.env.VAST_STEAM_APP_ID ?? "0") || 0;
const steamAvailable = process.env.VAST_STEAM_AVAILABLE === "1";

const steamBridge = distribution === "steam"
  ? {
      available: steamAvailable,
      appId: steamAppId,
      getInfo: () => ipcRenderer.invoke("desktop:steam-info"),
      getAuthTicketForWebApi: (identity?: string): Promise<string> =>
        ipcRenderer.invoke("desktop:steam-auth-ticket", typeof identity === "string" ? identity : undefined),
      openOverlayWebPage: (url: string): Promise<boolean> =>
        ipcRenderer.invoke("desktop:steam-overlay-url", String(url)),
      openManageSubscriptions: (): Promise<boolean> =>
        ipcRenderer.invoke("desktop:steam-manage-subscriptions"),
      setRichPresence: (key: string, value: string | null): Promise<boolean> =>
        ipcRenderer.invoke("desktop:steam-rich-presence", String(key), value === null ? null : String(value)),
      onMicroTxnAuthorization: (
        listener: (response: { appId: number; orderId: string; authorized: boolean }) => void,
      ): (() => void) => {
        const handler = (
          _event: Electron.IpcRendererEvent,
          payload: { appId: number; orderId: string; authorized: boolean },
        ) => listener(payload);
        ipcRenderer.on("desktop:steam-microtxn-auth", handler);
        ipcRenderer.send("desktop:steam-microtxn-ready");
        return () => ipcRenderer.removeListener("desktop:steam-microtxn-auth", handler);
      },
    }
  : undefined;

/**
 * Sandboxed preload script exposing the locked-down `window.vastDesktop` bridge (matches
 * `packages/engine/src/render/desktop-bridge.ts`). Node APIs never reach the game renderer.
 */
contextBridge.exposeInMainWorld("vastDesktop", {
  isDesktop: true as const,
  distribution,
  platform: process.platform,
  version: process.env.VAST_DESKTOP_VERSION ?? "0.1.0",
  // The platform's language (the Steam client's in Steam builds), read by the boot script before the engine runs.
  locale: process.env.VAST_DESKTOP_LOCALE ?? null,
  ...(steamBridge ? { steam: steamBridge } : {}),
  isFullscreen: (): Promise<boolean> => ipcRenderer.invoke("desktop:is-fullscreen"),
  setFullscreen: (fullscreen: boolean): Promise<boolean> => ipcRenderer.invoke("desktop:set-fullscreen", Boolean(fullscreen)),
  toggleFullscreen: (): Promise<boolean> => ipcRenderer.invoke("desktop:toggle-fullscreen"),
  onFullscreenChange: (listener: (fullscreen: boolean) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: boolean) => listener(Boolean(value));
    ipcRenderer.on("desktop:fullscreen-changed", handler);
    return () => ipcRenderer.removeListener("desktop:fullscreen-changed", handler);
  },
  getDisplayMode: (): Promise<"windowed" | "borderless" | "fullscreen"> => ipcRenderer.invoke("desktop:get-display-mode"),
  setDisplayMode: (mode: "windowed" | "borderless" | "fullscreen"): Promise<"windowed" | "borderless" | "fullscreen"> =>
    ipcRenderer.invoke("desktop:set-display-mode", mode),
  onDisplayModeChange: (listener: (mode: "windowed" | "borderless" | "fullscreen") => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, mode: "windowed" | "borderless" | "fullscreen") => listener(mode);
    ipcRenderer.on("desktop:display-mode-changed", handler);
    return () => ipcRenderer.removeListener("desktop:display-mode-changed", handler);
  },
  openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke("desktop:open-external", String(url)),
  onAuthCallback: (listener: (result: { code?: string; error?: string }) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { code?: string; error?: string }) => listener(payload);
    ipcRenderer.on("desktop:auth-callback", handler);
    ipcRenderer.send("desktop:auth-listener-ready");
    return () => ipcRenderer.removeListener("desktop:auth-callback", handler);
  },
  takePendingAuthCallback: (): Promise<{ code?: string; error?: string } | null> => ipcRenderer.invoke("desktop:take-pending-auth"),
  getVsync: (): Promise<boolean> => ipcRenderer.invoke("desktop:get-vsync"),
  setVsync: (enabled: boolean): Promise<boolean> => ipcRenderer.invoke("desktop:set-vsync", Boolean(enabled)),
  quit: (): void => {
    ipcRenderer.send("desktop:quit");
  },
});
