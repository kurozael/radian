/** How this desktop shell was packaged and distributed. */
export type DesktopDistribution = "standalone" | "steam" | "msstore";

/** Display mode for the native desktop shell window. */
export type DesktopDisplayMode = "windowed" | "borderless" | "fullscreen";

/** Result delivered to the desktop renderer when an external OS browser sign-in returns via custom URL scheme. */
export interface DesktopAuthCallback {
  /** Single-use authorization code to exchange for a session and game token. */
  readonly code?: string;
  /** Short machine-readable failure code when sign-in was cancelled or denied. */
  readonly error?: string;
}

/** Local Steam user and environment metadata reported by the Steamworks SDK in Steam builds. */
export interface DesktopSteamInfo {
  /** Active Steam App ID. */
  readonly appId: number;
  /** 64-bit Steam ID encoded as a decimal string. */
  readonly steamId: string;
  /** Current Steam persona name. */
  readonly personaName: string;
  /** 2-letter ISO 3166-1 alpha-2 IP country code (e.g. `"US"`, `"GB"`). */
  readonly ipCountry: string;
  /** Current Steam game language (e.g. `"english"`). */
  readonly language: string;
  /** True when running inside Steam Deck / SteamOS Big Picture hardware. */
  readonly onSteamDeck: boolean;
}

/** Result delivered when the player approves or cancels a Steam Wallet microtransaction / subscription in the overlay. */
export interface SteamMicroTxnAuthResponse {
  /** Steam App ID associated with the transaction. */
  readonly appId: number;
  /** Order ID encoded as a decimal string (safe for 64-bit order IDs). */
  readonly orderId: string;
  /** True when the player approved the purchase/agreement; false when cancelled. */
  readonly authorized: boolean;
}

/** Steamworks SDK bridge exposed on `window.vastDesktop.steam` inside Steam-distributed desktop builds. */
export interface DesktopSteamBridge {
  /** True when the Steamworks SDK initialized cleanly with a running Steam client. */
  readonly available: boolean;
  /** Configured Steam App ID for this build (0 when unset). */
  readonly appId: number;
  /** Read local Steam identity and environment details, or null when Steamworks is unavailable. */
  getInfo(): Promise<DesktopSteamInfo | null>;
  /** Request an uppercase hex-encoded Web API auth ticket (`ISteamUserAuth/AuthenticateUserTicket/v1`). */
  getAuthTicketForWebApi(identity?: string): Promise<string>;
  /** Open an `https://` URL inside the Steam Overlay browser (falls back to false when unavailable). */
  openOverlayWebPage(url: string): Promise<boolean>;
  /** Open Steam's recurring subscription management page inside the Steam Overlay. */
  openManageSubscriptions(): Promise<boolean>;
  /** Set or clear a Steam Rich Presence key/value pair. */
  setRichPresence(key: string, value: string | null): Promise<boolean>;
  /** Subscribe to Steam Wallet `MicroTxnAuthorizationResponse` callbacks. Returns an unsubscribe function. */
  onMicroTxnAuthorization(listener: (response: SteamMicroTxnAuthResponse) => void): () => void;
}

/**
 * Typed bridge exposed on `window.vastDesktop` by the standalone desktop shell (`@radianengine/desktop`). The web client
 * feature-detects this through {@link desktopBridge} and never imports Electron directly.
 */
export interface DesktopBridge {
  /** Always true inside the desktop shell. */
  readonly isDesktop: true;
  /** Distribution channel (`"standalone"`, `"steam"`, or `"msstore"`). */
  readonly distribution?: DesktopDistribution;
  /** Host operating system platform (`win32`, `darwin`, `linux`). */
  readonly platform: string;
  /** Desktop shell version string. */
  readonly version: string;
  /**
   * The platform's language as a BCP 47 tag (the Steam client's game language in Steam builds, e.g. `"de"` or
   * `"pt-BR"`), or null when the shell does not know one. The boot script prefers it over the browser's languages
   * when the player has not chosen a language in the game's settings.
   */
  readonly locale?: string | null;
  /** Steamworks SDK bridge when running a Steam build (undefined in standalone builds). */
  readonly steam?: DesktopSteamBridge;
  /** Query whether the native window is currently fullscreen. */
  isFullscreen(): Promise<boolean>;
  /** Switch the native window into or out of fullscreen. */
  setFullscreen(fullscreen: boolean): Promise<boolean>;
  /** Toggle native fullscreen and return the new state. */
  toggleFullscreen(): Promise<boolean>;
  /** Subscribe to native fullscreen transitions (e.g. F11 or OS window chrome). Returns an unsubscribe function. */
  onFullscreenChange?(listener: (fullscreen: boolean) => void): () => void;
  /** Read the current desktop window display mode (`"windowed"`, `"borderless"`, or `"fullscreen"`). */
  getDisplayMode?(): Promise<DesktopDisplayMode>;
  /** Switch the desktop window display mode live and persist it for future launches. */
  setDisplayMode?(mode: DesktopDisplayMode): Promise<DesktopDisplayMode>;
  /** Subscribe to native display mode transitions. Returns an unsubscribe function. */
  onDisplayModeChange?(listener: (mode: DesktopDisplayMode) => void): () => void;
  /** Open an external `http(s):` URL in the user's default browser (e.g. Stripe Checkout or sign-in). */
  openExternal(url: string): Promise<boolean>;
  /** Subscribe to deep-link auth callbacks delivered from the OS browser (`<scheme>://auth?...`). */
  onAuthCallback?(listener: (result: DesktopAuthCallback) => void): () => void;
  /** Read and clear any auth callback that arrived before the renderer attached a listener. */
  takePendingAuthCallback?(): Promise<DesktopAuthCallback | null>;
  /** Read whether VSync is enabled (takes effect on next app launch). */
  getVsync(): Promise<boolean>;
  /** Persist VSync preference for the next app launch. */
  setVsync(enabled: boolean): Promise<boolean>;
  /** Close the desktop application cleanly. */
  quit(): void;
}

/** Return the desktop bridge when running inside `@radianengine/desktop`, or null in a normal browser. */
export function desktopBridge(): DesktopBridge | null {
  const candidate = (globalThis as { vastDesktop?: unknown }).vastDesktop;
  if (!candidate || typeof candidate !== "object")
    return null;

  return (candidate as Partial<DesktopBridge>).isDesktop === true ? (candidate as DesktopBridge) : null;
}
