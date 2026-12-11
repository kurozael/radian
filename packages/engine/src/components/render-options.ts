import type { ValueCodec } from "../core/type-library.ts";

/** The `{ GameLayer, OverlayLayer, BloomLayer, AfterUILayer }` JSON form of {@link RenderOptions}. */
export interface RenderOptionsJson {
  GameLayer?: boolean;
  OverlayLayer?: boolean;
  BloomLayer?: boolean;
  AfterUILayer?: boolean;
}

/**
 * Which render layers a renderer draws in, ported from the engine `Sandbox.RenderOptions` (MIT). Mutable, like the C#
 * class every `Renderer` exposes: `line.renderOptions.bloom = true`.
 */
export class RenderOptions {
  /** Drawn in the regular game layer. */
  game = true;

  /** Drawn in the overlay layer, on top of the game. */
  overlay = false;

  /** Drawn into the effects bloom layer, which feeds bloom without its threshold. */
  bloom = false;

  /** Drawn after the UI. */
  afterUI = false;

  /** Engine `SceneObjectFlags.ExcludeGameLayer`: neither the game nor the overlay layer draws it. */
  get excludesGameLayer(): boolean {
    return !this.game && !this.overlay;
  }

  /** Parse the engine JSON form; missing keys take the engine's defaults. */
  static fromJson(json: unknown): RenderOptions {
    const options = new RenderOptions();
    if (json && typeof json === "object") {
      const j = json as RenderOptionsJson;
      options.game = j.GameLayer ?? true;
      options.overlay = j.OverlayLayer ?? false;
      options.bloom = j.BloomLayer ?? false;
      options.afterUI = j.AfterUILayer ?? false;
    }

    return options;
  }

  /** the engine JSON form. */
  toJson(): RenderOptionsJson {
    return { GameLayer: this.game, OverlayLayer: this.overlay, BloomLayer: this.bloom, AfterUILayer: this.afterUI };
  }

  /** Property codec. */
  static readonly codec: ValueCodec = {
    read: (json) => RenderOptions.fromJson(json),
    write: (value) => (value instanceof RenderOptions ? value.toJson() : value),
  };
}
