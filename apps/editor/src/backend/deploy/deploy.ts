import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { existsSync, readdirSync } from "node:fs";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { RECOMMENDED_NODE_MAJOR, directoryEntries, writeTarGz, type ServerTargetId } from "@radianengine/server/publish";
import { clientContentSecurityPolicy, displayPath, projectServers } from "@radianengine/build";
import type { ProjectPaths } from "../paths.ts";
import { publish, type BuildJob, type BuildManifest, type BuildOptions } from "../builder.ts";
import { publishSettings, settingsStore } from "../settings/publish.ts";
import { CloudflareClient } from "./cloudflare-api.ts";
import { CommandAbortedError, type CommandRunOptions, type CommandRunner } from "./command.ts";
import { CLOUDFLARE_IP_RANGES, PINNED_NODE, adaptUnit, countdownLine, deployConf, fetchCloudflareRanges, nginxAcmeSite, nginxSite } from "./host-files.ts";
import { checkCloudflare, cloudflareSetupSteps, permissionName, TOKEN_PERMISSIONS, type SetupCheck } from "./cloudflare-setup.ts";
import { scanHostKeys } from "./host-keys.ts";
import { applyClientDomain, applyGameDns, backendInstructions, discoverCloudflare, serverSecrets } from "./setup.ts";
import { openSshPublicLine } from "../settings/openssh.ts";
import { formatBytes, planPages, type PagesPlan } from "./pages-plan.ts";
import { describePagesPlan, promotePages, readKeyCache, readPagesState, stagePages, writeKeyCache, type Log, type StagedPages } from "./pages-publish.ts";
import { desktopDownloadUrlOf, desktopPublishSteps, publishDesktopToR2 } from "./desktop-publish.ts";
import { checkMicrosoftStoreSetup, msStorePublishSteps, publishMicrosoftStoreBuild } from "./msstore-publish.ts";
import { checkSteamSetup, depotIdForPlatform, isPublicSteamBranch, normalizeSteamLiveBranch, promoteSteamBuildChecked, publishSteamBuild, steamPublishSteps, type SteamCheckTiming } from "./steam-publish.ts";
import { deployedBuildDir, writeLastDeploy, type LastDeploySteam } from "./last-deploy.ts";
import { REMOTE_HELPER } from "./remote-helper.ts";
import { CLOUDFLARE_SETTINGS, DEPLOY_SETTINGS, MSSTORE_SETTINGS, STEAM_SETTINGS, readDeploySettings, readSecret, type CloudflareTargetSettings, type DeployHostSettings, type DeploySettingsValues } from "./settings.ts";
import { describeWorkersPlan, promoteWorker, stageWorker, type StagedWorker, type WorkerCheckTiming } from "./workers-publish.ts";
import { SystemSsh, shellQuote, type RemoteShell } from "./ssh.ts";

/** One line of deploy output. */
export interface DeployLogLine {
  /** ms since epoch. */
  time: number;
  /** Severity. */
  level: "info" | "error";
  /** The line (secrets redacted). */
  text: string;
}

/** A Cloudflare publish, Desktop installer publish, Steam build publish, Microsoft Store publish, or Deploy job polled by the editor. */
export interface DeployJob {
  /** Job id. */
  id: string;
  /** `cloudflare` (web client), `desktop` (desktop installer to R2), `steam` (SteamPipe build), `msstore` (Microsoft Store MSIX), or `deploy` (everything). */
  kind: "cloudflare" | "deploy" | "desktop" | "steam" | "msstore";
  /** Plans only. */
  dryRun: boolean;
  /** Progress. */
  status: "running" | "succeeded" | "failed";
  /** Current step. */
  step: string;
  /** Build version, once known. */
  version: string | null;
  /** Start time. */
  startedAt: number;
  /** End time. */
  finishedAt?: number;
  /** Output so far. */
  log: DeployLogLine[];
  /** The saved log file. */
  logFile: string;
  /** What happened on the Steam side of a Full Deploy, once the server is live (so the dialog can offer a retry of that exact build). */
  steam?: LastDeploySteam & { build: string };
}

/** What a run may replace, for tests: SSH, Cloudflare, fetch, the build and local commands. */
export interface DeployDeps {
  /** fetch for Cloudflare and site checks. */
  fetch?: typeof fetch;
  /** The remote shell (default: the system ssh with the settings' host and pinned keys). */
  shell?: (host: DeployHostSettings, privateKey: string, passphrase: string) => RemoteShell;
  /** The build (default: {@link publish}). */
  build?: (paths: ProjectPaths, options: BuildOptions) => Promise<BuildJob>;
  /** A local command (default: spawn in the repository root). */
  command?: CommandRunner;
  /** Seconds to wait between health polls from this machine. */
  pollSeconds?: number;
  /** Retries of the Worker preview and live checks (tests shorten them). */
  workerChecks?: WorkerCheckTiming;
  /** Retries of the Steamworks branch check after a promotion (tests shorten them). */
  steamChecks?: SteamCheckTiming;
  /** Settings instead of Project Settings (tests). */
  settings?: DeploySettingsValues;
  /** Secret reader instead of the per-user store (tests). */
  secret?: (type: string, name: string) => string;
}

/** Reads one secret, from the test hook or the per-user store. */
type SecretReader = (type: string, name: string) => Promise<string>;

/** The secret reader for a run. */
function secretReader(paths: ProjectPaths, deps: DeployDeps): SecretReader {
  return (type, name) => (deps.secret ? Promise.resolve(deps.secret(type, name)) : readSecret(paths, type, name));
}

/** Options of a run. */
export interface DeployRunOptions {
  /** Plan only: no SSH, no Cloudflare, nothing built or changed. */
  dryRun?: boolean;
  /** Use this published build folder instead of building. */
  buildDir?: string;
  /**
   * Store publishes only: build a new client even though a Full Deploy recorded the build the server runs. Without it
   * (and without `buildDir`) a Steam publish ships the deployed build, so Steam players never get a build newer than the
   * server.
   */
  freshBuild?: boolean;
  /** Whether Full Deploy should also package and upload a Steam build (overrides `SteamSettings.publishOnDeploy`). */
  includeSteam?: boolean;
  /** Whether Steam upload should promote the build live on Steamworks (overrides `SteamSettings.promoteLiveOnDeploy`). */
  promoteSteamLive?: boolean;
  /** Optional Steamworks branch override for SteamPipe uploads (e.g. `"public"` or `"staging"`). */
  branch?: string;
  /** Whether Full Deploy should also package and upload a Microsoft Store MSIX submission (overrides `MicrosoftStoreSettings.publishOnDeploy`). */
  includeMsStore?: boolean;
  /** Whether Microsoft Store uploads should commit the submission for certification automatically (overrides `MicrosoftStoreSettings.commitSubmissionOnDeploy`). */
  commitMsStore?: boolean;
  /** Optional Partner Center Flight ID override for Microsoft Store uploads. */
  msStoreFlightId?: string;
  /** Skip typecheck and tests (only when they just passed). */
  skipChecks?: boolean;
  /** Line callback (CLI). */
  onLog?: (line: DeployLogLine) => void;
}

/** Jobs of this editor process. */
const jobs = new Map<string, DeployJob>();

/** A job by id. */
export function getDeployJob(id: string): DeployJob | undefined {
  return jobs.get(id);
}

/** All deploy jobs of this editor process, newest first. */
export function listDeployJobs(): DeployJob[] {
  return [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
}

/** Whether a publish or deploy is running (only one at a time). */
export function deployRunning(): boolean {
  return [...jobs.values()].some((j) => j.status === "running");
}

/** A sortable stamp: 2026.12.01-141500. */
function stamp(): string {
  const d = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}.${two(d.getMonth() + 1)}.${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
}

/** Logging for one job: redacts every project secret, appends to the job, its file and the listener. */
class JobLog {
  private secrets: string[] = [];
  private pending: Promise<void> = Promise.resolve();

  constructor(readonly job: DeployJob, private readonly listener?: (line: DeployLogLine) => void) {}

  /** Load the values to redact. */
  async init(paths: ProjectPaths): Promise<void> {
    this.secrets = (await settingsStore(paths).allSecretValues().catch(() => [] as string[])).filter((s) => s.length >= 6).sort((a, b) => b.length - a.length);
    await mkdir(join(this.job.logFile, ".."), { recursive: true });
  }

  /** Also redact a value read during the run. */
  addSecret(value: string): void {
    if (value.length >= 6 && !this.secrets.includes(value))
      this.secrets = [...this.secrets, value].sort((a, b) => b.length - a.length);
  }

  /** Replace secrets (and each line of multi-line ones) with a marker. */
  redact(text: string): string {
    let out = text;
    for (const secret of this.secrets) {
      out = out.split(secret).join("<secret>");
      for (const part of secret.split(/\r?\n/).filter((p) => p.trim().length >= 16))
        out = out.split(part).join("<secret>");
    }

    return out;
  }

  /** Write a line. */
  write(level: DeployLogLine["level"], text: string): void {
    const line = { time: Date.now(), level, text: this.redact(text) };
    this.job.log.push(line);
    this.listener?.(line);
    const file = this.job.logFile;
    this.pending = this.pending.then(() => appendFile(file, `${new Date(line.time).toISOString()} ${level === "error" ? "ERROR " : ""}${line.text}\n`)).catch(() => {});
  }

  info = (text: string) => this.write("info", text);
  error = (text: string) => this.write("error", text);

  /** Start a step. */
  step(name: string): void {
    this.job.step = name;
    this.info(`== ${name}`);
  }

  /** Wait for the file writes. */
  flush(): Promise<void> {
    return this.pending;
  }
}

/** Quote one Windows shell token when it contains spaces or shell characters. */
function quoteWindowsShellArg(value: string): string {
  return /[\s"&|<>^()]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

/**
 * Run a local command in the repository root, streaming its output. `options` bound the run: a timeout, a closed stdin
 * and an output line that means the command is waiting for input nobody can give (a password prompt) all kill it and
 * reject with a {@link CommandAbortedError} that says why.
 */
export function spawnCommand(root: string): CommandRunner {
  return (command: string, args: string[], log: (line: string) => void, options: CommandRunOptions = {}): Promise<void> =>
    new Promise((resolvePromise, reject) => {
      log(`> ${command} ${args.join(" ")}`);
      const directWindowsExe = process.platform === "win32" && /\.(exe|com)$/i.test(command);
      const useShell = process.platform === "win32" && !directWindowsExe;
      const stdio: ["ignore" | "pipe", "pipe", "pipe"] = [options.stdin === "ignore" ? "ignore" : "pipe", "pipe", "pipe"];
      const env = { ...process.env, FORCE_COLOR: "0" };
      const child = useShell
        ? spawn([command, ...args].map(quoteWindowsShellArg).join(" "), [], { cwd: root, shell: true, env, stdio })
        : spawn(command, args, { cwd: root, shell: false, env, stdio });
      let aborted: CommandAbortedError | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const abort = (error: CommandAbortedError) => {
        if (aborted)
          return;

        aborted = error;
        child.kill();
        // A process that ignores SIGTERM (steamcmd waiting on a prompt) is killed hard a few seconds later.
        setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      };
      if (options.timeoutMs && options.timeoutMs > 0)
        timer = setTimeout(() => abort(new CommandAbortedError(`${basename(command)} did not finish within ${Math.round(options.timeoutMs! / 1000)} s and was stopped`, "timeout")), options.timeoutMs);

      const pipe = (chunk: Buffer) => {
        for (const line of chunk.toString().split(/\r?\n/)) {
          if (!line.trim())
            continue;

          log(`  ${line}`);
          if (options.abortOn && !aborted && options.abortOn.pattern.test(line))
            abort(new CommandAbortedError(options.abortOn.message, "prompt"));
        }
      };
      child.stdout!.on("data", pipe);
      child.stderr!.on("data", pipe);
      child.on("error", (error) => {
        if (timer)
          clearTimeout(timer);

        reject(error);
      });
      child.on("close", (code) => {
        if (timer)
          clearTimeout(timer);

        if (aborted)
          reject(aborted);
        else if (code === 0)
          resolvePromise();
        else
          reject(new Error(`${command} ${args.join(" ")} exited with ${code}`));
      });
    });
}

/** The newest published build with a client folder, or null. */
export function latestClientBuild(paths: ProjectPaths): string | null {
  if (!existsSync(paths.builds))
    return null;

  const folders = readdirSync(paths.builds, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(paths.builds, e.name, "client", "index.html"))).map((e) => e.name).sort();
  return folders.length ? join(paths.builds, folders[folders.length - 1]) : null;
}

/** Files Deploy keeps per project: the deployment state (per Worker or Pages project) and the key cache. */
function statePaths(paths: ProjectPaths, target: CloudflareTargetSettings) {
  const folder = join(paths.builds, ".deploy");
  const state = target.target === "workers" ? `workers-${target.workerName || "unset"}.json` : `pages-${target.project || "unset"}.json`;
  return { state: join(folder, state), keys: join(paths.root, ".cache", "deploy", "pages-keys.json"), folder };
}

/** The product name for logs. */
function platformName(target: CloudflareTargetSettings): "Workers" | "Pages" {
  return target.target === "workers" ? "Workers" : "Pages";
}

/** The URL players open: the Site URL, else the Worker's workers.dev host or the project's pages.dev host. */
export function siteOf(target: CloudflareTargetSettings): string {
  if (target.siteUrl)
    return target.siteUrl;

  return target.target === "workers" ? (target.workerName ? `https://${target.workerName}.<subdomain>.workers.dev` : "") : target.project ? `https://${target.project}.pages.dev` : "";
}

/** The Worker or Pages project the client goes to, for messages. */
export function destinationOf(target: CloudflareTargetSettings): string {
  return target.target === "workers" ? `Worker ${target.workerName || "<Worker Name>"}` : `Pages project ${target.project || "<Pages Project>"}`;
}

/** Plan a publish of a build folder (reads local files only). */
async function planClient(paths: ProjectPaths, settings: DeploySettingsValues, buildDir: string, log: JobLog): Promise<{ plan: PagesPlan; files: ReturnType<typeof statePaths>; previous: Awaited<ReturnType<typeof readPagesState>> }> {
  const manifest = JSON.parse(await readFile(join(buildDir, "build.json"), "utf8").catch(() => "{}")) as Partial<BuildManifest>;
  const build = manifest.version ?? basename(buildDir);
  const files = statePaths(paths, settings.cloudflare);
  const previous = await readPagesState(files.state);
  const keyCache = await readKeyCache(files.keys);
  const platform = platformName(settings.cloudflare);
  log.info(`Hashing ${displayPath(join(buildDir, "client"))} for Cloudflare ${platform}`);
  const csp = await clientPolicy(paths, join(buildDir, "client"));
  const plan = await planPages({ clientDir: join(buildDir, "client"), build, previous, keepPrevious: settings.cloudflare.keepPrevious, keyCache, platform, csp });
  await writeKeyCache(files.keys, keyCache);
  for (const line of platform === "Workers" ? describeWorkersPlan(plan, settings.cloudflare) : describePagesPlan(plan, settings.cloudflare))
    log.info(line);

  for (const warning of serverListWarnings(paths, settings))
    log.info(`Warning: ${warning}`);

  return { plan, files, previous };
}

/**
 * The Content-Security-Policy for a client build (`@radianengine/build`): its inline loader hashed from the built index.html,
 * and `connect-src` for the account backend (every URL among the project settings' client values) and the project's
 * game servers, as the publish step wrote it into the build's own `_headers`.
 */
export async function clientPolicy(paths: ProjectPaths, clientDir: string): Promise<string> {
  const html = await readFile(join(clientDir, "index.html"), "utf8").catch(() => "");
  const settings = await publishSettings(paths);
  return clientContentSecurityPolicy({ html, connect: [...Object.values(settings.clientEnv), ...projectServers(paths.project.json as Record<string, unknown>)] });
}

/**
 * Problems with how a Cloudflare-hosted page finds game servers: Server List entries the https page cannot reach
 * (plain http, or `{host}`, which is the page's own Pages domain), and an Allowed Origins list without the site.
 */
export function serverListWarnings(paths: ProjectPaths, settings: DeploySettingsValues): string[] {
  const warnings: string[] = [];
  const block = (paths.project.json as { ServerList?: { Servers?: unknown; PublishedServers?: unknown } }).ServerList;
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((s): s is string => typeof s === "string") : []);
  const list = strings(block?.PublishedServers).length > 0 ? strings(block?.PublishedServers) : strings(block?.Servers);
  const usable = list.filter((s) => s.startsWith("https://") && !s.includes("{host}"));
  if (usable.length === 0)
    warnings.push(`The project's ServerList (PublishedServers, else Servers) has no https:// game server on its own host name (${list.join(", ") || "empty"}): an https page on Cloudflare skips plain http (mixed content) and "{host}" is the Pages domain itself. Add https://${settings.host.signalingHost || "<signaling host>"} to PublishedServers`);

  const siteHost = settings.cloudflare.siteUrl ? new URL(settings.cloudflare.siteUrl).hostname : "";
  const pagesHost = settings.cloudflare.target === "pages" && settings.cloudflare.project ? `${settings.cloudflare.project}.pages.dev` : "";
  for (const server of usable) {
    const host = /^https:\/\/([^/:]+)/.exec(server)?.[1] ?? "";
    if (host && (host === siteHost || host === pagesHost || host.endsWith(".workers.dev") || host.endsWith(".pages.dev")))
      warnings.push(`The ServerList entry ${server} is a Cloudflare client domain, which cannot reach the game server: use the signaling host (${settings.host.signalingHost || "for example game.<domain>"})`);
  }

  if (settings.host.signalingHost && usable.length > 0 && !usable.some((s) => s.includes(`//${settings.host.signalingHost}`)))
    warnings.push(`The ServerList does not list https://${settings.host.signalingHost}, the host Deploy sets nginx up for`);

  if (settings.cloudflare.siteUrl && settings.host.allowedOrigins.length > 0 && !settings.host.allowedOrigins.includes(settings.cloudflare.siteUrl))
    warnings.push(`Dedicated Server > Allowed Origins does not list ${settings.cloudflare.siteUrl}: the game server will refuse offers from the page`);

  if (settings.cloudflare.siteUrl && settings.host.allowedOrigins.length === 0)
    warnings.push(`Dedicated Server > Allowed Origins is empty (localhost only): add ${settings.cloudflare.siteUrl}`);

  return warnings;
}

/** A Cloudflare client from the stored token (only read when used). */
async function cloudflareClient(paths: ProjectPaths, settings: DeploySettingsValues, deps: DeployDeps): Promise<CloudflareClient> {
  const token = (deps.secret ? "" : process.env.CLOUDFLARE_API_TOKEN) || (await secretReader(paths, deps)(CLOUDFLARE_SETTINGS, "apiToken"));
  if (!token)
    throw new Error("No Cloudflare API token: Project Settings > Cloudflare > API Token (or CLOUDFLARE_API_TOKEN)");

  const cf = settings.cloudflare;
  if (!(cf.target === "workers" ? cf.workerName : cf.project))
    throw new Error(`Set Project Settings > Cloudflare > ${cf.target === "workers" ? "Worker Name" : "Pages Project"}`);

  return new CloudflareClient({ token, accountId: cf.accountId, fetch: deps.fetch });
}

/** A client upload staged on Cloudflare but not live. */
type StagedClient = { kind: "pages"; staged: StagedPages } | { kind: "workers"; staged: StagedWorker };

/** Upload the client and check it without making it live (a Worker version, or a Pages preview deployment). */
async function stageClient(client: CloudflareClient, settings: DeploySettingsValues, plan: PagesPlan, log: Log, fetchImpl: typeof fetch, deps: DeployDeps): Promise<StagedClient> {
  return settings.cloudflare.target === "workers"
    ? { kind: "workers", staged: await stageWorker(client, settings.cloudflare, plan, log, fetchImpl, deps.workerChecks) }
    : { kind: "pages", staged: await stagePages(client, settings.cloudflare, plan, log, fetchImpl) };
}

/** Make a staged client live and check it (a failing Worker check deploys the previous version again before throwing). */
async function promoteClient(client: CloudflareClient, settings: DeploySettingsValues, staged: StagedClient, log: Log, fetchImpl: typeof fetch, stateFile: string, previous: Awaited<ReturnType<typeof readPagesState>>, deps: DeployDeps): Promise<void> {
  if (staged.kind === "workers")
    await promoteWorker(client, settings.cloudflare, staged.staged, log, fetchImpl, stateFile, previous, deps.workerChecks);
  else
    await promotePages(client, settings.cloudflare, staged.staged, log, fetchImpl, stateFile, previous);
}

/** Create, register and run a job. */
function launch(paths: ProjectPaths, kind: DeployJob["kind"], options: DeployRunOptions, body: (log: JobLog) => Promise<void>): { job: DeployJob; done: Promise<DeployJob> } {
  if (deployRunning())
    throw new Error("A publish or deploy is already running");

  const id = stamp();
  const job: DeployJob = { id, kind, dryRun: !!options.dryRun, status: "running", step: "Starting", version: null, startedAt: Date.now(), log: [], logFile: join(paths.builds, "deploys", `${id}-${kind}${options.dryRun ? "-dry-run" : ""}.log`) };
  jobs.set(id, job);
  const log = new JobLog(job, options.onLog);
  const done = (async () => {
    try {
      await log.init(paths);
      await body(log);
      job.status = "succeeded";
    } catch (error) {
      log.error(error instanceof Error ? error.message : String(error));
      job.status = "failed";
    } finally {
      job.finishedAt = Date.now();
      log.info(`Log saved to ${displayPath(job.logFile)}`);
      await log.flush();
    }

    return job;
  })();
  return { job, done };
}

/**
 * Publish the web client to Cloudflare: build the client (or take `buildDir`), plan, upload what Cloudflare lacks, check
 * it before it is live (a Worker version's preview URL, or a Pages preview deployment), make it live and verify.
 * `dryRun` stops after the plan and needs no credentials.
 */
export function startCloudflarePublish(paths: ProjectPaths, options: DeployRunOptions = {}, deps: DeployDeps = {}): { job: DeployJob; done: Promise<DeployJob> } {
  return launch(paths, "cloudflare", options, async (log) => {
    const settings = deps.settings ?? (await readDeploySettings(paths));
    for (const note of settings.notes)
      log.info(note);

    let buildDir = options.buildDir ?? null;
    if (!buildDir && options.dryRun) {
      buildDir = latestClientBuild(paths);
      if (!buildDir)
        throw new Error("No published client to plan with: publish once (npm run publish -- --client-only) or pass --build");

      log.info(`Dry run: planning the newest published client, ${displayPath(buildDir)}`);
    }

    if (!buildDir) {
      log.step("Building the client");
      const build = await (deps.build ?? publish)(paths, { clientOnly: true, onLog: (line) => log.write(line.level, `  ${line.text}`) });
      if (build.status !== "succeeded")
        throw new Error(`The client build failed (${build.log.at(-1)?.text ?? "see the log"})`);

      buildDir = build.outputDir;
    }

    log.step(`Planning the Cloudflare ${platformName(settings.cloudflare)} upload`);
    const { plan, files, previous } = await planClient(paths, settings, buildDir, log);
    log.job.version = plan.build;
    if (options.dryRun) {
      log.step("Cloudflare setup (automatic)");
      for (const step of cloudflareSetupSteps({ ...settings.cloudflare, signalingHost: "", proxied: false }))
        log.info(`  ${step}`);

      if (settings.cloudflare.publishDesktopOnDeploy && settings.cloudflare.desktopDomain) {
        log.step("Desktop app installer (automatic)");
        for (const step of desktopPublishSteps(settings.cloudflare, siteOf(settings.cloudflare)))
          log.info(`  ${step}`);
      }

      log.info(`Dry run: nothing was uploaded or purged. ${plan.errors.length ? "The publish would stop: fix the errors above." : "A real publish would run the steps above."}`);
      return;
    }

    const client = await cloudflareClient(paths, settings, deps);
    const fetchImpl = deps.fetch ?? fetch;
    log.step("Cloudflare account and zones");
    const context = await discoverCloudflare(client, settings, log.info);
    log.step("Uploading to Cloudflare and checking a preview");
    const staged = await stageClient(client, settings, plan, log.info, fetchImpl, deps);
    log.step("Custom Domain and zone rules");
    await applyClientDomain(client, settings, context, log.info);
    log.step("Promoting to production");
    await promoteClient(client, settings, staged, log.info, fetchImpl, files.state, previous, deps);
    log.info(`Published build ${plan.build} to ${siteOf(settings.cloudflare)}`);

    if (settings.cloudflare.publishDesktopOnDeploy && settings.cloudflare.desktopDomain) {
      log.step("Publishing desktop installer to Cloudflare R2");
      const desktop = await publishDesktopToR2({
        paths,
        client,
        cloudflare: settings.cloudflare,
        version: plan.build,
        updateUrl: siteOf(settings.cloudflare),
        desktopZone: context.desktopZone,
        fetchImpl,
        command: deps.command ?? spawnCommand(paths.root),
        log: log.info,
      });
      log.info(`Desktop installer live at ${desktop.downloadUrl} (${formatBytes(desktop.bytes)})`);
    }
  });
}

/**
 * Build the slim auto-updating desktop launcher installer and upload it (plus `desktop-release.json`) to Cloudflare
 * R2 using the existing Cloudflare API token. Creates the R2 bucket and attaches the custom domain automatically when
 * missing. `dryRun` prints every step without credentials or building.
 */
export function startDesktopPublish(paths: ProjectPaths, options: DeployRunOptions = {}, deps: DeployDeps = {}): { job: DeployJob; done: Promise<DeployJob> } {
  return launch(paths, "desktop", options, async (log) => {
    const settings = deps.settings ?? (await readDeploySettings(paths));
    for (const note of settings.notes)
      log.info(note);

    const updateUrl = siteOf(settings.cloudflare);
    const version = stamp();
    log.job.version = version;

    log.step("Desktop installer plan");
    for (const step of desktopPublishSteps(settings.cloudflare, updateUrl))
      log.info(`  ${step}`);

    if (options.dryRun) {
      const manual = await manualSteps(paths, settings);
      if (manual.length) {
        log.step("By hand (once)");
        for (const line of manual)
          log.info(`  ${line}`);
      }
      log.info("Dry run: nothing was built or uploaded.");
      return;
    }

    const client = await cloudflareClient(paths, settings, deps);
    const fetchImpl = deps.fetch ?? fetch;
    log.step("Cloudflare account and zones");
    const context = await discoverCloudflare(client, settings, log.info);
    log.step("Building and uploading desktop installer to Cloudflare R2");
    const result = await publishDesktopToR2({
      paths,
      client,
      cloudflare: settings.cloudflare,
      version,
      updateUrl,
      desktopZone: context.desktopZone,
      fetchImpl,
      command: deps.command ?? spawnCommand(paths.root),
      log: log.info,
    });
    log.info(`Published desktop installer ${version} to ${result.downloadUrl} (${formatBytes(result.bytes)})`);
    log.info(`Website backend (once): set DESKTOP_DOWNLOAD_URL=${result.downloadUrl} and SESSION_COOKIE_SAMESITE=none`);
  });
}

/**
 * Build the web client (or reuse `--build`), package the unpacked Steam desktop app with Steamworks SDK enabled and
 * the Cloudflare updater disabled, generate SteamPipe VDF manifests, and upload to Steam via `steamcmd`.
 * `dryRun` prints every step and runs read-only setup checks without building or uploading.
 */
export function startSteamPublish(paths: ProjectPaths, options: DeployRunOptions = {}, deps: DeployDeps = {}): { job: DeployJob; done: Promise<DeployJob> } {
  return launch(paths, "steam", options, async (log) => {
    const settings = deps.settings ?? (await readDeploySettings(paths));
    for (const note of settings.notes)
      log.info(note);

    const readSec = secretReader(paths, deps);
    const branch = options.branch ?? settings.steam.branch;
    const promoteLive = options.promoteSteamLive ?? (settings.steam.promoteLiveOnDeploy || (!!branch.trim() && !isPublicSteamBranch(branch)));
    // A Steam build must be the build the server runs: without --build, ship the one the last Full Deploy recorded.
    const deployed = options.buildDir || options.freshBuild ? null : await deployedBuildDir(paths);
    const existingBuild = options.buildDir ? options.buildDir : deployed?.buildDir ?? null;
    const latest = existingBuild ?? latestClientBuild(paths);

    log.step("SteamPipe build plan");
    if (deployed)
      log.info(`  Shipping the deployed build ${deployed.record.build} (the server has run it since ${deployed.record.deployedAt}); pass --build to choose another or --fresh-build to build anew`);
    else if (options.freshBuild && !options.buildDir)
      log.info("  Warning: building a new client with a new stamp; it is newer than the server, which Steam clients refuse to join until the server is deployed too");

    for (const step of steamPublishSteps(settings.steam, process.platform, branch, promoteLive))
      log.info(`  ${step}`);

    if (options.dryRun) {
      log.step("Checking Steam setup");
      for (const check of checkSteamSetup(settings.steam, latest, process.platform, undefined, { branch, promoteLive }))
        log.info(`  ${check.ok === true ? "ok   " : check.ok === false ? "fix  " : "info "} ${check.label}: ${check.detail}`);
      log.info("Dry run: nothing was built or uploaded.");
      return;
    }

    const buildUsername = process.env.STEAM_BUILD_USERNAME || (await readSec(STEAM_SETTINGS, "buildUsername"));
    if (buildUsername)
      log.addSecret(buildUsername);
    const publisherApiKey = process.env.STEAM_PUBLISHER_API_KEY || (await readSec(STEAM_SETTINGS, "publisherApiKey"));
    if (publisherApiKey)
      log.addSecret(publisherApiKey);

    let buildDir: string;
    let version: string;
    if (existingBuild) {
      buildDir = existingBuild;
      version = basename(existingBuild);
      log.job.version = version;
      log.step(`Using existing build ${displayPath(existingBuild)}`);
    } else {
      log.step("Building web client for Steam");
      const build = await (deps.build ?? publish)(paths, {
        clientOnly: true,
        onLog: (line) => (line.level === "error" ? log.error(line.text) : log.info(line.text)),
      });
      if (build.status !== "succeeded")
        throw new Error("Client build failed (see above)");
      buildDir = build.outputDir;
      version = basename(buildDir);
      log.job.version = version;
    }

    log.step("Packaging and uploading Steam build");
    const result = await publishSteamBuild({
      paths,
      steam: settings.steam,
      buildUsername,
      publisherApiKey,
      version,
      clientDir: join(buildDir, "client"),
      branch,
      promoteLive,
      fetchImpl: deps.fetch ?? fetch,
      command: deps.command ?? spawnCommand(paths.root),
      log: log.info,
    });
    const promoNote = result.promotion
      ? ` (${result.promotion.status === "pending_confirmation" ? "NOT live yet: pending Steam Mobile confirmation" : `live on ${result.promotion.branch}`})`
      : " (not live: set the BuildID live on Steamworks > SteamPipe > Builds)";
    const depotList = result.depots.map((d) => String(d.depotId)).join(" + ");
    log.info(`Published Steam build ${version} to App ${result.appId} / ${result.depots.length > 1 ? "Depots" : "Depot"} ${depotList} (BuildID ${result.buildId})${promoNote}`);
    if (deployed && deployed.record.build === version) {
      const steam: LastDeploySteam = {
        appId: result.appId,
        depotId: result.depotId,
        buildId: result.buildId,
        branch: result.branch,
        status: result.promotion ? (result.promotion.status === "pending_confirmation" ? "pending" : "live") : "uploaded",
        previousBuildId: deployed.record.steam?.previousBuildId ?? null,
        message: result.promotion?.message ?? `BuildID ${result.buildId} uploaded, not live`,
      };
      log.job.steam = { ...steam, build: version };
      await writeLastDeploy(paths, { ...deployed.record, steam }).catch(() => undefined);
    }
  });
}

/**
 * Build the web client (or reuse `--build`), package an unsigned Windows x64 MSIX/AppX with Policy 10.8 Store
 * mode active and self-updating disabled, zip and upload it to Microsoft Partner Center, and optionally commit it
 * for Store certification. `dryRun` prints every step and runs read-only setup checks without building or uploading.
 */
export function startMsStorePublish(paths: ProjectPaths, options: DeployRunOptions = {}, deps: DeployDeps = {}): { job: DeployJob; done: Promise<DeployJob> } {
  return launch(paths, "msstore", options, async (log) => {
    const settings = deps.settings ?? (await readDeploySettings(paths));
    for (const note of settings.notes)
      log.info(note);

    const msstore = settings.msstore;
    if (!msstore)
      throw new Error("Microsoft Store settings are unavailable.");

    const readSec = secretReader(paths, deps);
    const flightId = options.msStoreFlightId ?? msstore.flightId;
    const commitSubmission = options.commitMsStore ?? msstore.commitSubmissionOnDeploy;
    const existingBuild = options.buildDir ? options.buildDir : null;
    const latest = existingBuild ?? latestClientBuild(paths);

    log.step("Microsoft Store MSIX build plan");
    for (const step of msStorePublishSteps(msstore, commitSubmission, flightId))
      log.info(`  ${step}`);

    if (options.dryRun) {
      log.step("Checking Microsoft Store setup");
      const checks = await checkMicrosoftStoreSetup(paths, msstore, latest);
      for (const check of checks)
        log.info(`  ${check.ok === true ? "ok   " : check.ok === false ? "fix  " : "info "} ${check.label}: ${check.detail}`);
      log.info("Dry run: nothing was built or uploaded.");
      return;
    }

    const clientSecret = (deps.secret ? "" : process.env.MSSTORE_CLIENT_SECRET) || (await readSec(MSSTORE_SETTINGS, "clientSecret"));
    if (clientSecret)
      log.addSecret(clientSecret);

    let buildDir: string;
    let version: string;
    if (existingBuild) {
      buildDir = existingBuild;
      version = basename(existingBuild);
      log.job.version = version;
      log.step(`Using existing build ${displayPath(existingBuild)}`);
    } else {
      log.step("Building web client for Microsoft Store");
      const build = await (deps.build ?? publish)(paths, {
        clientOnly: true,
        onLog: (line) => (line.level === "error" ? log.error(line.text) : log.info(line.text)),
      });
      if (build.status !== "succeeded")
        throw new Error("Client build failed (see above)");
      buildDir = build.outputDir;
      version = basename(buildDir);
      log.job.version = version;
    }

    log.step("Packaging and uploading Microsoft Store submission");
    const result = await publishMicrosoftStoreBuild({
      paths,
      msstore,
      clientSecret,
      version,
      clientDir: join(buildDir, "client"),
      commitSubmission,
      flightId,
      fetchImpl: deps.fetch ?? fetch,
      command: deps.command ?? spawnCommand(paths.root),
      log: log.info,
    });
    const statusNote = result.status === "committed"
      ? "submitted for certification"
      : "uploaded as Partner Center draft";
    log.info(`Published Microsoft Store build ${result.storeVersion} to App ${result.applicationId} (submission ${result.submissionId}, ${statusNote})`);
  });
}

/** Parse `KEY=value` facts and `PLAN` lines from helper output. */
export function parseHelperOutput(stdout: string): { facts: Record<string, string>; plan: Array<{ item: string; action: string; detail: string }>; result: string | null } {
  const facts: Record<string, string> = {};
  const plan: Array<{ item: string; action: string; detail: string }> = [];
  let result: string | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    const planMatch = /^PLAN (\S+) (\S+) (.*)$/.exec(line);
    if (planMatch)
      plan.push({ item: planMatch[1], action: planMatch[2], detail: planMatch[3] });
    else if (line.startsWith("RESULT "))
      result = line.slice(7).trim();
    else if (/^[A-Z][A-Z_0-9]*=/.test(line))
      facts[line.slice(0, line.indexOf("="))] = line.slice(line.indexOf("=") + 1).trim();
  }

  return { facts, plan, result };
}

/** The server target for a host's architecture and C library. */
export function targetForHost(facts: Record<string, string>): ServerTargetId {
  const arch = facts.ARCH ?? "";
  if (arch === "aarch64" || arch === "arm64")
    return "linux-arm64";

  if (arch !== "x86_64" && arch !== "amd64")
    throw new Error(`The host is ${arch || "an unknown architecture"}; builds exist for x86_64 and aarch64`);

  return facts.LIBC === "musl" ? "linux-x64-musl" : "linux-x64";
}

/** The deploy payload folder on the host, relative to the ssh user's home. */
function remotePayload(host: DeployHostSettings, id: string): string {
  return `.${host.service}-deploy/${id}`;
}

/** Where host setup installs the helper; the deploy user's only sudo command. */
export function installedHelperPath(host: DeployHostSettings): string {
  return `/usr/local/sbin/${host.service}-deploy`;
}

/** SHA-256 of the helper this editor ships, to compare with the installed one. */
export function helperHash(): string {
  return createHash("sha256").update(REMOTE_HELPER).digest("hex");
}

/** The host part of an ssh destination (`root@1.2.3.4` is `1.2.3.4`; an alias stays the alias). */
export function destinationHost(destination: string): string {
  return destination.includes("@") ? destination.slice(destination.lastIndexOf("@") + 1) : destination;
}

/**
 * A remote session: payload upload and helper calls, each checked. `installed` runs the helper set up on the host
 * (`sudo -n /usr/local/sbin/<service>-deploy`, the deploy user's only sudo command); otherwise the helper runs from the
 * payload as root (`sudo -n bash helper.sh`, or plain `bash` when the login is root).
 */
class HostSession {
  /** Absolute payload folder on the host, once uploaded. */
  payload = "";
  /** `sudo -n ` unless the login is root. */
  private sudo = "sudo -n ";

  constructor(private readonly shell: RemoteShell, private readonly host: DeployHostSettings, private readonly id: string, private readonly log: JobLog, private readonly installed: boolean) {}

  /** The destination, for logs. */
  get destination(): string {
    return this.shell.destination;
  }

  /** Learn whether the login is root (no sudo needed). */
  async detectRoot(): Promise<void> {
    const result = await this.shell.run("id -u");
    if (result.code !== 0)
      throw new Error(`Connecting to ${this.shell.destination} failed: ${result.stderr.trim() || `exit ${result.code}`}`);

    this.sudo = result.stdout.trim().split(/\r?\n/).pop() === "0" ? "" : "sudo -n ";
  }

  /** Upload a local folder into the payload folder (tar over ssh). */
  async upload(localDir: string): Promise<void> {
    const temp = await mkdtemp(join(tmpdir(), "deploy-payload-"));
    try {
      const archive = join(temp, "payload.tar.gz");
      await writeTarGz(archive, await directoryEntries(localDir, "payload", (path, type) => (type === "directory" ? 0o700 : /(^|\/)(server\.env|origin\.key)$/.test(path) ? 0o600 : 0o644), Math.floor(Date.now() / 1000)));
      const dir = remotePayload(this.host, this.id);
      const result = await this.shell.run(`mkdir -p -m 700 ${shellQuote(dir)} && tar -xzf - --no-same-owner --strip-components=1 -C ${shellQuote(dir)} && cd ${shellQuote(dir)} && pwd`, { inputFile: archive, timeoutMs: 30 * 60_000 });
      if (result.code !== 0)
        throw new Error(`Uploading to ${this.shell.destination} failed: ${result.stderr.trim() || `exit ${result.code}`}`);

      this.payload = result.stdout.trim().split(/\r?\n/).pop() ?? "";
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }

  /** Run a helper command as root; throws with its error output when it fails. `rawArgs` are passed unquoted (shell expansions). */
  async helper(command: string, args: string[] = [], timeoutMs = 10 * 60_000, rawArgs = ""): Promise<ReturnType<typeof parseHelperOutput>> {
    const program = this.installed ? `sudo -n ${installedHelperPath(this.host)}` : `${this.sudo}bash ${shellQuote(`${this.payload}/helper.sh`)}`;
    const line = `${program} ${shellQuote(this.payload)} ${[command, ...args].map(shellQuote).join(" ")}${rawArgs ? ` ${rawArgs}` : ""}`;
    const result = await this.shell.run(line, { timeoutMs, onLine: (text) => {
      if (text.startsWith("PLAN ") || text.startsWith("RESULT ") || /^[A-Z_0-9]+=/.test(text))
        return;

      if (text.trim())
        this.log.info(`  ${text}`);
    } });
    if (result.code !== 0) {
      for (const text of result.stderr.split(/\r?\n/).filter((l) => l.trim()))
        this.log.error(`  ${text}`);

      if (/sudo: a password is required|sudo: a terminal is required|is not allowed to execute/.test(result.stderr))
        throw new Error(`${command}: ${this.installed ? `the deploy user may not run ${installedHelperPath(this.host)} (set the machine up again: Deploy does it when the SSH Login works)` : "the ssh login needs root or passwordless sudo on the host"} (docs/deploy-cloudflare.md)`);

      if (/command not found|sudo: not found/.test(result.stderr) && this.sudo)
        throw new Error(`${command}: sudo is not installed; use root as the SSH Login for the first deploy`);

      throw new Error(`${command} failed on ${this.shell.destination} (exit ${result.code})`);
    }

    return parseHelperOutput(result.stdout);
  }
}

/** Write the host payload (helper, settings, nginx sites, certificates, unit, environment, deploy key) into a local folder. */
async function writePayload(dir: string, paths: ProjectPaths, settings: DeploySettingsValues, values: { version: string; archive: string | null; unit: string | null; secrets: SecretReader | null; ranges: readonly string[]; deployPublicKey?: string }): Promise<void> {
  const { host } = settings;
  await mkdir(join(dir, "files"), { recursive: true });
  await writeFile(join(dir, "helper.sh"), REMOTE_HELPER);
  await writeFile(join(dir, "deploy.conf"), deployConf(host, { version: values.version, archive: values.archive ? basename(values.archive) : "", countdownLine: countdownLine(host), nodeMajor: RECOMMENDED_NODE_MAJOR }));
  if (values.deployPublicKey)
    await writeFile(join(dir, "files", "deploy_user.pub"), `${values.deployPublicKey}\n`);

  if (host.nginx !== "off") {
    await writeFile(join(dir, "files", "nginx.conf"), nginxSite(host, paths.project.title, values.ranges));
    await writeFile(join(dir, "files", "nginx-acme.conf"), nginxAcmeSite(host));
    if (host.nginx === "cloudflare-origin") {
      if (host.originCertificate)
        await writeFile(join(dir, "files", "origin.pem"), `${host.originCertificate.trim()}\n`);

      const key = values.secrets ? await values.secrets(DEPLOY_SETTINGS, "originPrivateKey") : "";
      if (key)
        await writeFile(join(dir, "files", "origin.key"), `${key.trim()}\n`, { mode: 0o600 });
    }
  }

  if (values.unit)
    await writeFile(join(dir, "files", "unit.service"), adaptUnit(values.unit, host));

  const store = settingsStore(paths);
  const schema = await store.schema();
  if (schema?.targets.some((t) => t.id === "server")) {
    if (values.secrets)
      await writeFile(join(dir, "files", "server.env"), (await store.renderEnv("server")).text, { mode: 0o600 });
    else
      await writeFile(join(dir, "files", "server.env.example"), (await store.renderEnvExample("server")).text);
  }

  if (values.archive)
    await copyFile(values.archive, join(dir, basename(values.archive)));
}

/** Log a provisioning plan; returns the errors in it. */
function logProvisionPlan(log: JobLog, plan: Array<{ item: string; action: string; detail: string }>): string[] {
  for (const entry of plan)
    log.info(`  ${entry.action === "ok" ? "ok    " : entry.action === "error" ? "ERROR " : entry.action.padEnd(6)} ${entry.item}: ${entry.detail}`);

  return plan.filter((p) => p.action === "error").map((p) => `${p.item}: ${p.detail}`);
}

/** The version a public /status reports, or null. */
async function publicVersion(url: string, fetchImpl: typeof fetch): Promise<string | null> {
  try {
    const response = await fetchImpl(url, { cache: "no-store", signal: AbortSignal.timeout(5000) });
    const json = (await response.json()) as { version?: unknown };
    return typeof json.version === "string" ? json.version : null;
  } catch {
    return null;
  }
}

/** What host setup does on a fresh machine, for the dry run and the confirmation. */
export function hostSetupSteps(host: DeployHostSettings): string[] {
  if (!host.manageHost)
    return [`Set Up The Machine is off: ${host.sshHost || "<SSH Login>"} must already have Node ${RECOMMENDED_NODE_MAJOR}, nginx, certbot and passwordless sudo (docs/deploy-linux.md)`];

  return [
    `If ${host.deployUser}@${destinationHost(host.sshHost) || "<host>"} cannot run the current helper yet, log in as ${host.sshHost || "<SSH Login>"} (root or sudo) and set the machine up, each item only when missing or different:`,
    "  OS check: Debian or Ubuntu, anything else stops with instructions",
    `  apt-get install ca-certificates curl xz-utils sudo ufw${host.nginx !== "off" ? " nginx" : ""}${host.nginx === "letsencrypt" ? " certbot" : ""}`,
    `  Node v${PINNED_NODE.version} from nodejs.org into /usr/local/lib/nodejs, its SHA-256 checked against the pinned sum (only if Node ${RECOMMENDED_NODE_MAJOR}+ is missing)`,
    `  User ${host.deployUser}: key-only login (no password) with Deploy's own generated key; sudo for ${installedHelperPath(host)} only`,
    `  The helper installed as ${installedHelperPath(host)} (reinstalled whenever this editor's copy differs)`,
    `  Firewall: with no active firewall, ufw allows the SSH port first, then TCP ${host.nginx === "off" ? host.gamePort : 443}${host.nginx === "letsencrypt" ? ", TCP 80" : ""} and UDP ${host.udpPortRange}, then is enabled`,
    `Then work as ${host.deployUser} with the generated key for everything else`,
  ];
}

/**
 * Whether a Full Deploy ships a Steam build: the per-run choice when given, else Include Steam Build In Full Deploy (on
 * by default) for a project with a Steam App ID. A project without one deploys the server and web client only.
 */
export function fullDeployIncludesSteam(settings: DeploySettingsValues, includeSteam?: boolean): boolean {
  if (typeof includeSteam === "boolean")
    return includeSteam;

  return settings.steam?.publishOnDeploy === true && settings.steam.appId > 0;
}

/** The ordered steps of a deploy, for the dry run and the confirmation dialog. */
export function deploySteps(
  settings: DeploySettingsValues,
  options: Pick<DeployRunOptions, "includeSteam" | "promoteSteamLive" | "branch" | "includeMsStore" | "commitMsStore" | "msStoreFlightId"> = {},
): string[] {
  const { host, cloudflare } = settings;
  const countdown = countdownLine(host);
  const certificate = host.nginx === "letsencrypt" ? `, a Let's Encrypt certificate for ${host.signalingHost || "<host name>"} (certbot, renewed by its timer, nginx reloaded by a renewal hook)` : host.nginx === "cloudflare-origin" ? ", the Cloudflare origin certificate" : "";
  const runSteam = fullDeployIncludesSteam(settings, options.includeSteam);
  const rawSteamBranch = (options.branch ?? settings.steam?.branch ?? "").trim();
  const promoteSteamLive = options.promoteSteamLive ?? (settings.steam?.promoteLiveOnDeploy === true || (!!rawSteamBranch && !isPublicSteamBranch(rawSteamBranch)));
  const steamDepot = settings.steam ? depotIdForPlatform(settings.steam) || "<Depot ID>" : "<Depot ID>";
  const steamBranchLabel = normalizeSteamLiveBranch(rawSteamBranch);
  const steamPromoteStep = promoteSteamLive
    ? `Set the Steam BuildID live on "${steamBranchLabel}" via Steamworks Web API SetAppBuildLive and read the branch back; if it does not serve the new build, set the previous BuildID live again${isPublicSteamBranch(rawSteamBranch) ? " (a released app's public branch waits for the Steam Mobile confirmation instead)" : ""}`
    : `Leave the Steam BuildID for you to set live on Steamworks > SteamPipe > Builds now that the server reports the new version (Promote live is off)`;
  const runMsStore = options.includeMsStore ?? settings.msstore?.publishOnDeploy === true;
  const commitMsStore = options.commitMsStore ?? settings.msstore?.commitSubmissionOnDeploy === true;
  const msStoreFlightId = (options.msStoreFlightId ?? settings.msstore?.flightId ?? "").trim();
  const msStoreTarget = msStoreFlightId ? `Flight ${msStoreFlightId}` : `App ${settings.msstore?.applicationId || "<Store ID>"}`;
  const msStoreCommitLabel = commitMsStore ? "and commit for certification" : "as a Partner Center draft";
  return [
    `Cloudflare: ${cloudflareSetupSteps({ ...cloudflare, signalingHost: "", proxied: false })[0]}; find the zones of ${[cloudflare.customDomain, host.signalingHost].filter(Boolean).join(" and ") || "the configured names"}`,
    `Connect to ${host.sshHost || "<SSH Login>"} with the pinned host key${host.hostKeys.length ? "" : " (not pinned yet: the Deploy dialog shows its fingerprint to Trust)"}${host.hasPrivateKey ? " and the key from Project Settings" : " through ssh-agent / ~/.ssh/config"}; set the machine up if needed (below); read the host (architecture, Node, systemd, nginx, firewall, public addresses, current release)`,
    `Point ${host.signalingHost || "<Game Server Host Name>"} at the host's public addresses (A/AAAA, ${host.nginx === "cloudflare-origin" ? "proxied" : "DNS only"}) when its zone is in the account`,
    `Check what provisioning would change (service user ${host.service}, ${host.releaseRoot}, nginx ${host.nginx === "off" ? "untouched" : `site for ${host.signalingHost || "<host name>"} (${host.nginx})`}, firewall TCP ${host.nginx === "off" ? host.gamePort : 443} and UDP ${host.udpPortRange}); stop on any error`,
    host.runChecks ? "Run npm run typecheck and npm test; stop if either fails" : "Skip typecheck and tests (Typecheck And Test First is off)",
    "Generate any missing server secret that has a generator (stored in your per-user secret store, sent only in the root-only environment file)",
    "Publish the client and the server for the host's platform into builds/<ident>/<version>/ (stops on any build or check failure)",
    cloudflare.target === "workers"
      ? `Upload the client's new files to Cloudflare Worker ${cloudflare.workerName || "<Worker Name>"} as a new assets-only version, not deployed, and check it at its preview URL; production still serves the old version`
      : `Upload the client's new blobs to Cloudflare Pages project ${cloudflare.project || "<Pages Project>"} and check them on the "${cloudflare.previewBranch}" preview; production still serves the old page`,
    cloudflare.customDomain ? `Attach ${cloudflare.customDomain} to the ${cloudflare.target === "workers" ? `Worker ${cloudflare.workerName}` : "site"} if needed (stop if another Worker has it) and set its zone rules` : "No Custom Domain: players use workers.dev",
    ...(runSteam
      ? [`Package the Steam desktop build (App ${settings.steam?.appId || "<App ID>"}) and upload Depot ${steamDepot} via steamcmd as a new BuildID, not live: the Steam branch still serves the old build; stop here if steamcmd fails or prints no BuildID`]
      : []),
    `Upload the server archive over ssh and unpack it to ${host.releaseRoot}/releases/<version> while the old server keeps running`,
    `Apply provisioning: user, folders, nginx site (nginx -t, rolled back if it fails)${certificate}, firewall`,
    countdown ? `Run "${countdown}" on the server console: players see the ${host.countdownSeconds} s restart countdown` : "No countdown command: players get the shutdown notice only",
    `systemctl stop ${host.service} (the server saves the world and tells players it is restarting)`,
    `Back up ${host.dataDir} to /var/backups/${host.service}/ (${host.keepBackups} kept)`,
    `Install the unit and environment file, switch ${host.releaseRoot}/current to the new release, systemctl start ${host.service}`,
    `Wait for /status to report the new version${host.healthUrl ? ` (on the host and at ${host.healthUrl})` : " (on the host)"}`,
    cloudflare.target === "workers"
      ? `Deploy the staged Worker version to 100% (no purge needed) and check ${siteOf(cloudflare) || "<Site URL>"}; if the site does not serve it, deploy the previous version again`
      : `Promote the client to production on Cloudflare, purge the changed page URLs and check ${cloudflare.siteUrl || "<Site URL>"}`,
    ...(runSteam ? [steamPromoteStep] : []),
    ...(cloudflare.publishDesktopOnDeploy && cloudflare.desktopDomain
      ? [`Package the slim desktop launcher installer pointing at ${siteOf(cloudflare) || "<Site URL>"}, ensure R2 bucket "${cloudflare.desktopBucket}" + domain ${cloudflare.desktopDomain}, and upload ${cloudflare.desktopInstallerName}`]
      : []),
    ...(runMsStore
      ? [`Package Windows x64 Microsoft Store MSIX (${settings.msstore?.identityName || "<Identity Name>"}) and upload to Partner Center (${msStoreTarget}) ${msStoreCommitLabel}`]
      : []),
    `Keep ${host.keepReleases} releases, remove the upload folder`,
    `On any failure after the stop: restore the unit, environment and current symlink, restore the data backup if the new release ran, start the old release; the old ${cloudflare.target === "workers" ? "Worker version" : "page"} stays live`,
  ];
}

/** The one-time instructions Deploy cannot automate, for the dialog and the log. */
export async function manualSteps(paths: ProjectPaths, settings: DeploySettingsValues): Promise<string[]> {
  const lines: string[] = [];
  for (const line of await backendInstructions(paths, siteOf(settings.cloudflare), desktopDownloadUrlOf(settings.cloudflare)))
    lines.push(`${line.label}: ${line.detail}`);

  for (const shared of (await serverSecrets(paths, false).catch(() => [])).filter((m) => Object.keys(m.env).some((t) => !t.startsWith("server")))) {
    const names = [...new Set(Object.entries(shared.env).filter(([t]) => !t.startsWith("server")).flatMap(([, v]) => v))].join(", ");
    lines.push(`${shared.label} is not set and is shared with another service (${names}): if that service already has a value, paste it into Project Settings before deploying; otherwise Deploy generates one and you set ${names} on that service to the same value (Project Settings > Export)`);
  }

  if (!settings.hasToken)
    lines.push(`Create one Cloudflare API token (My Profile > API Tokens > Create Token > Custom token) with ${TOKEN_PERMISSIONS.filter((p) => p.target === "both" || p.target === settings.cloudflare.target).map(permissionName).join(", ")}; paste it in Project Settings > Cloudflare > API Token`);

  if (settings.host.sshHost && settings.host.hostKeys.length === 0)
    lines.push(`Pin ${settings.host.sshHost}'s host key once: Scan Host Key in the Deploy dialog, compare the fingerprint with ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub on the server's console, then Trust`);

  return lines;
}

/** Connect for the run: set the machine up with the SSH login when needed, then work as the deploy user. */
async function connectHost(paths: ProjectPaths, settings: DeploySettingsValues, deps: DeployDeps, secret: SecretReader, log: JobLog, local: string, ranges: readonly string[]): Promise<{ session: HostSession; shells: RemoteShell[] }> {
  const { host } = settings;
  const privateKey = await secret(DEPLOY_SETTINGS, "sshPrivateKey");
  const passphrase = await secret(DEPLOY_SETTINGS, "sshKeyPassphrase");
  const makeShell = (destination: string, key: string, phrase: string) => (deps.shell ? deps.shell({ ...host, sshHost: destination }, key, phrase) : new SystemSsh({ destination, port: host.sshPort, hostKeys: host.hostKeys, privateKey: key, passphrase: phrase }));
  const admin = makeShell(host.sshHost, privateKey, passphrase);
  if (!host.manageHost) {
    const session = new HostSession(admin, host, log.job.id, log, false);
    await session.detectRoot();
    return { session, shells: [admin] };
  }

  let deployKey = await secret(DEPLOY_SETTINGS, "deployUserKey");
  if (!deployKey) {
    await serverSecrets(paths, true, [{ type: DEPLOY_SETTINGS, name: "deployUserKey" }]).catch(() => []);
    deployKey = await secret(DEPLOY_SETTINGS, "deployUserKey");
    if (!deployKey)
      throw new Error("Could not generate the deploy user's key: open the project in the editor once so Project Settings knows the Deploy User Key field");

    log.info("  Generated the deploy user's SSH key (Project Settings > Game Server Host > Deploy User Key, in your secret store)");
  }

  const publicKey = openSshPublicLine(deployKey, `${paths.project.ident}-deploy`);
  if (!publicKey)
    throw new Error("Project Settings > Game Server Host > Deploy User Key is not an OpenSSH Ed25519 key: clear it and Deploy generates a new one");

  const deployDestination = `${host.deployUser}@${destinationHost(host.sshHost)}`;
  const worker = makeShell(deployDestination, deployKey, "");
  const helper = installedHelperPath(host);
  const probe = await worker.run(`sha256sum ${shellQuote(helper)} 2>/dev/null; sudo -n -l ${shellQuote(helper)} >/dev/null 2>&1 && echo SUDO_OK`).catch(() => ({ code: 255, stdout: "", stderr: "" }));
  const current = probe.code === 0 && probe.stdout.includes(helperHash()) && probe.stdout.includes("SUDO_OK");
  if (current) {
    log.info(`  ${deployDestination} is set up (helper current)`);
    await admin.close();
  } else {
    log.info(`  Setting the machine up with ${host.sshHost} (${probe.code === 255 ? `${deployDestination} cannot log in yet` : "the helper or the deploy user's sudo rule is missing or older"})`);
    const setup = new HostSession(admin, host, `${log.job.id}-setup`, log, false);
    await setup.detectRoot();
    await writePayload(join(local, "setup"), paths, settings, { version: "setup", archive: null, unit: null, secrets: null, ranges, deployPublicKey: publicKey });
    await setup.upload(join(local, "setup"));
    const port = '"${SSH_CONNECTION##* }"';
    const check = await setup.helper("bootstrap", ["check"], 60_000, port);
    const errors = logProvisionPlan(log, check.plan);
    if (errors.length)
      throw new Error(`The machine cannot be set up: ${errors.join("; ")}`);

    logProvisionPlan(log, (await setup.helper("bootstrap", ["apply"], 20 * 60_000, port)).plan);
    await setup.helper("cleanup").catch(() => undefined);
    await admin.close();
  }

  return { session: new HostSession(worker, host, log.job.id, log, true), shells: [worker, admin] };
}

/**
 * One-click deploy: set Cloudflare and the machine up where needed, build, stage the client on Cloudflare, upload the
 * Steam build (not live), install the server release, warn players, stop, back up, switch, start, health-check, then
 * promote the client and set the Steam build live (reading the branch back and restoring the previous build when it does
 * not take). Any failure before the stop leaves players untouched; any failure after it rolls the server back to the
 * previous release (and data backup) and keeps the old page and the old Steam build live.
 */
export function startDeploy(paths: ProjectPaths, options: DeployRunOptions = {}, deps: DeployDeps = {}): { job: DeployJob; done: Promise<DeployJob> } {
  return launch(paths, "deploy", options, async (log) => {
    const settings = deps.settings ?? (await readDeploySettings(paths));
    const readRaw = secretReader(paths, deps);
    const secret: SecretReader = async (type, name) => {
      const value = await readRaw(type, name);
      log.addSecret(value);
      return value;
    };
    const { host } = settings;
    const fetchImpl = deps.fetch ?? fetch;
    for (const note of settings.notes)
      log.info(note);

    const runSteam = fullDeployIncludesSteam(settings, options.includeSteam);
    if (!runSteam && options.includeSteam === undefined && settings.steam?.publishOnDeploy)
      log.info("Steam is skipped: Include Steam Build In Full Deploy is on but Project Settings > Steam > App ID is not set");

    const steamBranch = options.branch ?? settings.steam?.branch ?? "";
    const promoteSteamLive = options.promoteSteamLive ?? (settings.steam?.promoteLiveOnDeploy === true || (!!steamBranch.trim() && !isPublicSteamBranch(steamBranch)));
    const runMsStore = options.includeMsStore ?? settings.msstore?.publishOnDeploy === true;
    const commitMsStore = options.commitMsStore ?? settings.msstore?.commitSubmissionOnDeploy === true;
    const msStoreFlightId = (options.msStoreFlightId ?? settings.msstore?.flightId ?? "").trim();

    log.step("Plan");
    deploySteps(settings, { includeSteam: runSteam, promoteSteamLive, branch: steamBranch, includeMsStore: runMsStore, commitMsStore, msStoreFlightId }).forEach((step, i) => log.info(`  ${i + 1}. ${step}`));
    const problems = [
      !host.sshHost && "Project Settings > Game Server Host > SSH Login is not set",
      host.sshHost && host.hostKeys.length === 0 && "The server's host key is not pinned yet: open Deploy, compare the fingerprint it shows and click Trust",
      settings.cloudflare.target === "pages" && !settings.cloudflare.project && "Project Settings > Cloudflare > Pages Project is not set",
      settings.cloudflare.target === "workers" && !settings.cloudflare.workerName && "Project Settings > Cloudflare > Worker Name is not set",
      host.nginx !== "off" && !host.signalingHost && "Project Settings > Game Server Host > Game Server Host Name is not set",
      host.nginx === "letsencrypt" && !host.letsEncryptEmail && "Project Settings > Game Server Host > Let's Encrypt E-mail is not set",
      siteOf(settings.cloudflare) && !siteOf(settings.cloudflare).includes("<") && !host.allowedOrigins.includes(siteOf(settings.cloudflare)) && `Project Settings > Dedicated Server > Allowed Origins must include ${siteOf(settings.cloudflare)} (VAST_ALLOWED_ORIGINS), or the server refuses the page's offers`,
      runSteam && !(settings.steam?.appId > 0) && "Project Settings > Steam > App ID is not set",
      runSteam && !(settings.steam && depotIdForPlatform(settings.steam) > 0) && "Project Settings > Steam > Depot ID for this OS is not set",
      runSteam && !settings.steam?.hasBuildUsername && "Project Settings > Steam > Steam Build Account (or STEAM_BUILD_USERNAME) is not set",
      runSteam && promoteSteamLive && !settings.steam?.hasPublisherApiKey && `Project Settings > Steam > Publisher Web API Key (or STEAM_PUBLISHER_API_KEY) is required to set the Steam build live from a Full Deploy (it is uploaded before the restart and set live on "${normalizeSteamLiveBranch(steamBranch)}" only after the health check)`,
      runMsStore && !settings.msstore?.applicationId && "Project Settings > Microsoft Store > Application ID (Store ID) is not set",
      runMsStore && !settings.msstore?.identityName && "Project Settings > Microsoft Store > Package Identity Name is not set",
      runMsStore && (!settings.msstore?.publisher || !/^CN=/i.test(settings.msstore.publisher)) && "Project Settings > Microsoft Store > Package Publisher (starts with CN=) is not set",
      runMsStore && (!settings.msstore?.tenantId || !settings.msstore?.clientId) && "Project Settings > Microsoft Store > Entra Tenant ID and Entra Client ID are not set",
      runMsStore && !settings.msstore?.hasClientSecret && "Project Settings > Microsoft Store > Entra Client Secret (or MSSTORE_CLIENT_SECRET) is not set",
    ].filter((p): p is string => !!p);
    for (const warning of serverListWarnings(paths, settings))
      log.info(`Warning: ${warning}`);

    if (options.dryRun) {
      log.step("Cloudflare setup (automatic)");
      for (const step of cloudflareSetupSteps({ ...settings.cloudflare, signalingHost: host.signalingHost, proxied: host.nginx === "cloudflare-origin" }))
        log.info(`  ${step}`);

      log.step("Machine setup (automatic, first run or when the helper changed)");
      for (const step of hostSetupSteps(host))
        log.info(`  ${step}`);

      log.step("Secrets");
      const missing = await serverSecrets(paths, false, host.manageHost ? [{ type: DEPLOY_SETTINGS, name: "deployUserKey" }] : []).catch(() => []);
      log.info(missing.length ? `  Would generate and store: ${missing.map((m) => m.label).join(", ")} (values never logged; server ones go only into the root-only environment file)` : "  Every secret the server needs is set");

      const dir = join(paths.builds, "deploys", `${log.job.id}-dry-run`);
      const buildDir = options.buildDir ?? latestClientBuild(paths);
      const unitFile = buildDir ? join(buildDir, "server", `${host.service}.service`) : null;
      await writePayload(dir, paths, settings, { version: "<version>", archive: null, unit: unitFile && existsSync(unitFile) ? await readFile(unitFile, "utf8") : null, secrets: null, ranges: CLOUDFLARE_IP_RANGES, deployPublicKey: "ssh-ed25519 <generated on the first real run> deploy" });
      log.info(`Dry run: the files Deploy would send to the host are in ${displayPath(dir)} (helper.sh, deploy.conf, files/; secrets left as placeholders)`);
      if (buildDir) {
        log.step("Client plan (newest build)");
        await planClient(paths, settings, buildDir, log);
      }

      if (runSteam && settings.steam) {
        log.step("SteamPipe build plan (included in Full Deploy)");
        for (const step of steamPublishSteps(settings.steam, process.platform, steamBranch, promoteSteamLive))
          log.info(`  ${step}`);
        for (const check of checkSteamSetup(settings.steam, buildDir, process.platform, undefined, { branch: steamBranch, promoteLive: promoteSteamLive }))
          log.info(`  ${check.ok === true ? "ok   " : check.ok === false ? "fix  " : "info "} ${check.label}: ${check.detail}`);
      }

      if (runMsStore && settings.msstore) {
        log.step("Microsoft Store MSIX plan (included in Full Deploy)");
        for (const step of msStorePublishSteps(settings.msstore, commitMsStore, msStoreFlightId))
          log.info(`  ${step}`);
        for (const check of await checkMicrosoftStoreSetup(paths, settings.msstore, buildDir))
          log.info(`  ${check.ok === true ? "ok   " : check.ok === false ? "fix  " : "info "} ${check.label}: ${check.detail}`);
      }

      const manual = await manualSteps(paths, settings);
      if (manual.length) {
        log.step("By hand (Deploy never changes these)");
        for (const line of manual)
          log.info(`  ${line}`);
      }

      for (const problem of problems)
        log.info(`Must fix before a real deploy: ${problem}`);

      log.info("Dry run: nothing was built, uploaded, connected to or changed.");
      return;
    }

    if (problems.length)
      throw new Error(problems.join("; "));

    const client = await cloudflareClient(paths, settings, deps);
    const local = await mkdtemp(join(tmpdir(), "deploy-"));
    const ranges = host.nginx === "cloudflare-origin" ? (await fetchCloudflareRanges(fetchImpl)) ?? CLOUDFLARE_IP_RANGES : CLOUDFLARE_IP_RANGES;
    let shells: RemoteShell[] = [];
    let session: HostSession | null = null;
    let stopped = false;
    let started = false;
    let promoted = false;
    let backup: string | null = null;
    let staged: StagedClient | null = null;
    let steamStaged: { buildId: number; depotId: number; appId: number; publisherApiKey: string } | null = null;
    try {
      log.step("Cloudflare account and zones");
      const context = await discoverCloudflare(client, settings, log.info);

      log.step(`Connecting to ${host.sshHost}`);
      const connected = await connectHost(paths, settings, deps, secret, log, local, ranges);
      session = connected.session;
      shells = connected.shells;
      await writePayload(join(local, "first"), paths, settings, { version: "pending", archive: null, unit: null, secrets: null, ranges });
      await session.upload(join(local, "first"));
      const inspect = await session.helper("inspect");
      const facts = inspect.facts;
      log.info(`  ${facts.OS ?? "?"} ${facts.ARCH ?? "?"} (${facts.LIBC ?? "?"}), Node ${facts.NODE ?? "?"}, systemd ${facts.SYSTEMD ?? "?"}, nginx ${facts.NGINX ?? "?"}, firewall ${facts.FIREWALL ?? "?"}, public ${facts.PUBLIC_IPV4 ?? "?"} / ${facts.PUBLIC_IPV6 ?? "?"}`);
      log.info(`  Service ${host.service}: ${facts.SERVICE_ACTIVE || "not installed"}, current release ${facts.CURRENT ?? "none"}, ${facts.DISK_FREE_MB ?? "?"} MB free`);
      if (facts.SYSTEMD !== "yes")
        throw new Error("The host has no systemd; Deploy manages the server as a systemd service (docs/deploy-linux.md)");

      const target = targetForHost(facts);
      log.step("Game server DNS");
      await applyGameDns(client, settings, context, facts, log.info);

      const provisionCheck = await session.helper("provision", ["check"]);
      const errors = logProvisionPlan(log, provisionCheck.plan);
      if (errors.length)
        throw new Error(`The host is not ready: ${errors.join("; ")}`);

      if (host.healthUrl === "" && host.nginx === "off")
        log.info("  No Status URL: the new server is checked on the host only");

      if (host.runChecks && !options.skipChecks) {
        log.step("Typecheck and tests");
        const command = deps.command ?? spawnCommand(paths.root);
        await command("npm", ["run", "typecheck"], log.info);
        await command("npm", ["test"], log.info);
      }

      log.step("Server secrets");
      const generated = await serverSecrets(paths, true).catch((error: unknown) => {
        log.info(`  Warning: could not generate missing secrets (${error instanceof Error ? error.message : String(error)})`);
        return [];
      });
      log.info(generated.length ? `  Generated and stored ${generated.map((g) => g.label).join(", ")}` : "  Every secret the server needs is set");

      log.step(`Building for ${target}`);
      let buildDir = options.buildDir ?? null;
      let archive: string | null = null;
      if (buildDir) {
        const manifest = JSON.parse(await readFile(join(buildDir, "build.json"), "utf8")) as BuildManifest;
        if (manifest.target !== target || !manifest.serverArchive)
          throw new Error(`${displayPath(buildDir)} is a ${manifest.target} build${manifest.serverArchive ? "" : " without a server archive"}; the host needs ${target}`);

        archive = join(buildDir, manifest.serverArchive);
      } else {
        const build = await (deps.build ?? publish)(paths, { target, onLog: (line) => log.write(line.level, `  ${line.text}`) });
        if (build.status !== "succeeded" || !build.archive)
          throw new Error(`The build failed (${build.log.at(-1)?.text ?? "see the log"})`);

        buildDir = build.outputDir;
        archive = build.archive;
      }

      const version = basename(buildDir);
      log.job.version = version;
      const unit = await readFile(join(buildDir, "server", `${host.service}.service`), "utf8").catch(() => null);
      if (!unit)
        throw new Error(`The build has no ${host.service}.service: is Service Name the project's <ident>-server?`);

      log.step("Staging the client on Cloudflare");
      const { plan, files, previous } = await planClient(paths, settings, buildDir, log);
      staged = await stageClient(client, settings, plan, log.info, fetchImpl, deps);

      log.step("Custom Domain and zone rules");
      await applyClientDomain(client, settings, context, log.info);

      // The Steam build is staged like the Worker version: uploaded now, while the old server still runs, and set live
      // only after the new server passes its health check. A failed upload stops the deploy before anything changes.
      if (runSteam && settings.steam) {
        log.step("Staging the Steam build (uploaded, not live)");
        const buildUsername = process.env.STEAM_BUILD_USERNAME || (await secret(STEAM_SETTINGS, "buildUsername"));
        if (buildUsername)
          log.addSecret(buildUsername);
        const publisherApiKey = process.env.STEAM_PUBLISHER_API_KEY || (await secret(STEAM_SETTINGS, "publisherApiKey"));
        if (publisherApiKey)
          log.addSecret(publisherApiKey);

        const uploaded = await publishSteamBuild({
          paths,
          steam: settings.steam,
          buildUsername,
          publisherApiKey,
          version,
          clientDir: join(buildDir, "client"),
          branch: steamBranch,
          promoteLive: false,
          fetchImpl,
          command: deps.command ?? spawnCommand(paths.root),
          log: log.info,
        });
        steamStaged = { buildId: uploaded.buildId, depotId: uploaded.depotId, appId: uploaded.appId, publisherApiKey };
        log.info(`  BuildID ${uploaded.buildId} is on Steamworks and not live; the branch keeps serving the old build until the server is healthy`);
      }

      log.step(`Installing release ${version} on the host`);
      await writePayload(join(local, "release"), paths, settings, { version, archive, unit, secrets: secret, ranges });
      await session.upload(join(local, "release"));
      await session.helper("install");

      log.step("Provisioning");
      logProvisionPlan(log, (await session.helper("provision", ["apply"])).plan);

      log.step("Restarting the server");
      const before = facts.CURRENT ?? "none";
      const countdown = await session.helper("countdown", [], (host.countdownSeconds + 120) * 1000);
      log.info(countdown.result === "sent" ? `  Countdown sent; waited ${host.countdownSeconds} s` : countdown.result === "no-socket" ? "  The running release has no console socket: no countdown (the next deploy will have one)" : "  No countdown");
      stopped = true;
      const stop = await session.helper("stop", [], 120_000);
      log.info(`  Stopped (exit status ${stop.result ?? "?"})`);
      backup = (await session.helper("backup", [], 30 * 60_000)).result;
      log.info(`  Data backup: ${backup ?? "none"}`);
      if (backup === "none")
        backup = null;

      const previousRelease = (await session.helper("switch")).result;
      log.info(`  current -> ${host.releaseRoot}/releases/${version} (was ${previousRelease ?? before})`);
      started = true;
      await session.helper("start");
      await session.helper("health", [version, "180"], 240_000);
      log.info(`  The server reports ${version}`);
      if (host.healthUrl) {
        let seen: string | null = null;
        for (let i = 0; i < 20 && seen !== version; i++) {
          seen = await publicVersion(host.healthUrl, fetchImpl);
          if (seen !== version)
            await new Promise((r) => setTimeout(r, (deps.pollSeconds ?? 3) * 1000));
        }

        if (seen !== version)
          throw new Error(`${host.healthUrl} reports ${seen ?? "nothing"}, not ${version}: check nginx, DNS and the firewall`);

        log.info(`  ${host.healthUrl} reports ${version}`);
      }

      log.step("Promoting the client on Cloudflare");
      await promoteClient(client, settings, staged, log.info, fetchImpl, files.state, previous, deps);
      promoted = true;

      // From here the server and web client are live: the record lets a later Steam publish ship exactly this build.
      const deployedAt = new Date().toISOString();
      await writeLastDeploy(paths, { version: 1, build: version, buildDir, deployedAt }).catch((error: unknown) => log.info(`  Warning: could not record the deployed build (${error instanceof Error ? error.message : String(error)})`));

      let desktopError: string | null = null;
      if (steamStaged && settings.steam) {
        log.step(promoteSteamLive ? `Promoting Steam BuildID ${steamStaged.buildId} on "${normalizeSteamLiveBranch(steamBranch)}"` : "Steam build uploaded, promotion by hand");
        const steam: LastDeploySteam = { appId: steamStaged.appId, depotId: steamStaged.depotId, buildId: steamStaged.buildId, branch: "", status: "uploaded", previousBuildId: null, message: "" };
        try {
          if (promoteSteamLive) {
            const outcome = await promoteSteamBuildChecked({
              appId: steamStaged.appId,
              buildId: steamStaged.buildId,
              branch: steamBranch,
              publisherApiKey: steamStaged.publisherApiKey,
              steamId: settings.steam.promoteLiveSteamId,
              description: `${paths.project.title} ${version}`,
              fetchImpl,
              log: log.info,
              checks: deps.steamChecks,
            });
            steam.branch = outcome.promotion.branch;
            steam.previousBuildId = outcome.previousBuildId;
            steam.status = outcome.promotion.status === "pending_confirmation" ? "pending" : "live";
            steam.message = outcome.promotion.status === "pending_confirmation"
              ? `BuildID ${steamStaged.buildId} is NOT live yet: approve it on the Steam Mobile app${settings.steam.promoteLiveSteamId ? ` of ${settings.steam.promoteLiveSteamId}` : ""}; until then Steam players stay on ${outcome.previousBuildId ? `BuildID ${outcome.previousBuildId}` : "the old build"} and cannot join ${version}`
              : `BuildID ${steamStaged.buildId} is live on "${outcome.promotion.branch}"${outcome.verified ? " (confirmed by Steamworks)" : ""}; Steam clients update on their next Steam restart`;
          } else {
            steam.message = `BuildID ${steamStaged.buildId} is uploaded and NOT live: set it live on Steamworks > SteamPipe > Builds now, Steam players cannot join ${version} until then`;
          }

          log.info(`  ${steam.message}`);
        } catch (error) {
          // The game server and web client are live and healthy; Steam has already put its previous build back when it could.
          const steamError = error instanceof Error ? error.message : String(error);
          steam.status = "failed";
          steam.message = steamError;
          log.error(`Steam promotion failed: ${steamError}`);
          log.info(`The new game server and web client are live and healthy. BuildID ${steamStaged.buildId} is uploaded: set it live on Steamworks > SteamPipe > Builds, or retry from the Deploy dialog (Retry Steam) or npm run deploy -- --steam --build ${displayPath(buildDir)}`);
          desktopError = `Steam: ${steamError}`;
        }

        log.job.steam = { ...steam, build: version };
        await writeLastDeploy(paths, { version: 1, build: version, buildDir, deployedAt, steam }).catch(() => undefined);
      }

      if (settings.cloudflare.publishDesktopOnDeploy && settings.cloudflare.desktopDomain) {
        log.step("Publishing desktop installer to Cloudflare R2");
        try {
          const desktop = await publishDesktopToR2({
            paths,
            client,
            cloudflare: settings.cloudflare,
            version,
            updateUrl: siteOf(settings.cloudflare),
            desktopZone: context.desktopZone,
            fetchImpl,
            command: deps.command ?? spawnCommand(paths.root),
            log: log.info,
          });
          log.info(`Desktop installer live at ${desktop.downloadUrl} (${formatBytes(desktop.bytes)})`);
        } catch (error) {
          // The game server and web client are already live and healthy; never roll them back if desktop packaging fails.
          const installerError = error instanceof Error ? error.message : String(error);
          desktopError = desktopError ? `${desktopError}; desktop installer: ${installerError}` : `desktop installer: ${installerError}`;
          log.error(`Desktop installer publish failed: ${installerError}`);
          log.info("The new game server and web client are live and healthy. Re-run Game > Publish Desktop Installer to retry the desktop installer.");
        }
      }

      if (runMsStore && settings.msstore) {
        log.step("Publishing Microsoft Store MSIX submission");
        try {
          const clientSecret = (deps.secret ? "" : process.env.MSSTORE_CLIENT_SECRET) || (await secret(MSSTORE_SETTINGS, "clientSecret"));
          if (clientSecret)
            log.addSecret(clientSecret);
          const msResult = await publishMicrosoftStoreBuild({
            paths,
            msstore: settings.msstore,
            clientSecret,
            version,
            clientDir: join(buildDir, "client"),
            commitSubmission: commitMsStore,
            flightId: msStoreFlightId,
            fetchImpl,
            command: deps.command ?? spawnCommand(paths.root),
            log: log.info,
          });
          const statusNote = msResult.status === "committed"
            ? "submitted for certification"
            : "uploaded as Partner Center draft";
          log.info(`Published Microsoft Store build ${msResult.storeVersion} to App ${msResult.applicationId} (submission ${msResult.submissionId}, ${statusNote})`);
        } catch (error) {
          const msError = error instanceof Error ? error.message : String(error);
          log.error(`Microsoft Store publish failed: ${msError}`);
          log.info("The new game server and web client are live and healthy. Re-run Game > Publish Microsoft Store Build to retry the Store upload.");
          desktopError = desktopError ? `${desktopError}; Microsoft Store: ${msError}` : `Microsoft Store: ${msError}`;
        }
      }

      log.step("Cleaning up");
      await session.helper("prune");
      await session.helper("cleanup").catch(() => undefined);
      log.info(`Deployed ${paths.project.title} ${version}: ${siteOf(settings.cloudflare)} and ${host.sshHost}. Total upload ${formatBytes(staged.staged.plan.upload.reduce((s, f) => s + f.size, 0))} at most`);
      for (const line of await manualSteps(paths, settings).catch(() => [] as string[]))
        log.info(`By hand: ${line}`);

      if (log.job.steam && log.job.steam.status !== "live")
        log.info(`Steam: ${log.job.steam.message}`);

      if (desktopError)
        throw new Error(`Server and web client deployed, but a store publish failed: ${desktopError}`);
    } catch (error) {
      log.error(error instanceof Error ? error.message : String(error));
      if (!promoted && stopped && session) {
        log.step("Rolling back the server");
        try {
          const rolled = await session.helper("rollback", started && backup ? [backup] : [], 30 * 60_000);
          log.info(`  Back on ${rolled.result ?? "the previous release"}${started && backup ? ", data restored from the backup taken before the switch" : ""}. The old page is still live on Cloudflare (${destinationOf(settings.cloudflare)})`);
        } catch (rollbackError) {
          log.error(`Rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}. Log in and run: sudo systemctl status ${host.service}; ls -l ${host.releaseRoot}/current`);
        }
      } else if (!promoted) {
        log.info("Nothing live was changed: players are still on the old server and the old page");
      }

      if (steamStaged && !log.job.steam)
        log.info(`Steam BuildID ${steamStaged.buildId} is uploaded and not live: the branch still serves the old build, which matches the server`);

      if (session?.payload)
        await session.helper("cleanup").catch(() => undefined);

      throw new Error("Deploy failed (see above)");
    } finally {
      for (const shell of shells)
        await shell.close();

      await rm(local, { recursive: true, force: true });
    }
  });
}

/** What Check Setup runs over SSH: read-only facts about the login and the machine. */
const SETUP_PROBE = [
  "echo UID=$(id -u)",
  "if [ \"$(id -u)\" = 0 ]; then echo ROOT_OR_SUDO=root; elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then echo ROOT_OR_SUDO=sudo; else echo ROOT_OR_SUDO=no; fi",
  ". /etc/os-release 2>/dev/null; echo OS_ID=${ID:-unknown}; echo OS=${PRETTY_NAME:-unknown}",
  "echo DISK_FREE_MB=$(df -Pm / | awk 'NR==2 {print $4}')",
  "echo NODE=$(command -v node >/dev/null 2>&1 && node --version || echo none)",
  "echo PUBLIC_IPV4=$(curl -fsS -4 --max-time 5 https://1.1.1.1/cdn-cgi/trace 2>/dev/null | sed -n 's/^ip=//p')",
].join("; ");

/**
 * Check Setup: read-only checks of everything Deploy needs, each with its fix: the Cloudflare token's permissions,
 * zones and Custom Domain; the host key; SSH with root or sudo; the OS; free disk; DNS of the game server's name; the
 * deploy user; and what the website backend's environment must say. Changes nothing anywhere.
 */
export async function checkSetup(paths: ProjectPaths, deps: DeployDeps & { scan?: typeof scanHostKeys; resolve?: (host: string) => Promise<string[]> } = {}): Promise<SetupCheck[]> {
  const settings = deps.settings ?? (await readDeploySettings(paths));
  const { host, cloudflare } = settings;
  const read = secretReader(paths, deps);
  const checks: SetupCheck[] = [];
  const token = (deps.secret ? "" : process.env.CLOUDFLARE_API_TOKEN) || (await read(CLOUDFLARE_SETTINGS, "apiToken"));
  if (!token) {
    checks.push({ ok: false, label: "Cloudflare API Token", detail: `not set: create a custom token with ${TOKEN_PERMISSIONS.filter((p) => p.target === "both" || p.target === cloudflare.target).map(permissionName).join(", ")} and paste it` });
  } else {
    const client = new CloudflareClient({ token, accountId: cloudflare.accountId, fetch: deps.fetch });
    checks.push(...(await checkCloudflare(client, { accountId: cloudflare.accountId, target: cloudflare.target, workerName: cloudflare.workerName, pagesProject: cloudflare.project, customDomain: cloudflare.customDomain, signalingHost: host.signalingHost, desktopDomain: cloudflare.desktopDomain, desktopBucket: cloudflare.desktopBucket })));
  }

  if (!host.sshHost) {
    checks.push({ ok: false, label: "SSH Login", detail: "not set: enter root@<server address> (or a sudo user) of a fresh Debian or Ubuntu machine" });
  } else if (host.hostKeys.length === 0) {
    try {
      const scanned = await (deps.scan ?? scanHostKeys)(host.sshHost, host.sshPort);
      checks.push({ ok: false, label: "Host key", detail: `not pinned. ${scanned.hostname} offers ${scanned.keys[0].type} ${scanned.keys[0].fingerprint}: compare it with ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub on the server's console, then Trust it in the Deploy dialog` });
    } catch (error) {
      checks.push({ ok: false, label: "Host key", detail: error instanceof Error ? error.message : String(error) });
    }
  } else {
    const privateKey = await read(DEPLOY_SETTINGS, "sshPrivateKey");
    const passphrase = await read(DEPLOY_SETTINGS, "sshKeyPassphrase");
    const shell = deps.shell ? deps.shell(host, privateKey, passphrase) : new SystemSsh({ destination: host.sshHost, port: host.sshPort, hostKeys: host.hostKeys, privateKey, passphrase });
    try {
      const result = await shell.run(SETUP_PROBE, { timeoutMs: 30_000 });
      if (result.code !== 0) {
        checks.push({ ok: false, label: `SSH ${host.sshHost}`, detail: `${result.stderr.trim().split(/\r?\n/).pop() || `exit ${result.code}`}: check the login, the key (or ssh-agent) and that the pinned host key is the server's` });
      } else {
        const facts = parseHelperOutput(result.stdout).facts;
        checks.push({ ok: true, label: `SSH ${host.sshHost}`, detail: "connected with the pinned host key" });
        checks.push({ ok: facts.ROOT_OR_SUDO !== "no", label: "Root or sudo", detail: facts.ROOT_OR_SUDO === "root" ? "root" : facts.ROOT_OR_SUDO === "sudo" ? "passwordless sudo" : "the login has neither: use root, or add the user to sudoers with NOPASSWD" });
        const supported = facts.OS_ID === "debian" || facts.OS_ID === "ubuntu";
        checks.push({ ok: supported || !host.manageHost, label: "Operating system", detail: `${facts.OS ?? "unknown"}${supported ? "" : host.manageHost ? ": Deploy sets up Debian and Ubuntu only; set the machine up by hand and turn off Set Up The Machine" : ""}` });
        const free = Number(facts.DISK_FREE_MB ?? 0);
        checks.push({ ok: free >= 4096, label: "Free disk", detail: `${free} MB free on /${free >= 4096 ? "" : ": releases, backups and logs need at least 4 GB"}` });
        checks.push({ ok: null, label: "Node", detail: facts.NODE && facts.NODE !== "none" ? facts.NODE : `not installed${host.manageHost ? `: Deploy installs v${PINNED_NODE.version}` : ""}` });
        if (host.signalingHost) {
          const addresses = await (deps.resolve ?? ((name: string) => dnsLookup(name, { all: true, family: 4 }).then((list) => list.map((a) => a.address))))(host.signalingHost).catch(() => [] as string[]);
          const ip = settings.host.publicIp || facts.PUBLIC_IPV4 || "";
          checks.push(addresses.includes(ip)
            ? { ok: true, label: `DNS ${host.signalingHost}`, detail: `points at ${ip}` }
            : { ok: null, label: `DNS ${host.signalingHost}`, detail: `${addresses.length ? `points at ${addresses.join(", ")}` : "has no A record"}; Deploy points it at ${ip || "the host"} (DNS only) when its zone is in the Cloudflare account` });
        }
      }
    } finally {
      await shell.close();
    }
  }

  checks.push(...(await backendInstructions(paths, siteOf(settings.cloudflare), desktopDownloadUrlOf(settings.cloudflare))));
  return checks;
}
