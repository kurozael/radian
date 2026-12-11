import { ResourceLibrary } from "../resources/resource-library.ts";

/** A provider that can turn an asset path into a URL (the browser's `HttpAssetProvider`). */
interface UrlProvider {
  /** The URL serving `path`. */
  url(path: string): string;
  /** The compiled-asset manifest once read. */
  compiledNow?(): { images?: Record<string, { file: string }> } | null;
}

/**
 * Asset URLs for UI images (`<img src>`, `background-image`, `url()` in inline styles). Paths are engine paths
 * (`ui/icons/x.png`, with or without a leading slash); they normalize like every resource path and resolve through
 * the active asset provider, so the UI follows the `?assets=` override, and to the image's compiled variant (sized
 * for the screen) when the build has one. Full URLs pass through.
 */
export const UiAssets = {
  /** Base URL used when the asset provider cannot build URLs (tests, early boot). */
  fallbackBase: "/assets/",

  /** The URL for an asset path or URL. */
  url(path: string): string {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(path))
      return path;

    const normal = ResourceLibrary.normalizePath(path);
    const provider = ResourceLibrary.provider as Partial<UrlProvider> | null;
    if (provider && typeof provider.url === "function")
      return provider.url(provider.compiledNow?.()?.images?.[normal]?.file ?? normal);

    return UiAssets.fallbackBase + normal;
  },

  /** {@link url} in the shape the stylesheet translator wants (`DialectOptions.assetUrl`). */
  cssUrl(path: string): string {
    return UiAssets.url(path);
  },

  /**
   * Download and decode UI images ahead of the panels that show them, and keep them decoded for the session, so an
   * `<img>` or background naming one draws on its first frame instead of popping in. Failures are skipped. Resolves
   * once every image is ready.
   */
  async preload(paths: Iterable<string>): Promise<void> {
    if (typeof Image === "undefined")
      return;

    const loads: Promise<void>[] = [];
    for (const path of paths) {
      const url = UiAssets.url(path);
      let load = decodedImages.get(url)?.load;
      if (!load) {
        const image = new Image();
        image.decoding = "async";
        image.src = url;
        // A failed image settles too (showing it draws nothing), so callers waiting on it never ask again.
        load = image.decode().then(
          () => void readyImages.add(url),
          () => void readyImages.add(url),
        );
        decodedImages.set(url, { image, load });
      }

      loads.push(load);
    }

    await Promise.all(loads);
  },

  /**
   * `<img>` elements on the page still loading (the boot screen's own left out), so a loading screen can hold until
   * the UI it uncovers has its pictures.
   */
  pendingImages(): number {
    const doc = (globalThis as { document?: Document }).document;
    if (!doc)
      return 0;

    let pending = 0;
    for (const image of Array.from(doc.querySelectorAll("img"))) {
      if (!image.complete && image.src && !image.closest("#vast-boot"))
        pending++;
    }

    return pending;
  },

  /** Whether {@link preload} has settled the image at `path` (decoded, or failed), so showing it now draws at once. */
  isReady(path: string): boolean {
    return readyImages.has(UiAssets.url(path));
  },
};

/** URLs of the images in {@link decodedImages} that finished decoding. */
const readyImages = new Set<string>();

/** Images {@link UiAssets.preload} decoded or is decoding, by URL; held so the browser keeps them decoded. */
const decodedImages = new Map<string, { image: HTMLImageElement; load: Promise<void> }>();
