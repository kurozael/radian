import { afterEach, describe, expect, it, vi } from "vitest";
import { BuildVersion } from "./build-version.ts";

afterEach(() => {
  BuildVersion.resetReloadState();
  vi.useRealTimers();
});

describe("BuildVersion", () => {
  it("finds a newer stamped server and ignores dev builds", () => {
    expect(BuildVersion.serverIsNewer("2026.12.09-120000", "2026.12.10-090000")).toBe(true);
    expect(BuildVersion.serverIsNewer("2026.12.10-090000", "2026.12.10-090000")).toBe(false);
    expect(BuildVersion.serverIsNewer("2026.12.10-090000", "2026.12.09-120000")).toBe(false);
    expect(BuildVersion.serverIsNewer("dev", "2026.12.10-090000")).toBe(false);
    expect(BuildVersion.serverIsNewer("2026.12.10-090000", "dev")).toBe(false);
    expect(BuildVersion.serverIsNewer(undefined, 5)).toBe(false);
  });

  it("does nothing outside a browser", () => {
    expect(BuildVersion.reloadForNewerServer("2026.12.09-120000", "2026.12.10-090000")).toBe(false);
  });

  it("tells a desktop build to update through its channel, a page to reload, and a page that reloaded enough to stop", () => {
    expect(BuildVersion.staleBuildAction("2026.12.10-090000", "2026.12.10-090000", { distribution: "steam" })).toEqual({ kind: "none" });
    expect(BuildVersion.staleBuildAction("dev", "2026.12.10-090000", { distribution: "steam" })).toEqual({ kind: "none" });
    expect(BuildVersion.staleBuildAction("2026.12.09-120000", "2026.12.10-090000", { distribution: "steam" })).toEqual({ kind: "update", channel: "steam" });
    expect(BuildVersion.staleBuildAction("2026.12.09-120000", "2026.12.10-090000", { distribution: "msstore" })).toEqual({ kind: "update", channel: "msstore" });
    expect(BuildVersion.staleBuildAction("2026.12.09-120000", "2026.12.10-090000", { distribution: "standalone" })).toEqual({ kind: "update", channel: "desktop" });
    expect(BuildVersion.staleBuildAction("2026.12.09-120000", "2026.12.10-090000", {})).toEqual({ kind: "update", channel: "desktop" });

    vi.useFakeTimers();
    const reload = vi.fn();
    const store = new Map<string, string>();
    const g = globalThis as unknown as Record<string, unknown>;
    const prevLocation = g.location;
    const prevStorage = g.sessionStorage;
    g.location = { reload };
    g.sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    };
    try {
      expect(BuildVersion.staleBuildAction("2026.12.09-120000", "2026.12.10-090000", null)).toEqual({ kind: "reload" });
      expect(store.get("engine.build-reloads")).toBe("1");
      // Six reloads later the page still trails the server: refuse instead of joining or reloading again.
      BuildVersion.resetReloadState();
      store.set("engine.build-reloads", "6");
      expect(BuildVersion.staleBuildAction("2026.12.09-120000", "2026.12.10-090000", null)).toEqual({ kind: "update", channel: "web" });
      vi.advanceTimersByTime(20_000);
      expect(reload).toHaveBeenCalledTimes(1);
      // A matching server clears the counter for the next deploy.
      expect(BuildVersion.staleBuildAction("2026.12.10-090000", "2026.12.10-090000", null)).toEqual({ kind: "none" });
      expect(store.has("engine.build-reloads")).toBe(false);
    } finally {
      g.location = prevLocation;
      g.sessionStorage = prevStorage;
    }
  });

  it("only schedules one reload and increments sessionStorage once per page load", () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    const store = new Map<string, string>();
    const g = globalThis as unknown as Record<string, unknown>;
    const prevLocation = g.location;
    const prevStorage = g.sessionStorage;
    g.location = { reload };
    g.sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    };
    try {
      expect(BuildVersion.reloadForNewerServer("2026.12.09-120000", "2026.12.10-090000", 1500)).toBe(true);
      expect(BuildVersion.reloadForNewerServer("2026.12.09-120000", "2026.12.10-090000", 1500)).toBe(true);
      expect(store.get("engine.build-reloads")).toBe("1");
      vi.advanceTimersByTime(5000);
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      g.location = prevLocation;
      g.sessionStorage = prevStorage;
    }
  });
});
