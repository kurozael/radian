/** Builds a version stamp means nothing for: development and unstamped builds. */
const UNSTAMPED = new Set(["", "dev", "build"]);

/** Session key counting reloads made for a newer server, so a page never reloads in a loop. */
const RELOAD_KEY = "engine.build-reloads";

/** Most reloads one tab makes while it waits for the new page to go live. */
const MAX_RELOADS = 6;

/** Guards against polling loops scheduling overlapping reloads and burning {@link MAX_RELOADS} in one page load. */
let reloadScheduled = false;

/** The browser globals this needs; absent in Node (the module is isomorphic). */
const browser = globalThis as unknown as { location?: { reload(): void }; sessionStorage?: { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void } };

/**
 * Build stamps of a published client and server (Publish stamps both with the same sortable version, such as
 * `2026.12.10-090000`, the client in its boot config and the server in `GET /status`). A page older than the server
 * it is about to join was cached or loaded during a deploy: reloading fetches the new page, which matches the server.
 */
export const BuildVersion = {
  /** Whether `server` is a newer stamped build than `client`. Unstamped builds (dev) never compare. */
  serverIsNewer(client: string | null | undefined, server: unknown): boolean {
    if (typeof client !== "string" || typeof server !== "string" || UNSTAMPED.has(client) || UNSTAMPED.has(server))
      return false;

    return server > client;
  },

  /**
   * In a browser, when the server is newer than this page: reload after `delayMs` (the new page may still be going
   * live, so each later reload in the same tab waits longer) and return true. Returns false, doing nothing, when the
   * builds match, outside a browser, or after {@link MAX_RELOADS} reloads in this tab.
   */
  reloadForNewerServer(client: string | null | undefined, server: unknown, delayMs = 1500): boolean {
    const location = browser.location;
    if (!location)
      return false;

    if (!BuildVersion.serverIsNewer(client, server)) {
      reloadScheduled = false;
      try {
        browser.sessionStorage?.removeItem(RELOAD_KEY);
      } catch {
        // No session storage.
      }

      return false;
    }

    if (reloadScheduled)
      return true;

    let count = 0;
    try {
      count = Number(browser.sessionStorage?.getItem(RELOAD_KEY) ?? "0") || 0;
      if (count >= MAX_RELOADS)
        return false;

      browser.sessionStorage?.setItem(RELOAD_KEY, String(count + 1));
    } catch {
      // No session storage: reload once per load, the delay still bounds it.
    }

    reloadScheduled = true;
    setTimeout(() => location.reload(), delayMs * (count + 1));
    return true;
  },

  /**
   * What a client about to join `server` should do about its own build: nothing when they match (or either is
   * unstamped); in a desktop shell the page comes from disk, so a reload only serves the same old files and the player
   * has to update through the channel the shell came from (`steam`, `msstore`, or the standalone launcher, which
   * updates on its next start); in a browser, reload for the new page, and once {@link MAX_RELOADS} reloads in this tab
   * still left the page behind, stop and tell the player instead of joining with a build the server does not match.
   */
  staleBuildAction(client: string | null | undefined, server: unknown, desktop: { distribution?: string } | null, delayMs = 1500): StaleBuildAction {
    if (!BuildVersion.serverIsNewer(client, server)) {
      // Clears the reload counter once the page and the server agree.
      BuildVersion.reloadForNewerServer(client, server, delayMs);
      return { kind: "none" };
    }

    if (desktop)
      return { kind: "update", channel: desktop.distribution === "steam" ? "steam" : desktop.distribution === "msstore" ? "msstore" : "desktop" };

    return BuildVersion.reloadForNewerServer(client, server, delayMs) ? { kind: "reload" } : { kind: "update", channel: "web" };
  },

  /** Clear the in-page reload guard (tests). */
  resetReloadState(): void {
    reloadScheduled = false;
  },
};

/**
 * {@link BuildVersion.staleBuildAction}'s verdict: join as is, wait for the reload it scheduled, or refuse and tell the
 * player how this client updates (`web` is a page that reloaded {@link MAX_RELOADS} times without catching up).
 */
export type StaleBuildAction = { kind: "none" } | { kind: "reload" } | { kind: "update"; channel: "steam" | "msstore" | "desktop" | "web" };
