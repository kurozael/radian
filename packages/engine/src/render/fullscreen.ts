import { ConVarFlags, conVar } from "../core/console.ts";
import { desktopBridge } from "./desktop-bridge.ts";

/** True when the page is served from localhost / loopback (local multi-client development). */
function isLocalOrigin(): boolean {
  if (typeof location === "undefined")
    return true;

  const host = location.hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
}

/** Cached fullscreen state when running inside `@radianengine/desktop`, kept in sync via IPC. */
let desktopFullscreen = false;
/** Whether we have subscribed to native fullscreen change events on the desktop bridge. */
let desktopBound = false;
/** Whether we have subscribed to browser `fullscreenchange` events to force layout/canvas sync. */
let browserBound = false;
/** Monotonic counter bumped on every fullscreen enter/exit so the renderer and UI bypass resize debouncing. */
let fullscreenChangeCount = 0;

/** Pending follow-up resize timers from the most recent fullscreen transition. */
let fullscreenTimers: ReturnType<typeof setTimeout>[] = [];

/**
 * Force a browser reflow and synthetic `resize` notification after fullscreen transitions. Firefox in particular can
 * leave `position: fixed` overlays and WebGPU canvas dimensions pinned at the pre-fullscreen viewport size while the
 * page is busy loading or while its OS fullscreen animation settles.
 */
function notifyFullscreenResize(): void {
  fullscreenChangeCount++;
  if (typeof document === "undefined" || typeof window === "undefined")
    return;

  for (const timer of fullscreenTimers)
    clearTimeout(timer);
  fullscreenTimers = [];

  const kick = () => {
    fullscreenChangeCount++;
    void document.documentElement?.offsetHeight;
    window.dispatchEvent(new Event("resize"));
  };

  kick();
  if (typeof requestAnimationFrame === "function")
    requestAnimationFrame(kick);
  fullscreenTimers.push(setTimeout(kick, 150), setTimeout(kick, 400));
}

/** Subscribe once to browser `fullscreenchange` events. */
function syncBrowserFullscreen(): void {
  if (browserBound || typeof document === "undefined")
    return;

  browserBound = true;
  document.addEventListener("fullscreenchange", notifyFullscreenResize);
}

/** Subscribe once to native fullscreen transitions in the desktop shell. */
function syncDesktopFullscreen(): void {
  if (desktopBound)
    return;

  const bridge = desktopBridge();
  if (!bridge)
    return;

  desktopBound = true;
  void bridge.isFullscreen().then((value) => {
    desktopFullscreen = value;
  }).catch(() => {});
  bridge.onFullscreenChange?.((value) => {
    desktopFullscreen = value;
    fullscreenChangeCount++;
  });
}

/**
 * Fullscreen helper for browser and standalone desktop clients. In browsers, entering fullscreen requires a direct user
 * gesture (click or key press), so games call {@link toggle} from a settings toggle or Alt+Enter and
 * {@link requestIfPreferred} from their Play button. Inside `@radianengine/desktop`, it uses the native OS window bridge.
 */
export class Fullscreen {
  /** Whether the player wants fullscreen on launch (saved between sessions; turning fullscreen off clears it). */
  @conVar("cl_fullscreen", ConVarFlags.Saved, { help: "Request fullscreen when pressing Play on deployed sites (1 on, 0 off)", min: 0, max: 1 })
  static accessor preferred = 1;

  /** Monotonic count of fullscreen enter/exit transitions, used by the renderer and UI root to flush cached sizes. */
  static get changeCount(): number {
    if (!desktopBridge())
      syncBrowserFullscreen();
    return fullscreenChangeCount;
  }

  /** Whether this runtime allows entering fullscreen. */
  static get supported(): boolean {
    if (desktopBridge()) {
      syncDesktopFullscreen();
      return true;
    }

    syncBrowserFullscreen();
    return typeof document !== "undefined"
      && document.fullscreenEnabled === true
      && typeof document.documentElement?.requestFullscreen === "function";
  }

  /** Whether the window or document is currently fullscreen. */
  static get active(): boolean {
    if (desktopBridge()) {
      syncDesktopFullscreen();
      return desktopFullscreen;
    }

    syncBrowserFullscreen();
    return typeof document !== "undefined" && document.fullscreenElement != null;
  }

  /** Request fullscreen (native window in `@radianengine/desktop`, else the browser Fullscreen API inside a user gesture). */
  static enter(): void {
    const bridge = desktopBridge();
    if (bridge) {
      syncDesktopFullscreen();
      desktopFullscreen = true;
      void bridge.setFullscreen(true).then((value) => { desktopFullscreen = value; }).catch(() => {});
      return;
    }

    if (!Fullscreen.supported || Fullscreen.active)
      return;

    syncBrowserFullscreen();
    try {
      void Promise.resolve(document.documentElement.requestFullscreen()).then(() => notifyFullscreenResize()).catch(() => {});
    } catch {
      // Blocked by browser policy or gesture expired.
    }
  }

  /** Leave fullscreen if currently active. */
  static exit(): void {
    const bridge = desktopBridge();
    if (bridge) {
      syncDesktopFullscreen();
      desktopFullscreen = false;
      void bridge.setFullscreen(false).then((value) => { desktopFullscreen = value; }).catch(() => {});
      return;
    }

    if (typeof document === "undefined" || !document.fullscreenElement || typeof document.exitFullscreen !== "function")
      return;

    try {
      void Promise.resolve(document.exitFullscreen()).catch(() => {});
    } catch {
      // Already exited.
    }
  }

  /** Switch fullscreen on or off and remember the choice for {@link requestIfPreferred}. */
  static toggle(): void {
    if (Fullscreen.active) {
      Fullscreen.preferred = 0;
      Fullscreen.exit();
    } else {
      Fullscreen.preferred = 1;
      Fullscreen.enter();
    }
  }

  /**
   * Request fullscreen when entering the game from a user click (such as Play), if supported, preferred, and not on
   * a local development host (where running multiple windows side by side is common).
   */
  static requestIfPreferred(): void {
    if (!Fullscreen.supported || Fullscreen.active || Fullscreen.preferred <= 0 || (!desktopBridge() && isLocalOrigin()))
      return;

    Fullscreen.enter();
  }
}
