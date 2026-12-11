import type { Scene } from "./core/scene.ts";
import type { ProjectConfig } from "./core/project.ts";
import type { Renderer } from "./render/index.ts";

/** What the browser runtime hands a project's client entry when the game boots. */
export interface ClientContext {
  /** The game scene. Empty unless the runtime was asked to load a scene first. */
  readonly scene: Scene;
  /** The project being played. */
  readonly project: ProjectConfig;
  /** The renderer drawing {@link scene} every frame. */
  readonly renderer: Renderer;
  /** The page's query string (`?server=`, `?name=`...). */
  readonly params: URLSearchParams;
  /** Element above the canvas for HTML overlays. */
  readonly ui: HTMLElement;
}

/** A running client session returned by {@link ClientEntry.start}. */
export interface ClientSession {
  /** Called every frame before the scene ticks (poll the network, send input). */
  update?(): void;
  /** Called when the page unloads. */
  dispose?(): void;
  /**
   * Resolves once the game's first view is built (a menu, the world). The boot screen stays up until then, and until
   * what that view draws has downloaded and loaded, then fades onto it. Without it the screen waits only for that.
   */
  ready?: Promise<unknown>;
}

/**
 * Default export of a project's client entry module (the engine `ISceneStartup.OnClientInitialize` hook,
 * plus the per-frame pump the browser needs). Importing the module registers the project's client-side
 * types; the editor imports it for that alone and never calls {@link start}.
 */
export interface ClientEntry {
  /**
   * Start the game in `context.scene`: connect to a server, build the local world. Return a session to
   * be pumped every frame, or null when starting failed - the runtime then falls back to the project's
   * startup scene.
   */
  start?(context: ClientContext): ClientSession | null | void | Promise<ClientSession | null | void>;
}

/** Identity helper that types a client entry: `export default defineClient({ start(ctx) { ... } })`. */
export function defineClient(entry: ClientEntry): ClientEntry {
  return entry;
}
