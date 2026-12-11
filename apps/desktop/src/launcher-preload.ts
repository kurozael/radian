import { contextBridge, ipcRenderer } from "electron";

/**
 * Sandboxed preload script exclusively for the built-in launcher window (`vast-app://launcher/`). Keeps updater
 * controls strictly isolated from the game renderer.
 */
contextBridge.exposeInMainWorld("vastLauncher", {
  start: (): void => {
    ipcRenderer.send("launcher:start");
  },
  retry: (): void => {
    ipcRenderer.send("launcher:retry");
  },
  launchOffline: (): void => {
    ipcRenderer.send("launcher:launch-offline");
  },
  setVsync: (enabled: boolean): Promise<boolean> => ipcRenderer.invoke("desktop:set-vsync", Boolean(enabled)),
  quit: (): void => {
    ipcRenderer.send("desktop:quit");
  },
  onProgress: (listener: (progress: Record<string, unknown>) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: Record<string, unknown>) => listener(payload);
    ipcRenderer.on("launcher:progress", handler);
    return () => ipcRenderer.removeListener("launcher:progress", handler);
  },
});
