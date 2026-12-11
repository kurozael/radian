import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  defaultDesktopSettings,
  loadBundledDesktopConfig,
  loadDesktopSettings,
  parseDesktopArgs,
  readProjectTitle,
  saveDesktopSettings,
} from "./config.ts";
import { findAuthDeepLink, isAllowedExternalUrl, mimeTypeFor, parseAuthDeepLink, resolveAppFile } from "./protocol.ts";
import { isPermittedRequest, isSameAppOrigin } from "./protocol.ts";

describe("desktop protocol resolution", () => {
  let root: string;

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "vast-desktop-test-"));
    mkdirSync(path.join(root, "assets"), { recursive: true });
    writeFileSync(path.join(root, "index.html"), "<!doctype html><html></html>");
    writeFileSync(path.join(root, "assets", "app.js"), "console.log(1);");
    writeFileSync(path.join(root, "assets", "kernel.wasm"), new Uint8Array([0, 97, 115, 109]));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("resolves index.html, static assets and SPA routes inside the client root", () => {
    expect(resolveAppFile(root, "/")).toEqual({
      filePath: path.join(root, "index.html"),
      contentType: "text/html; charset=utf-8",
    });
    expect(resolveAppFile(root, "/assets/app.js")).toEqual({
      filePath: path.join(root, "assets", "app.js"),
      contentType: "text/javascript; charset=utf-8",
    });
    expect(resolveAppFile(root, "/assets/kernel.wasm")?.contentType).toBe("application/wasm");
    expect(resolveAppFile(root, "/play/haven")?.filePath).toBe(path.join(root, "index.html"));
    expect(resolveAppFile(root, "/assets/missing.png")).toBeNull();
  });

  it("blocks path traversal and malformed URLs", () => {
    expect(resolveAppFile(root, "/../package.json")).toBeNull();
    expect(resolveAppFile(root, "/%2e%2e/package.json")).toBeNull();
    expect(resolveAppFile(root, "/assets/app.js%00.png")).toBeNull();
    expect(resolveAppFile(root, "/%E0%A4%A")).toBeNull();
  });

  it("returns expected MIME types and restricts external links to http(s)", () => {
    expect(mimeTypeFor("ship.glb")).toBe("model/gltf-binary");
    expect(mimeTypeFor("tex.ktx2")).toBe("image/ktx2");
    expect(mimeTypeFor("unknown.xyz")).toBe("application/octet-stream");
    expect(isAllowedExternalUrl("https://checkout.stripe.com/c/pay/cs_123")).toBe(true);
    expect(isAllowedExternalUrl("http://127.0.0.1:3000/login")).toBe(true);
    expect(isAllowedExternalUrl("file:///C:/Windows/win.ini")).toBe(false);
    expect(isAllowedExternalUrl("javascript:alert(1)")).toBe(false);
  });

  it("parses valid vast://auth deep links and rejects malformed ones", () => {
    expect(parseAuthDeepLink("vast://auth?code=AbCdEfGhIjKlMnOpQrStUvWxYz012345")).toEqual({
      code: "AbCdEfGhIjKlMnOpQrStUvWxYz012345",
    });
    expect(parseAuthDeepLink("vast://auth?error=steam_failed")).toEqual({
      error: "steam_failed",
    });
    expect(parseAuthDeepLink("vast://other?code=AbCdEfGhIjKlMnOpQrStUvWxYz012345")).toBeNull();
    expect(parseAuthDeepLink("https://vastmmo.com/auth?code=AbCdEfGhIjKlMnOpQrStUvWxYz012345")).toBeNull();
    expect(parseAuthDeepLink("vast://auth?code=short")).toBeNull();
    expect(findAuthDeepLink(["--flag", "vast://auth?code=1234567890abcdef12345678"])).toEqual({
      code: "1234567890abcdef12345678",
    });
  });
});

describe("desktop launch options and settings", () => {
  it("defaults to uncapped FPS (vsync off) and fullscreen on", () => {
    expect(defaultDesktopSettings()).toEqual({
      vsync: false,
      fullscreen: true,
      displayMode: "fullscreen",
      width: 1600,
      height: 900,
    });
  });

  it("parses CLI flags and env defaults cleanly", () => {
    const opts = parseDesktopArgs(
      ["--dev-url", "http://127.0.0.1:5173", "--server=http://127.0.0.1:7777", "--update-url=https://play.example.com/", "--skip-update", "--vsync=1", "--windowed", "--devtools", "--multi"],
      {},
    );
    expect(opts).toEqual({
      devUrl: "http://127.0.0.1:5173",
      clientDir: null,
      updateUrl: "https://play.example.com",
      skipUpdate: true,
      serverUrl: "http://127.0.0.1:7777",
      vsyncOverride: true,
      fullscreenOverride: false,
      displayModeOverride: "windowed",
      devTools: true,
      allowMulti: true,
      projectPath: null,
      steamMode: false,
      msStoreMode: false,
      steamAppId: null,
      steamDirectCompositionOverride: null,
    });

    const borderless = parseDesktopArgs(["--borderless"], {});
    expect(borderless.displayModeOverride).toBe("borderless");
    expect(borderless.fullscreenOverride).toBe(true);
  });

  it("round-trips saved desktop settings, project titles and bundled config", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vast-desktop-cfg-"));
    try {
      const settingsFile = path.join(dir, "settings.json");
      expect(loadDesktopSettings(settingsFile)).toEqual(defaultDesktopSettings());
      saveDesktopSettings(settingsFile, { vsync: true, fullscreen: false, displayMode: "windowed", width: 1920, height: 1080 });
      expect(loadDesktopSettings(settingsFile)).toEqual({ vsync: true, fullscreen: false, displayMode: "windowed", width: 1920, height: 1080 });

      // Legacy settings file without explicit displayMode defaults to fullscreen on Steam builds.
      writeFileSync(settingsFile, JSON.stringify({ vsync: false, fullscreen: false, width: 1600, height: 900 }));
      expect(loadDesktopSettings(settingsFile, { preferFullscreenIfUnset: true }).displayMode).toBe("fullscreen");
      expect(loadDesktopSettings(settingsFile).displayMode).toBe("windowed");

      const projectFile = path.join(dir, "game.project.json");
      writeFileSync(projectFile, JSON.stringify({ title: "Vast Frontier" }));
      expect(readProjectTitle(projectFile)).toBe("Vast Frontier");

      const bundledFile = path.join(dir, "desktop-config.json");
      writeFileSync(bundledFile, JSON.stringify({ title: "Vast", updateUrl: "https://play.example.com///", authScheme: "Vast" }));
      expect(loadBundledDesktopConfig(bundledFile)).toEqual({
        title: "Vast",
        updateUrl: "https://play.example.com",
        authScheme: "vast",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("isSameAppOrigin", () => {
  it("matches only the app scheme and host, never the other opaque-origin schemes", () => {
    expect(isSameAppOrigin("vast-app://app/", "vast-app://app/")).toBe(true);
    expect(isSameAppOrigin("vast-app://app/play?server=x", "vast-app://app/")).toBe(true);
    expect(isSameAppOrigin("vast-app://APP/", "vast-app://app/")).toBe(true);
    expect(isSameAppOrigin("vast-app://launcher/", "vast-app://app/")).toBe(false);
    // Node gives these the same opaque origin "null" as the app scheme.
    expect(isSameAppOrigin("file:///C:/Windows/win.ini", "vast-app://app/")).toBe(false);
    expect(isSameAppOrigin("data:text/html,<script>alert(1)</script>", "vast-app://app/")).toBe(false);
    expect(isSameAppOrigin("javascript:alert(1)", "vast-app://app/")).toBe(false);
    expect(isSameAppOrigin("https://evil.test/", "vast-app://app/")).toBe(false);
    expect(isSameAppOrigin("not a url", "vast-app://app/")).toBe(false);
    // A dev server URL compares as a normal web origin.
    expect(isSameAppOrigin("http://127.0.0.1:5173/play", "http://127.0.0.1:5173")).toBe(true);
    expect(isSameAppOrigin("http://127.0.0.1:5174/", "http://127.0.0.1:5173")).toBe(false);
    expect(isSameAppOrigin("file:///x", "http://127.0.0.1:5173")).toBe(false);
  });
});

describe("isPermittedRequest", () => {
  const app = "vast-app://app/";

  it("grants the game's own origin the microphone, pointer lock, fullscreen and the clipboard", () => {
    expect(isPermittedRequest(`${app}/`, app, "media", { mediaTypes: ["audio"] })).toBe(true);
    expect(isPermittedRequest(`${app}/play`, app, "pointerLock", undefined)).toBe(true);
    expect(isPermittedRequest(`${app}/`, app, "fullscreen", undefined)).toBe(true);
    expect(isPermittedRequest(`${app}/`, app, "clipboard-read", undefined)).toBe(true);
  });

  it("refuses the camera, other permissions and other origins", () => {
    expect(isPermittedRequest(`${app}/`, app, "media", { mediaTypes: ["video"] })).toBe(false);
    expect(isPermittedRequest(`${app}/`, app, "media", { mediaTypes: ["audio", "video"] })).toBe(false);
    expect(isPermittedRequest(`${app}/`, app, "geolocation", undefined)).toBe(false);
    expect(isPermittedRequest(`${app}/`, app, "notifications", undefined)).toBe(false);
    expect(isPermittedRequest(`${app}/`, app, "hid", undefined)).toBe(false);
    expect(isPermittedRequest("https://evil.test/", app, "media", { mediaTypes: ["audio"] })).toBe(false);
    expect(isPermittedRequest("not a url", app, "media", undefined)).toBe(false);
  });
});
