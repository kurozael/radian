import { Panel, PanelLibrary } from "../panel.ts";
import { UiAssets } from "../ui-assets.ts";

/** Something an Image can show: a texture resource or RenderTexture (by its path), or an asset path / URL. */
export type ImageTexture = { readonly path: string } | string | null | undefined;

/**
 * An image (engine `Image`, `<img>` / `<image>` in markup). Drawn with a DOM `<img>`, so it sizes to the texture
 * like the engine's measure function and honours `object-fit`. `src` takes an asset path (`ui/icons/x.png`) or a URL.
 */
export class Image extends Panel {
  /** Element name for images created in code. */
  static readonly elementTag: string = "image";

  /** The current source path. */
  private source: string | null = null;

  /** The texture last set. */
  private textureValue: ImageTexture = null;

  /** Images draw with `<img>`. */
  protected override createElement(_tag: string): HTMLElement {
    const img = document.createElement("img");
    img.draggable = false;
    img.alt = "";
    return img;
  }

  /** The shown texture (engine `Texture`). */
  get texture(): ImageTexture {
    return this.textureValue;
  }

  set texture(value: ImageTexture) {
    this.textureValue = value;
    this.setTexture(value == null ? null : typeof value === "string" ? value : value.path);
  }

  /** Show the image at an asset path or URL (engine `SetTexture`). */
  setTexture(path: string | null | undefined): void {
    const source = path && path.trim() ? path : null;
    if (source === this.source)
      return;

    this.source = source;
    const img = this.element as HTMLImageElement;
    if (source)
      img.src = UiAssets.url(source);
    else
      img.removeAttribute("src");
  }

  /** The `src` attribute. */
  get src(): string | null {
    return this.source;
  }

  set src(value: string | null | undefined) {
    this.setTexture(value);
  }

  /** `src` loads the image. */
  override setProperty(name: string, value: unknown): void {
    if (name === "src") {
      this.setTexture(value == null ? null : String(value));
      return;
    }

    super.setProperty(name, value);
  }
}

PanelLibrary.register(Image, "image", "img");
