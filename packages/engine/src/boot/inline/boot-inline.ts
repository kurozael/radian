/**
 * The boot screen's first stage, inlined into index.html by `@radianengine/build` (bundled and minified with esbuild) so the
 * screen is on the page from the first paint, before the bundle has downloaded. It reads the {@link BootConfig}, picks
 * the player's language, builds the screen (laid out like the engine's loading overlay: the game's art full screen, its
 * name top left, the load's progress bottom right) and, in published builds, downloads the bundle's scripts and
 * stylesheets with byte progress before starting the entry module. It stops early with an explanation when the
 * browser has no WebGPU. The engine's `BootScreen` takes the screen over through `window.__vastBoot` once it runs.
 */
import { BOOT_CONFIG_ELEMENT, type BootApi, type BootConfig, type BootScriptRef, type BootView, languagePreferenceKey } from "../boot-types.ts";

/** Material Icons path data (Apache 2.0) for the few glyphs the screen draws, so it needs no icon font. */
const ICONS: Record<string, string> = {
  download: "M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z",
  speed: "M20.38 8.57l-1.23 1.85a8 8 0 0 1-.22 7.58H5.07A8 8 0 0 1 15.58 6.85l1.85-1.23A10 10 0 0 0 3.35 19a2 2 0 0 0 1.72 1h13.85a2 2 0 0 0 1.74-1 10 10 0 0 0-.27-10.44zm-9.79 6.84a2 2 0 0 0 2.83 0l5.66-8.49-8.49 5.66a2 2 0 0 0 0 2.83z",
  schedule: "M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z",
  campaign: "M18 11v2h4v-2h-4zm-2 6.61c.96.71 2.21 1.65 3.2 2.39.4-.53.8-1.07 1.2-1.6-.99-.74-2.24-1.68-3.2-2.4-.4.54-.8 1.08-1.2 1.61zM20.4 5.6c-.4-.53-.8-1.07-1.2-1.6-.99.74-2.24 1.68-3.2 2.4.4.53.8 1.07 1.2 1.6.96-.72 2.21-1.65 3.2-2.4zM4 9c-1.1 0-2 .9-2 2v2c0 1.1.9 2 2 2h1v4h2v-4h1l5 3V6L8 9H4zm11.5 3c0-1.33-.58-2.53-1.5-3.35v6.69c.92-.81 1.5-2.01 1.5-3.34z",
  warning: "M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z",
  refresh: "M17.65 6.35A7.958 7.958 0 0 0 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0 1 12 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z",
  check: "M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z",
};

/**
 * Whether the page runs inside the engine's desktop app (its preload exposes `vastDesktop`, see `desktopBridge`), where
 * error advice must not name browsers or page reloads. Read directly so the inline script stays free of engine imports.
 */
function isDesktopApp(): boolean {
  return (globalThis as { vastDesktop?: { isDesktop?: unknown } }).vastDesktop?.isDesktop === true;
}

/** True on desktop Linux browsers (excluding Android and the desktop shell), where Chromium/Brave often need Vulkan flags for WebGPU. */
function isLinuxBrowser(): boolean {
  if (isDesktopApp() || typeof navigator === "undefined")
    return false;
  const ua = navigator.userAgent || "";
  const platform = navigator.platform || "";
  return /linux/i.test(`${platform} ${ua}`) && !/android/i.test(ua);
}

/**
 * Probe whether `navigator.gpu` can actually supply a WebGPU adapter before downloading the bundle or hundreds of
 * megabytes of game files. Mirrors `requestPreferredAdapter` in `packages/engine/src/render/gpu.ts` (`high-performance`
 * -> default -> `low-power`) so iGPU-only systems are never rejected.
 */
async function probeWebGpuAdapter(): Promise<{ ok: boolean; detail: string }> {
  const gpu = (navigator as { gpu?: { requestAdapter?: (options?: { powerPreference?: string }) => Promise<unknown> } }).gpu;
  if (!gpu || typeof gpu.requestAdapter !== "function")
    return { ok: false, detail: "" };
  try {
    const adapter =
      (await gpu.requestAdapter({ powerPreference: "high-performance" })) ??
      (await gpu.requestAdapter()) ??
      (await gpu.requestAdapter({ powerPreference: "low-power" }));
    return adapter ? { ok: true, detail: "" } : { ok: false, detail: "" };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

/** An inline SVG glyph. */
function icon(name: string, className = "vb-icon"): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", className);
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", ICONS[name] ?? "");
  svg.append(path);
  return svg;
}

/** A new element with a class, appended to `parent` when given. */
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, parent?: HTMLElement): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  parent?.append(element);
  return element;
}

/**
 * The player's language: `?lang=`, else the language saved by the game's settings (when the project still has it),
 * else the first of the preferred tags the project has (the desktop shell's platform language, then the browser's
 * languages), else the project's default.
 */
export function chooseLanguage(config: BootConfig, search: string, preferred: readonly string[], saved: string | null = null): string {
  const asked = new URLSearchParams(search).get("lang");
  if (asked && /^[a-z]{2,3}(-[a-z0-9]+)?$/i.test(asked))
    return asked.toLowerCase();

  const available = new Set(config.languages);
  if (saved && available.has(saved))
    return saved;

  for (const tag of preferred) {
    const code = tag.toLowerCase();
    if (available.has(code))
      return code;

    const primary = code.split("-")[0];
    if (available.has(primary))
      return primary;
  }

  return config.defaultLanguage;
}

/** The language the game's settings saved for this project, or null (no choice yet, or storage blocked). */
function savedLanguage(config: BootConfig): string | null {
  try {
    return localStorage.getItem(languagePreferenceKey(config.project.fullIdent));
  } catch {
    return null;
  }
}

/**
 * The languages the player's platform prefers, most preferred first: the desktop shell's locale when it knows one
 * (the Steam client's language, exposed on `window.vastDesktop.locale`), then the browser's.
 */
function preferredLanguages(): string[] {
  const desktop = (globalThis as { vastDesktop?: { locale?: string | null } }).vastDesktop;
  const platform = typeof desktop?.locale === "string" && desktop.locale ? [desktop.locale] : [];
  return [...platform, ...(navigator.languages ?? [navigator.language])];
}

/** `{Name}` placeholders filled from `args`. */
function fill(text: string, args?: Record<string, string | number>): string {
  return args ? text.replace(/\{(\w+)\}/g, (match, name: string) => (name in args ? String(args[name]) : match)) : text;
}

/** Bytes as "12.3 MB" in the player's language. */
export function formatBytes(bytes: number, language: string, phrase: (token: string) => string): string {
  const units = [["boot.unit.kb", 1e3], ["boot.unit.mb", 1e6], ["boot.unit.gb", 1e9]] as const;
  let unit: (typeof units)[number] = units[0];
  for (const candidate of units)
    if (bytes >= candidate[1] * 0.95) unit = candidate;

  const value = bytes / unit[1];
  const digits = value >= 100 || unit === units[0] ? 0 : 1;
  const number = new Intl.NumberFormat(language, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
  return `${number} ${phrase(unit[0])}`;
}

/** Build the screen and the API; `start` runs the boot loader. Exported for tests. */
export function createBoot(config: BootConfig, host: HTMLElement): BootApi & { root: HTMLElement; start(): void } {
  const startedAt = performance.now();
  const language = chooseLanguage(config, location.search, preferredLanguages(), savedLanguage(config));
  const phrases = config.phrases[language] ?? {};
  const fallback = config.phrases[config.defaultLanguage] ?? {};
  const phrase = (token: string, args?: Record<string, string | number>): string => {
    const key = token.startsWith("#") ? token.slice(1) : token;
    return fill(phrases[key] ?? fallback[key] ?? key, args);
  };
  // Copy from the style: `#token` resolves through the phrases, anything else is shown as written.
  const text = (value: string): string => (value.startsWith("#") ? phrase(value) : value);
  const style = config.screen;

  const root = el("div", "vb");
  root.id = "vast-boot";
  root.setAttribute("role", "status");
  root.lang = language;
  const colors: Record<string, string> = {
    "--vb-bg": style.colors.background,
    "--vb-text": style.colors.text,
    "--vb-secondary": style.colors.secondary,
    "--vb-accent": style.colors.accent,
    "--vb-accent-deep": style.colors.accentDeep,
    "--vb-card": style.colors.card,
    "--vb-danger": style.colors.danger,
  };
  for (const [name, value] of Object.entries(colors))
    root.style.setProperty(name, value);
  if (style.font)
    root.style.setProperty("--vb-font", `${JSON.stringify(style.font)}, system-ui, "Segoe UI", sans-serif`);

  // The game's art, easing in from slightly zoomed and blurred once it has loaded, under a vignette.
  const background = el("div", "vb-bg", root);
  if (style.background) {
    const image = new Image();
    image.onload = () => {
      background.style.backgroundImage = `url(${JSON.stringify(style.background)})`;
      background.classList.add("vb-in");
    };
    image.src = style.background;
  }
  el("div", "vb-scrim", root);

  // What it is: top left.
  const corner = el("div", "vb-corner", root);
  const game = el("div", "vb-game", corner);
  if (style.icon) {
    const iconBox = el("div", "vb-game-icon", game);
    iconBox.style.backgroundImage = `url(${JSON.stringify(style.icon)})`;
  }
  const gameText = el("div", "vb-game-text", game);
  if (style.logo) {
    const logo = el("img", "vb-logo", gameText);
    logo.src = style.logo;
    logo.alt = text(style.title);
    logo.decoding = "async";
  } else {
    el("div", "vb-title", gameText).textContent = text(style.title);
  }
  if (style.org)
    el("div", "vb-org", gameText).textContent = text(style.org);

  // Who publishes it: its own small credit at the bottom centre, a link to its site, apart from the game's name.
  const publisher = style.publisher;
  if (publisher) {
    const name = text(publisher.name);
    const credit = el(publisher.url ? "a" : "div", "vb-publisher", root) as HTMLElement;
    if (credit instanceof HTMLAnchorElement) {
      credit.href = publisher.url;
      credit.target = "_blank";
      credit.rel = "noopener noreferrer";
      credit.setAttribute("aria-label", phrase("boot.publisher.visit", { Name: name }));
      credit.title = phrase("boot.publisher.visit", { Name: name });
    }
    if (publisher.logo) {
      const image = el("img", "vb-publisher-logo", credit);
      image.alt = name;
      image.decoding = "async";
      // A missing or broken file falls back to the name.
      image.onerror = () => {
        image.remove();
        el("span", "vb-publisher-name", credit).textContent = name;
      };
      image.src = publisher.logo;
    } else {
      el("span", "vb-publisher-name", credit).textContent = name;
    }
  }

  // What's new in it bottom left, how the load is going bottom right.
  const footer = el("div", "vb-footer", root);
  if (style.headline || style.body) {
    const news = el("div", "vb-news", footer);
    if (style.eyebrow) {
      const eyebrow = el("div", "vb-eyebrow", news);
      eyebrow.append(icon("campaign"));
      el("span", "", eyebrow).textContent = text(style.eyebrow);
    }
    if (style.headline)
      el("div", "vb-headline", news).textContent = text(style.headline);
    if (style.body)
      el("div", "vb-body", news).textContent = text(style.body);
  }
  el("div", "vb-grow", footer);

  const card = el("div", "vb-card", footer);
  const head = el("div", "vb-head", card);
  const headText = el("div", "vb-head-text", head);
  const statusRow = el("div", "vb-status-row", headText);
  el("div", "vb-pip", statusRow);
  const status = el("div", "vb-status", statusRow);
  status.setAttribute("aria-live", "polite");
  const detail = el("div", "vb-detail", headText);
  const percent = el("div", "vb-percent", head);
  const done = el("div", "vb-done-badge", head);
  done.append(icon("check"));
  el("span", "", done).textContent = phrase("boot.done");

  const track = el("div", "vb-track", card);
  track.setAttribute("role", "progressbar");
  track.setAttribute("aria-valuemin", "0");
  track.setAttribute("aria-valuemax", "100");

  // Fixed, scannable telemetry bar below the track: downloaded / total on the left, live speed and ETA on the right.
  const markers = el("div", "vb-markers", card);
  const bytesGroup = el("div", "vb-bytes", markers);
  bytesGroup.append(icon("download"));
  const received = el("span", "vb-stat vb-received", bytesGroup);
  const receivedValue = el("span", "", received);
  el("span", "vb-slash", bytesGroup).textContent = "/";
  const total = el("span", "vb-stat vb-total", bytesGroup);
  el("div", "vb-grow", markers);
  const speed = el("div", "vb-stat vb-speed", markers);
  speed.append(icon("speed"));
  const speedValue = el("span", "vb-num", speed);
  el("span", "vb-unit", speed).textContent = phrase("boot.unit.mbps");
  const eta = el("div", "vb-eta", markers);
  eta.append(icon("schedule"));
  const etaValue = el("span", "", eta);

  const errorDetail = el("div", "vb-error-detail", card);
  const foot = el("div", "vb-foot", card);
  const retry = el("button", "vb-retry", foot);
  retry.type = "button";
  retry.append(icon("refresh"));
  el("span", "", retry).textContent = phrase("boot.retry");

  host.prepend(root);

  let visible = true;
  let segments: HTMLElement[] = [];
  let lastView: BootView | null = null;

  const api: BootApi & { root: HTMLElement; start(): void } = {
    config,
    language,
    phrase,
    onRetry: null,
    startedAt,
    root,
    webgpu: typeof navigator !== "undefined" && "gpu" in navigator && !!(navigator as { gpu?: unknown }).gpu,
    loaded: null,
    get visible() {
      return visible;
    },
    render(view: BootView): void {
      lastView = view;
      const error = view.error;
      root.classList.toggle("vb-failed", !!error);
      card.classList.toggle("vb-complete", view.complete && !error);
      if (error) {
        status.textContent = error.title;
        detail.textContent = error.message;
        detail.hidden = !error.message;
        errorDetail.textContent = error.detail;
        percent.textContent = "";
        retry.hidden = !error.retry;
        foot.hidden = !error.retry;
        eta.hidden = true;
        markers.classList.remove("vb-active");
        return;
      }

      retry.hidden = true;
      foot.hidden = true;
      errorDetail.textContent = "";
      status.textContent = view.status;
      detail.textContent = view.detail;
      detail.hidden = !view.detail;
      const fraction = view.fraction;
      percent.textContent = fraction === null || view.complete ? "" : `${Math.floor(Math.min(1, Math.max(0, fraction)) * 100)}%`;
      track.setAttribute("aria-valuenow", fraction === null ? "" : String(Math.round(fraction * 100)));

      const parts = view.segments.length > 0 ? view.segments : fraction === null ? [] : [{ share: 1, fraction, done: fraction >= 1 }];
      track.classList.toggle("vb-busy", parts.length > 0);
      while (segments.length < parts.length) {
        const segment = el("div", "vb-segment", track);
        const fill = el("div", "vb-fill", segment);
        el("div", "vb-shine", fill);
        segments.push(segment);
      }
      while (segments.length > parts.length)
        segments.pop()!.remove();
      parts.forEach((part, i) => {
        const segment = segments[i];
        segment.style.flexGrow = String(Math.max(0.0001, part.share));
        segment.classList.toggle("vb-done", part.done);
        (segment.firstElementChild as HTMLElement).style.width = `${(Math.min(1, Math.max(0, part.fraction)) * 100).toFixed(2)}%`;
      });

      const showBytes = view.totalBytes > 0 && !view.complete;
      const seconds = view.etaSeconds;
      const showEta = seconds !== null && !view.complete;
      bytesGroup.hidden = !showBytes;
      speed.hidden = !(showBytes && view.mbps > 0.05);
      eta.hidden = !showEta;
      markers.classList.toggle("vb-active", showBytes || showEta);
      if (showBytes) {
        speedValue.textContent = new Intl.NumberFormat(language, { maximumFractionDigits: view.mbps < 10 ? 1 : 0 }).format(view.mbps);
        receivedValue.textContent = formatBytes(view.bytes, language, phrase);
        total.textContent = formatBytes(view.totalBytes, language, phrase);
      }
      if (showEta)
        etaValue.textContent = seconds >= 90 ? phrase("boot.eta.minutes", { Minutes: Math.ceil(seconds / 60) }) : phrase("boot.eta.seconds", { Seconds: Math.max(1, Math.ceil(seconds)) });
    },
    hide(): Promise<void> {
      if (!visible)
        return Promise.resolve();

      visible = false;
      root.classList.add("vb-hidden");
      return new Promise((resolve) => {
        let finished = false;
        const finish = () => {
          if (finished)
            return;

          finished = true;
          root.remove();
          resolve();
        };
        root.addEventListener("transitionend", (event) => event.target === root && finish());
        setTimeout(finish, 700);
      });
    },
    start(): void {
      void boot();
    },
  };

  retry.addEventListener("click", () => api.onRetry?.());

  /** Show a phrase-based status with an optional fraction. */
  const show = (statusToken: string, fraction: number | null, extra: Partial<BootView> = {}) =>
    api.render({ status: phrase(statusToken), detail: "", fraction, segments: [], bytes: 0, totalBytes: 0, mbps: 0, etaSeconds: null, error: null, complete: false, ...extra });

  /** Fetch the bundle's files with progress, then start them; retried from the error state when a fetch fails. */
  const loadBundle = async (scripts: BootScriptRef[]): Promise<void> => {
    const totalBytes = scripts.reduce((sum, s) => sum + s.bytes, 0);
    const got = scripts.map(() => 0);
    const doneFiles = scripts.map(() => false);
    const began = performance.now();
    let frame = 0;
    const draw = () => {
      frame = 0;
      const bytes = got.reduce((a, b) => a + b, 0);
      const seconds = (performance.now() - began) / 1000;
      const rate = seconds > 0.3 ? bytes / seconds : 0;
      show("boot.status.code", totalBytes > 0 ? bytes / totalBytes : null, {
        detail: phrase("boot.files", { Done: doneFiles.filter(Boolean).length, Total: scripts.length }),
        segments: [{ share: 1, fraction: totalBytes > 0 ? bytes / totalBytes : 0, done: false }],
        bytes,
        totalBytes,
        mbps: (rate * 8) / 1e6,
        etaSeconds: rate > 0 && totalBytes > bytes && seconds > 1 ? (totalBytes - bytes) / rate : null,
      });
    };
    const queue = () => (frame ||= requestAnimationFrame(draw));

    for (;;) {
      try {
        await Promise.all(scripts.map(async (script, i) => {
          if (doneFiles[i])
            return;

          const response = await fetch(script.url);
          if (!response.ok)
            throw new Error(`HTTP ${response.status} for ${script.url}`);

          const reader = response.body?.getReader();
          if (reader) {
            let count = 0;
            for (;;) {
              const { done, value } = await reader.read();
              if (done)
                break;

              count += value.byteLength;
              got[i] = count;
              queue();
            }
          } else {
            got[i] = (await response.arrayBuffer()).byteLength;
          }

          doneFiles[i] = true;
          queue();
        }));
        break;
      } catch (error) {
        await new Promise<void>((resolve) => {
          api.onRetry = () => {
            api.onRetry = null;
            resolve();
          };
          api.render({
            status: "", detail: "", fraction: null, segments: [], bytes: 0, totalBytes: 0, mbps: 0, etaSeconds: null, complete: false,
            error: { kind: "network", title: phrase("boot.error.network.title"), message: phrase("boot.error.network.message"), detail: error instanceof Error ? error.message : String(error), retry: true },
          });
        });
      }
    }

    (api as { loaded: BootApi["loaded"] }).loaded = { bytes: got.reduce((a, b) => a + b, 0), files: scripts.length, ms: performance.now() - began };
    show("boot.status.starting", null);
    // From the HTTP cache now: stylesheets first, then the entry module (its imports are preloaded alongside).
    for (const script of scripts) {
      if (script.kind === "style") {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.crossOrigin = "";
        link.href = script.url;
        document.head.append(link);
      } else if (script.kind === "chunk") {
        const link = document.createElement("link");
        link.rel = "modulepreload";
        link.crossOrigin = "";
        link.href = script.url;
        document.head.append(link);
      }
    }
    for (const script of scripts) {
      if (script.kind === "entry") {
        const element = document.createElement("script");
        element.type = "module";
        element.crossOrigin = "";
        element.src = script.url;
        document.head.append(element);
      }
    }
  };

  /** The boot loader: verify WebGPU and a usable adapter first, then register the service worker and fetch the bundle. */
  const boot = async (): Promise<void> => {
    if (!api.webgpu) {
      api.render({
        status: "", detail: "", fraction: null, segments: [], bytes: 0, totalBytes: 0, mbps: 0, etaSeconds: null, complete: false,
        error: { kind: "webgpu", title: phrase("boot.error.webgpu.title"), message: phrase(isDesktopApp() ? "boot.error.webgpu.desktop.message" : "boot.error.webgpu.message"), detail: "", retry: false },
      });
      // A published build stops here, without downloading a bundle that cannot run; the dev server's own script still
      // loads and reports the same error.
      return;
    }

    const adapterProbe = await probeWebGpuAdapter();
    if (!adapterProbe.ok) {
      const adapterToken = isDesktopApp()
        ? "boot.error.adapter.desktop.message"
        : isLinuxBrowser() && (phrases["boot.error.adapter.linux.message"] ?? fallback["boot.error.adapter.linux.message"])
          ? "boot.error.adapter.linux.message"
          : "boot.error.adapter.message";
      api.render({
        status: "", detail: "", fraction: null, segments: [], bytes: 0, totalBytes: 0, mbps: 0, etaSeconds: null, complete: false,
        error: { kind: "webgpu", title: phrase("boot.error.webgpu.title"), message: phrase(adapterToken), detail: adapterProbe.detail, retry: false },
      });
      return;
    }

    if (config.serviceWorker && "serviceWorker" in navigator && (location.protocol === "http:" || location.protocol === "https:")) {
      const register = () => navigator.serviceWorker.register(config.serviceWorker!, { scope: "./" }).catch(() => {});
      if (document.readyState === "complete")
        void register();
      else
        addEventListener("load", () => void register(), { once: true });
    }

    if (config.scripts && config.scripts.length > 0) {
      await loadBundle(config.scripts);
      return;
    }

    // The dev server loads the code itself: count the modules as they arrive.
    show("boot.status.code", null);
    if (typeof PerformanceObserver !== "undefined") {
      let modules = 0;
      const observer = new PerformanceObserver((list) => {
        if (!visible || (lastView && (lastView.error || lastView.status !== phrase("boot.status.code")))) {
          observer.disconnect();
          return;
        }

        for (const entry of list.getEntries())
          if ((entry as PerformanceResourceTiming).initiatorType === "script" || /\.(m?[jt]sx?|css|scss)(\?|$)/.test(entry.name)) modules++;

        show("boot.status.code", null, { detail: phrase("boot.modules", { Count: modules }) });
      });
      try {
        observer.observe({ type: "resource", buffered: true });
      } catch {
        // Older browsers: the status alone.
      }
    }
  };

  return api;
}

/** Read the page's config and start; does nothing when the page has none (the editor). */
function main(): void {
  const element = document.getElementById(BOOT_CONFIG_ELEMENT);
  if (!element?.textContent)
    return;

  const config = JSON.parse(element.textContent) as BootConfig;
  const boot = createBoot(config, document.body);
  (globalThis as { __vastBoot?: BootApi }).__vastBoot = boot;
  boot.start();
}

if (typeof document !== "undefined" && !(globalThis as { __vastBootTest?: boolean }).__vastBootTest)
  main();
