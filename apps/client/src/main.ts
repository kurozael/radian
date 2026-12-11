import "./style.css";
// Every font in the project's assets, registered under its internal family name like the engine does.
import "virtual:vast-ui-fonts";
// The project's shared and client code; evaluating it registers the game's types (and its systems, which
// every Scene created afterwards gets).
import { code, project } from "virtual:vast-project";
import {
  AssetDownloads,
  FrameLimiter,
  FrameStats,
  Fullscreen,
  BootScreen,
  CONTENT_INSTALL_VERSION,
  ContentInstall,
  InstallStorageError,
  ConsoleSystem,
  FileSystem,
  HttpAssetProvider,
  Input,
  Language,
  LoadingScreen,
  Log,
  Material,
  MeshStats,
  PageParams,
  Physics,
  PrefabFile,
  ProjectSettings,
  Renderer,
  RenderingSettings,
  ResourceLibrary,
  Scene,
  SceneFile,
  UISystem,
  WebGPUUnavailableError,
  desktopBridge,
  detectMobileProfile,
  loadSceneJson,
  type ClientSession,
  type ContentInstallList,
  type InputAction,
} from "@radianengine/engine/client";
import { buildDemoScene } from "./demo-scene.ts";

/**
 * Whether this page honours developer overrides: a `vite dev` page, or a build made with `VITE_VAST_DEV_OVERRIDES=1`.
 * Both are build-time constants, so a published build without the flag drops the sample pages from its bundle too.
 */
const DEVELOPER_BUILD = import.meta.env.DEV || import.meta.env.VITE_VAST_DEV_OVERRIDES === "1";

/** The page's parameters, without `?server=`, `?assets=` and the sample pages on a published build (PageParams). */
const params = (() => {
  const filtered = PageParams.filter(new URLSearchParams(location.search), { developer: DEVELOPER_BUILD });
  if (filtered.ignored.length > 0)
    Log.warning(`Ignoring ?${filtered.ignored.join(", ?")}: this build has no developer overrides`);

  return filtered.params;
})();
const ui = document.getElementById("ui")!;
const canvas = document.getElementById("game") as HTMLCanvasElement;

/**
 * The boot error explanation for `#<token>.message`: inside the desktop app it is `#<token>.desktop.message`, since
 * there is no browser to switch or page to reload there, only drivers to update and the game to restart. On desktop
 * Linux browsers, adapter failures also surface Vulkan/WebGPU flag guidance when localized phrases include it.
 */
function bootErrorMessage(token: string): string {
  if (desktopBridge() !== null)
    return `#${token}.desktop.message`;
  if (token === "boot.error.adapter" && typeof navigator !== "undefined") {
    const ua = navigator.userAgent || "";
    const platform = navigator.platform || "";
    if (/linux/i.test(`${platform} ${ua}`) && !/android/i.test(ua)) {
      const linuxToken = `#${token}.linux.message`;
      if (bootScreen && bootScreen.text(linuxToken) !== linuxToken)
        return linuxToken;
    }
  }
  return `#${token}.message`;
}

/** Replace the page with an error panel, with a reload button and optional diagnostic detail. */
function showFatal(title: string, message: string, reloadLabel?: string, detail?: string): void {
  ui.innerHTML = "";
  const wrapper = document.createElement("div");
  wrapper.className = "fatal";
  const box = document.createElement("div");
  const heading = document.createElement("h1");
  heading.textContent = title;
  const body = document.createElement("p");
  body.textContent = message;
  box.append(heading, body);
  if (detail) {
    const pre = document.createElement("pre");
    pre.className = "fatal-detail";
    pre.textContent = detail;
    box.append(pre);
  }
  if (reloadLabel) {
    const reload = document.createElement("button");
    reload.type = "button";
    reload.textContent = reloadLabel;
    reload.addEventListener("click", () => location.reload());
    box.append(reload);
  }
  wrapper.append(box);
  ui.append(wrapper);
}

/**
 * A lost WebGPU device (driver reset, GPU removed, the browser reclaiming it) stops the renderer for good: it skips
 * every frame from then on, so the player would sit on a frozen image while the game keeps running underneath.
 * Say what happened and offer a reload. `destroyed` is the page tearing the device down itself.
 */
function watchDeviceLoss(renderer: Renderer): void {
  void renderer.gpu.device.lost.then((info) => {
    if (info.reason === "destroyed")
      return;
    const adapterInfo = (renderer.gpu.adapter as GPUAdapter & { info?: GPUAdapterInfo }).info;
    const gpuLabel = [adapterInfo?.vendor, adapterInfo?.architecture, adapterInfo?.description].filter(Boolean).join(" / ");
    const features = [...renderer.gpu.device.features].sort().join(", ");
    const detailLines = [
      `reason: ${info.reason || "unknown"}${info.message ? ` (${info.message})` : ""}`,
      gpuLabel ? `adapter: ${gpuLabel}` : "",
      renderer.gpu.stage ? `stage: ${renderer.gpu.stage}` : "",
      features ? `features: ${features}` : "",
      renderer.gpu.lastError ? `last error: ${renderer.gpu.lastError}` : "",
    ].filter(Boolean);
    const detail = detailLines.join("\n");
    Log.error(`WebGPU device lost (${info.reason}): ${info.message}${gpuLabel ? ` [${gpuLabel}]` : ""}`);
    const phrase = (token: string, fallback: string) => bootScreen?.text(`#${token}`) ?? fallback;
    showFatal(
      phrase("boot.error.gpu_lost.title", "Graphics Device Lost"),
      phrase("boot.error.gpu_lost.message", "The graphics driver was reset or the device was removed, so the game cannot keep drawing. Reload to continue."),
      phrase("boot.reload", "Reload"),
      detail,
    );
  });
}

/** Use the project's input actions (`config/input.json`, imported from the engine Input.config) when present. */
async function loadInputConfig(): Promise<void> {
  try {
    const config = await ResourceLibrary.readJson<{ Actions?: InputAction[] }>("config/input.json");
    Input.loadConfig(config);
  } catch {
    // The engine's built-in defaults apply.
  }
}

/** Load a scene file into `scene`, returning false when it cannot be read. */
async function loadScene(scene: Scene, path: string): Promise<boolean> {
  const file = await SceneFile.load(path).ready;
  if (!file.isLoaded || !file.json) {
    Log.warning(`Scene ${path} could not be loaded`);
    return false;
  }

  loadSceneJson(scene, file.json);
  await scene.finishLoading();
  return true;
}

/**
 * Decide what runs, in order: `?offline` (or `?prefab=`) builds the engine's renderer sample, `?scene=`
 * loads a scene file locally, otherwise the project's client entry starts the game. When the entry is
 * missing or fails to start (no server), the project's startup scene loads instead.
 */
async function startGame(scene: Scene, renderer: Renderer): Promise<{ session: ClientSession | null; sample: boolean }> {
  // The samples exist on developer pages and builds only (the constant keeps their modules out of a published bundle).
  if (DEVELOPER_BUILD) {
    // `?ui`: the UI runtime gallery (controls, ScenePanel, WorldPanel and hand-ported Vast panels).
    if (params.has("ui")) {
      const { buildUiGallery } = await import("./ui-gallery/gallery.tsx");
      await buildUiGallery(scene, ui, params);
      return { session: null, sample: true };
    }

    // `?physics`: the engine's physics sample (falling boxes on a plane).
    if (params.has("physics")) {
      const { buildPhysicsDemo } = await import("./physics-demo.ts");
      await buildPhysicsDemo(scene, ui);
      return { session: null, sample: true };
    }

    // `?audio`: the audio sample (every sound event in 2D and 3D, a moving emitter, music crossfades, mixer levels).
    if (params.has("audio")) {
      const { buildAudioDemo } = await import("./audio-demo.ts");
      await buildAudioDemo(scene, ui);
      return { session: null, sample: true };
    }

    if (params.has("offline") || params.has("prefab")) {
      await buildDemoScene(scene, { prefab: params.get("prefab") });
      return { session: null, sample: true };
    }

    const scenePath = params.get("scene");
    if (scenePath && (await loadScene(scene, scenePath)))
      return { session: null, sample: false };
  }

  const entry = code.client?.default;
  if (entry?.start) {
    try {
      const session = await entry.start({ scene, project, renderer, params, ui });
      if (session)
        return { session, sample: false };
    } catch (error) {
      Log.error(`${project.title} failed to start`, error);
      scene.clear();
    }
  }

  const startup = project.startupScene;
  if (startup && (await loadScene(scene, startup)))
    return { session: null, sample: false };

  await buildDemoScene(scene, {});
  return { session: null, sample: true };
}

/**
 * Download the game's data: the published build's asset packs (prefabs, data files, descriptors, both manifests and
 * the phrases in one or two requests), then the manifest, every prefab and every data file. Gameplay reads prefabs
 * synchronously (engine `GameObject.GetPrefab`) and data files through `FileSystem.Mounted`, so all of them are resident
 * before the game starts; models and textures stream in as they are drawn.
 */
async function loadGameData(provider: HttpAssetProvider, language: string): Promise<void> {
  await loadPacks(provider, language);
  await ResourceLibrary.ensureManifest();
  await Promise.all([
    ResourceLibrary.preload(PrefabFile, ResourceLibrary.manifest.filter((path) => path.endsWith(".prefab"))),
    FileSystem.preloadMounted(ResourceLibrary.manifest.filter((path) => path.endsWith(".json") && !path.startsWith("localization/"))),
  ]);
}

/**
 * Compile every pipeline the game can draw with (each registered shader in the passes it is drawn in, the combo
 * variants the project's materials select, the engine's own passes) while the boot screen is up, which waits for it,
 * so nothing compiles the first time it comes into view in play: undocking into a station's lights, the first
 * explosion, a system with another sky (Renderer.warmPipelines).
 */
async function warmContentPipelines(renderer: Renderer): Promise<void> {
  const paths = ResourceLibrary.manifest.filter((path) => path.endsWith(".mat"));
  const materials = await ResourceLibrary.preload(Material, paths).catch((error: unknown) => {
    Log.warning("Materials failed to load for pipeline warming", error);
    return [] as Material[];
  });
  await renderer.warmPipelines(materials);
}

/** The published build's asset packs (the boot pack and the player's language), loaded once. */
let packsLoad: Promise<void> | null = null;

/** Download the build's packs once; a failed load is tried again by the next call. */
function loadPacks(provider: HttpAssetProvider, language: string): Promise<void> {
  const packs = bootScreen?.config.packs;
  if (!packs) {
    ResourceLibrary.setProvider(provider);
    return Promise.resolve();
  }

  packsLoad ??= (async () => {
    const loads: Promise<number>[] = [];
    if (packs.boot)
      loads.push(provider.loadPack(packs.boot.url, packs.boot.bytes));
    const own = packs.languages[language];
    if (own)
      loads.push(provider.loadPack(own.url, own.bytes));
    await Promise.all(loads);
    // Only now: loads started at import (module-level `Material.load`) and the audio index wait for a provider, and
    // should find their files in the packs rather than fetch them one by one.
    ResourceLibrary.setProvider(provider);
  })().catch((error: unknown) => {
    packsLoad = null;
    throw error;
  });

  return packsLoad;
}

/**
 * Published builds: download every file the game can fetch into the service worker's cache before play (the content
 * install, like a launcher's update step), so nothing streams in once the game starts. A later visit downloads only
 * files whose content changed, and a closed tab resumes where it stopped. Failures and a full disk show an error with
 * Retry rather than starting with files missing. `?install=0` skips it (debugging).
 */
async function installContent(provider: HttpAssetProvider): Promise<void> {
  const install = bootScreen?.config.install;
  if (!install || params.get("install") === "0")
    return;

  // Desktop shells (`vast-app://`) already sync and verify every published file onto local disk before launching
  // the game window, and browser Cache Storage only supports http(s) schemes.
  if (location.protocol !== "http:" && location.protocol !== "https:") {
    ContentInstall.complete = true;
    return;
  }

  for (;;) {
    try {
      LoadingScreen.title = "#boot.status.install";
      const url = new URL(install.url, document.baseURI).href;
      const { body } = await AssetDownloads.fetch(url, install.url.slice(install.url.lastIndexOf("/") + 1), install.bytes);
      const list = JSON.parse(new TextDecoder().decode(body)) as ContentInstallList;
      if (list.version !== CONTENT_INSTALL_VERSION) {
        Log.warning(`Content install list version ${list.version} is not ${CONTENT_INSTALL_VERSION}: streaming files instead`);
        return;
      }

      const files = ContentInstall.files(list, (path) => provider.url(path), document.baseURI);
      // The small print counts files and names the one coming down: "12 of 1138 files, gun.png".
      let total = 0;
      await ContentInstall.run(files, list.cache, {
        onPlan: (plan) => {
          total = plan.files;
          LoadingScreen.title = plan.updating && plan.files > 0 ? "#boot.status.update" : "#boot.status.install";
        },
        onFile: () => {
          const count = bootScreen?.text("#boot.files", { Done: ContentInstall.stats?.downloadedFiles ?? 0, Total: total }) ?? "";
          LoadingScreen.subtitle = count;
        },
      });
      LoadingScreen.subtitle = "";
      return;
    } catch (error) {
      LoadingScreen.subtitle = "";
      Log.warning("Content install stopped", error);
      const storage = error instanceof InstallStorageError;
      await LoadingScreen.waitForRetry({
        kind: storage ? "storage" : "network",
        title: storage ? "#boot.error.storage.title" : "#boot.error.network.title",
        message: storage ? "#boot.error.storage.message" : "#boot.error.install.message",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** The page's boot screen (null for pages without one), taken over from the inline boot script. */
const bootScreen = BootScreen.attach();

async function boot(): Promise<void> {
  // `?compiled=0` loads source textures and meshes even when compiled ones are served.
  // It becomes the resource library's provider once the packs are in (see loadPacks).
  const provider = new HttpAssetProvider(params.get("assets") ?? "/assets/", { compiled: params.get("compiled") !== "0" });
  // The boot script picks the player's language (`?lang=`, else the browser's when the project has it).
  const language = bootScreen?.language ?? params.get("lang") ?? "en";

  // The GPU device comes up while the game data downloads. Project Settings > Rendering (config/rendering.json): MSAA
  // is fixed at creation, the rest are live settings.
  const rendererReady = (async () => {
    // Its settings file is in the boot pack; without the pack it is fetched on its own.
    await loadPacks(provider, language).catch(() => {});
    const rendering = await ProjectSettings.load(RenderingSettings);
    const mobile = detectMobileProfile();
    // On mobile/iOS, boot directly at 1x MSAA with tighter DPR and texture budgets so we never compile 4x MSAA
    // pipelines or allocate 400+ MB framebuffers before game settings apply (avoids iOS Safari Jetsam OOM).
    const initialMsaa: 1 | 4 = mobile.isMobile ? 1 : rendering.msaaSamples;
    const created = await Renderer.create(canvas, { msaaSamples: initialMsaa });
    rendering.applyTo(created.settings);
    if (mobile.isIOS) {
      created.maxPixelRatio = 1.25;
      created.settings.maxTextureDimension = 1024;
      created.settings.textureVramBudgetMb = 96;
    } else if (mobile.isMobile) {
      created.maxPixelRatio = 1.5;
      created.settings.maxTextureDimension = 1024;
      created.settings.textureVramBudgetMb = 160;
    }
    return created;
  })();
  rendererReady.catch(() => {});

  try {
    await LoadingScreen.step("#boot.status.data", () => loadGameData(provider, language));
  } catch (error) {
    Log.error("Prefabs and data files failed to load", error);
    // Without its packs the game still runs, fetching files one by one.
    if (!ResourceLibrary.provider)
      ResourceLibrary.setProvider(provider);
  }

  // Verify the WebGPU renderer comes up BEFORE downloading the full content install (hundreds of MB), so devices
  // where `requestDevice()` or the canvas context fails stop immediately instead of wasting bandwidth.
  let renderer: Renderer;
  LoadingScreen.title = "#boot.status.renderer";
  try {
    renderer = await rendererReady;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (error instanceof WebGPUUnavailableError) {
      const hasApi = typeof navigator !== "undefined" && "gpu" in navigator;
      if (bootScreen)
        LoadingScreen.fail({ kind: "webgpu", title: "#boot.error.webgpu.title", message: bootErrorMessage(hasApi ? "boot.error.adapter" : "boot.error.webgpu"), detail });
      else
        showFatal("WebGPU Unavailable", error.message);
    } else if (bootScreen) {
      LoadingScreen.fail({ kind: "fatal", title: "#boot.error.fatal.title", message: bootErrorMessage("boot.error.fatal"), detail });
    } else {
      showFatal("Renderer Failed", detail);
    }

    Log.error("Renderer init failed", error);
    return;
  }

  watchDeviceLoss(renderer);

  // The whole game comes down before anything starts drawing it (published builds).
  await installContent(provider);

  // Box3D's WASM compiles while the rest of the engine loads; scenes are created once it is ready.
  const physicsReady = Physics.init().catch((error) => Log.error("Physics failed to initialise", error));
  // The phrase tables (`localization/<code>/*.json`), from the packs when the build has them.
  const languageReady = Language.load(language).catch((error) => Log.error("Localization failed to load", error));
  // The player's saves (`FileSystem.Data`) persist in IndexedDB, one database per project, loaded before game code runs.
  const savesReady = FileSystem.preloadData(`vast.data.${project.fullIdent}`).catch((error) => Log.error("Saved data failed to load", error));

  // Compiles in the GPU process while the rest of the engine loads; the boot screen waits for it below.
  const pipelinesWarm = warmContentPipelines(renderer).catch((error: unknown) => Log.error("Pipeline warming failed", error));
  Input.attach(canvas);
  window.addEventListener("keydown", (event) => {
    if (event.altKey && event.key === "Enter" && !event.repeat && Fullscreen.supported) {
      event.preventDefault();
      Fullscreen.toggle();
    }
  });
  LoadingScreen.title = "#boot.status.engine";
  await loadInputConfig();
  await physicsReady;
  await languageReady;
  LoadingScreen.title = "#boot.status.saves";
  await savesReady;

  const scene = new Scene({ tickRate: project.tickRate });

  // `?bench=ships&count=2000`: the scene-scale benchmark drives its own frames instead of the game loop.
  if (params.has("bench")) {
    const { runClientBench } = await import("./bench.ts");
    Object.assign(globalThis, { vast: { scene, renderer, project } });
    void bootScreen?.hide();
    await runClientBench(scene, renderer, params, ui);
    return;
  }

  LoadingScreen.title = "#boot.status.starting";
  let session: ClientSession | null = null;
  let sample = false;
  try {
    ({ session, sample } = await startGame(scene, renderer));
  } catch (error) {
    Log.error(`${project.title} failed to start`, error);
    LoadingScreen.fail({ kind: "fatal", title: "#boot.error.fatal.title", message: bootErrorMessage("boot.error.fatal"), detail: error instanceof Error ? error.message : String(error) });
    return;
  }

  // The frame readout: `cl_showfps` (a game's "Show FPS" setting), `?stats` for the full readout, and always on for
  // the engine samples, which have no HUD of their own.
  const stats = document.createElement("div");
  stats.className = "debug-stats";
  // Forced on without touching the saved setting.
  const forcedStats = sample || params.has("stats") ? 2 : 0;

  if (sample) {
    const help = document.createElement("div");
    help.className = "debug-help";
    help.textContent = "Right mouse: look - WASD: move - Space/Ctrl: up/down - Shift: fast - Wheel: speed";
    ui.append(help);
  }

  let last = performance.now();
  let lastUiTick = last;
  let statsAt = last;
  let lastFrameErrorAt = -Infinity;
  const limiter = new FrameLimiter();

  // Drive UI ticks from the main render loop right after scene.tick(delta) instead of a separate 600 Hz rAF loop:
  // eliminates wasted UI ticks on skipped rAFs and removes 1-frame 3D-to-2D marker lag.
  UISystem.autoTick = false;

  const UI_FALLBACK_INTERVAL_MS = 20;
  const tickUiIfDue = (now: number, focused: boolean) => {
    // Keep menus, loading overlays, and settings responsive (>= 50 Hz when focused) if GPU backpressure or a low
    // fps_max cap skips rendering for more than 20 ms, without double-ticking UI right before a 60 FPS boundary.
    const unfocusedCap = focused ? 0 : FrameStats.effectiveFpsCap(false);
    const maxGap = unfocusedCap > 0 ? Math.max(UI_FALLBACK_INTERVAL_MS, 1000 / unfocusedCap) : UI_FALLBACK_INTERVAL_MS;
    if (now - lastUiTick >= maxGap) {
      lastUiTick = now;
      UISystem.frame();
    }
  };

  const frame = (now: number) => {
    const intervalMs = now - last;
    const focused = document.hasFocus();
    // Never queue more than a couple of GPU frames ahead when VSync / frame-rate limiting is disabled, so cold
    // shader compilation or GPU-bound frames cannot flood Dawn's IPC wire and block the main thread.
    if (renderer.isGpuBusy) {
      tickUiIfDue(now, focused);
      requestAnimationFrame(frame);
      return;
    }

    // Apply fps_max (default 0 / uncapped) and fps_max_unfocused (default 30 when unfocused) at the cap's own
    // cadence, so a cap below the display's refresh rate averages the cap instead of halving the frame rate.
    if (!limiter.shouldRender(now, FrameStats.effectiveFpsCap(focused))) {
      tickUiIfDue(now, focused);
      requestAnimationFrame(frame);
      return;
    }

    const delta = Math.min(intervalMs / 1000, 0.25);
    last = now;

    let uiTicked = false;
    try {
      const started = performance.now();
      Input.beginFrame();
      session?.update?.();
      scene.tick(delta);
      uiTicked = true;
      UISystem.frame();
      lastUiTick = now;
      const updated = performance.now();
      renderer.render(scene);
      Input.endFrame();
      FrameStats.record(intervalMs, updated - started, performance.now() - updated);

      if (now - statsAt > 500) {
        statsAt = now;
        const level = Math.max(FrameStats.showFps, forcedStats);
        const window = FrameStats.sample();
        // GPU time needs timestamp queries, which cost a little: only while the full readout is up.
        renderer.gpuTiming.enabled = level >= 2;
        if (level > 0 && window) {
          if (!stats.isConnected)
            ui.append(stats);
          stats.textContent = FrameStats.format(window, level, renderer.stats);
        } else if (stats.isConnected) {
          stats.remove();
        }
      }
    } catch (error) {
      Input.endFrame();
      if (!uiTicked) {
        try {
          tickUiIfDue(now, focused);
        } catch {}
      }
      if (now - lastFrameErrorAt > 2000) {
        lastFrameErrorAt = now;
        Log.error("Frame failed", error);
      }
    } finally {
      requestAnimationFrame(frame);
    }
  };

  requestAnimationFrame(frame);

  // The boot screen stays over the game's first view while it renders underneath, until what it draws is resident
  // (the client entry's `ready`, then no downloads, texture or mesh loads for a moment), then fades out onto it.
  if (bootScreen) {
    void bootScreen
      .settle({ ready: Promise.all([session?.ready, pipelinesWarm]), pending: () => renderer.textures.stats.pending + MeshStats.pending + renderer.pendingPipelines + renderer.pendingBakes })
      .then(() => bootScreen.hide());
  }

  // Background tabs (and hidden embedding panes, which still report themselves visible) get no animation
  // frames. When frames stop, keep the session polled and the world simulated from a timer so the host
  // does not time a tabbed-out player out and the view is current the moment they come back.
  setInterval(() => {
    const now = performance.now();
    if (now - last < 250)
      return;

    session?.update?.();
    scene.tick(Math.min((now - last) / 1000, 0.25));
    UISystem.frame();
    lastUiTick = now;
    last = now;
  }, 100);

  addEventListener("pagehide", () => session?.dispose?.());

  // Exposed for debugging from the browser console; `vast.console.run("help")` runs console commands, `vast.downloads`
  // shows what is streaming.
  Object.assign(globalThis, { vast: { scene, renderer, project, console: ConsoleSystem, downloads: AssetDownloads, loading: LoadingScreen, install: ContentInstall } });
}

void boot();
