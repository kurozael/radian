import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadBundledDesktopConfig, parseDesktopArgs, resolveLinuxGpuSwitches } from "./config.ts";

describe("Desktop Linux GPU & Wayland switches", () => {
  it("enables hardware Vulkan (ignoring GPU blocklist) and defaults to X11/XWayland unless native Wayland or ozone-platform is requested", () => {
    expect(resolveLinuxGpuSwitches([])).toEqual([
      ["ignore-gpu-blocklist"],
      ["enable-features", "Vulkan"],
      ["ozone-platform", "x11"],
    ]);
    expect(resolveLinuxGpuSwitches(["--native-wayland"])).toEqual([
      ["ignore-gpu-blocklist"],
      ["enable-features", "Vulkan"],
    ]);
    expect(resolveLinuxGpuSwitches([], { VAST_NATIVE_WAYLAND: "1" })).toEqual([
      ["ignore-gpu-blocklist"],
      ["enable-features", "Vulkan"],
    ]);
    expect(resolveLinuxGpuSwitches(["--ozone-platform=wayland"])).toEqual([
      ["ignore-gpu-blocklist"],
      ["enable-features", "Vulkan"],
    ]);
  });
});

describe("Desktop config distribution modes", () => {
  it("parses --msstore flag and VAST_MSSTORE_MODE environment variable", () => {
    expect(parseDesktopArgs(["--msstore"]).msStoreMode).toBe(true);
    expect(parseDesktopArgs([], { VAST_MSSTORE_MODE: "1" }).msStoreMode).toBe(true);
    expect(parseDesktopArgs([], { VAST_MSSTORE_MODE: "true" }).msStoreMode).toBe(true);
    expect(parseDesktopArgs([]).msStoreMode).toBe(false);
  });

  it("loads msstore distribution from bundled desktop-config.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "vast-desktop-cfg-"));
    try {
      const file = join(dir, "desktop-config.json");
      writeFileSync(
        file,
        JSON.stringify({
          title: "Vast",
          distribution: "msstore",
          authScheme: "vast",
        }),
        "utf8",
      );
      expect(loadBundledDesktopConfig(file)).toEqual({
        title: "Vast",
        distribution: "msstore",
        authScheme: "vast",
        updateUrl: undefined,
        steamAppId: undefined,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
