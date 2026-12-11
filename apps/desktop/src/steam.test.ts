import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadBundledDesktopConfig, parseDesktopArgs } from "./config.ts";
import {
  isAllowedSteamOverlayUrl,
  STEAM_SUBSCRIPTIONS_URL,
  SteamRuntime,
  steamLanguageToLocale,
  type SteamMicroTxnAuthPayload,
  type SteamworksClient,
  type SteamworksModule,
} from "./steam.ts";

function createFakeSteamworks(options: { restartRequired?: boolean } = {}) {
  let microTxnHandler: ((value: { app_id: number; order_id: number | bigint; authorized: boolean }) => void) | null = null;
  const disconnect = vi.fn();
  const ticketCancel = vi.fn();
  const activateToWebPage = vi.fn();
  const setRichPresence = vi.fn();
  const getAuthTicketForWebApi = vi.fn(async () => ({
    getBytes: () => Buffer.from([0xde, 0xad, 0xbe, 0xef]),
    cancel: ticketCancel,
  }));

  const client: SteamworksClient = {
    apps: { currentGameLanguage: () => "english" },
    auth: { getAuthTicketForWebApi },
    callback: {
      register: (_cb, handler) => {
        microTxnHandler = handler;
        return { disconnect };
      },
    },
    localplayer: {
      getSteamId: () => ({ steamId64: 76561198000000123n }),
      getName: () => "Kestrel",
      getIpCountry: () => "GB",
      setRichPresence,
    },
    overlay: { activateToWebPage },
    utils: {
      getAppId: () => 480,
      isSteamRunningOnSteamDeck: () => false,
    },
  };

  const mod: SteamworksModule = {
    init: vi.fn(() => client),
    restartAppIfNecessary: vi.fn(() => options.restartRequired === true),
    SteamCallback: { MicroTxnAuthorizationResponse: 9 },
  };

  return {
    mod,
    client,
    disconnect,
    ticketCancel,
    activateToWebPage,
    setRichPresence,
    getAuthTicketForWebApi,
    fireMicroTxn: (value: { app_id: number; order_id: number | bigint; authorized: boolean }) => microTxnHandler?.(value),
  };
}

describe("SteamRuntime", () => {
  it("initializes Steamworks, returns user info, issues uppercase hex tickets, and forwards BigInt order IDs", async () => {
    const fake = createFakeSteamworks();
    const runtime = new SteamRuntime(() => fake.mod);

    const init = runtime.init(480, { requireSteamRestart: true });
    expect(init).toEqual({ initialized: true, restarted: false });
    expect(runtime.available).toBe(true);
    expect(runtime.activeAppId).toBe(480);

    expect(runtime.getInfo()).toEqual({
      appId: 480,
      steamId: "76561198000000123",
      personaName: "Kestrel",
      ipCountry: "GB",
      language: "english",
      onSteamDeck: false,
    });

    const ticket1 = await runtime.getAuthTicketForWebApi("vast-backend");
    expect(ticket1).toBe("DEADBEEF");
    expect(fake.getAuthTicketForWebApi).toHaveBeenCalledWith("vast-backend", 10);

    // Issuing a second ticket cancels the first cleanly.
    await runtime.getAuthTicketForWebApi("vast-backend");
    expect(fake.ticketCancel).toHaveBeenCalledTimes(1);

    const received: SteamMicroTxnAuthPayload[] = [];
    const unsubscribe = runtime.onMicroTxnAuthorization((p) => received.push(p));
    fake.fireMicroTxn({ app_id: 480, order_id: 9007199254740995n, authorized: true });
    expect(received).toEqual([{ appId: 480, orderId: "9007199254740995", authorized: true }]);
    unsubscribe();

    expect(runtime.openManageSubscriptions()).toBe(true);
    expect(fake.activateToWebPage).toHaveBeenCalledWith(STEAM_SUBSCRIPTIONS_URL);
    expect(runtime.openOverlayWebPage("javascript:alert(1)")).toBe(false);
    expect(runtime.setRichPresence("status", "Flying in Haven")).toBe(true);
    expect(fake.setRichPresence).toHaveBeenCalledWith("status", "Flying in Haven");

    runtime.dispose();
    expect(fake.disconnect).toHaveBeenCalledTimes(1);
    expect(fake.ticketCancel).toHaveBeenCalledTimes(2);
    expect(runtime.available).toBe(false);
  });

  it("reports restarted when restartAppIfNecessary requests a Steam relaunch", () => {
    const fake = createFakeSteamworks({ restartRequired: true });
    const runtime = new SteamRuntime(() => fake.mod);
    const result = runtime.init(480, { requireSteamRestart: true });
    expect(result).toEqual({ initialized: false, restarted: true });
    expect(fake.mod.init).not.toHaveBeenCalled();
  });

  it("degrades cleanly when Steam client is not running", () => {
    const runtime = new SteamRuntime(() => {
      throw new Error("Steam client not running");
    });
    const result = runtime.init(480);
    expect(result.initialized).toBe(false);
    expect(result.restarted).toBe(false);
    expect(result.error).toContain("Steam client not running");
    expect(runtime.getInfo()).toBeNull();
  });

  it("only allows https URLs in the Steam overlay", () => {
    expect(isAllowedSteamOverlayUrl(STEAM_SUBSCRIPTIONS_URL)).toBe(true);
    expect(isAllowedSteamOverlayUrl("http://example.com")).toBe(false);
    expect(isAllowedSteamOverlayUrl("file:///etc/passwd")).toBe(false);
    expect(isAllowedSteamOverlayUrl("not a url")).toBe(false);
  });

  it("enables platform-appropriate Steam overlay switches for Windows, Linux, and macOS", () => {
    const winDefault: string[] = [];
    SteamRuntime.enableOverlaySwitches((flag) => winDefault.push(flag), { platform: "win32" });
    expect(winDefault).toEqual(["in-process-gpu", "disable-direct-composition"]);

    const winDcomp: string[] = [];
    SteamRuntime.enableOverlaySwitches((flag) => winDcomp.push(flag), { directComposition: true, platform: "win32" });
    expect(winDcomp).toEqual(["in-process-gpu"]);

    const linuxSwitches: string[] = [];
    SteamRuntime.enableOverlaySwitches((flag) => linuxSwitches.push(flag), { platform: "linux" });
    expect(linuxSwitches).toEqual([]);

    const macSwitches: string[] = [];
    SteamRuntime.enableOverlaySwitches((flag) => macSwitches.push(flag), { platform: "darwin" });
    expect(macSwitches).toEqual([]);
  });
});

describe("Steam desktop config parsing", () => {
  it("parses --steam, --steam-app-id, and DirectComposition override flags", () => {
    const parsed = parseDesktopArgs(["--steam", "--steam-app-id", "3456780"]);
    expect(parsed.steamMode).toBe(true);
    expect(parsed.steamAppId).toBe(3456780);
    expect(parsed.steamDirectCompositionOverride).toBeNull();

    expect(parseDesktopArgs(["--steam-direct-composition"]).steamDirectCompositionOverride).toBe(true);
    expect(parseDesktopArgs(["--steam-direct-composition=1"]).steamDirectCompositionOverride).toBe(true);
    expect(parseDesktopArgs([], { VAST_STEAM_DIRECT_COMPOSITION: "1" }).steamDirectCompositionOverride).toBe(true);
    expect(parseDesktopArgs(["--steam-legacy-overlay"]).steamDirectCompositionOverride).toBe(false);
    expect(parseDesktopArgs(["--steam-direct-composition=0"]).steamDirectCompositionOverride).toBe(false);
    expect(parseDesktopArgs([], { VAST_STEAM_DIRECT_COMPOSITION: "0" }).steamDirectCompositionOverride).toBe(false);
  });

  it("reads distribution and steamAppId from bundled desktop-config.json", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vast-desktop-cfg-"));
    try {
      const file = path.join(dir, "desktop-config.json");
      writeFileSync(file, JSON.stringify({ title: "Vast", distribution: "steam", steamAppId: 3456780 }), "utf8");
      const cfg = loadBundledDesktopConfig(file);
      expect(cfg.distribution).toBe("steam");
      expect(cfg.steamAppId).toBe(3456780);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("steamLanguageToLocale", () => {
  it("maps Steam's API language codes to BCP 47 tags", () => {
    expect(steamLanguageToLocale("english")).toBe("en");
    expect(steamLanguageToLocale("german")).toBe("de");
    expect(steamLanguageToLocale("Ukrainian ")).toBe("uk");
    expect(steamLanguageToLocale("brazilian")).toBe("pt-BR");
    expect(steamLanguageToLocale("schinese")).toBe("zh-CN");
  });

  it("returns null for unknown or missing codes", () => {
    expect(steamLanguageToLocale("klingon")).toBeNull();
    expect(steamLanguageToLocale("")).toBeNull();
    expect(steamLanguageToLocale(undefined)).toBeNull();
  });
});
