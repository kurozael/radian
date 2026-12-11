import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ProjectPaths } from "../paths.ts";
import type { SteamTargetSettings } from "./settings.ts";
import { CommandAbortedError, type CommandRunOptions } from "./command.ts";
import { fakeSteamCmd, fakeSteamworks, steamCmdUploadLines } from "./fake-steam.ts";
import {
  STEAMCMD_PROMPT,
  checkSteamLogin,
  checkSteamSetup,
  depotIdForPlatform,
  liveSteamBuildId,
  parseSteamBuildId,
  parseSteamCmdOutput,
  promoteSteamBuildChecked,
  promoteSteamBuildLive,
  publishSteamBuild,
  renderAppBuildVdf,
  renderDepotBuildVdf,
  steamCmdUploadProblem,
  steamDepotsToPublish,
  steamPublishSteps,
} from "./steam-publish.ts";
import { deploySteps } from "./deploy.ts";
import type { DeploySettingsValues } from "./settings.ts";

/** What steamcmd prints for a committed upload of one depot. */
const UPLOAD_OK = steamCmdUploadLines(3456780, 3456781, 7766554);

/** A throwaway project for publishSteamBuild tests. */
function steamProject(root: string): ProjectPaths {
  return {
    root,
    builds: join(root, "builds"),
    project: { title: "Vast", ident: "vast", org: "conna", file: join(root, "vast.project.json"), directory: root },
  } as unknown as ProjectPaths;
}

/** A client folder to package. */
function steamClient(root: string): string {
  const clientDir = join(root, "client");
  mkdirSync(clientDir, { recursive: true });
  writeFileSync(join(clientDir, "index.html"), "<!doctype html>", "utf8");
  return clientDir;
}

function makeSteamSettings(overrides: Partial<SteamTargetSettings> = {}): SteamTargetSettings {
  return {
    appId: 3456780,
    windowsDepotId: 3456781,
    macDepotId: 3456782,
    linuxDepotId: 3456783,
    branch: "staging",
    steamCmdPath: "",
    publishOnDeploy: false,
    promoteLiveOnDeploy: false,
    promoteLiveSteamId: "",
    hasBuildUsername: true,
    hasPublisherApiKey: true,
    ...overrides,
  };
}

describe("SteamPipe VDF generation", () => {
  it("renders valid DepotBuild VDF excluding pdb and steam_appid.txt", () => {
    const vdf = renderDepotBuildVdf({ depotId: 3456781, contentRoot: "C:\\builds\\win-unpacked" });
    expect(vdf).toContain(`"DepotBuild"`);
    expect(vdf).toContain(`"DepotID" "3456781"`);
    expect(vdf).toContain(`"FileExclusion" "steam_appid.txt"`);
    expect(vdf).toContain(`"FileExclusion" "*.pdb"`);
    expect(vdf).toContain(`"recursive" "1"`);
  });

  it("renders AppBuild VDF with SetLive for non-default branches and omits SetLive for empty or default", () => {
    const withBranch = renderAppBuildVdf({
      appId: 3456780,
      depotId: 3456781,
      depotVdfPath: "C:\\vdf\\depot.vdf",
      contentRoot: "C:\\builds\\win-unpacked",
      outputDir: "C:\\vdf\\out",
      description: "Vast 2026.12.04",
      branch: "staging",
    });
    expect(withBranch).toContain(`"AppID" "3456780"`);
    expect(withBranch).toContain(`"SetLive" "staging"`);
    expect(withBranch).toContain(`"Preview" "0"`);

    const defaultBranch = renderAppBuildVdf({
      appId: 3456780,
      depotId: 3456781,
      depotVdfPath: "C:\\vdf\\depot.vdf",
      contentRoot: "C:\\builds\\win-unpacked",
      outputDir: "C:\\vdf\\out",
      description: "Vast 2026.12.04",
      branch: "default",
    });
    expect(defaultBranch).not.toContain(`"SetLive"`);
  });
});

describe("Steam setup checks and publishing", () => {
  it("selects depot IDs by platform and validates live promotion readiness in checkSteamSetup", () => {
    const settings = makeSteamSettings({ branch: "public", promoteLiveOnDeploy: true, hasPublisherApiKey: false });
    expect(depotIdForPlatform(settings, "win32")).toBe(3456781);
    expect(depotIdForPlatform(settings, "darwin")).toBe(3456782);
    expect(depotIdForPlatform(settings, "linux")).toBe(3456783);

    const checks = checkSteamSetup(settings, "builds/vast/2026.12.04", "win32", () => "C:\\steamcmd\\steamcmd.exe");
    expect(checks.find((c) => c.label === "Live Promotion (public)")?.ok).toBe(false);
    expect(checks.find((c) => c.label === "steamcmd")?.ok).toBe(true);
    expect(steamPublishSteps(makeSteamSettings(), "win32")).toHaveLength(4);
    expect(steamPublishSteps(makeSteamSettings({ branch: "" }), "win32", "", true)[3]).toContain("SetAppBuildLive");
  });

  it("parses BuildID from steamcmd output lines", () => {
    expect(parseSteamBuildId([
      "Uploading content...",
      "Successfully finished appID 3456780 (BuildID 18492031)",
    ])).toBe(18492031);
    expect(parseSteamBuildId(["No build id here"])).toBeNull();
  });

  it("promotes a build live via ISteamApps/SetAppBuildLive/v2 for immediate 200 and mobile-2FA 201", async () => {
    const requests: Array<{ url: string; body: string }> = [];
    const fetch200 = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ response: { result: 1 } }), { status: 200 });
    }) as unknown as typeof fetch;

    const live = await promoteSteamBuildLive({
      appId: 3456780,
      buildId: 9911223,
      branch: "default",
      publisherApiKey: "0123456789abcdef0123456789abcdef",
      steamId: "76561198012345678",
      description: "Vast 2026.12.05",
      fetchImpl: fetch200,
    });
    expect(live.status).toBe("live");
    expect(live.branch).toBe("public");
    expect(requests[0].url).toBe("https://partner.steam-api.com/ISteamApps/SetAppBuildLive/v2/");
    expect(requests[0].body).toContain("betakey=public");
    expect(requests[0].body).toContain("buildid=9911223");
    expect(requests[0].body).toContain("steamid=76561198012345678");

    const fetch201 = vi.fn(async () => new Response(JSON.stringify({ response: { message: "Check Steam Guard" } }), { status: 201 })) as unknown as typeof fetch;
    const pending = await promoteSteamBuildLive({
      appId: 3456780,
      buildId: 9911224,
      branch: "",
      publisherApiKey: "0123456789abcdef0123456789abcdef",
      steamId: "76561198012345678",
      fetchImpl: fetch201,
    });
    expect(pending.status).toBe("pending_confirmation");
    expect(pending.message).toContain("Steam Mobile App");
  });

  it("uploads without VDF SetLive and calls SetAppBuildLive when promoteLive targets the public branch", async () => {
    const root = mkdtempSync(join(tmpdir(), "vast-steam-live-"));
    try {
      const clientDir = join(root, "client");
      const outDir = join(root, "steam-out");
      mkdirSync(clientDir, { recursive: true });
      writeFileSync(join(clientDir, "index.html"), "<!doctype html>", "utf8");

      const command = vi.fn(async (_cmd: string, args: string[], log: (line: string) => void) => {
        if (args.includes("--steam")) {
          const unpacked = join(outDir, "win-unpacked");
          mkdirSync(unpacked, { recursive: true });
          writeFileSync(join(unpacked, "Vast.exe"), "fake-exe", "utf8");
        } else {
          log("Successfully finished appID 3456780 build (BuildID 7766554)");
        }
      });

      const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ response: { result: 1 } }), { status: 201 })) as unknown as typeof fetch;

      const paths = {
        root,
        builds: join(root, "builds"),
        project: { title: "Vast", ident: "vast", org: "conna", file: join(root, "vast.project.json"), directory: root },
      } as unknown as ProjectPaths;

      const result = await publishSteamBuild({
        paths,
        steam: makeSteamSettings({ linuxDepotId: 0, branch: "", promoteLiveOnDeploy: true, promoteLiveSteamId: "76561198012345678" }),
        buildUsername: "vast_builder",
        publisherApiKey: "0123456789abcdef0123456789abcdef",
        version: "2026.12.05-074500",
        clientDir,
        outDir,
        platform: "win32",
        promoteLive: true,
        fetchImpl,
        findCmd: () => "C:\\steamcmd\\steamcmd.exe",
        command,
        log: () => {},
      });

      expect(readFileSync(result.appVdfPath, "utf8")).not.toContain(`"SetLive"`);
      expect(result.buildId).toBe(7766554);
      expect(result.branch).toBe("public");
      expect(result.promotion?.status).toBe("pending_confirmation");
      expect(result.promotion?.via).toBe("webapi");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reflects per-run includeSteam and promoteSteamLive overrides in Full Deploy steps", () => {
    const settings = {
      cloudflare: {
        target: "workers",
        workerName: "vast",
        customDomain: "play.vastmmo.com",
        accountId: "acc",
        project: "",
        productionBranch: "main",
        previewBranch: "preview",
        siteUrl: "https://play.vastmmo.com",
        zoneId: "",
        keepPrevious: 2,
        publishDesktopOnDeploy: false,
        desktopBucket: "vast-downloads",
        desktopDomain: "",
        desktopInstallerName: "Vast-Setup.exe",
      },
      hasToken: true,
      host: {
        sshHost: "root@1.2.3.4",
        sshPort: 22,
        hostKeys: ["ssh-ed25519 AAAA"],
        service: "vast-server",
        releaseRoot: "/opt/vast-server",
        dataDir: "/var/lib/vast-server",
        healthUrl: "",
        countdownCommand: "",
        countdownSeconds: 60,
        keepReleases: 5,
        keepBackups: 20,
        runChecks: true,
        signalingHost: "game.vastmmo.com",
        nginx: "letsencrypt",
        letsEncryptEmail: "ops@vastmmo.com",
        originCertificate: "",
        gamePort: 7777,
        udpPortRange: "40000-42999",
        listenAddress: "127.0.0.1",
        trustProxy: true,
        allowedOrigins: ["https://play.vastmmo.com"],
        hasPrivateKey: true,
        manageHost: true,
        deployUser: "deploy",
        publicIp: "",
      },
      steam: makeSteamSettings({ branch: "", publishOnDeploy: false, promoteLiveOnDeploy: false }),
      notes: [],
    } as DeploySettingsValues;

    const withoutSteam = deploySteps(settings);
    expect(withoutSteam.some((s) => s.includes("SteamPipe"))).toBe(false);

    const expectedDepot = depotIdForPlatform(settings.steam!);
    const withSteamManual = deploySteps(settings, { includeSteam: true, promoteSteamLive: false });
    expect(withSteamManual.some((s) => s.includes(`upload Depot ${expectedDepot} via steamcmd as a new BuildID, not live`))).toBe(true);
    expect(withSteamManual.some((s) => s.includes("for you to set live on Steamworks"))).toBe(true);

    const withSteamPublicLive = deploySteps(settings, { includeSteam: true, promoteSteamLive: true });
    expect(withSteamPublicLive.some((s) => s.includes("SetAppBuildLive") && s.includes(`"public"`) && s.includes("previous BuildID live again"))).toBe(true);
    // Staged before the server switch, set live after the health check, like the Worker version.
    const upload = withSteamPublicLive.findIndex((s) => s.includes("as a new BuildID, not live"));
    const stop = withSteamPublicLive.findIndex((s) => s.startsWith("systemctl stop"));
    const health = withSteamPublicLive.findIndex((s) => s.startsWith("Wait for /status"));
    const promote = withSteamPublicLive.findIndex((s) => s.includes("SetAppBuildLive"));
    expect(upload).toBeGreaterThan(-1);
    expect(stop).toBeGreaterThan(upload);
    expect(promote).toBeGreaterThan(health);

    // The project default: Include Steam Build In Full Deploy is on once an App ID is set, and off for a project without one.
    expect(deploySteps({ ...settings, steam: makeSteamSettings({ publishOnDeploy: true }) }).some((s) => s.includes("steamcmd"))).toBe(true);
    expect(deploySteps({ ...settings, steam: makeSteamSettings({ publishOnDeploy: true, appId: 0 }) }).some((s) => s.includes("steamcmd"))).toBe(false);
  });

  it("packages unpacked Steam build, writes VDF manifests, and invokes steamcmd", async () => {
    const root = mkdtempSync(join(tmpdir(), "vast-steam-pub-"));
    try {
      const clientDir = join(root, "client");
      const outDir = join(root, "steam-out");
      mkdirSync(clientDir, { recursive: true });
      writeFileSync(join(clientDir, "index.html"), "<!doctype html>", "utf8");

      const calls: Array<{ cmd: string; args: string[] }> = [];
      const command = vi.fn(async (cmd: string, args: string[], log: (line: string) => void) => {
        calls.push({ cmd, args });
        if (args.includes("--steam")) {
          const unpacked = join(outDir, "win-unpacked");
          mkdirSync(unpacked, { recursive: true });
          writeFileSync(join(unpacked, "Vast.exe"), "fake-exe", "utf8");
        } else {
          for (const line of UPLOAD_OK)
            log(line);
        }
      });

      const paths = {
        root,
        builds: join(root, "builds"),
        project: { title: "Vast", ident: "vast", org: "conna", file: join(root, "vast.project.json"), directory: root },
      } as unknown as ProjectPaths;

      const result = await publishSteamBuild({
        paths,
        steam: makeSteamSettings({ linuxDepotId: 0 }),
        buildUsername: "vast_builder",
        version: "2026.12.04-150000",
        clientDir,
        outDir,
        platform: "win32",
        findCmd: () => "C:\\steamcmd\\steamcmd.exe",
        command,
        log: () => {},
      });

      expect(result.appId).toBe(3456780);
      expect(result.depotId).toBe(3456781);
      expect(result.depots).toHaveLength(1);
      expect(result.branch).toBe("staging");
      expect(result.buildId).toBe(7766554);
      expect(result.promotion).toMatchObject({ status: "live", via: "steampipe", buildId: 7766554 });
      expect(existsSync(result.appVdfPath)).toBe(true);
      expect(existsSync(result.depotVdfPath)).toBe(true);
      expect(readFileSync(result.appVdfPath, "utf8")).toContain(`"SetLive" "staging"`);
      expect(readFileSync(result.depotVdfPath, "utf8")).toContain(`"DepotID" "3456781"`);

      expect(calls).toHaveLength(2);
      expect(calls[0].args).toContain("--steam");
      expect(calls[0].args).toContain("3456780");
      expect(calls[1].cmd).toBe("C:\\steamcmd\\steamcmd.exe");
      expect(calls[1].args).toEqual(["+login", "vast_builder", "+run_app_build", result.appVdfPath, "+quit"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("packages and uploads Windows and Linux depots together in one atomic SteamPipe build when LinuxDepotId is configured", async () => {
    const root = mkdtempSync(join(tmpdir(), "vast-steam-multi-"));
    try {
      const clientDir = steamClient(root);
      const outDir = join(root, "steam-out");
      const fake = fakeSteamCmd({ appId: 3456780, depotId: 3456781 });
      const steam = makeSteamSettings({ windowsDepotId: 3456781, linuxDepotId: 3456783, branch: "staging" });

      expect(steamDepotsToPublish(steam, "win32")).toEqual([
        { platform: "win32", depotId: 3456781 },
        { platform: "linux", depotId: 3456783 },
      ]);
      expect(steamPublishSteps(steam, "win32")[1]).toContain("Windows x64 + Linux x64");
      expect(steamPublishSteps(steam, "win32")[3]).toContain("3456781 + 3456783");

      const result = await publishSteamBuild({
        paths: steamProject(root),
        steam,
        buildUsername: "vast_builder",
        version: "2026.12.09-214500",
        clientDir,
        outDir,
        platform: "win32",
        findCmd: () => "C:\\steamcmd\\steamcmd.exe",
        command: fake.command,
        log: () => {},
      });

      expect(result.depotId).toBe(3456781);
      expect(result.depots.map((d) => [d.platform, d.depotId])).toEqual([
        ["win32", 3456781],
        ["linux", 3456783],
      ]);
      const appVdf = readFileSync(result.appVdfPath, "utf8");
      expect(appVdf).toContain(`"3456781"`);
      expect(appVdf).toContain(`"3456783"`);
      expect(fake.runs).toHaveLength(3);
      expect(fake.runs[1].args).toContain("--platform");
      expect(fake.runs[1].args).toContain("linux");
      expect(fake.runs[2].args).toEqual(["+login", "vast_builder", "+run_app_build", result.appVdfPath, "+quit"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uploads pre-built macOS extraDepots alongside Windows and Linux in one atomic 3-depot SteamPipe build", async () => {
    const root = mkdtempSync(join(tmpdir(), "vast-steam-3os-"));
    try {
      const clientDir = steamClient(root);
      const outDir = join(root, "steam-out");
      const macDir = join(root, "mac-universal");
      mkdirSync(join(macDir, "Vast.app"), { recursive: true });

      const fake = fakeSteamCmd({ appId: 3456780, depotId: 3456781 });
      const steam = makeSteamSettings({ windowsDepotId: 3456781, macDepotId: 3456782, linuxDepotId: 3456783, branch: "staging" });

      const checks = checkSteamSetup(steam, clientDir, "win32", () => "C:\\steamcmd\\steamcmd.exe");
      const macCheck = checks.find((c) => c.label === "macOS Depot ID");
      expect(macCheck).toBeDefined();
      expect(macCheck?.ok).toBeNull();
      expect(macCheck?.detail).toContain("3456782");
      expect(macCheck?.detail).toContain("steam-release.yml");

      const result = await publishSteamBuild({
        paths: steamProject(root),
        steam,
        buildUsername: "vast_builder",
        version: "2026.12.09-220500",
        clientDir,
        outDir,
        platform: "win32",
        findCmd: () => "C:\\steamcmd\\steamcmd.exe",
        command: fake.command,
        log: () => {},
        extraDepots: [{ platform: "darwin", depotId: 3456782, contentRoot: macDir }],
      });

      expect(result.depots.map((d) => [d.platform, d.depotId])).toEqual([
        ["win32", 3456781],
        ["linux", 3456783],
        ["darwin", 3456782],
      ]);
      const appVdf = readFileSync(result.appVdfPath, "utf8");
      expect(appVdf).toContain(`"3456781"`);
      expect(appVdf).toContain(`"3456783"`);
      expect(appVdf).toContain(`"3456782"`);
      expect(appVdf).toContain("Windows x64 + Linux x64 + macOS");
      expect(readFileSync(result.depots[2].depotVdfPath, "utf8")).toContain(`"DepotID" "3456782"`);

      // Also verify extraDepots rejects a leaked steam_appid.txt
      writeFileSync(join(macDir, "steam_appid.txt"), "3456780", "utf8");
      await expect(
        publishSteamBuild({
          paths: steamProject(root),
          steam,
          buildUsername: "vast_builder",
          version: "2026.12.09-220501",
          clientDir,
          outDir: join(root, "steam-out-2"),
          platform: "win32",
          findCmd: () => "C:\\steamcmd\\steamcmd.exe",
          command: fake.command,
          log: () => {},
          extraDepots: [{ platform: "darwin", depotId: 3456782, contentRoot: macDir }],
        }),
      ).rejects.toThrow("steam_appid.txt");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses to upload if steam_appid.txt exists in the unpacked directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "vast-steam-leak-"));
    try {
      const clientDir = join(root, "client");
      const outDir = join(root, "steam-out");
      mkdirSync(clientDir, { recursive: true });
      writeFileSync(join(clientDir, "index.html"), "<!doctype html>", "utf8");

      const command = vi.fn(async (_cmd: string, args: string[]) => {
        if (args.includes("--steam")) {
          const unpacked = join(outDir, "win-unpacked");
          mkdirSync(unpacked, { recursive: true });
          writeFileSync(join(unpacked, "steam_appid.txt"), "3456780", "utf8");
        }
      });

      const paths = {
        root,
        builds: join(root, "builds"),
        project: { title: "Vast", ident: "vast", org: "conna", file: join(root, "vast.project.json"), directory: root },
      } as unknown as ProjectPaths;

      await expect(
        publishSteamBuild({
          paths,
          steam: makeSteamSettings(),
          buildUsername: "vast_builder",
          version: "2026.12.04-150000",
          clientDir,
          outDir,
          platform: "win32",
          findCmd: () => "C:\\steamcmd\\steamcmd.exe",
          command,
          log: () => {},
        }),
      ).rejects.toThrow("steam_appid.txt");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** publishSteamBuild options shared by the verdict tests. */
function uploadOptions(root: string, outDir: string, command: Parameters<typeof publishSteamBuild>[0]["command"], log: (line: string) => void = () => {}) {
  return { paths: steamProject(root), steam: makeSteamSettings(), buildUsername: "vast_builder", version: `2026.12.06-${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}`, clientDir: steamClient(root), outDir, platform: "win32" as const, findCmd: () => "C:\\steamcmd\\steamcmd.exe", command, log };
}

describe("steamcmd output is the verdict, not its exit code", () => {
  it("reads BuildID, success, login and depot markers and collects Steam's error lines", () => {
    const ok = parseSteamCmdOutput(UPLOAD_OK.map((l) => `  ${l}`));
    expect(ok).toMatchObject({ buildId: 7766554, success: true, loggedIn: true, prompted: false, depots: [3456781], errors: [] });
    expect(steamCmdUploadProblem(ok, [3456781])).toBeNull();

    const silent = parseSteamCmdOutput(["Logging in user 'vast_builder' to Steam Public...OK", "Uploading content..."]);
    expect(steamCmdUploadProblem(silent, [3456781])).toMatch(/without printing a BuildID/);

    const failed = parseSteamCmdOutput(["Logging in user 'vast_builder' to Steam Public...OK", "ERROR! Failed to commit build for app 3456780 (Failure)"]);
    expect(steamCmdUploadProblem(failed, [3456781])).toMatch(/steamcmd reported: ERROR! Failed to commit build/);
    expect(steamCmdUploadProblem(failed, [3456781])).not.toMatch(/Refresh the cached login/);

    const login = parseSteamCmdOutput(["Logging in user 'vast_builder' to Steam Public...FAILED (Invalid Password)"]);
    expect(steamCmdUploadProblem(login, [3456781], "vast_builder")).toMatch(/Invalid Password.*Refresh the cached login.*\+login vast_builder \+quit/);

    const prompted = parseSteamCmdOutput(["Logging in user 'vast_builder' to Steam Public...", "password:"]);
    expect(prompted.prompted).toBe(true);
    expect(steamCmdUploadProblem(prompted, [3456781])).toMatch(/password or Steam Guard code/);
    expect(STEAMCMD_PROMPT.test("Steam Guard code:")).toBe(true);
    expect(STEAMCMD_PROMPT.test("Two-factor code:")).toBe(true);
    expect(STEAMCMD_PROMPT.test("Loading Steam API...OK")).toBe(false);

    const noSuccess = parseSteamCmdOutput(["Building depot 3456781 ...", "BuildID 5 assigned"]);
    expect(steamCmdUploadProblem(noSuccess, [3456781])).toMatch(/not its "Successfully finished" line/);

    const wrongDepot = parseSteamCmdOutput(["Building depot 999 ...", "Successfully finished AppID 3456780 build (BuildID 12)."]);
    expect(steamCmdUploadProblem(wrongDepot, [3456781])).toMatch(/without uploading depot 3456781/);
  });

  it("runs steamcmd with stdin closed, a time limit and a prompt abort, and fails an exit 0 without a BuildID", async () => {
    const root = mkdtempSync(join(tmpdir(), "vast-steam-verdict-"));
    try {
      const good = fakeSteamCmd({ appId: 3456780, depotId: 3456781 });
      const result = await publishSteamBuild({ ...uploadOptions(root, join(root, "good"), good.command), steam: makeSteamSettings({ branch: "" }), promoteLive: false });
      expect(result.buildId).toBe(7766554);
      expect(result.promotion).toBeNull();
      const steamRun = good.runs.find((r) => r.cmd.endsWith("steamcmd.exe"))!;
      expect(steamRun.options).toMatchObject({ stdin: "ignore", timeoutMs: 90 * 60_000 });
      expect(steamRun.options?.abortOn?.pattern.test("password:")).toBe(true);

      const quiet = fakeSteamCmd({ appId: 3456780, depotId: 3456781, uploadOutput: ["Logging in user 'vast_builder' to Steam Public...OK", "Uploading content..."] });
      await expect(publishSteamBuild(uploadOptions(root, join(root, "quiet"), quiet.command))).rejects.toThrow(/without printing a BuildID/);

      const lines: string[] = [];
      const broken = fakeSteamCmd({ appId: 3456780, depotId: 3456781, uploadOutput: ["Logging in user 'vast_builder' to Steam Public...OK", "ERROR! Failed to commit build for app 3456780 (Access Denied)"], uploadFailure: () => new Error("steamcmd exited with 8") });
      await expect(publishSteamBuild(uploadOptions(root, join(root, "broken"), broken.command, (l) => lines.push(l))))
        .rejects.toThrow(/exited with 8\. Steam said: ERROR! Failed to commit build for app 3456780 \(Access Denied\)/);
      expect(lines.some((l) => l.includes("Access Denied"))).toBe(true);

      const expired = fakeSteamCmd({ appId: 3456780, depotId: 3456781, uploadOutput: ["Logging in user 'vast_builder' to Steam Public...", "password:"], uploadFailure: (options) => new CommandAbortedError(options!.abortOn!.message, "prompt") });
      await expect(publishSteamBuild(uploadOptions(root, join(root, "expired"), expired.command)))
        .rejects.toThrow(/cached login of the build account has expired.*\+login vast_builder \+quit/);

      const hung = fakeSteamCmd({ appId: 3456780, depotId: 3456781, uploadOutput: ["Logging in user 'vast_builder' to Steam Public..."], uploadFailure: () => new CommandAbortedError("steamcmd.exe did not finish within 5400 s and was stopped", "timeout") });
      await expect(publishSteamBuild(uploadOptions(root, join(root, "hung"), hung.command)))
        .rejects.toThrow(/did not finish within 5400 s.*waiting for a password or Steam Guard code/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("Check Steam Setup verifies the cached login without uploading", async () => {
    const steam = makeSteamSettings();
    const fake = fakeSteamCmd({ appId: 3456780, depotId: 3456781 });
    const ok = await checkSteamLogin({ steam, buildUsername: "vast_builder", command: fake.command, platform: "win32", findCmd: () => "C:\\steamcmd\\steamcmd.exe" });
    expect(ok).toMatchObject({ ok: true, label: "steamcmd login" });
    expect(fake.runs[0].args).toEqual(["+login", "vast_builder", "+quit"]);
    expect(fake.runs[0].options).toMatchObject({ stdin: "ignore", timeoutMs: 3 * 60_000 });

    const expired = async (_cmd: string, _args: string[], log: (line: string) => void, options?: CommandRunOptions) => {
      log("Logging in user 'vast_builder' to Steam Public...");
      log("password:");
      throw new CommandAbortedError(options!.abortOn!.message, "prompt");
    };
    const bad = await checkSteamLogin({ steam, buildUsername: "vast_builder", command: expired, platform: "win32", findCmd: () => "C:\\steamcmd\\steamcmd.exe" });
    expect(bad.ok).toBe(false);
    expect(bad.detail).toMatch(/expired.*\+login vast_builder \+quit/);

    const denied = async (_cmd: string, _args: string[], log: (line: string) => void) => {
      log("Logging in user 'vast_builder' to Steam Public...FAILED (Account Logon Denied)");
    };
    const deniedCheck = await checkSteamLogin({ steam, buildUsername: "vast_builder", command: denied, platform: "win32", findCmd: () => "C:\\steamcmd\\steamcmd.exe" });
    expect(deniedCheck.ok).toBe(false);
    expect(deniedCheck.detail).toMatch(/Account Logon Denied/);

    expect((await checkSteamLogin({ steam, buildUsername: "", command: fake.command, platform: "win32", findCmd: () => "C:\\steamcmd\\steamcmd.exe" })).ok).toBe(false);
    expect((await checkSteamLogin({ steam, buildUsername: "vast_builder", command: fake.command, platform: "win32", findCmd: () => null })).ok).toBe(false);
  });
});

describe("Steam promotion is verified and undone like a Worker deployment", () => {
  const key = "0123456789abcdef0123456789abcdef";

  it("reads the live BuildID of a branch", async () => {
    const steam = fakeSteamworks({ public: 100, staging: 200 });
    expect(await liveSteamBuildId({ appId: 3456780, branch: "", publisherApiKey: key, fetchImpl: steam.fetchImpl })).toBe(100);
    expect(await liveSteamBuildId({ appId: 3456780, branch: "staging", publisherApiKey: key, fetchImpl: steam.fetchImpl })).toBe(200);
    expect(await liveSteamBuildId({ appId: 3456780, branch: "nightly", publisherApiKey: key, fetchImpl: steam.fetchImpl })).toBeNull();
    await expect(liveSteamBuildId({ appId: 3456780, branch: "", publisherApiKey: "", fetchImpl: steam.fetchImpl })).rejects.toThrow(/Publisher Web API Key/);
  });

  it("promotes, confirms the branch serves the new build and remembers the previous one", async () => {
    const steam = fakeSteamworks({ public: 100 });
    const lines: string[] = [];
    const outcome = await promoteSteamBuildChecked({ appId: 3456780, buildId: 101, branch: "", publisherApiKey: key, fetchImpl: steam.fetchImpl, log: (l) => lines.push(l), checks: { attempts: 2, delayMs: 0 } });
    expect(outcome).toMatchObject({ previousBuildId: 100, verified: true, promotion: { status: "live", buildId: 101 } });
    expect(steam.state.live.public).toBe(101);
    expect(steam.state.setLive).toEqual([{ buildid: "101", betakey: "public" }]);
    expect(lines.join("\n")).toMatch(/serves BuildID 100 before the switch/);
    expect(lines.join("\n")).toMatch(/confirms branch "public" serves BuildID 101/);
  });

  it("sets the previous build live again when the branch does not pick the new one up", async () => {
    const steam = fakeSteamworks({ staging: 200 });
    steam.state.stuck = true;
    await expect(promoteSteamBuildChecked({ appId: 3456780, buildId: 201, branch: "staging", publisherApiKey: key, fetchImpl: steam.fetchImpl, log: () => {}, checks: { attempts: 3, delayMs: 0 } }))
      .rejects.toThrow(/reports BuildID 200 live on "staging" after SetAppBuildLive accepted BuildID 201; BuildID 200 is live again/);
    expect(steam.state.setLive).toEqual([{ buildid: "201", betakey: "staging" }, { buildid: "200", betakey: "staging" }]);
  });

  it("reports a pending Steam Mobile confirmation as not live and does not touch the branch again", async () => {
    const steam = fakeSteamworks({ public: 100 });
    steam.state.pending = true;
    const outcome = await promoteSteamBuildChecked({ appId: 3456780, buildId: 101, branch: "public", publisherApiKey: key, steamId: "76561198012345678", fetchImpl: steam.fetchImpl, log: () => {}, checks: { attempts: 1, delayMs: 0 } });
    expect(outcome).toMatchObject({ previousBuildId: 100, verified: false, promotion: { status: "pending_confirmation" } });
    expect(steam.state.setLive).toHaveLength(1);
    expect(steam.state.live.public).toBe(100);
  });
});

