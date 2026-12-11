import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { CommandLog, CommandRunOptions, CommandRunner } from "./command.ts";

/** What steamcmd prints for a committed upload of one or more depots as `buildId`. */
export function steamCmdUploadLines(appId: number, depotId: number | readonly number[], buildId: number, account = "vast_builder"): string[] {
  const depotIds = Array.isArray(depotId) ? depotId : [depotId];
  return [
    `Logging in user '${account}' to Steam Public...OK`,
    "Waiting for user info...OK",
    ...depotIds.map((id) => `Building depot ${id} ...`),
    "Uploading content...",
    `Successfully finished AppID ${appId} build (BuildID ${buildId}).`,
  ];
}

/** One recorded run of the fake runner. */
export interface FakeSteamRun {
  /** The command. */
  cmd: string;
  /** Its arguments. */
  args: string[];
  /** The run options the caller asked for. */
  options?: CommandRunOptions;
}

/** How the fake steamcmd behaves. */
export interface FakeSteamCmdOptions {
  /** The App ID the success line names. */
  appId: number;
  /** The depot the "Building depot" line names. */
  depotId: number;
  /** The first BuildID handed out; each upload gets the next one. */
  firstBuildId?: number;
  /** Output of an upload instead of the success lines (a run that printed no BuildID, or Steam's error text). */
  uploadOutput?: readonly string[];
  /** Make the upload fail with this error after printing its output (an exit code, a prompt abort, a timeout). */
  uploadFailure?: (options?: CommandRunOptions) => Error;
  /** Called before each steamcmd run (tests record ordering against other events). */
  onSteamCmd?: (args: string[]) => void;
}

/**
 * A fake `pack-desktop.mjs --steam` and steamcmd for tests: the packer writes the unpacked app the depot is built from,
 * steamcmd prints what the real one prints (login, depot, `Successfully finished ... (BuildID n)`) and records the
 * options it ran with, so a test can check stdin was closed and the time limit set. Never touches Steam.
 */
export function fakeSteamCmd(options: FakeSteamCmdOptions): { command: CommandRunner; runs: FakeSteamRun[]; buildIds: number[] } {
  const runs: FakeSteamRun[] = [];
  const buildIds: number[] = [];
  let next = options.firstBuildId ?? 7766554;
  const command: CommandRunner = async (cmd: string, args: string[], log: CommandLog, runOptions?: CommandRunOptions) => {
    runs.push({ cmd, args, options: runOptions });
    const outIdx = args.indexOf("--out-dir");
    if (args.includes("--steam") && outIdx >= 0) {
      const platIdx = args.indexOf("--platform");
      const targetPlatform = platIdx >= 0 ? args[platIdx + 1] : "win32";
      if (targetPlatform === "linux") {
        const unpacked = join(args[outIdx + 1], "linux-unpacked");
        mkdirSync(unpacked, { recursive: true });
        writeFileSync(join(unpacked, "vast"), "fake-linux-bin", "utf8");
        writeFileSync(join(unpacked, "launch.sh"), "#!/usr/bin/env sh\n", "utf8");
      } else {
        const unpacked = join(args[outIdx + 1], "win-unpacked");
        mkdirSync(unpacked, { recursive: true });
        writeFileSync(join(unpacked, "Vast.exe"), "fake-exe", "utf8");
      }
      return;
    }

    if (!/steamcmd/i.test(basename(cmd)))
      return;

    options.onSteamCmd?.(args);
    const runIdx = args.indexOf("+run_app_build");
    const upload = runIdx >= 0;
    const buildId = next++;
    let uploadDepots: number[] = [options.depotId];
    if (upload && runIdx + 1 < args.length && existsSync(args[runIdx + 1])) {
      const vdf = readFileSync(args[runIdx + 1], "utf8");
      const parsed = [...vdf.matchAll(/"(\d+)"\s+"[^"]*depot_build_\d+\.vdf"/g)].map((m) => Number(m[1]));
      if (parsed.length > 0)
        uploadDepots = parsed;
    }
    const lines = upload
      ? options.uploadOutput ?? steamCmdUploadLines(options.appId, uploadDepots, buildId)
      : ["Logging in user 'vast_builder' to Steam Public...OK", "Waiting for user info...OK"];
    for (const line of lines)
      log(`  ${line}`);

    if (upload && options.uploadFailure)
      throw options.uploadFailure(runOptions);

    if (upload && !options.uploadOutput)
      buildIds.push(buildId);
  };
  return { command, runs, buildIds };
}

/** The live state of a fake Steamworks app. */
export interface FakeSteamworksState {
  /** The BuildID each branch serves. */
  live: Record<string, number>;
  /** Every SetAppBuildLive call, in order. */
  setLive: Array<{ buildid: string; betakey: string }>;
  /** Accept SetAppBuildLive but leave the branch unchanged (the promotion that does not take). */
  stuck: boolean;
  /** Answer SetAppBuildLive with 201 (a released app's public branch waiting for the Steam Mobile confirmation). */
  pending: boolean;
  /** Every request's URL (keys redacted by the caller before logging). */
  requests: string[];
}

/**
 * A fake Steamworks partner Web API: `GetAppBetas` reports what each branch serves and `SetAppBuildLive` moves a branch
 * unless `stuck`, or only queues it when `pending`. `fetchImpl` answers Steam URLs and hands everything else to `next`
 * (the fake Cloudflare in deploy tests).
 */
export function fakeSteamworks(initial: Record<string, number> = { public: 100 }, next?: typeof fetch): { state: FakeSteamworksState; fetchImpl: typeof fetch } {
  const state: FakeSteamworksState = { live: { ...initial }, setLive: [], stuck: false, pending: false, requests: [] };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://partner.steam-api.com/")) {
      if (!next)
        return new Response("not steam", { status: 404 });

      return next(input, init);
    }

    state.requests.push(url);
    if (url.includes("/ISteamApps/GetAppBetas/v1/")) {
      const betas = Object.fromEntries(Object.entries(state.live).map(([k, v]) => [k, { BuildID: v, Description: "", ReqPassword: false, ReqLocalCS: false }]));
      return new Response(JSON.stringify({ response: { result: 1, betas } }), { status: 200 });
    }

    if (url.includes("/ISteamApps/SetAppBuildLive/v2/")) {
      const form = new URLSearchParams(String(init?.body ?? ""));
      const buildid = form.get("buildid") ?? "";
      const betakey = form.get("betakey") ?? "";
      state.setLive.push({ buildid, betakey });
      if (state.pending)
        return new Response(JSON.stringify({ response: { result: 1, message: "Waiting for confirmation" } }), { status: 201 });

      if (!state.stuck)
        state.live[betakey] = Number(buildid);

      return new Response(JSON.stringify({ response: { result: 1 } }), { status: 200 });
    }

    return new Response(JSON.stringify({ response: { result: 2, message: "unknown method" } }), { status: 404 });
  }) as typeof fetch;
  return { state, fetchImpl };
}
