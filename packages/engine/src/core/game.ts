import type { Scene } from "./scene.ts";
import { CookieContainer } from "./cookies.ts";
import { Project } from "./project.ts";

/** The container behind {@link Game.cookies}, opened on first use. */
let cookies: CookieContainer | null = null;

/**
 * Process-wide game state (engine `Game` / `Application`). Nothing here imports the scene graph at
 * runtime, so any module can read it without creating import cycles.
 */
export const Game = {
  /** The scene new GameObjects attach to by default (engine `Game.ActiveScene`). */
  activeScene: null as Scene | null,

  /** True inside the editor process (engine `Game.IsEditor`). */
  isEditor: false,

  /** True while a game session is running, as opposed to the editor's edit mode. */
  isPlaying: false,

  /**
   * Values the game keeps between sessions on this machine (engine `Game.Cookies`), per project: `localStorage` in
   * the browser, a file on the dedicated server (see {@link CookieContainer.defaultStore}).
   */
  get cookies(): CookieContainer {
    return (cookies ??= new CookieContainer(`game.${Project.current?.fullIdent ?? "default"}`));
  },

  /**
   * What answers {@link Game.load} in this process. The dedicated server host installs one that shuts down
   * gracefully and exits with its restart code, so the service manager starts the process again on the build it has
   * installed; browsers and the editor leave it null.
   */
  loadHandler: null as ((ident: string, keepClients: boolean) => void) | null,

  /**
   * Load a game package (engine `Game.Load( ident, keepClients )`). The web runtime has no package manager to mount
   * another revision from, so a load is a restart of this process on its installed build through
   * {@link Game.loadHandler}. Returns false (and does nothing) when this process has no handler.
   */
  load(ident: string, keepClients = false): boolean {
    if (!Game.loadHandler)
      return false;

    Game.loadHandler(ident, keepClients);
    return true;
  },
};

/** Where this process runs (engine `Application`). */
export const Application = {
  /** A headless authoritative server with no renderer, audio or UI. */
  isDedicatedServer: false,

  /** A browser (or editor) client with a renderer. */
  get isClient(): boolean {
    return !Application.isDedicatedServer;
  },

  /** Build version string stamped by the publish pipeline. */
  version: "dev",
};
