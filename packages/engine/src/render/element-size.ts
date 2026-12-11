/**
 * An element's `clientWidth` and `clientHeight` (and exact physical backing-store pixels via
 * `ResizeObserver.devicePixelContentBoxSize` when supported), read again only when something may have resized it.
 * Reading layout metrics makes the browser recalculate style and layout on the spot, so code that read a canvas or
 * overlay size every frame (the renderer, the screen panel root, world panels) forced extra style passes in the middle
 * of each frame, after the UI had written to the page. The size is re-read after a `resize` event of the window or its
 * visual viewport (a soft keyboard), which the browser fires before the frame's animation callbacks, so a window resize
 * is seen in the same frame as before; after a ResizeObserver reports the element itself resized (noticed after that
 * frame's layout); and whenever the element is attached or detached.
 */
export class ElementSize {
  /** `clientWidth` as last read. */
  width = 0;
  /** `clientHeight` as last read. */
  height = 0;
  /** Exact physical pixel width from `ResizeObserver.devicePixelContentBoxSize`, or 0 when unavailable/stale. */
  physicalWidth = 0;
  /** Exact physical pixel height from `ResizeObserver.devicePixelContentBoxSize`, or 0 when unavailable/stale. */
  physicalHeight = 0;

  /** The element being measured. */
  private element: HTMLElement | null = null;
  /** Whether the element was in the document when last read. */
  private connected = false;
  /** Whether the CSS size must be read again. */
  private stale = true;
  /** Last observed `window.devicePixelRatio` when CSS size was read. */
  private lastDpr = 1;
  /** Reports the element's own resizes (and `devicePixelContentBoxSize` when supported). */
  private observer: ResizeObserver | null = null;
  /** Whether the window resize listener is installed. */
  private listening = false;

  /** Marks the size stale on window / visualViewport resize events. */
  private readonly invalidate = (): void => {
    this.stale = true;
  };

  /** Captures exact physical pixel dimensions from `ResizeObserver` when available. */
  private readonly onResize = (entries: ResizeObserverEntry[]): void => {
    this.stale = true;
    const entry = entries.length > 0 ? entries[entries.length - 1] : null;
    const box = entry?.devicePixelContentBoxSize?.[0];
    if (box && box.inlineSize > 0 && box.blockSize > 0) {
      this.physicalWidth = Math.round(box.inlineSize);
      this.physicalHeight = Math.round(box.blockSize);
    } else {
      this.physicalWidth = 0;
      this.physicalHeight = 0;
    }
  };

  /** True when exact physical backing-store dimensions from `devicePixelContentBoxSize` are available. */
  get hasPhysicalSize(): boolean {
    return this.physicalWidth > 0 && this.physicalHeight > 0;
  }

  /** `element`'s client size now: `width` and `height` hold what `clientWidth` and `clientHeight` would read. */
  read(element: HTMLElement): ElementSize {
    if (element !== this.element)
      this.watch(element);

    const connected = element.isConnected;
    const dpr = globalThis.devicePixelRatio || 1;
    if (this.stale || connected !== this.connected || dpr !== this.lastDpr) {
      this.stale = false;
      this.connected = connected;
      const nextWidth = element.clientWidth;
      const nextHeight = element.clientHeight;
      if (!connected) {
        this.physicalWidth = 0;
        this.physicalHeight = 0;
      } else if (this.hasPhysicalSize && (nextWidth !== this.width || nextHeight !== this.height || dpr !== this.lastDpr)) {
        // Window or DPR changed: only drop cached devicePixelContentBoxSize when it is inconsistent with the new
        // CSS size * DPR (e.g. resize fired before ResizeObserver delivered the updated box). When ResizeObserver
        // delivered the exact physical dimensions before window.resize fired, keep them so fractional DPI stays 1:1.
        const tol = dpr + 1;
        if (Math.abs(this.physicalWidth - nextWidth * dpr) > tol || Math.abs(this.physicalHeight - nextHeight * dpr) > tol) {
          this.physicalWidth = 0;
          this.physicalHeight = 0;
        }
      }
      this.width = nextWidth;
      this.height = nextHeight;
      this.lastDpr = dpr;
    }

    return this;
  }

  /**
   * Resolve the target backing-store dimensions in physical device pixels for `element`, honoring `maxPixelRatio` and
   * `renderScale`. Uses exact `ResizeObserver.devicePixelContentBoxSize` when available (preventing off-by-1 rounding
   * such as 2561x1440 at 150% Windows DPI on a 2560x1440 display that breaks 1:1 DirectFlip/MPO), falling back to
   * `Math.round(clientSize * Math.min(devicePixelRatio, maxPixelRatio) * renderScale)` otherwise.
   */
  physicalSize(element: HTMLElement, maxPixelRatio = Infinity, renderScale = 1): { width: number; height: number } {
    this.read(element);
    const dpr = globalThis.devicePixelRatio || 1;
    if (this.hasPhysicalSize) {
      const effectiveScale = (dpr > maxPixelRatio ? maxPixelRatio / dpr : 1) * renderScale;
      return {
        width: Math.max(1, Math.round(this.physicalWidth * effectiveScale)),
        height: Math.max(1, Math.round(this.physicalHeight * effectiveScale)),
      };
    }

    const ratio = Math.min(dpr, maxPixelRatio) * renderScale;
    const isCanvas = typeof HTMLCanvasElement !== "undefined" && element instanceof HTMLCanvasElement;
    // Detached/unlaid-out canvases fall back to their existing backing-store pixels without multiplying by DPR again.
    const width = this.width > 0 ? Math.round(this.width * ratio) : (isCanvas ? element.width : 0);
    const height = this.height > 0 ? Math.round(this.height * ratio) : (isCanvas ? element.height : 0);
    return {
      width: Math.max(1, width),
      height: Math.max(1, height),
    };
  }

  /** Stop watching (the window listener and the observer). */
  dispose(): void {
    this.observer?.disconnect();
    this.observer = null;
    if (this.listening) {
      window.removeEventListener("resize", this.invalidate);
      window.visualViewport?.removeEventListener("resize", this.invalidate);
    }
    this.listening = false;
    this.element = null;
    this.physicalWidth = 0;
    this.physicalHeight = 0;
    this.stale = true;
  }

  /** Measure `element` from now on. */
  private watch(element: HTMLElement): void {
    this.element = element;
    this.physicalWidth = 0;
    this.physicalHeight = 0;
    this.stale = true;
    if (typeof ResizeObserver !== "undefined") {
      this.observer ??= new ResizeObserver(this.onResize);
      this.observer.disconnect();
      try {
        this.observer.observe(element, { box: "device-pixel-content-box" });
      } catch {
        // Browsers or test DOMs without device-pixel-content-box support fall back to content-box observation.
        this.observer.observe(element);
      }
    }

    if (!this.listening && typeof window !== "undefined") {
      window.addEventListener("resize", this.invalidate);
      window.visualViewport?.addEventListener("resize", this.invalidate);
      this.listening = true;
    }
  }
}
