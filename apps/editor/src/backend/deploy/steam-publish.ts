import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { displayPath } from "@radianengine/build";
import type { ProjectPaths } from "../paths.ts";
import { CommandAbortedError, type CommandRunner } from "./command.ts";
import type { SteamTargetSettings } from "./settings.ts";

/** Logs one line. */
type Log = (line: string) => void;

/** How long one SteamPipe upload may run before it is stopped (a depot of about 1 GB takes many minutes on a slow link). */
export const STEAMCMD_UPLOAD_TIMEOUT_MS = 90 * 60_000;

/** How long `steamcmd +login <account> +quit` may take before it counts as hung. */
export const STEAMCMD_LOGIN_TIMEOUT_MS = 3 * 60_000;

/** Output lines that mean steamcmd stopped to ask for a password or a Steam Guard code, which a deploy cannot type. */
export const STEAMCMD_PROMPT = /^\s*(?:password:|(?:Steam Guard|Two-factor) code:|Enter the current code from your Steam Guard|Please enter the (?:Steam Guard )?code)/i;

/** Output lines steamcmd prints when something failed; its exit code does not reliably say so. */
const STEAMCMD_ERROR = /\b(?:ERROR!?|FAILED|Login Failure|Invalid Password|Rate Limit Exceeded|Account Logon Denied|Cached credentials not found|Two-factor code mismatch|Invalid Login Auth Code|Need Two Factor|Service Unavailable|No Connection)\b/i;

/** Error lines about the sign-in rather than the upload. */
const STEAMCMD_LOGIN_ERROR = /Login Failure|Invalid Password|Account Logon Denied|Cached credentials|Two-factor|Two Factor|Steam Guard|Rate Limit Exceeded|Invalid Login Auth Code|password:/i;

/** The line steamcmd prints once the cached login worked. */
const STEAMCMD_LOGGED_IN = /Logging in user .*\.{3}\s*OK\b|Waiting for user info\s*\.{3}\s*OK\b/i;

/** The line steamcmd prints when `run_app_build` committed the build. */
const STEAMCMD_BUILD_SUCCESS = /Successfully finished\b|^\s*Success\b/im;

/** What a deploy tells the release engineer when the cached steamcmd login no longer works. */
export function steamLoginHelp(account: string, steamcmd = "steamcmd"): string {
  return `Refresh the cached login as the user that runs the editor or npm run deploy: open a terminal, run "${steamcmd}" +login ${account || "<build account>"} +quit, enter the password and the Steam Guard code when asked, then run Check Steam Setup and retry.`;
}

/** What one steamcmd run printed, read the way a release engineer would. */
export interface SteamCmdResult {
  /** The committed BuildID, or null when no line carried one. */
  buildId: number | null;
  /** Whether steamcmd printed its build success line. */
  success: boolean;
  /** Whether the cached login was accepted. */
  loggedIn: boolean;
  /** Whether steamcmd stopped to ask for a password or a code. */
  prompted: boolean;
  /** Depot ids steamcmd mentioned while building or uploading. */
  depots: number[];
  /** Lines that report an error, trimmed. */
  errors: string[];
}

/** Read steamcmd's output lines: BuildID, success and login markers, depots mentioned and error lines. */
export function parseSteamCmdOutput(lines: readonly string[]): SteamCmdResult {
  const result: SteamCmdResult = { buildId: parseSteamBuildId(lines), success: false, loggedIn: false, prompted: false, depots: [], errors: [] };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("> "))
      continue;

    if (STEAMCMD_BUILD_SUCCESS.test(line))
      result.success = true;

    if (STEAMCMD_LOGGED_IN.test(line))
      result.loggedIn = true;

    if (STEAMCMD_PROMPT.test(line))
      result.prompted = true;

    const depot = /\bdepot\s+(\d{3,})\b/i.exec(line);
    if (depot && !result.depots.includes(Number(depot[1])))
      result.depots.push(Number(depot[1]));

    if (STEAMCMD_ERROR.test(line) && !STEAMCMD_BUILD_SUCCESS.test(line))
      result.errors.push(line);
  }

  return result;
}

/** Steam's own error text from a run, with the login instructions when the sign-in was the problem; null when it printed no error. */
export function steamCmdErrorText(result: SteamCmdResult, account = ""): string | null {
  if (result.errors.length)
    return `steamcmd reported: ${result.errors.join(" | ")}${result.errors.some((e) => STEAMCMD_LOGIN_ERROR.test(e)) || result.prompted ? `. ${steamLoginHelp(account)}` : ""}`;

  if (result.prompted)
    return `steamcmd stopped to ask for a password or Steam Guard code. ${steamLoginHelp(account)}`;

  return null;
}

/** Why an upload run cannot be trusted, or null when it committed a build: no error, a BuildID, the success line and every expected depot. */
export function steamCmdUploadProblem(result: SteamCmdResult, expectedDepots: readonly number[], account = ""): string | null {
  const error = steamCmdErrorText(result, account);
  if (error)
    return error;

  if (!result.buildId)
    return "steamcmd exited without printing a BuildID, so the upload did not complete even though its exit code was 0. Check Steamworks > SteamPipe > Builds before retrying.";

  if (!result.success)
    return `steamcmd printed BuildID ${result.buildId} but not its "Successfully finished" line: check Steamworks > SteamPipe > Builds that the build is complete before promoting it.`;

  const missing = expectedDepots.filter((id) => result.depots.length > 0 && !result.depots.includes(id));
  if (missing.length)
    return `steamcmd finished BuildID ${result.buildId} without uploading depot ${missing.join(", ")} (it mentioned ${result.depots.join(", ")}): check the depot ids in Project Settings > Steam against Steamworks > SteamPipe > Depots.`;

  return null;
}

/** Options of {@link runSteamCmd}. */
export interface RunSteamCmdOptions {
  /** The steamcmd executable. */
  readonly steamcmd: string;
  /** Its arguments (`+login <account> ... +quit`). */
  readonly args: string[];
  /** The command runner. */
  readonly command: CommandRunner;
  /** Receives every output line. */
  readonly log: Log;
  /** Time limit. */
  readonly timeoutMs: number;
  /** The build account, for the login help in errors. */
  readonly account: string;
}

/**
 * Run steamcmd so it can never hang a deploy: stdin is closed (an expired cached login then fails instead of waiting for
 * a password), a password or Steam Guard prompt in its output stops it at once, and `timeoutMs` bounds the whole run.
 * Resolves with every output line; rejects with Steam's own error text and the login instructions when it failed.
 */
export async function runSteamCmd(options: RunSteamCmdOptions): Promise<string[]> {
  const lines: string[] = [];
  const help = steamLoginHelp(options.account, options.steamcmd);
  try {
    await options.command(options.steamcmd, options.args, (line) => {
      lines.push(line);
      options.log(line);
    }, { timeoutMs: options.timeoutMs, stdin: "ignore", abortOn: { pattern: STEAMCMD_PROMPT, message: `steamcmd asked for a password or Steam Guard code: the cached login of the build account has expired. ${help}` } });
  } catch (error) {
    const result = parseSteamCmdOutput(lines);
    const said = result.errors.length ? ` Steam said: ${result.errors.join(" | ")}.` : "";
    if (error instanceof CommandAbortedError && error.reason === "prompt")
      throw new Error(`${error.message}${said}`);

    if (error instanceof CommandAbortedError)
      throw new Error(`${error.message}: it was probably waiting for a password or Steam Guard code.${said} ${help}`);

    const message = error instanceof Error ? error.message : String(error);
    if (result.prompted || result.errors.some((e) => STEAMCMD_LOGIN_ERROR.test(e)))
      throw new Error(`steamcmd could not log in as the build account (${message}).${said} ${help}`);

    throw new Error(`${message}.${said}`);
  }

  return lines;
}

/** Options of {@link checkSteamLogin}. */
export interface CheckSteamLoginOptions {
  /** Steam settings (for the steamcmd path). */
  readonly steam: SteamTargetSettings;
  /** The build account, "" when unset. */
  readonly buildUsername: string;
  /** The command runner. */
  readonly command: CommandRunner;
  /** Platform override (tests). */
  readonly platform?: NodeJS.Platform;
  /** steamcmd lookup override (tests). */
  readonly findCmd?: typeof findSteamCmd;
  /** Time limit override (tests). */
  readonly timeoutMs?: number;
}

/**
 * Check Steam Setup's login line: `steamcmd +login <account> +quit` with stdin closed, which succeeds only while the
 * cached Steam Guard credentials of the build account are valid. Uploads nothing and changes nothing on Steamworks.
 */
export async function checkSteamLogin(options: CheckSteamLoginOptions): Promise<SteamSetupCheck> {
  const label = "steamcmd login";
  const platform = options.platform ?? process.platform;
  const steamcmd = (options.findCmd ?? findSteamCmd)(options.steam.steamCmdPath, platform);
  if (!steamcmd)
    return { ok: false, label, detail: "steamcmd was not found, so the cached login cannot be checked" };

  const account = options.buildUsername.trim();
  if (!account)
    return { ok: false, label, detail: "Set Project Settings > Steam > Steam Build Account (or STEAM_BUILD_USERNAME) first" };

  const lines: string[] = [];
  try {
    await runSteamCmd({ steamcmd, args: ["+login", account, "+quit"], command: options.command, log: (line) => lines.push(line), timeoutMs: options.timeoutMs ?? STEAMCMD_LOGIN_TIMEOUT_MS, account });
  } catch (error) {
    return { ok: false, label, detail: error instanceof Error ? error.message : String(error) };
  }

  const result = parseSteamCmdOutput(lines);
  const error = steamCmdErrorText(result, account);
  if (error)
    return { ok: false, label, detail: error };

  if (result.loggedIn)
    return { ok: true, label, detail: "The cached login of the build account works (nothing was uploaded)" };

  return { ok: null, label, detail: `steamcmd exited without confirming the login; run "${steamcmd}" +login <account> +quit in a terminal and read its output` };
}

/** One Steam preflight check row (matches Editor settings test format). */
export interface SteamSetupCheck {
  /** Pass, fail, or informational null. */
  ok: boolean | null;
  /** Short check label. */
  label: string;
  /** Detail or remediation hint. */
  detail: string;
}

/** Outcome of promoting a SteamPipe build live on Steamworks. */
export interface SteamPromotionResult {
  /** Steamworks branch targeted (e.g. `"public"` or `"staging"`). */
  readonly branch: string;
  /** Numeric Steamworks BuildID promoted, when reported by `steamcmd`. */
  readonly buildId: number | null;
  /** Whether the build is immediately live or awaiting Steam Mobile App 2FA approval (`201 Created`). */
  readonly status: "live" | "pending_confirmation";
  /** Mechanism used: SteamPipe VDF `SetLive` (beta branches) or Steamworks Web API `SetAppBuildLive/v2` (`public`). */
  readonly via: "steampipe" | "webapi";
  /** Human-readable status summary. */
  readonly message: string;
}

/** One platform depot packaged and uploaded as part of a SteamPipe AppBuild. */
export interface SteamDepotTarget {
  /** Target OS packaged by `pack-desktop.mjs`. */
  readonly platform: NodeJS.Platform;
  /** SteamPipe Depot ID for this platform. */
  readonly depotId: number;
}

/** One pre-built platform depot directory passed into {@link publishSteamBuild} (for cross-OS CI uploads). */
export interface SteamPrebuiltDepot extends SteamDepotTarget {
  /** Unpacked directory for this depot (for example a macOS `.app` folder built on a macOS runner). */
  readonly contentRoot: string;
}

/** One packaged and uploaded SteamPipe depot record returned inside {@link SteamPublishResult}. */
export interface SteamPublishedDepot extends SteamDepotTarget {
  /** Unpacked Steam desktop build directory uploaded as the depot root. */
  readonly contentRoot: string;
  /** Generated SteamPipe DepotBuild VDF manifest path. */
  readonly depotVdfPath: string;
}

/** Result of packaging and uploading one SteamPipe build. */
export interface SteamPublishResult {
  /** Steamworks App ID. */
  readonly appId: number;
  /** Primary SteamPipe Depot ID uploaded (for the host platform). */
  readonly depotId: number;
  /** All platform depots included in this atomic SteamPipe AppBuild (Windows, plus Linux when configured). */
  readonly depots: readonly SteamPublishedDepot[];
  /** Steamworks branch targeted for live promotion (empty when uploaded without promoting). */
  readonly branch: string;
  /** Steamworks BuildID steamcmd committed (an upload without one fails). */
  readonly buildId: number;
  /** Live promotion outcome when `promoteLive` was enabled, else null. */
  readonly promotion: SteamPromotionResult | null;
  /** Primary unpacked Steam desktop build directory uploaded as the host depot root. */
  readonly contentRoot: string;
  /** Generated SteamPipe AppBuild VDF manifest path. */
  readonly appVdfPath: string;
  /** Generated SteamPipe DepotBuild VDF manifest path for the primary host depot. */
  readonly depotVdfPath: string;
}

/** True when `branch` refers to Steam's default public live branch (`""`, `"default"`, or `"public"`). */
export function isPublicSteamBranch(branch: string | undefined): boolean {
  const normalized = (branch ?? "").trim().toLowerCase();
  return normalized === "" || normalized === "default" || normalized === "public";
}

/** Normalize a Steamworks branch name for `ISteamApps/SetAppBuildLive/v2` (`""` / `"default"` -> `"public"`). */
export function normalizeSteamLiveBranch(branch: string | undefined): string {
  const trimmed = (branch ?? "").trim();
  return isPublicSteamBranch(trimmed) ? "public" : trimmed;
}

/** Extract the numeric Steamworks `BuildID` printed by `steamcmd +run_app_build` output lines. */
export function parseSteamBuildId(lines: readonly string[]): number | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /\bBuildID\s*[:=]?\s*(\d+)\b/i.exec(lines[i]);
    if (match) {
      const id = Number.parseInt(match[1], 10);
      if (Number.isFinite(id) && id > 0)
        return id;
    }
  }
  return null;
}

/** Options for promoting an uploaded build via `ISteamApps/SetAppBuildLive/v2`. */
export interface PromoteSteamBuildOptions {
  readonly appId: number;
  readonly buildId: number;
  readonly branch?: string;
  readonly publisherApiKey: string;
  readonly steamId?: string;
  readonly description?: string;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Promote an uploaded SteamPipe BuildID live via Steamworks Partner Web API (`ISteamApps/SetAppBuildLive/v2`).
 * For `public` on a released app, Valve returns HTTP `201 Created` and sends a Steam Mobile App confirmation prompt
 * to `steamId` (a partner account with Edit App and Publish permissions).
 */
export async function promoteSteamBuildLive(options: PromoteSteamBuildOptions): Promise<SteamPromotionResult> {
  const { appId, buildId, publisherApiKey, description } = options;
  const betakey = normalizeSteamLiveBranch(options.branch);
  const steamId = (options.steamId ?? "").trim();
  const fetchImpl = options.fetchImpl ?? fetch;

  if (!publisherApiKey.trim())
    throw new Error("Promoting a build live via Steamworks Web API requires Project Settings > Steam > Publisher Web API Key (or STEAM_PUBLISHER_API_KEY).");

  const form = new URLSearchParams();
  form.set("key", publisherApiKey.trim());
  form.set("appid", String(appId));
  form.set("buildid", String(buildId));
  form.set("betakey", betakey);
  if (steamId)
    form.set("steamid", steamId);
  if (description?.trim())
    form.set("description", description.trim());

  const response = await fetchImpl("https://partner.steam-api.com/ISteamApps/SetAppBuildLive/v2/", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });

  const text = await response.text().catch(() => "");
  const safeText = publisherApiKey.trim() ? text.split(publisherApiKey.trim()).join("<secret>") : text;
  let parsed: { response?: { result?: number; message?: string } } | null = null;
  if (safeText.trim()) {
    try {
      parsed = JSON.parse(safeText) as { response?: { result?: number; message?: string } };
    } catch {
      parsed = null;
    }
  }

  if (response.status === 201) {
    const apiMessage = parsed?.response?.message?.trim();
    const message = apiMessage
      ? `Steamworks queued BuildID ${buildId} for "${betakey}" pending Steam Mobile App confirmation (${apiMessage}).`
      : `Steamworks queued BuildID ${buildId} for "${betakey}" pending Steam Mobile App confirmation${steamId ? ` (approver ${steamId})` : ""}.`;
    return { branch: betakey, buildId, status: "pending_confirmation", via: "webapi", message };
  }

  if (!response.ok) {
    const detail = parsed?.response?.message?.trim() || safeText.trim().slice(0, 240) || response.statusText || `HTTP ${response.status}`;
    throw new Error(`Steamworks SetAppBuildLive failed (HTTP ${response.status}): ${detail}`);
  }

  if (parsed?.response && typeof parsed.response.result === "number" && parsed.response.result !== 1) {
    const detail = parsed.response.message?.trim() || `result=${parsed.response.result}`;
    throw new Error(`Steamworks SetAppBuildLive rejected BuildID ${buildId} on "${betakey}": ${detail}`);
  }

  return {
    branch: betakey,
    buildId,
    status: "live",
    via: "webapi",
    message: `Promoted BuildID ${buildId} live on Steamworks branch "${betakey}".`,
  };
}

/** Options of {@link liveSteamBuildId}. */
export interface LiveSteamBuildOptions {
  /** Steamworks App ID. */
  readonly appId: number;
  /** The branch (`""`, `"default"` and `"public"` are the default branch). */
  readonly branch?: string;
  /** Publisher Web API key. */
  readonly publisherApiKey: string;
  /** fetch override (tests). */
  readonly fetchImpl?: typeof fetch;
}

/**
 * The BuildID a Steamworks branch serves right now (`ISteamApps/GetAppBetas/v1`), or null when the branch has no build.
 * Throws when Steamworks cannot be asked (bad key, network), so callers can say the previous build is unknown.
 */
export async function liveSteamBuildId(options: LiveSteamBuildOptions): Promise<number | null> {
  const key = options.publisherApiKey.trim();
  if (!key)
    throw new Error("Reading the live Steamworks build requires Project Settings > Steam > Publisher Web API Key (or STEAM_PUBLISHER_API_KEY).");

  const branch = normalizeSteamLiveBranch(options.branch);
  const query = new URLSearchParams({ key, appid: String(options.appId) });
  const response = await (options.fetchImpl ?? fetch)(`https://partner.steam-api.com/ISteamApps/GetAppBetas/v1/?${query}`, { cache: "no-store" });
  const text = (await response.text().catch(() => "")).split(key).join("<secret>");
  if (!response.ok)
    throw new Error(`Steamworks GetAppBetas failed (HTTP ${response.status}): ${text.trim().slice(0, 240) || response.statusText}`);

  let parsed: { response?: { result?: number; message?: string; betas?: Record<string, { BuildID?: unknown; buildid?: unknown }> } };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    throw new Error(`Steamworks GetAppBetas answered with something other than JSON: ${text.trim().slice(0, 120)}`);
  }

  if (typeof parsed.response?.result === "number" && parsed.response.result !== 1)
    throw new Error(`Steamworks GetAppBetas rejected the request: ${parsed.response.message ?? `result=${parsed.response.result}`}`);

  const beta = parsed.response?.betas?.[branch];
  const id = Number(beta?.BuildID ?? beta?.buildid ?? 0);
  return Number.isFinite(id) && id > 0 ? id : null;
}

/** Retries of the branch check after a promotion (tests shorten them). */
export interface SteamCheckTiming {
  /** Reads of the branch before giving up. */
  attempts: number;
  /** Milliseconds between reads. */
  delayMs: number;
}

/** Options of {@link promoteSteamBuildChecked}. */
export interface PromoteSteamBuildCheckedOptions extends PromoteSteamBuildOptions {
  /** Progress lines. */
  readonly log: Log;
  /** Retries of the branch check (default 5 reads 3 s apart). */
  readonly checks?: SteamCheckTiming;
}

/** What {@link promoteSteamBuildChecked} did. */
export interface SteamPromotionOutcome {
  /** The promotion Steamworks answered with. */
  readonly promotion: SteamPromotionResult;
  /** The BuildID the branch served before, when Steamworks could say (the rollback target). */
  readonly previousBuildId: number | null;
  /** Whether Steamworks confirmed the branch now serves the new build (false while a confirmation is pending or when it could not be read). */
  readonly verified: boolean;
}

/**
 * Set a build live the way the Worker version is deployed: remember what the branch serves, promote, then read the branch
 * back; when it does not serve the new build, set the previous build live again and throw. A promotion of the default
 * branch of a released app only queues a Steam Mobile confirmation, which is reported, not verified.
 */
export async function promoteSteamBuildChecked(options: PromoteSteamBuildCheckedOptions): Promise<SteamPromotionOutcome> {
  const { log } = options;
  const branch = normalizeSteamLiveBranch(options.branch);
  const checks = options.checks ?? { attempts: 5, delayMs: 3000 };
  const read = () => liveSteamBuildId({ appId: options.appId, branch, publisherApiKey: options.publisherApiKey, fetchImpl: options.fetchImpl });
  let previous: number | null = null;
  let previousKnown = true;
  try {
    previous = await read();
    log(previous ? `  Branch "${branch}" serves BuildID ${previous} before the switch (the rollback target)` : `  Branch "${branch}" serves no build yet`);
  } catch (error) {
    previousKnown = false;
    log(`  Warning: could not read what branch "${branch}" serves (${error instanceof Error ? error.message : String(error)}); the promotion cannot be verified or undone automatically`);
  }

  const promotion = await promoteSteamBuildLive(options);
  log(promotion.message);
  if (promotion.status === "pending_confirmation" || !previousKnown)
    return { promotion, previousBuildId: previous, verified: false };

  let live: number | null | undefined;
  for (let attempt = 0; attempt < Math.max(1, checks.attempts); attempt++) {
    if (attempt > 0 && checks.delayMs > 0)
      await new Promise((r) => setTimeout(r, checks.delayMs));

    try {
      live = await read();
    } catch (error) {
      live = undefined;
      log(`  Warning: could not read branch "${branch}" after the promotion (${error instanceof Error ? error.message : String(error)})`);
    }

    if (live === options.buildId) {
      log(`  Steamworks confirms branch "${branch}" serves BuildID ${options.buildId}`);
      return { promotion, previousBuildId: previous, verified: true };
    }
  }

  if (live === undefined)
    return { promotion, previousBuildId: previous, verified: false };

  let restored = "";
  if (previous && previous !== options.buildId) {
    try {
      const back = await promoteSteamBuildLive({ ...options, buildId: previous, description: undefined });
      restored = back.status === "live" ? `; BuildID ${previous} is live again` : `; BuildID ${previous} was queued to go live again (${back.message})`;
    } catch (error) {
      restored = `; setting BuildID ${previous} live again failed too (${error instanceof Error ? error.message : String(error)}): set it live by hand on Steamworks > SteamPipe > Builds`;
    }
  }

  throw new Error(`Steamworks reports BuildID ${live ?? "none"} live on "${branch}" after SetAppBuildLive accepted BuildID ${options.buildId}${restored}`);
}

/** Escape a string value for a Valve VDF quoted field. */
function vdfString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Return the configured SteamPipe Depot ID for `platform` (0 when unset). */
export function depotIdForPlatform(steam: SteamTargetSettings, platform: NodeJS.Platform = process.platform): number {
  if (platform === "darwin")
    return steam.macDepotId;
  if (platform === "linux")
    return steam.linuxDepotId;
  return steam.windowsDepotId;
}

/**
 * Return every platform depot this host packages and uploads together in one atomic SteamPipe AppBuild.
 * On Windows, when `linuxDepotId` is also configured, both Windows x64 and Linux x64 are built and uploaded
 * together under the same BuildID so Linux players always receive the matching client version.
 */
export function steamDepotsToPublish(
  steam: SteamTargetSettings,
  hostPlatform: NodeJS.Platform = process.platform,
): SteamDepotTarget[] {
  const targets: SteamDepotTarget[] = [];
  const primary = depotIdForPlatform(steam, hostPlatform);
  if (primary > 0)
    targets.push({ platform: hostPlatform, depotId: primary });
  if (hostPlatform === "win32" && steam.linuxDepotId > 0 && steam.linuxDepotId !== primary)
    targets.push({ platform: "linux", depotId: steam.linuxDepotId });
  return targets;
}

/** Human-readable platform label matching SteamPipe depot naming. */
export function steamPlatformLabel(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin")
    return "macOS";
  if (platform === "linux")
    return "Linux x64";
  return "Windows x64";
}

/** Generate a Valve SteamPipe `DepotBuild` VDF manifest. */
export function renderDepotBuildVdf(options: { depotId: number; contentRoot: string }): string {
  return [
    `"DepotBuild"`,
    `{`,
    `  "DepotID" "${options.depotId}"`,
    `  "ContentRoot" "${vdfString(resolve(options.contentRoot))}"`,
    `  "FileMapping"`,
    `  {`,
    `    "LocalPath" "*"`,
    `    "DepotPath" "."`,
    `    "recursive" "1"`,
    `  }`,
    `  "FileExclusion" "*.pdb"`,
    `  "FileExclusion" "steam_appid.txt"`,
    `}`,
    ``,
  ].join("\n");
}

/** Generate a Valve SteamPipe `AppBuild` VDF manifest for one or more depots. */
export function renderAppBuildVdf(options: {
  appId: number;
  depotId?: number;
  depotVdfPath?: string;
  depots?: readonly { depotId: number; depotVdfPath: string }[];
  contentRoot: string;
  outputDir: string;
  description: string;
  branch?: string;
  preview?: boolean;
}): string {
  const branch = (options.branch ?? "").trim();
  const depots = options.depots && options.depots.length > 0
    ? options.depots
    : options.depotId && options.depotVdfPath
      ? [{ depotId: options.depotId, depotVdfPath: options.depotVdfPath }]
      : [];
  const lines = [
    `"AppBuild"`,
    `{`,
    `  "AppID" "${options.appId}"`,
    `  "Desc" "${vdfString(options.description)}"`,
    `  "BuildOutput" "${vdfString(resolve(options.outputDir))}"`,
    `  "ContentRoot" "${vdfString(resolve(options.contentRoot))}"`,
    `  "Preview" "${options.preview ? "1" : "0"}"`,
  ];
  if (branch && !isPublicSteamBranch(branch))
    lines.push(`  "SetLive" "${vdfString(branch)}"`);
  lines.push(`  "Depots"`, `  {`);
  for (const depot of depots)
    lines.push(`    "${depot.depotId}" "${vdfString(resolve(depot.depotVdfPath))}"`);
  lines.push(`  }`, `}`, ``);
  return lines.join("\n");
}

/** Resolve the `steamcmd` executable from settings, env, common install directories, or `PATH`. */
export function findSteamCmd(
  configuredPath = "",
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = existsSync,
): string | null {
  const explicit = configuredPath.trim() || process.env.STEAMCMD_PATH?.trim() || "";
  if (explicit)
    return exists(explicit) ? explicit : null;

  const wingetCandidates: string[] = [];
  if (platform === "win32" && process.env.LOCALAPPDATA) {
    wingetCandidates.push(join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "steamcmd.exe"));
    const wingetPkgs = join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Packages");
    if (exists(wingetPkgs)) {
      try {
        for (const entry of readdirSync(wingetPkgs, { withFileTypes: true })) {
          if (entry.isDirectory() && entry.name.toLowerCase().startsWith("valve.steamcmd"))
            wingetCandidates.push(join(wingetPkgs, entry.name, "steamcmd.exe"));
        }
      } catch {
        // Ignore unreadable WinGet package directory.
      }
    }
  }

  const candidates = platform === "win32"
    ? [
        ...wingetCandidates,
        "C:\\steamcmd\\steamcmd.exe",
        "C:\\Program Files (x86)\\SteamCMD\\steamcmd.exe",
        "C:\\Program Files\\SteamCMD\\steamcmd.exe",
        ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, "steamcmd", "steamcmd.exe")] : []),
        ...(process.env.USERPROFILE ? [join(process.env.USERPROFILE, "steamcmd", "steamcmd.exe")] : []),
      ]
    : platform === "darwin"
      ? [
          "/opt/homebrew/bin/steamcmd",
          "/usr/local/bin/steamcmd",
          ...(process.env.HOME ? [join(process.env.HOME, "steamcmd", "steamcmd.sh")] : []),
        ]
      : [
          "/usr/games/steamcmd",
          "/usr/bin/steamcmd",
          "/usr/local/bin/steamcmd",
          ...(process.env.HOME ? [join(process.env.HOME, "steamcmd", "steamcmd.sh")] : []),
        ];

  for (const candidate of candidates) {
    if (exists(candidate))
      return candidate;
  }

  const probe = spawnSync(platform === "win32" ? "where" : "which", [platform === "win32" ? "steamcmd.exe" : "steamcmd"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (probe.status === 0 && probe.stdout) {
    const first = probe.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && exists(first))
      return first;
  }

  return null;
}

/** Locate the unpacked application directory written by `electron-builder --dir`. */
export function findUnpackedSteamDir(outDir: string, platform: NodeJS.Platform = process.platform): string | null {
  if (!existsSync(outDir))
    return null;

  const preferred = platform === "win32"
    ? ["win-unpacked"]
    : platform === "darwin"
      ? ["mac-universal", "mac-arm64", "mac"]
      : ["linux-unpacked"];

  for (const name of preferred) {
    const candidate = join(outDir, name);
    if (existsSync(candidate))
      return candidate;
  }

  const dirs = readdirSync(outDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  const fallback = dirs.find((name) => name.includes("unpacked"));
  return fallback ? join(outDir, fallback) : null;
}

/** Human-readable plan steps shown in the Editor Deploy dialog and Dry Run output. */
export function steamPublishSteps(
  steam: SteamTargetSettings,
  platform: NodeJS.Platform = process.platform,
  branchOverride?: string,
  promoteLiveOverride?: boolean,
): string[] {
  const appIdLabel = steam.appId > 0 ? String(steam.appId) : "<Steam App ID>";
  const targets = steamDepotsToPublish(steam, platform);
  const platformSummary = targets.length > 0
    ? targets.map((t) => steamPlatformLabel(t.platform)).join(" + ")
    : steamPlatformLabel(platform);
  const depotSummary = targets.length > 0
    ? targets.map((t) => String(t.depotId)).join(" + ")
    : `<${steamPlatformLabel(platform)} Depot ID>`;
  const depotWord = targets.length > 1 ? "depots" : "depot";
  const depotVdfs = targets.length > 0
    ? targets.map((t) => `depot_build_${t.depotId}.vdf`).join(", ")
    : `depot_build_<${steamPlatformLabel(platform)} Depot ID>.vdf`;
  const rawBranch = (branchOverride ?? steam.branch).trim();
  const promoteLive = promoteLiveOverride ?? (steam.promoteLiveOnDeploy || (!!rawBranch && !isPublicSteamBranch(rawBranch)));
  const liveBranch = normalizeSteamLiveBranch(rawBranch);

  let uploadStep: string;
  if (!promoteLive) {
    uploadStep = `Upload ${depotWord} ${depotSummary} via steamcmd without changing any live branch (promote manually in Steamworks)`;
  } else if (!isPublicSteamBranch(rawBranch)) {
    uploadStep = `Upload ${depotWord} ${depotSummary} via steamcmd and set Steamworks beta branch "${rawBranch}" live automatically`;
  } else {
    uploadStep = `Upload ${depotWord} ${depotSummary} via steamcmd, then promote the new BuildID live on "${liveBranch}" via Steamworks Web API SetAppBuildLive${steam.promoteLiveSteamId ? ` (approver ${steam.promoteLiveSteamId})` : ""}`;
  }

  return [
    `Build the web client (or reuse an existing build via --build) with all compiled assets bundled for offline SteamPipe launch`,
    `Package unpacked ${platformSummary} Steam desktop app (App ID ${appIdLabel}, Steamworks SDK enabled, Cloudflare self-updater disabled, steam_appid.txt stripped)`,
    `Generate SteamPipe manifests (app_build_${appIdLabel}.vdf and ${depotVdfs})`,
    uploadStep,
  ];
}

/** Read-only preflight checks for the "Check Steam Setup" action in Project Settings > Steam. */
export function checkSteamSetup(
  steam: SteamTargetSettings,
  latestBuild: string | null,
  platform: NodeJS.Platform = process.platform,
  findCmd: typeof findSteamCmd = findSteamCmd,
  options?: { branch?: string; promoteLive?: boolean },
): SteamSetupCheck[] {
  const checks: SteamSetupCheck[] = [];
  checks.push(
    steam.appId > 0
      ? { ok: true, label: "Steam App ID", detail: `App ID ${steam.appId}` }
      : { ok: false, label: "Steam App ID", detail: "Set Project Settings > Steam > App ID" },
  );

  const depotId = depotIdForPlatform(steam, platform);
  checks.push(
    depotId > 0
      ? { ok: true, label: `${steamPlatformLabel(platform)} Depot ID`, detail: `Depot ${depotId}` }
      : { ok: false, label: `${steamPlatformLabel(platform)} Depot ID`, detail: `Set Project Settings > Steam > ${steamPlatformLabel(platform)} Depot ID` },
  );

  if (platform === "win32") {
    checks.push(
      steam.linuxDepotId > 0
        ? { ok: true, label: "Linux x64 Depot ID", detail: `Depot ${steam.linuxDepotId} (packaged and uploaded alongside Windows x64)` }
        : { ok: null, label: "Linux x64 Depot ID", detail: "Optional: set Project Settings > Steam > Linux x64 Depot ID to include a native Linux build in Steam deploys" },
    );
  }

  if (platform !== "darwin") {
    checks.push(
      steam.macDepotId > 0
        ? { ok: null, label: "macOS Depot ID", detail: `Depot ${steam.macDepotId} configured (macOS .app bundles require a macOS host; run .github/workflows/steam-release.yml to upload Windows + Linux + macOS together)` }
        : { ok: null, label: "macOS Depot ID", detail: "Optional: set Project Settings > Steam > macOS Depot ID and use .github/workflows/steam-release.yml for Universal macOS builds" },
    );
  }

  checks.push(
    steam.hasBuildUsername
      ? { ok: true, label: "Steam Build Account", detail: "Stored in your per-user secrets (or STEAM_BUILD_USERNAME)" }
      : { ok: false, label: "Steam Build Account", detail: "Set Project Settings > Steam > Steam Build Account" },
  );

  const rawBranch = (options?.branch ?? steam.branch).trim();
  const promoteLive = options?.promoteLive ?? (steam.promoteLiveOnDeploy || (!!rawBranch && !isPublicSteamBranch(rawBranch)));
  const publicBranch = isPublicSteamBranch(rawBranch);
  if (!promoteLive) {
    checks.push({ ok: true, label: "Live Promotion", detail: "Off (upload only; promote manually in Steamworks)" });
  } else if (!publicBranch) {
    checks.push({ ok: true, label: "Live Promotion", detail: `Will set beta branch "${rawBranch}" live automatically via SteamPipe` });
  } else {
    checks.push({
      ok: steam.hasPublisherApiKey,
      label: "Live Promotion (public)",
      detail: steam.hasPublisherApiKey
        ? `Will call Steamworks SetAppBuildLive for "public"${steam.promoteLiveSteamId ? ` (Steam Mobile confirmation to ${steam.promoteLiveSteamId})` : " (add Approver SteamID64 if app is already released)"}`
        : "Set Project Settings > Steam > Publisher Web API Key to promote 'public' via SetAppBuildLive",
    });
  }

  const steamcmd = findCmd(steam.steamCmdPath, platform);
  checks.push(
    steamcmd
      ? { ok: true, label: "steamcmd", detail: steamcmd }
      : { ok: false, label: "steamcmd", detail: "Install SteamCMD and add it to PATH or set Project Settings > Steam > steamcmd Path" },
  );

  checks.push(
    steam.hasPublisherApiKey
      ? { ok: true, label: "Publisher Web API Key", detail: "Stored in secrets (ready for SetAppBuildLive and STEAM_PUBLISHER_API_KEY)" }
      : { ok: promoteLive && publicBranch ? false : null, label: "Publisher Web API Key", detail: "Required to promote the public branch via SetAppBuildLive and by vast-backend for Steam login/billing" },
  );

  checks.push(
    latestBuild
      ? { ok: true, label: "Latest Client Build", detail: displayPath(latestBuild) }
      : { ok: null, label: "Latest Client Build", detail: "Publish Steam Build will build the client automatically" },
  );

  return checks;
}

/** Options for {@link publishSteamBuild}. */
export interface PublishSteamOptions {
  /** Project paths (project file, repo root, builds folder). */
  readonly paths: ProjectPaths;
  /** Resolved Steam settings. */
  readonly steam: SteamTargetSettings;
  /** Secret Steam build account username for `steamcmd +login`. */
  readonly buildUsername: string;
  /** Optional Steamworks Publisher Web API key (required when promoting `public` live via Web API). */
  readonly publisherApiKey?: string;
  /** Build version stamp (e.g. `2026.12.04-150000`). */
  readonly version: string;
  /** Built web client directory containing `index.html` and compiled assets. */
  readonly clientDir: string;
  /** Optional branch override (overrides `steam.branch`). */
  readonly branch?: string;
  /** Whether to automatically promote the uploaded build live on Steamworks. */
  readonly promoteLive?: boolean;
  /** Optional 64-bit SteamID override for public live promotion confirmation. */
  readonly promoteLiveSteamId?: string;
  /** Optional fetch implementation for Steamworks Web API calls (injectable for tests). */
  readonly fetchImpl?: typeof fetch;
  /** Command runner (injectable for tests). */
  readonly command: CommandRunner;
  /** Output logger. */
  readonly log: Log;
  /** Optional output root override (defaults to `builds/<ident>/<version>/steam`). */
  readonly outDir?: string;
  /** Optional platform override for tests. */
  readonly platform?: NodeJS.Platform;
  /** Optional `steamcmd` lookup override for tests. */
  readonly findCmd?: typeof findSteamCmd;
  /** Time limit of the steamcmd upload (default {@link STEAMCMD_UPLOAD_TIMEOUT_MS}). */
  readonly uploadTimeoutMs?: number;
  /** Optional pre-built depots from another OS runner (e.g. macOS `.app` from CI) uploaded in the same AppBuild. */
  readonly extraDepots?: readonly SteamPrebuiltDepot[];
}

/**
 * Package the unpacked Steam desktop build (`pack-desktop.mjs --steam`), generate SteamPipe AppBuild & DepotBuild
 * VDF manifests, upload the build to Steamworks with `steamcmd`, and optionally promote it live (via VDF `SetLive`
 * for beta branches or Steamworks Partner Web API `ISteamApps/SetAppBuildLive/v2` for the `public` default branch).
 */
export async function publishSteamBuild(options: PublishSteamOptions): Promise<SteamPublishResult> {
  const { paths, steam, buildUsername, version, clientDir, command, log } = options;
  const platform = options.platform ?? process.platform;
  const findCmd = options.findCmd ?? findSteamCmd;
  const rawBranch = (options.branch ?? steam.branch).trim();
  const promoteLive = options.promoteLive ?? (steam.promoteLiveOnDeploy || (!!rawBranch && !isPublicSteamBranch(rawBranch)));
  const publicBranch = isPublicSteamBranch(rawBranch);
  const vdfBranch = promoteLive && !publicBranch ? rawBranch : "";
  const publisherApiKey = (options.publisherApiKey ?? "").trim();
  const approverSteamId = (options.promoteLiveSteamId ?? steam.promoteLiveSteamId ?? "").trim();

  if (steam.appId <= 0)
    throw new Error("Set Project Settings > Steam > App ID first.");

  const primaryDepotId = depotIdForPlatform(steam, platform);
  if (primaryDepotId <= 0)
    throw new Error(`Set Project Settings > Steam > ${steamPlatformLabel(platform)} Depot ID first.`);

  const targets = steamDepotsToPublish(steam, platform);

  if (!buildUsername.trim())
    throw new Error("Set Project Settings > Steam > Steam Build Account (or STEAM_BUILD_USERNAME) first.");

  if (promoteLive && publicBranch && !publisherApiKey)
    throw new Error("Auto-promoting the public default branch on Steamworks requires Project Settings > Steam > Publisher Web API Key (or STEAM_PUBLISHER_API_KEY).");

  if (!existsSync(join(clientDir, "index.html")))
    throw new Error(`Steam packaging requires a built client directory containing index.html (not found at ${displayPath(clientDir)}).`);

  const steamcmd = findCmd(steam.steamCmdPath, platform);
  if (!steamcmd)
    throw new Error("steamcmd was not found. Install SteamCMD and add it to PATH, or set Project Settings > Steam > steamcmd Path.");

  const outDir = options.outDir ?? join(paths.builds, version, "steam");
  const packScript = join(paths.root, "apps", "desktop", "scripts", "pack-desktop.mjs");
  const vdfDir = join(outDir, "steampipe");
  const steamOutputDir = join(vdfDir, "output");
  mkdirSync(steamOutputDir, { recursive: true });

  const publishedDepots: SteamPublishedDepot[] = [];
  for (const target of targets) {
    log(`Packaging unpacked ${steamPlatformLabel(target.platform)} Steam app (App ID ${steam.appId}, Depot ${target.depotId})`);
    const packArgs = [
      packScript,
      "--steam",
      "--steam-app-id",
      String(steam.appId),
      "--client-dir",
      clientDir,
      "--out-dir",
      outDir,
      "--project",
      paths.project.file,
    ];
    if (target.platform !== platform)
      packArgs.push("--platform", target.platform);
    await command(process.execPath, packArgs, log);

    const contentRoot = findUnpackedSteamDir(outDir, target.platform);
    if (!contentRoot)
      throw new Error(`No unpacked ${steamPlatformLabel(target.platform)} Steam app directory was written to ${displayPath(outDir)}.`);

    if (existsSync(join(contentRoot, "steam_appid.txt")))
      throw new Error(`Refusing to upload Steam depot ${target.depotId}: found dev file steam_appid.txt in ${displayPath(contentRoot)}.`);

    const depotVdfPath = join(vdfDir, `depot_build_${target.depotId}.vdf`);
    writeFileSync(depotVdfPath, renderDepotBuildVdf({ depotId: target.depotId, contentRoot }), "utf8");
    publishedDepots.push({
      platform: target.platform,
      depotId: target.depotId,
      contentRoot,
      depotVdfPath,
    });
  }

  for (const extra of options.extraDepots ?? []) {
    if (extra.depotId <= 0 || publishedDepots.some((d) => d.depotId === extra.depotId))
      continue;
    if (!existsSync(extra.contentRoot))
      throw new Error(`Pre-built ${steamPlatformLabel(extra.platform)} Steam depot directory was not found at ${displayPath(extra.contentRoot)}.`);
    if (existsSync(join(extra.contentRoot, "steam_appid.txt")))
      throw new Error(`Refusing to upload Steam depot ${extra.depotId}: found dev file steam_appid.txt in ${displayPath(extra.contentRoot)}.`);
    const depotVdfPath = join(vdfDir, `depot_build_${extra.depotId}.vdf`);
    writeFileSync(depotVdfPath, renderDepotBuildVdf({ depotId: extra.depotId, contentRoot: extra.contentRoot }), "utf8");
    publishedDepots.push({
      platform: extra.platform,
      depotId: extra.depotId,
      contentRoot: extra.contentRoot,
      depotVdfPath,
    });
  }

  const primary = publishedDepots[0]!;
  const appVdfPath = join(vdfDir, `app_build_${steam.appId}.vdf`);
  const platformSummary = publishedDepots.map((d) => steamPlatformLabel(d.platform)).join(" + ");
  const description = `${paths.project.title} ${version} (${platformSummary})`;

  writeFileSync(
    appVdfPath,
    renderAppBuildVdf({
      appId: steam.appId,
      depots: publishedDepots.map((d) => ({ depotId: d.depotId, depotVdfPath: d.depotVdfPath })),
      contentRoot: outDir,
      outputDir: steamOutputDir,
      description,
      branch: vdfBranch,
      preview: false,
    }),
    "utf8",
  );
  log(`Generated SteamPipe manifests in ${displayPath(vdfDir)}`);

  const depotSummary = publishedDepots.map((d) => String(d.depotId)).join(" + ");
  log(`Uploading App ${steam.appId} / ${publishedDepots.length > 1 ? "Depots" : "Depot"} ${depotSummary} via steamcmd${vdfBranch ? ` (SetLive beta branch: ${vdfBranch})` : " (not set live by the upload)"}`);
  const account = buildUsername.trim();
  const steamCmdLines = await runSteamCmd({
    steamcmd,
    args: ["+login", account, "+run_app_build", appVdfPath, "+quit"],
    command,
    log,
    timeoutMs: options.uploadTimeoutMs ?? STEAMCMD_UPLOAD_TIMEOUT_MS,
    account,
  });

  // steamcmd's exit code is not a verdict: the run counts only when Steam printed the BuildID it committed.
  const outcome = parseSteamCmdOutput(steamCmdLines);
  const problem = steamCmdUploadProblem(outcome, publishedDepots.map((d) => d.depotId), account);
  if (problem)
    throw new Error(problem);

  const buildId = outcome.buildId!;
  log(`SteamPipe uploaded BuildID ${buildId}`);

  let promotion: SteamPromotionResult | null = null;
  if (promoteLive) {
    if (!publicBranch) {
      promotion = {
        branch: vdfBranch,
        buildId,
        status: "live",
        via: "steampipe",
        message: `SteamPipe set beta branch "${vdfBranch}" live (BuildID ${buildId}).`,
      };
      log(promotion.message);
    } else {
      log(`Promoting BuildID ${buildId} live on Steamworks branch "public" via ISteamApps/SetAppBuildLive/v2`);
      promotion = await promoteSteamBuildLive({
        appId: steam.appId,
        buildId,
        branch: "public",
        publisherApiKey,
        steamId: approverSteamId,
        description,
        fetchImpl: options.fetchImpl,
      });
      log(promotion.message);
    }
  }

  return {
    appId: steam.appId,
    depotId: primary.depotId,
    depots: publishedDepots,
    branch: promoteLive ? normalizeSteamLiveBranch(rawBranch) : "",
    buildId,
    promotion,
    contentRoot: primary.contentRoot,
    appVdfPath,
    depotVdfPath: primary.depotVdfPath,
  };
}
