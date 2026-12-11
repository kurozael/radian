/**
 * Query parameters a published build ignores unless it was built with developer overrides (`VITE_VAST_DEV_OVERRIDES=1`):
 * `?server=` would send the player's fresh account token to a host the build did not ship with, `?assets=` would load
 * every asset and phrase from another origin, and the rest open the engine's sample pages (the UI gallery, the physics
 * and audio samples, an offline scene or prefab) instead of the game. Nothing here is a cheat: developer and god mode
 * are host-replicated console variables, and the remaining parameters (`?bench=`, `?stats`, `?lang=`, `?demo=1`...)
 * are harmless on a published page.
 */
export const DEVELOPER_PARAMS: readonly string[] = ["server", "assets", "ui", "physics", "audio", "offline", "prefab", "scene"];

/** What {@link PageParams.filter} decided. */
export interface FilteredPageParams {
  /** The parameters the page runs with. */
  readonly params: URLSearchParams;
  /** Developer parameters that were on the page and were dropped, for a warning in the console. */
  readonly ignored: readonly string[];
}

/** The page's query parameters as a build is allowed to see them. */
export const PageParams = {
  /**
   * Drop {@link DEVELOPER_PARAMS} from `search` unless `developer` is set: a development page (`vite dev`) or a build
   * made with `VITE_VAST_DEV_OVERRIDES=1`. Returns a new `URLSearchParams`; `search` is left as it was.
   */
  filter(search: URLSearchParams, options: { developer: boolean }): FilteredPageParams {
    const params = new URLSearchParams(search);
    if (options.developer)
      return { params, ignored: [] };

    const ignored: string[] = [];
    for (const key of DEVELOPER_PARAMS) {
      if (!params.has(key))
        continue;

      params.delete(key);
      ignored.push(key);
    }

    return { params, ignored };
  },
};
