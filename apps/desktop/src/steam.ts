import { createRequire } from "node:module";

/** Steam's official recurring subscriptions management URL opened inside the Steam Overlay. */
export const STEAM_SUBSCRIPTIONS_URL = "https://store.steampowered.com/account/subscriptions/";

/** Local Steam user and environment metadata exposed to the desktop renderer. */
export interface SteamUserInfo {
  /** Active Steam App ID. */
  readonly appId: number;
  /** 64-bit Steam ID encoded as a decimal string. */
  readonly steamId: string;
  /** Current Steam persona name. */
  readonly personaName: string;
  /** 2-letter ISO 3166-1 alpha-2 IP country code (e.g. `"US"`). */
  readonly ipCountry: string;
  /** Current Steam game language (e.g. `"english"`). */
  readonly language: string;
  /** True when running on Steam Deck hardware. */
  readonly onSteamDeck: boolean;
}

/** Payload delivered when the user approves or cancels a Steam Wallet microtransaction / subscription in the overlay. */
export interface SteamMicroTxnAuthPayload {
  /** Steam App ID associated with the transaction. */
  readonly appId: number;
  /** Order ID encoded as a decimal string (safe for 64-bit order IDs). */
  readonly orderId: string;
  /** True when the player approved the purchase/agreement; false when cancelled. */
  readonly authorized: boolean;
}

/** Minimal typed subset of the `steamworks.js` module so tests can inject fakes without loading native binaries. */
export interface SteamworksModule {
  init(appId?: number): SteamworksClient;
  restartAppIfNecessary(appId: number): boolean;
  electronEnableSteamOverlay?(disableEachFrameInvalidation?: boolean): void;
  SteamCallback: { MicroTxnAuthorizationResponse: number };
}

/** Minimal typed subset of an initialized `steamworks.js` client. */
export interface SteamworksClient {
  apps: {
    currentGameLanguage(): string;
  };
  auth: {
    getAuthTicketForWebApi(identity: string, timeoutSeconds?: number): Promise<{ getBytes(): Buffer; cancel(): void }>;
  };
  callback: {
    register(
      steamCallback: number,
      handler: (value: { app_id: number; order_id: number | bigint; authorized: boolean }) => void,
    ): { disconnect(): void };
  };
  localplayer: {
    getSteamId(): { steamId64: bigint };
    getName(): string;
    getIpCountry(): string;
    setRichPresence(key: string, value?: string | null): void;
  };
  overlay: {
    activateToWebPage(url: string): void;
  };
  utils: {
    getAppId(): number;
    isSteamRunningOnSteamDeck(): boolean;
  };
}

/** Result of initializing {@link SteamRuntime}. */
export interface SteamInitResult {
  /** True when Steamworks initialized cleanly. */
  readonly initialized: boolean;
  /** True when `restartAppIfNecessary` requested a relaunch through the Steam client; the process should quit. */
  readonly restarted: boolean;
  /** Optional diagnostic message when initialization did not succeed. */
  readonly error?: string;
}

/** Validate that a URL is safe to open inside the Steam Overlay browser (`https:` only). */
export function isAllowedSteamOverlayUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** Default loader that resolves the optional native `steamworks.js` addon at runtime. */
function defaultLoadSteamworks(): SteamworksModule {
  const req = createRequire(import.meta.url);
  return req("steamworks.js") as SteamworksModule;
}

/**
 * Main-process Steamworks wrapper for Steam builds of `@radianengine/desktop`. Lazily loads `steamworks.js` so standalone
 * (non-Steam) builds never depend on Steam DLLs or a running Steam client.
 */
/**
 * Steam's API language codes (`ISteamApps::GetCurrentGameLanguage`, lower-case English names) by BCP 47 tag, so the
 * client can start in the language the player runs Steam in. Steam's list, from the Steamworks localization
 * documentation; `latam` and `brazilian` keep their regions.
 */
const STEAM_LANGUAGE_LOCALES: Readonly<Record<string, string>> = {
  arabic: "ar", bulgarian: "bg", schinese: "zh-CN", tchinese: "zh-TW", czech: "cs", danish: "da", dutch: "nl",
  english: "en", finnish: "fi", french: "fr", german: "de", greek: "el", hungarian: "hu", indonesian: "id",
  italian: "it", japanese: "ja", koreana: "ko", latam: "es-419", norwegian: "no", polish: "pl", portuguese: "pt",
  brazilian: "pt-BR", romanian: "ro", russian: "ru", spanish: "es", swedish: "sv", thai: "th", turkish: "tr",
  ukrainian: "uk", vietnamese: "vi",
};

/** The BCP 47 tag of a Steam API language code (`"german"` -> `"de"`), or null for an unknown or empty code. */
export function steamLanguageToLocale(language: string | null | undefined): string | null {
  if (!language)
    return null;

  return STEAM_LANGUAGE_LOCALES[language.trim().toLowerCase()] ?? null;
}

export class SteamRuntime {
  private readonly loadModule: () => SteamworksModule;
  private mod: SteamworksModule | null = null;
  private client: SteamworksClient | null = null;
  private appId = 0;
  private microTxnHandle: { disconnect(): void } | null = null;
  private activeTicket: { cancel(): void } | null = null;
  private microTxnListeners = new Set<(payload: SteamMicroTxnAuthPayload) => void>();

  /** Create a runtime wrapper, optionally injecting a fake loader for unit tests. */
  constructor(loadModule: () => SteamworksModule = defaultLoadSteamworks) {
    this.loadModule = loadModule;
  }

  /** True once Steamworks has initialized cleanly. */
  get available(): boolean {
    return this.client !== null;
  }

  /** Active Steam App ID (0 when not initialized). */
  get activeAppId(): number {
    return this.appId;
  }

  /**
   * Append Chromium GPU flags required for the Steam Overlay to hook Electron's swap chain before `app.whenReady()`.
   * - Windows (`win32`): enables `in-process-gpu` so Steam's `GameOverlayRenderer64.dll` sees the DXGI swap chain,
   *   and by default (`directComposition: false`) passes `disable-direct-composition` for Steam Overlay / Wallet popup
   *   reliability.
   * - Linux (`linux`): keeps Chromium's out-of-process GPU process for hardware Vulkan/WebGPU stability (`in-process-gpu`
   *   causes Dawn/Chromium to fall back to SwiftShader CPU Vulkan inside the main process); Steam injects its Linux
   *   overlay (`gameoverlayrenderer.so`) via `LD_PRELOAD`, which child processes inherit automatically.
   * - macOS (`darwin`): keeps Chromium's out-of-process Metal GPU process for WebGPU stability; Steam injects its
   *   macOS overlay via `DYLD_INSERT_LIBRARIES`.
   */
  static enableOverlaySwitches(
    appendSwitch: (name: string) => void,
    options: { directComposition?: boolean; platform?: NodeJS.Platform } = {},
  ): void {
    const platform = options.platform ?? process.platform;
    if (platform !== "win32")
      return;
    appendSwitch("in-process-gpu");
    if (!options.directComposition)
      appendSwitch("disable-direct-composition");
  }

  /**
   * Initialize the Steamworks SDK for `appId`. In packaged Steam builds (`requireSteamRestart: true`), calls
   * `restartAppIfNecessary` first so double-clicking the executable relaunches cleanly under Steam.
   */
  init(appId: number, options: { requireSteamRestart?: boolean } = {}): SteamInitResult {
    if (this.client)
      return { initialized: true, restarted: false };

    try {
      const mod = this.loadModule();
      this.mod = mod;

      if (options.requireSteamRestart && appId > 0 && mod.restartAppIfNecessary(appId))
        return { initialized: false, restarted: true };

      const client = appId > 0 ? mod.init(appId) : mod.init();
      this.client = client;
      this.appId = client.utils.getAppId() || appId;

      this.microTxnHandle = client.callback.register(
        mod.SteamCallback.MicroTxnAuthorizationResponse,
        (raw) => {
          const payload: SteamMicroTxnAuthPayload = {
            appId: Number(raw.app_id) || this.appId,
            orderId: String(raw.order_id),
            authorized: Boolean(raw.authorized),
          };
          for (const listener of this.microTxnListeners)
            listener(payload);
        },
      );

      return { initialized: true, restarted: false };
    } catch (error) {
      this.client = null;
      this.appId = appId > 0 ? appId : 0;
      return {
        initialized: false,
        restarted: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Subscribe to Steam Wallet `MicroTxnAuthorizationResponse` events. Returns an unsubscribe function. */
  onMicroTxnAuthorization(listener: (payload: SteamMicroTxnAuthPayload) => void): () => void {
    this.microTxnListeners.add(listener);
    return () => this.microTxnListeners.delete(listener);
  }

  /** Read the signed-in Steam user's identity and environment metadata, or null when unavailable. */
  getInfo(): SteamUserInfo | null {
    if (!this.client)
      return null;

    const steamId = this.client.localplayer.getSteamId().steamId64.toString();
    return {
      appId: this.appId || this.client.utils.getAppId(),
      steamId,
      personaName: this.client.localplayer.getName(),
      ipCountry: this.client.localplayer.getIpCountry(),
      language: this.client.apps.currentGameLanguage(),
      onSteamDeck: this.client.utils.isSteamRunningOnSteamDeck(),
    };
  }

  /**
   * Request a fresh Web API session ticket (`ISteamUserAuth/AuthenticateUserTicket/v1`), cancelling any previously
   * issued ticket so Steam does not accumulate stale handles.
   */
  async getAuthTicketForWebApi(identity = "vast-backend"): Promise<string> {
    if (!this.client)
      throw new Error("Steamworks is not initialized. Launch the game through Steam to sign in with Steam.");

    if (this.activeTicket) {
      try {
        this.activeTicket.cancel();
      } catch {
        // Ignore already-cancelled ticket errors.
      }
      this.activeTicket = null;
    }

    const cleanIdentity = identity.trim() || "vast-backend";
    const ticket = await this.client.auth.getAuthTicketForWebApi(cleanIdentity, 10);
    this.activeTicket = ticket;
    return ticket.getBytes().toString("hex").toUpperCase();
  }

  /** Open an `https://` URL inside the Steam Overlay web browser. */
  openOverlayWebPage(url: string): boolean {
    if (!this.client || !isAllowedSteamOverlayUrl(url))
      return false;

    this.client.overlay.activateToWebPage(url);
    return true;
  }

  /** Open Steam's recurring subscription management page inside the Steam Overlay. */
  openManageSubscriptions(): boolean {
    return this.openOverlayWebPage(STEAM_SUBSCRIPTIONS_URL);
  }

  /** Update or clear a Steam Rich Presence key/value pair. */
  setRichPresence(key: string, value: string | null): boolean {
    if (!this.client || !key.trim())
      return false;

    this.client.localplayer.setRichPresence(key.trim(), value);
    return true;
  }

  /** Release Steamworks callbacks and active auth tickets before app shutdown. */
  dispose(): void {
    if (this.microTxnHandle) {
      try {
        this.microTxnHandle.disconnect();
      } catch {
        // Ignore shutdown errors.
      }
      this.microTxnHandle = null;
    }
    if (this.activeTicket) {
      try {
        this.activeTicket.cancel();
      } catch {
        // Ignore shutdown errors.
      }
      this.activeTicket = null;
    }
    this.microTxnListeners.clear();
    this.client = null;
    this.mod = null;
  }
}
