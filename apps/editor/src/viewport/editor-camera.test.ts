import { describe, expect, it } from "vitest";
import { BBox, Vector3 } from "@radianengine/engine";
import { DEFAULT_FLY_SPEED, EditorCamera, MAX_FLY_SPEED, MIN_FLY_SPEED, formatCameraSpeed } from "./editor-camera.ts";

describe("EditorCamera fly speed", () => {
  it("clamps speed to valid bounds and notifies listeners on change", () => {
    const camera = new EditorCamera();
    const observed: number[] = [];
    camera.onSpeedChange = (s) => observed.push(s);

    expect(camera.speed).toBe(DEFAULT_FLY_SPEED);

    camera.speed = 5;
    expect(camera.speed).toBe(MIN_FLY_SPEED);

    camera.speed = 999_999;
    expect(camera.speed).toBe(MAX_FLY_SPEED);

    // Repeating the same clamped value should not trigger duplicate notifications.
    camera.speed = MAX_FLY_SPEED + 50;
    expect(observed).toEqual([MIN_FLY_SPEED, MAX_FLY_SPEED]);

    // Non-finite inputs are ignored.
    camera.speed = Number.NaN;
    expect(camera.speed).toBe(MAX_FLY_SPEED);
  });

  it("adjusts fly speed on wheel while flying and updates on frame", () => {
    const camera = new EditorCamera();
    const observed: number[] = [];
    camera.onSpeedChange = (s) => observed.push(s);

    // Enter fly mode via right mouse button.
    expect(camera.pointerDown({ button: 2, clientX: 0, clientY: 0, altKey: false } as PointerEvent)).toBe(true);
    camera.wheel({ deltaY: -100 } as WheelEvent);
    expect(camera.speed).toBeCloseTo(DEFAULT_FLY_SPEED * 1.2, 4);
    expect(observed).toHaveLength(1);

    camera.pointerUp();
    camera.frame(BBox.fromPositionAndSize(Vector3.zero, 2000));
    expect(camera.speed).toBeGreaterThan(DEFAULT_FLY_SPEED);
    expect(observed).toHaveLength(2);
  });

  it("formats compact fly-speed readouts cleanly", () => {
    expect(formatCameraSpeed(20)).toBe("20");
    expect(formatCameraSpeed(800)).toBe("800");
    expect(formatCameraSpeed(1000)).toBe("1k");
    expect(formatCameraSpeed(2500)).toBe("2.5k");
    expect(formatCameraSpeed(10_000)).toBe("10k");
    expect(formatCameraSpeed(50_000)).toBe("50k");
  });
});
