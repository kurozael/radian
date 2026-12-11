// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Fullscreen } from "./fullscreen.ts";

describe("Fullscreen", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("bumps changeCount and dispatches resize on browser fullscreenchange and settled timers", () => {
    vi.useFakeTimers();
    const resizes: Event[] = [];
    const onResize = (event: Event) => resizes.push(event);
    window.addEventListener("resize", onResize);

    // Ensure the fullscreenchange listener is attached.
    const before = Fullscreen.changeCount;
    document.dispatchEvent(new Event("fullscreenchange"));

    const afterImmediate = Fullscreen.changeCount;
    expect(afterImmediate).toBeGreaterThan(before);
    expect(resizes.length).toBeGreaterThanOrEqual(1);

    // Advance past both follow-up settle timers (150ms and 400ms).
    vi.advanceTimersByTime(450);
    expect(Fullscreen.changeCount).toBeGreaterThan(afterImmediate);
    expect(resizes.length).toBeGreaterThanOrEqual(3);

    window.removeEventListener("resize", onResize);
  });
});
