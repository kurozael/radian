import { Scene } from "../core/scene.ts";
import type { GameObject } from "../core/gameobject.ts";
import type { CameraComponent } from "../components/rendering.ts";

/**
 * A camera's tag filter (engine `CameraComponent.RenderTags` and `RenderExcludeTags`, copied to the SceneCamera's
 * `RenderTags` and `ExcludeTags`). With include tags set, only objects carrying one of them render; an object carrying
 * any exclude tag never renders; a camera with neither renders everything. An object's tags are its GameObject's
 * plus every ancestor's, as the engine's `GameTags` reports them and its renderers copy them onto their scene objects.
 * Lights are filtered the same way.
 */
export class RenderTagFilter {
  /** Lowercase include tags; empty includes everything. */
  readonly include: readonly string[];

  /** Lowercase exclude tags. */
  readonly exclude: readonly string[];

  private constructor(include: readonly string[], exclude: readonly string[]) {
    this.include = include;
    this.exclude = exclude;
  }

  /** Filters by the comma-separated tag strings they were made from. */
  private static readonly cache = new Map<string, RenderTagFilter>();

  /** The filter for `camera`'s tags, or null when it has none (everything renders). */
  static forCamera(camera: CameraComponent): RenderTagFilter | null {
    return RenderTagFilter.from(camera.renderTags, camera.renderExcludeTags);
  }

  /** The filter for comma-separated include and exclude tags, or null when both are empty. */
  static from(include: string, exclude: string): RenderTagFilter | null {
    if (!include && !exclude)
      return null;

    const key = `${include}|${exclude}`;
    let filter = RenderTagFilter.cache.get(key);
    if (!filter) {
      filter = new RenderTagFilter(RenderTagFilter.parse(include), RenderTagFilter.parse(exclude));
      if (filter.include.length === 0 && filter.exclude.length === 0)
        return null;

      RenderTagFilter.cache.set(key, filter);
    }

    return filter;
  }

  /** Lowercase tags of a comma-separated list. */
  private static parse(text: string): string[] {
    const tags: string[] = [];
    for (const part of text.split(",")) {
      const tag = part.trim().toLowerCase();
      if (tag && !tags.includes(tag))
        tags.push(tag);
    }

    return tags;
  }

  /**
   * Whether an object renders: `gameObject`'s tags with its ancestors' (stopping at the scene, whose tags engine does
   * not inherit), plus `extra` (tags set on the scene object itself). A null GameObject has only `extra`.
   */
  passes(gameObject: GameObject | null, extra?: Iterable<string>): boolean {
    let included = this.include.length === 0;
    for (let go = gameObject; go && !(go instanceof Scene); go = go.parent) {
      const tags = go.tags;
      if (tags.size === 0)
        continue;

      for (const tag of this.exclude)
        if (tags.has(tag))
          return false;

      if (!included)
        for (const tag of this.include)
          if (tags.has(tag)) {
            included = true;
            break;
          }
    }

    if (extra) {
      for (const raw of extra) {
        const tag = raw.toLowerCase();
        if (this.exclude.includes(tag))
          return false;

        if (!included && this.include.includes(tag))
          included = true;
      }
    }

    return included;
  }

  /** Whether `gameObject` (with its ancestors) carries an exclude tag, the only test engine makes for ambient and screen panels. */
  excludes(gameObject: GameObject | null): boolean {
    if (this.exclude.length === 0)
      return false;

    for (let go = gameObject; go && !(go instanceof Scene); go = go.parent)
      for (const tag of this.exclude)
        if (go.tags.has(tag))
          return true;

    return false;
  }
}
