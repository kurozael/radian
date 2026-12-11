// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { chooseLanguage, createBoot, formatBytes } from "./inline/boot-inline.ts";
import { BOOT_CONFIG_VERSION, type BootConfig, languagePreferenceKey } from "./boot-types.ts";
import { BootScreen } from "./boot-screen.ts";
import { LoadingScreen } from "./loading-screen.ts";
import { ServerList } from "./server-list.ts";
import { ProjectConfig } from "../core/project.ts";
import { AssetDownloads } from "../resources/downloads.ts";

(globalThis as { __vastBootTest?: boolean }).__vastBootTest = true;

/** A config like the build writes, two languages. */
function config(overrides: Partial<BootConfig> = {}): BootConfig {
  return {
    version: BOOT_CONFIG_VERSION,
    build: "test",
    project: { title: "Game", ident: "game", fullIdent: "org.game" },
    screen: {
      title: "#game.title",
      org: "Studio",
      logo: null,
      icon: null,
      background: null,
      eyebrow: "",
      headline: "#game.headline",
      body: "",
      font: "",
      publisher: { name: "Studio Ltd", logo: null, url: "https://studio.example" },
      colors: { background: "#000", text: "#fff", secondary: "#888", accent: "#0f0", accentDeep: "#060", card: "#111", danger: "#f00" },
    },
    phrases: {
      en: {
        "game.title": "The Game",
        "game.headline": "News",
        "boot.status.code": "Downloading Game Code",
        "boot.download.data": "Game Data",
        "boot.download.textures": "Textures",
        "boot.download.meshes": "Models",
        "boot.retry": "Retry",
        "boot.unit.mb": "MB",
        "boot.unit.kb": "KB",
        "boot.unit.gb": "GB",
        "boot.error.webgpu.title": "WebGPU Unavailable",
        "boot.files": "{Done} of {Total} files",
      },
      de: { "game.title": "Das Spiel", "boot.status.code": "Spielcode wird heruntergeladen" },
    },
    languages: ["de", "en"],
    defaultLanguage: "en",
    assets: "/assets/",
    packs: null,
    scripts: null,
    serviceWorker: null,
    ...overrides,
  };
}

afterEach(() => {
  document.body.innerHTML = "";
  delete (globalThis as { __vastBoot?: unknown }).__vastBoot;
  BootScreen.current = null;
  LoadingScreen.isVisible = false;
  AssetDownloads.reset();
});

describe("boot screen", () => {
  it("picks ?lang=, then the saved choice, then the platform's languages the project has, then the default", () => {
    const c = config();
    expect(chooseLanguage(c, "?lang=fr", ["de"])).toBe("fr");
    expect(chooseLanguage(c, "", ["de-AT", "en"])).toBe("de");
    expect(chooseLanguage(c, "", ["ja"])).toBe("en");
    // The language the player chose in the game's settings beats the browser's, but not an explicit ?lang=.
    expect(chooseLanguage(c, "", ["en"], "de")).toBe("de");
    expect(chooseLanguage(c, "?lang=en", ["de"], "de")).toBe("en");
    // A saved language the project no longer ships falls through to the platform's.
    expect(chooseLanguage(c, "", ["de"], "ja")).toBe("de");
  });

  it("starts in the saved language, else the desktop shell's locale ahead of the browser's languages", () => {
    const c = config();
    const shell = globalThis as { vastDesktop?: unknown };
    try {
      shell.vastDesktop = { isDesktop: true, locale: "de" };
      expect(createBoot(c, document.body).root.lang).toBe("de");
      localStorage.setItem(languagePreferenceKey(c.project.fullIdent), "en");
      expect(createBoot(c, document.body).root.lang).toBe("en");
    } finally {
      delete shell.vastDesktop;
      localStorage.removeItem(languagePreferenceKey(c.project.fullIdent));
    }
  });

  it("formats sizes in the player's language", () => {
    const phrase = (t: string) => ({ "boot.unit.mb": "MB", "boot.unit.kb": "KB", "boot.unit.gb": "GB" })[t] ?? t;
    expect(formatBytes(12_345_678, "en", phrase)).toBe("12.3 MB");
    expect(formatBytes(12_345_678, "de", phrase)).toBe("12,3 MB");
    expect(formatBytes(900, "en", phrase)).toBe("1 KB");
  });

  it("builds the screen from the config, draws views and errors, and hides", async () => {
    const boot = createBoot(config(), document.body);
    expect(boot.root.querySelector(".vb-title")?.textContent).toBe("The Game");
    expect(boot.root.querySelector(".vb-org")?.textContent).toBe("Studio");
    expect(boot.root.querySelector(".vb-headline")?.textContent).toBe("News");
    const credit = boot.root.querySelector("a.vb-publisher") as HTMLAnchorElement;
    expect(credit.href).toBe("https://studio.example/");
    expect(credit.rel).toContain("noopener");
    expect(credit.target).toBe("_blank");
    expect(credit.textContent).toBe("Studio Ltd");

    boot.render({ status: "Loading", detail: "a.prefab", fraction: 0.5, segments: [{ share: 3, fraction: 1, done: true }, { share: 1, fraction: 0.2, done: false }], bytes: 5_000_000, totalBytes: 10_000_000, mbps: 42, etaSeconds: 3, error: null, complete: false });
    expect(boot.root.querySelector(".vb-percent")?.textContent).toBe("50%");
    expect(boot.root.querySelectorAll(".vb-segment")).toHaveLength(2);
    expect(boot.root.querySelector(".vb-total")?.textContent).toBe("10.0 MB");
    expect((boot.root.querySelector(".vb-retry") as HTMLElement).hidden).toBe(true);

    let retried = false;
    boot.onRetry = () => (retried = true);
    // Ensure switching from an empty-detail indeterminate state into an error restores `.vb-detail` visibility.
    boot.render({ status: "Connecting", detail: "", fraction: null, segments: [], bytes: 0, totalBytes: 0, mbps: 0, etaSeconds: null, error: null, complete: false });
    boot.render({ status: "", detail: "", fraction: null, segments: [], bytes: 0, totalBytes: 0, mbps: 0, etaSeconds: null, complete: false, error: { kind: "network", title: "Connection Problem", message: "Try again", detail: "HTTP 503", retry: true } });
    expect(boot.root.classList.contains("vb-failed")).toBe(true);
    expect((boot.root.querySelector(".vb-detail") as HTMLElement).hidden).toBe(false);
    expect(boot.root.querySelector(".vb-detail")?.textContent).toBe("Try again");
    (boot.root.querySelector(".vb-retry") as HTMLButtonElement).click();
    expect(retried).toBe(true);

    await boot.hide();
    expect(document.getElementById("vast-boot")).toBeNull();
  });

  it("hands the screen to the engine, which draws LoadingScreen state and its downloads", async () => {
    const boot = createBoot(config(), document.body);
    (globalThis as { __vastBoot?: unknown }).__vastBoot = boot;
    const screen = BootScreen.attach()!;
    expect(LoadingScreen.isVisible).toBe(true);
    expect(screen.text("#game.title")).toBe("The Game");

    LoadingScreen.title = "#boot.status.code";
    expect(boot.root.querySelector(".vb-status")?.textContent).toBe("Downloading Game Code");
    const download = AssetDownloads.begin("models/ship.glb", 4000);
    download.progress(1000);
    const view = screen.view();
    expect(view.status).toBe("Downloading Game Code");
    expect(view.detail).toBe("Models");
    expect(view.detail).not.toContain(".glb");
    expect(view.fraction).toBeCloseTo(0.25);
    expect(view.totalBytes).toBe(4000);

    // Multiple files (including .mat materials) show friendly category + file progress, never raw file paths,
    // and render as one continuous segment (never gapped even when later categories finish before earlier ones).
    const matDownload = AssetDownloads.begin("materials/hull_rust.mat", 0);
    download.end();
    const multiView = screen.view();
    expect(multiView.detail).toBe("Game Data (1 of 2 files)");
    expect(multiView.detail).not.toContain(".mat");
    expect(multiView.segments).toEqual([{ share: 1, fraction: 0.99, done: false }]);
    expect(multiView.fraction).toBe(0.99);
    matDownload.end();

    LoadingScreen.fail({ kind: "webgpu", title: "#boot.error.webgpu.title", message: "plain message" });
    expect(screen.view().error).toMatchObject({ title: "WebGPU Unavailable", message: "plain message", retry: false });
    expect(boot.root.classList.contains("vb-failed")).toBe(true);
  });

  it("stops without WebGPU, advising the browser or, inside the desktop app, a driver update and restart", async () => {
    const phrases = { en: { "boot.error.webgpu.title": "WebGPU Unavailable", "boot.error.webgpu.message": "Use another browser", "boot.error.webgpu.desktop.message": "Restart the game" } };
    const detailAfterStart = async (): Promise<string | null | undefined> => {
      document.body.innerHTML = "";
      const boot = createBoot(config({ phrases }), document.body);
      boot.start();
      await Promise.resolve();
      return boot.root.querySelector(".vb-detail")?.textContent;
    };

    expect(await detailAfterStart()).toBe("Use another browser");
    (globalThis as { vastDesktop?: unknown }).vastDesktop = { isDesktop: true };
    try {
      expect(await detailAfterStart()).toBe("Restart the game");
    } finally {
      delete (globalThis as { vastDesktop?: unknown }).vastDesktop;
    }
  });

  it("probes requestAdapter before downloading the bundle and stops with Linux/desktop adapter guidance when no adapter is returned", async () => {
    const phrases = {
      en: {
        "boot.error.webgpu.title": "WebGPU Unavailable",
        "boot.error.adapter.message": "No adapter found",
        "boot.error.adapter.linux.message": "Linux Vulkan flags needed",
        "boot.error.adapter.desktop.message": "Desktop adapter missing",
      },
    };
    const scripts = [{ url: "/static/index.js", bytes: 5_000_000, kind: "chunk" as const }];
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const requestAdapter = vi.fn<() => Promise<unknown>>(async () => null);
    const prevGpu = Object.getOwnPropertyDescriptor(navigator, "gpu");
    const prevUa = Object.getOwnPropertyDescriptor(navigator, "userAgent");
    const prevPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");

    const flush = async () => {
      for (let i = 0; i < 6; i++)
        await Promise.resolve();
    };

    Object.defineProperty(navigator, "gpu", { value: { requestAdapter }, configurable: true });
    try {
      // Non-Linux browser: generic adapter message, zero bundle fetches.
      Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", configurable: true });
      Object.defineProperty(navigator, "platform", { value: "Win32", configurable: true });
      let boot = createBoot(config({ phrases, scripts }), document.body);
      boot.start();
      await flush();
      expect(requestAdapter).toHaveBeenCalledTimes(3);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(boot.root.classList.contains("vb-failed")).toBe(true);
      expect(boot.root.querySelector(".vb-detail")?.textContent).toBe("No adapter found");

      // Linux browser (e.g. Ubuntu + Brave): surfaces Linux Vulkan/WebGPU flag guidance, still zero bundle fetches.
      document.body.innerHTML = "";
      requestAdapter.mockClear();
      Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36", configurable: true });
      Object.defineProperty(navigator, "platform", { value: "Linux x86_64", configurable: true });
      boot = createBoot(config({ phrases, scripts }), document.body);
      boot.start();
      await flush();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(boot.root.querySelector(".vb-detail")?.textContent).toBe("Linux Vulkan flags needed");

      // Desktop shell: surfaces desktop message without browser flags.
      document.body.innerHTML = "";
      (globalThis as { vastDesktop?: unknown }).vastDesktop = { isDesktop: true };
      boot = createBoot(config({ phrases, scripts }), document.body);
      boot.start();
      await flush();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(boot.root.querySelector(".vb-detail")?.textContent).toBe("Desktop adapter missing");
      delete (globalThis as { vastDesktop?: unknown }).vastDesktop;

      // Fallback adapter on default requestAdapter() succeeds and proceeds to fetch the bundle.
      document.body.innerHTML = "";
      requestAdapter.mockReset();
      requestAdapter.mockImplementationOnce(async () => null).mockImplementationOnce(async () => ({ name: "iGPU" }));
      fetchSpy.mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
      boot = createBoot(config({ phrases, scripts }), document.body);
      boot.start();
      await flush();
      expect(requestAdapter).toHaveBeenCalledTimes(2);
      expect(fetchSpy).toHaveBeenCalledWith("/static/index.js");
      expect(boot.root.classList.contains("vb-failed")).toBe(false);
    } finally {
      delete (globalThis as { vastDesktop?: unknown }).vastDesktop;
      fetchSpy.mockRestore();
      if (prevGpu) Object.defineProperty(navigator, "gpu", prevGpu);
      else delete (navigator as { gpu?: unknown }).gpu;
      if (prevUa) Object.defineProperty(navigator, "userAgent", prevUa);
      if (prevPlatform) Object.defineProperty(navigator, "platform", prevPlatform);
    }
  });

  it("lists servers from ?server= and the project, published ones in builds, never http on an https page", () => {
    const project = ProjectConfig.parse({ Title: "Game", ServerList: { Servers: ["http://{host}:7777"], PublishedServers: ["https://play.example.com"] } });
    const params = new URLSearchParams("?server=http://localhost:7802/");
    expect(ServerList.addresses(project, params, "localhost")).toEqual(["http://localhost:7802", "http://localhost:7777"]);
    expect(ServerList.addresses(project, new URLSearchParams(), "game.example.com", [], { published: true, secure: true })).toEqual(["https://play.example.com"]);
    expect(ServerList.addresses(project, params, "game.example.com", ["https://{host}:7777"], { secure: true })).toEqual(["https://game.example.com:7777"]);
  });

  it("shows live elapsed time after 4 seconds on the same non-downloading step and resets when the stage advances", () => {
    let now = 1000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const phrases = {
        en: {
          "boot.status.connecting": "Connecting To Server",
          "boot.connecting.gathering": "Finding network route",
          "boot.connecting.signaling": "Contacting game server",
          "boot.connecting.detail_elapsed": "{Detail} ({Seconds}s)",
          "boot.connecting.still_working": "Still connecting ({Seconds}s)",
        },
      };
      const boot = createBoot(config({ phrases }), document.body);
      (globalThis as { __vastBoot?: unknown }).__vastBoot = boot;
      const screen = BootScreen.attach()!;

      LoadingScreen.title = "#boot.status.connecting";
      LoadingScreen.subtitle = "#boot.connecting.gathering";
      LoadingScreen.stepFraction = 0.58;
      expect(screen.view()).toMatchObject({ status: "Connecting To Server", detail: "Finding network route", fraction: 0.58 });

      now = 4500;
      expect(screen.view().detail).toBe("Finding network route");

      now = 6200;
      expect(screen.view().detail).toBe("Finding network route (5s)");

      // Moving to the next sub-stage resets the elapsed timer immediately.
      LoadingScreen.subtitle = "#boot.connecting.signaling";
      LoadingScreen.stepFraction = 0.72;
      expect(screen.view()).toMatchObject({ detail: "Contacting game server", fraction: 0.72 });

      // When a stage has no subtitle, falls back to still_working after 4s.
      LoadingScreen.subtitle = "";
      expect(screen.view().detail).toBe("");
      now = 11_500;
      expect(screen.view().detail).toBe("Still connecting (5s)");
    } finally {
      nowSpy.mockRestore();
    }
  });
});
