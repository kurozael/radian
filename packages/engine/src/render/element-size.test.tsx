// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { ElementSize } from "./element-size.ts";

const originalResizeObserver = globalThis.ResizeObserver;
const originalDpr = Object.getOwnPropertyDescriptor(globalThis, "devicePixelRatio");

afterEach(() => {
  globalThis.ResizeObserver = originalResizeObserver;
  if (originalDpr)
    Object.defineProperty(globalThis, "devicePixelRatio", originalDpr);
});

describe("ElementSize devicePixelContentBoxSize", () => {
  it("produces exact 2560x1440 at 150% DPI instead of 2561x1440 and scales with renderScale / maxPixelRatio", () => {
    let observerCallback: ResizeObserverCallback | null = null;
    let observedOptions: ResizeObserverOptions | undefined;

    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallback = cb;
      }
      observe(_target: Element, options?: ResizeObserverOptions): void {
        observedOptions = options;
      }
      disconnect(): void {}
      unobserve(): void {}
    }

    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    Object.defineProperty(globalThis, "devicePixelRatio", { configurable: true, value: 1.5 });

    const canvas = document.createElement("canvas");
    document.body.append(canvas);
    Object.defineProperty(canvas, "clientWidth", { configurable: true, value: 1707 });
    Object.defineProperty(canvas, "clientHeight", { configurable: true, value: 960 });

    const size = new ElementSize();
    try {
      // Before ResizeObserver fires, falls back to clientSize * dpr (1707 * 1.5 -> 2561).
      expect(size.physicalSize(canvas, 2, 1)).toEqual({ width: 2561, height: 1440 });
      expect(observedOptions).toEqual({ box: "device-pixel-content-box" });
      expect(size.hasPhysicalSize).toBe(false);

      // Once ResizeObserver delivers devicePixelContentBoxSize, returns exact 2560x1440.
      observerCallback!(
        [{ devicePixelContentBoxSize: [{ inlineSize: 2560, blockSize: 1440 }] } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(size.hasPhysicalSize).toBe(true);
      expect(size.physicalSize(canvas, 2, 1)).toEqual({ width: 2560, height: 1440 });
      expect(size.physicalSize(canvas, 2, 0.75)).toEqual({ width: 1920, height: 1080 });
      // Clamping maxPixelRatio below dpr (e.g. 1.0 on 1.5x display) scales down from exact physical pixels.
      expect(size.physicalSize(canvas, 1, 1)).toEqual({ width: 1707, height: 960 });
    } finally {
      size.dispose();
      canvas.remove();
    }
  });

  it("falls back cleanly when ResizeObserver throws on device-pixel-content-box", () => {
    let fallbackCalled = false;
    class LegacyResizeObserver {
      constructor(_cb: ResizeObserverCallback) {}
      observe(_target: Element, options?: ResizeObserverOptions): void {
        if (options?.box === "device-pixel-content-box")
          throw new TypeError("Unsupported box");
        fallbackCalled = true;
      }
      disconnect(): void {}
      unobserve(): void {}
    }

    globalThis.ResizeObserver = LegacyResizeObserver as unknown as typeof ResizeObserver;
    Object.defineProperty(globalThis, "devicePixelRatio", { configurable: true, value: 1 });

    const canvas = document.createElement("canvas");
    document.body.append(canvas);
    Object.defineProperty(canvas, "clientWidth", { configurable: true, value: 1920 });
    Object.defineProperty(canvas, "clientHeight", { configurable: true, value: 1080 });

    const size = new ElementSize();
    try {
      expect(size.physicalSize(canvas, 2, 1)).toEqual({ width: 1920, height: 1080 });
      expect(fallbackCalled).toBe(true);
      expect(size.hasPhysicalSize).toBe(false);
    } finally {
      size.dispose();
      canvas.remove();
    }
  });

  it("preserves exact devicePixelContentBoxSize when window.resize fires after ResizeObserver", () => {
    let observerCallback: ResizeObserverCallback | null = null;
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallback = cb;
      }
      observe(): void {}
      disconnect(): void {}
      unobserve(): void {}
    }

    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    Object.defineProperty(globalThis, "devicePixelRatio", { configurable: true, value: 1.5 });

    const canvas = document.createElement("canvas");
    document.body.append(canvas);
    let cssW = 1000;
    let cssH = 600;
    Object.defineProperty(canvas, "clientWidth", { configurable: true, get: () => cssW });
    Object.defineProperty(canvas, "clientHeight", { configurable: true, get: () => cssH });

    const size = new ElementSize();
    try {
      expect(size.physicalSize(canvas, 2, 1)).toEqual({ width: 1500, height: 900 });
      observerCallback!(
        [{ devicePixelContentBoxSize: [{ inlineSize: 1500, blockSize: 900 }] } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(size.physicalSize(canvas, 2, 1)).toEqual({ width: 1500, height: 900 });

      // Resize to 1707x960 CSS (exact 2560x1440 physical at 150% DPI):
      // ResizeObserver delivers 2560x1440 FIRST, then window.resize fires BEFORE next physicalSize().
      cssW = 1707;
      cssH = 960;
      observerCallback!(
        [{ devicePixelContentBoxSize: [{ inlineSize: 2560, blockSize: 1440 }] } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      window.dispatchEvent(new Event("resize"));

      // Must keep exact 2560x1440 rather than dropping to 1707 * 1.5 = 2561.
      expect(size.hasPhysicalSize).toBe(true);
      expect(size.physicalSize(canvas, 2, 1)).toEqual({ width: 2560, height: 1440 });

      // Conversely, when window.resize fires BEFORE ResizeObserver updates, stale physical size is dropped.
      cssW = 1280;
      cssH = 720;
      window.dispatchEvent(new Event("resize"));
      expect(size.physicalSize(canvas, 2, 1)).toEqual({ width: 1920, height: 1080 });
      expect(size.hasPhysicalSize).toBe(false);
    } finally {
      size.dispose();
      canvas.remove();
    }
  });

  it("does not multiply detached canvas backing-store pixels by dpr or grow geometrically", () => {
    Object.defineProperty(globalThis, "devicePixelRatio", { configurable: true, value: 2 });

    const canvas = document.createElement("canvas");
    canvas.width = 640;
    canvas.height = 360;
    Object.defineProperty(canvas, "clientWidth", { configurable: true, value: 0 });
    Object.defineProperty(canvas, "clientHeight", { configurable: true, value: 0 });

    const size = new ElementSize();
    try {
      for (let i = 0; i < 4; i++) {
        const phys = size.physicalSize(canvas, 2, 1.5);
        expect(phys).toEqual({ width: 640, height: 360 });
        canvas.width = phys.width;
        canvas.height = phys.height;
      }
    } finally {
      size.dispose();
    }
  });
});
