import { signal } from "@preact/signals";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { MenuItem } from "./popup.tsx";
import { EditorPortal } from "./dialog.tsx";
import { openProjectSettings } from "./ProjectSettings.tsx";
import {
  classifyPlanStepTone,
  formatClockTime,
  formatDuration,
  formatLogForCopy,
  formatRelativeTime,
  parseDeployLog,
  type DeployJobKind,
  type DeployJobStatus,
  type DeployLine,
  type DeployLogStage,
  type ParsedDeployLine,
} from "./deploy-log.ts";
import "./deploy-console.css";

/** A Cloudflare publish, Desktop installer publish, or Deploy job as `GET /api/deploy` returns it. */
interface DeployJobView {
  /** Job id. */
  id: string;
  /** What it does. */
  kind: DeployJobKind;
  /** Plans only. */
  dryRun: boolean;
  /** Progress. */
  status: DeployJobStatus;
  /** Current step. */
  step: string;
  /** Build version, once known. */
  version: string | null;
  /** Start time (ms since epoch). */
  startedAt: number;
  /** Finish time (ms since epoch), once done. */
  finishedAt?: number;
  /** Output so far. */
  log: DeployLine[];
  /** Saved log file. */
  logFile: string;
  /** The Steam side of a Full Deploy once the server is live: the build to retry with, the BuildID and whether it went live. */
  steam?: SteamOutcomeView;
}

/** What a Full Deploy did on Steam (`DeployJob.steam`, also kept in `builds/<ident>/.deploy/last-deploy.json`). */
interface SteamOutcomeView {
  /** The build stamp uploaded (the one the server runs). */
  build: string;
  /** The committed BuildID, or null when the upload never completed. */
  buildId: number | null;
  /** The branch set live, "" for manual promotion. */
  branch: string;
  /** `live`, `pending` (Steam Mobile confirmation), `uploaded` (promote by hand) or `failed`. */
  status: "live" | "pending" | "uploaded" | "failed";
  /** The BuildID the branch served before, when known. */
  previousBuildId: number | null;
  /** The last line said about it. */
  message: string;
}

/** The build the server has run since the last Full Deploy (`GET /api/deploy/plan`). */
interface DeployedBuildView {
  /** The build stamp. */
  build: string;
  /** ISO time its health check passed. */
  deployedAt: string;
  /** Its Steam outcome, null when Steam was not part of that deploy. */
  steam: Omit<SteamOutcomeView, "build"> | null;
}

/** What the confirmation shows (`GET /api/deploy/plan`). */
interface DeployPlanView {
  /** The ordered steps. */
  steps: string[];
  /** SSH destination. */
  host: string;
  /** Game server signaling host. */
  signalingHost?: string;
  /** Whether typecheck and tests run before deploying. */
  runChecks?: boolean;
  /** Site URL. */
  site: string;
  /** Workers (static assets) or Pages. */
  target: "workers" | "pages";
  /** Worker name or Pages project. */
  project: string;
  /** "Worker vast" or "Pages project vast", for text. */
  destination: string;
  /** Whether the Account ID is set (it is found from the token when not). */
  hasAccount: boolean;
  /** The client's Custom Domain, "" for none. */
  customDomain: string;
  /** What machine setup does on the first run. */
  setup: string[];
  /** One-time instructions Deploy cannot automate. */
  manual: string[];
  /** Whether the API token is set. */
  hasToken: boolean;
  /** Pinned host keys. */
  hostKeys: number;
  /** Countdown seconds. */
  countdown: number;
  /** Newest build with a client. */
  latestBuild: string | null;
  /** The build the server runs (recorded by the last Full Deploy), when its folder still exists. */
  deployedBuild?: DeployedBuildView | null;
  /** Whether Deploy also publishes the desktop installer to Cloudflare R2. */
  publishDesktopOnDeploy?: boolean;
  /** Cloudflare R2 bucket for desktop installers. */
  desktopBucket?: string;
  /** Public custom domain attached to the desktop R2 bucket. */
  desktopDomain?: string;
  /** Public HTTPS download URL for the desktop installer. */
  desktopDownloadUrl?: string;
  /** Ordered steps for publishing the desktop installer to R2. */
  desktopSteps?: string[];
  /** Steamworks App ID (0 when unset). */
  steamAppId?: number;
  /** SteamPipe Depot ID for the current host platform (0 when unset). */
  steamDepotId?: number;
  /** Steamworks branch set live after upload ("" for manual promotion). */
  steamBranch?: string;
  /** Whether a Steam build account username is stored in secrets. */
  steamHasBuildUsername?: boolean;
  /** Whether a Steamworks Publisher Web API key is stored in secrets. */
  steamHasPublisherApiKey?: boolean;
  /** Whether Full Deploy also uploads a Steam build. */
  steamPublishOnDeploy?: boolean;
  /** Whether Steam uploads automatically promote the new build live on Steamworks. */
  steamPromoteLiveOnDeploy?: boolean;
  /** 64-bit SteamID of the partner account approving live public branch promotions. */
  steamPromoteLiveSteamId?: string;
  /** Ordered steps for publishing a SteamPipe build. */
  steamSteps?: string[];
  /** Microsoft Store Product ID (Store ID, e.g. `9NXXXXXXXXXX`). */
  msStoreApplicationId?: string;
  /** MSIX Package/Identity/Name from Partner Center. */
  msStoreIdentityName?: string;
  /** MSIX Package/Identity/Publisher CN string from Partner Center. */
  msStorePublisher?: string;
  /** MSIX Package/Properties/PublisherDisplayName. */
  msStorePublisherDisplayName?: string;
  /** Whether Entra Tenant ID and Client ID are configured. */
  msStoreHasEntraApp?: boolean;
  /** Whether an Entra Client Secret is stored in secrets. */
  msStoreHasClientSecret?: boolean;
  /** Optional Partner Center Flight ID. */
  msStoreFlightId?: string;
  /** Whether Full Deploy also uploads a Microsoft Store submission. */
  msStorePublishOnDeploy?: boolean;
  /** Whether Microsoft Store uploads commit the submission for certification automatically. */
  msStoreCommitOnDeploy?: boolean;
  /** Ordered steps for publishing a Microsoft Store MSIX build. */
  msStoreSteps?: string[];
}

/** Per-run store options toggled inside the Deploy Console. */
interface StoreRunSelection {
  includeSteam: boolean;
  promoteSteamLive: boolean;
  includeMsStore: boolean;
  commitMsStore: boolean;
  /** Steam publish: the deployed build to ship, or null to build a new client. */
  steamBuild: string | null;
}

/** True when `branch` targets Steam's default public live branch (`""`, `"default"`, or `"public"`). */
function isPublicBranchName(branch: string | undefined): boolean {
  const normalized = (branch ?? "").trim().toLowerCase();
  return normalized === "" || normalized === "default" || normalized === "public";
}

/** Pre-flight setup check result from `POST /api/deploy/check`. */
interface PreflightResult {
  ok: boolean;
  message: string;
  checks: Array<{ ok: boolean | null; label: string; detail: string }>;
}

/** Missing config item with a direct Project Settings link. */
interface MissingRequirement {
  label: string;
  settingsGroup?: string;
}

/** Dialog mode: which target tab is active and whether inspecting a run or planning. */
interface DialogState {
  kind: DeployJobKind;
  view: "plan" | "run";
  jobId?: string;
}

const MODE_META: Record<DeployJobKind, { label: string; shortLabel: string; icon: string; actionLabel: string; runningLabel: string; doneLabel: string; failLabel: string }> = {
  deploy: {
    label: "Full Deploy",
    shortLabel: "Deploy",
    icon: "cloud_sync",
    actionLabel: "Deploy And Restart Server",
    runningLabel: "Deploying",
    doneLabel: "Deployed",
    failLabel: "Deploy Failed",
  },
  cloudflare: {
    label: "Web Client",
    shortLabel: "Cloudflare",
    icon: "cloud_upload",
    actionLabel: "Upload To Cloudflare",
    runningLabel: "Uploading",
    doneLabel: "Uploaded",
    failLabel: "Upload Failed",
  },
  desktop: {
    label: "Desktop App",
    shortLabel: "Desktop",
    icon: "desktop_windows",
    actionLabel: "Publish Desktop Installer",
    runningLabel: "Publishing Desktop",
    doneLabel: "Desktop Published",
    failLabel: "Desktop Publish Failed",
  },
  steam: {
    label: "Steam Build",
    shortLabel: "Steam",
    icon: "sports_esports",
    actionLabel: "Publish Steam Build",
    runningLabel: "Publishing Steam",
    doneLabel: "Steam Published",
    failLabel: "Steam Publish Failed",
  },
  msstore: {
    label: "Microsoft Store",
    shortLabel: "MS Store",
    icon: "storefront",
    actionLabel: "Publish Microsoft Store Build",
    runningLabel: "Publishing MS Store",
    doneLabel: "MS Store Uploaded",
    failLabel: "MS Store Publish Failed",
  },
};

const MODES: DeployJobKind[] = ["deploy", "cloudflare", "desktop", "steam", "msstore"];

/** The open dialog state. */
const dialog = signal<DialogState | null>(null);

/** The plan for the confirmation. */
const plan = signal<DeployPlanView | null>(null);

/** Whether the plan is currently loading. */
const planLoading = signal(false);

/** The latest job of this editor tab (exported for toolbar/menu checks). */
export const deployJob = signal<DeployJobView | null>(null);

/** All deploy jobs observed in this editor session, newest first. */
const jobHistory = signal<DeployJobView[]>([]);

/** An error starting a job. */
const startError = signal<string | null>(null);

/** The last host key scan, for trust on first use. */
const hostKeyScan = signal<{ hostname: string; port: number; keys: Array<{ line: string; type: string; fingerprint: string }> } | { error: string } | "scanning" | null>(null);

/** Pre-flight setup check status. */
const preflight = signal<PreflightResult | "running" | { error: string } | null>(null);

/** Per-session overrides for the store toggles inside the Deploy Console (null = follow Project Settings default). */
const includeSteamOverride = signal<boolean | null>(null);
const promoteSteamLiveOverride = signal<boolean | null>(null);
const includeMsStoreOverride = signal<boolean | null>(null);
const commitMsStoreOverride = signal<boolean | null>(null);
/** Steam publish: ship the build the server runs (default) or build a new client (null = follow the default). */
const shipDeployedBuildOverride = signal<boolean | null>(null);

/** Editor-only request headers (the backend refuses requests without them). */
const HEADERS = { "Content-Type": "application/json", "X-Vast-Editor": "1" };

/** Active polling guard so duplicate loops do not spin for the same job. */
let pollingJobId: string | null = null;

/** Merge a job update into history and active `deployJob`. */
function recordJob(updated: DeployJobView): void {
  const existing = jobHistory.value.filter((j) => j.id !== updated.id);
  const merged = [updated, ...existing].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  jobHistory.value = merged;
  if (!deployJob.value || deployJob.value.id === updated.id || (updated.startedAt ?? 0) >= (deployJob.value.startedAt ?? 0))
    deployJob.value = updated;
}

/** Poll one running job until it settles. */
async function pollJob(id: string): Promise<void> {
  if (pollingJobId === id)
    return;

  pollingJobId = id;
  try {
    while (pollingJobId === id) {
      const current = jobHistory.value.find((j) => j.id === id);
      if (current && current.status !== "running")
        break;
      await new Promise((r) => setTimeout(r, 850));
      const poll = await fetch(`/api/deploy?id=${encodeURIComponent(id)}`, { headers: HEADERS }).catch(() => null);
      if (!poll?.ok)
        continue;
      const body = (await poll.json()) as DeployJobView;
      recordJob(body);
      if (body.status !== "running")
        break;
    }
  } finally {
    if (pollingJobId === id)
      pollingJobId = null;
  }
}

/** Fetch the current deployment plan. */
async function loadPlan(): Promise<void> {
  planLoading.value = true;
  try {
    const r = await fetch("/api/deploy/plan", { headers: HEADERS }).catch(() => null);
    plan.value = r?.ok ? ((await r.json()) as DeployPlanView) : null;
  } finally {
    planLoading.value = false;
  }
}

/** Rehydrate recent jobs from the editor backend (e.g. after tab reload). */
let hydratedJobs = false;
async function hydrateJobs(): Promise<void> {
  if (hydratedJobs)
    return;
  hydratedJobs = true;
  const r = await fetch("/api/deploy/jobs", { headers: HEADERS }).catch(() => null);
  if (!r?.ok)
    return;
  const body = (await r.json()) as { jobs?: DeployJobView[] };
  if (!Array.isArray(body.jobs) || body.jobs.length === 0)
    return;
  jobHistory.value = body.jobs;
  deployJob.value = body.jobs[0];
  const active = body.jobs.find((j) => j.status === "running");
  if (active)
    void pollJob(active.id);
}

/** Ask the server for its host key (ssh-keyscan); nothing is trusted yet. */
async function scanHostKey(): Promise<void> {
  hostKeyScan.value = "scanning";
  const response = await fetch("/api/deploy/host-key/scan", { method: "POST", headers: HEADERS, body: "{}" }).catch(() => null);
  const body = response ? ((await response.json()) as { error?: string }) : { error: "The editor backend did not answer" };
  hostKeyScan.value = response?.ok ? (body as never) : { error: body.error ?? "Scan failed" };
}

/** Pin a scanned key in Project Settings and reload the plan. */
async function trustHostKey(line: string): Promise<void> {
  const response = await fetch("/api/deploy/host-key/trust", { method: "POST", headers: HEADERS, body: JSON.stringify({ line }) });
  if (!response.ok) {
    hostKeyScan.value = { error: ((await response.json()) as { error?: string }).error ?? "Trust failed" };
    return;
  }

  hostKeyScan.value = null;
  void loadPlan();
}

/** Run the backend setup preflight checks. */
async function runPreflight(): Promise<void> {
  preflight.value = "running";
  const response = await fetch("/api/deploy/check", { method: "POST", headers: HEADERS, body: "{}" }).catch(() => null);
  const body = response ? ((await response.json()) as PreflightResult & { error?: string }) : { error: "The editor backend did not answer" };
  preflight.value = response?.ok ? (body as PreflightResult) : { error: body.error ?? "Pre-flight check failed" };
}

/** Open the dialog for an action and load its plan. */
export function openDeployDialog(kind: DeployJobKind, forceView?: "plan" | "run"): void {
  const activeRunning = jobHistory.value.find((j) => j.status === "running") ?? (deployJob.value?.status === "running" ? deployJob.value : null);
  const matchingJob = jobHistory.value.find((j) => j.kind === kind) ?? (deployJob.value?.kind === kind ? deployJob.value : null);
  const view: "plan" | "run" = forceView ?? (activeRunning?.kind === kind ? "run" : matchingJob ? "run" : "plan");
  dialog.value = {
    kind,
    view,
    jobId: view === "run" ? (activeRunning?.kind === kind ? activeRunning.id : matchingJob?.id) : undefined,
  };
  startError.value = null;
  hostKeyScan.value = null;
  includeSteamOverride.value = null;
  promoteSteamLiveOverride.value = null;
  includeMsStoreOverride.value = null;
  commitMsStoreOverride.value = null;
  shipDeployedBuildOverride.value = null;
  void loadPlan();
}

/** Close the Deploy Console modal. */
export function closeDeployDialog(): void {
  dialog.value = null;
}

/** Start a job and poll it until it ends. */
async function start(kind: DeployJobKind, dryRun: boolean, storeOpts?: StoreRunSelection): Promise<void> {
  startError.value = null;
  const endpoint = kind === "deploy"
    ? "/api/deploy"
    : kind === "desktop"
      ? "/api/deploy/desktop"
      : kind === "steam"
        ? "/api/deploy/steam"
        : kind === "msstore"
          ? "/api/deploy/msstore"
          : "/api/deploy/cloudflare";
  const payload: Record<string, unknown> = { dryRun };
  if (kind === "deploy" && storeOpts) {
    payload.includeSteam = storeOpts.includeSteam;
    payload.promoteSteamLive = storeOpts.promoteSteamLive;
    payload.includeMsStore = storeOpts.includeMsStore;
    payload.commitMsStore = storeOpts.commitMsStore;
  } else if (kind === "steam" && storeOpts) {
    payload.promoteSteamLive = storeOpts.promoteSteamLive;
    if (storeOpts.steamBuild)
      payload.build = storeOpts.steamBuild;
    else
      payload.freshBuild = true;
  } else if (kind === "msstore" && storeOpts) {
    payload.commitMsStore = storeOpts.commitMsStore;
  }
  const response = await fetch(endpoint, { method: "POST", headers: HEADERS, body: JSON.stringify(payload) }).catch(() => null);
  if (!response) {
    startError.value = "Could not reach the editor backend.";
    return;
  }
  const body = (await response.json()) as DeployJobView & { error?: string };
  if (!response.ok) {
    startError.value = body.error ?? `HTTP ${response.status}`;
    return;
  }

  recordJob(body);
  dialog.value = { kind, view: "run", jobId: body.id };
  void pollJob(body.id);
}

/** Game menu entries for Cloudflare, Desktop Installer, Steam, and Deploy. */
export function deployMenuItems(): MenuItem[] {
  const running = deployJob.value?.status === "running";
  return [
    { label: "Deploy", icon: "cloud_sync", hint: "Build, Restart, Go Live", disabled: running, action: () => openDeployDialog("deploy", "plan") },
    { label: "Upload Client To Cloudflare", icon: "cloud_upload", disabled: running, action: () => openDeployDialog("cloudflare", "plan") },
    { label: "Publish Desktop Installer", icon: "desktop_windows", hint: "Cloudflare R2", disabled: running, action: () => openDeployDialog("desktop", "plan") },
    { label: "Publish Steam Build", icon: "sports_esports", hint: "SteamPipe", disabled: running, action: () => openDeployDialog("steam", "plan") },
    { label: "Publish Microsoft Store Build", icon: "storefront", hint: "MSIX / Partner Center", disabled: running, action: () => openDeployDialog("msstore", "plan") },
    { label: "Deploy Console", icon: "terminal", disabled: !deployJob.value, action: () => openDeployDialog(deployJob.value?.kind ?? "deploy", "run") },
  ];
}

/** The toolbar's Deploy button, its live status chip and the console modal. */
export function DeployButton() {
  const [, setTick] = useState(0);

  useEffect(() => {
    void hydrateJobs();
  }, []);

  const job = deployJob.value;
  const isRunning = job?.status === "running";

  useEffect(() => {
    if (!isRunning)
      return;
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [isRunning]);

  const meta = job ? MODE_META[job.kind] : null;
  const elapsed = job ? formatDuration((job.finishedAt ?? Date.now()) - (job.startedAt || Date.now())) : "";
  const chipLabel = job && meta
    ? job.status === "running"
      ? `${job.dryRun ? "Planning" : meta.runningLabel} (${elapsed})`
      : job.status === "succeeded"
        ? `${job.dryRun ? "Planned" : meta.doneLabel}${job.version ? ` ${job.version}` : ""}`
        : meta.failLabel
    : "";

  return (
    <>
      {job && (
        <button
          class={`status-chip ${job.status}`}
          title={`${job.step}\nElapsed: ${elapsed}\nClick to open the Deploy Console`}
          onClick={() => openDeployDialog(job.kind, "run")}
        >
          <span class={`icon${job.status === "running" ? " spin" : ""}`}>
            {job.status === "running" ? "progress_activity" : job.status === "succeeded" ? "check_circle" : "error"}
          </span>
          {chipLabel}
        </button>
      )}
      <button
        class="btn"
        title="Open the Deploy Console: plan, preflight, dry run, or deploy server, client, and desktop builds"
        onClick={() => openDeployDialog(job?.status === "running" ? job.kind : "deploy")}
      >
        <span class="icon">cloud_sync</span>
        Deploy
      </button>
      <DeployDialog />
    </>
  );
}

/** Render text with inline search-match highlighting. */
function HighlightText({ text, query }: { text: string; query: string }) {
  if (!query)
    return <>{text}</>;
  const lower = text.toLowerCase();
  const needle = query.toLowerCase();
  const parts: ComponentChildren[] = [];
  let cursor = 0;
  let match = lower.indexOf(needle, cursor);
  let key = 0;
  while (match !== -1) {
    if (match > cursor)
      parts.push(text.slice(cursor, match));
    parts.push(<mark key={key++}>{text.slice(match, match + needle.length)}</mark>);
    cursor = match + needle.length;
    match = lower.indexOf(needle, cursor);
  }
  if (cursor < text.length)
    parts.push(text.slice(cursor));
  return <>{parts}</>;
}

/** Format the Steam upload/promotion step description based on the active branch and live-promotion toggle. */
function steamPromotionStepSummary(info: DeployPlanView, promoteSteamLive: boolean): string {
  const depotLabel = info.steamDepotId ? String(info.steamDepotId) : "<Depot ID>";
  const branch = (info.steamBranch ?? "").trim();
  const isPublic = isPublicBranchName(branch);
  if (!promoteSteamLive)
    return `Upload depot ${depotLabel} via steamcmd without changing any live branch (promote manually in Steamworks)`;
  if (!isPublic)
    return `Upload depot ${depotLabel} via steamcmd and set Steamworks beta branch "${branch}" live automatically`;
  return `Upload depot ${depotLabel} via steamcmd, then promote the new BuildID live on "public" via Steamworks Web API SetAppBuildLive${info.steamPromoteLiveSteamId ? ` (approver ${info.steamPromoteLiveSteamId})` : ""}`;
}

/** Build the ordered plan step list for the selected target mode. */
function planStepsFor(kind: DeployJobKind, info: DeployPlanView | null, storeOpts: StoreRunSelection): string[] {
  if (!info)
    return [];
  if (kind === "deploy") {
    // Strip any server-computed store lines and re-insert according to the live checkboxes.
    const base = info.steps.filter(
      (s) => !s.startsWith("Package the Steam desktop build") && !s.startsWith("Set the Steam BuildID live") && !s.startsWith("Leave the Steam BuildID") && !s.startsWith("Package Windows x64 Microsoft Store MSIX"),
    );
    if (storeOpts.includeSteam) {
      // Uploaded (not live) before the server archive goes up; set live after the client promote, like the Worker version.
      const branch = isPublicBranchName(info.steamBranch) ? "public" : (info.steamBranch ?? "").trim();
      const stage = `Package the Steam desktop build (App ${info.steamAppId || "<App ID>"}) and upload Depot ${info.steamDepotId || "<Depot ID>"} via steamcmd as a new BuildID, not live: the Steam branch still serves the old build; stop here if steamcmd fails or prints no BuildID`;
      const promote = storeOpts.promoteSteamLive
        ? `Set the Steam BuildID live on "${branch}" via Steamworks Web API SetAppBuildLive and read the branch back; if it does not serve the new build, set the previous BuildID live again${isPublicBranchName(info.steamBranch) ? " (a released app's public branch waits for the Steam Mobile confirmation instead)" : ""}`
        : "Leave the Steam BuildID for you to set live on Steamworks > SteamPipe > Builds now that the server reports the new version (Promote live is off)";
      const uploadIdx = base.findIndex((s) => s.startsWith("Upload the server archive"));
      base.splice(uploadIdx >= 0 ? uploadIdx : base.length, 0, stage);
      const promoteIdx = base.findIndex((s) => s.startsWith("Deploy the staged Worker version") || s.startsWith("Promote the client to production"));
      base.splice(promoteIdx >= 0 ? promoteIdx + 1 : base.length, 0, promote);
    }
    const extraSteps: string[] = [];
    if (storeOpts.includeMsStore) {
      const msTarget = info.msStoreFlightId ? `Flight ${info.msStoreFlightId}` : `App ${info.msStoreApplicationId || "<Store ID>"}`;
      const commitPhrase = storeOpts.commitMsStore ? "and commit for certification" : "as a Partner Center draft";
      extraSteps.push(
        `Package Windows x64 Microsoft Store MSIX (${info.msStoreIdentityName || "<Identity Name>"}) and upload to Partner Center (${msTarget}) ${commitPhrase}`,
      );
    }
    if (extraSteps.length === 0)
      return base;
    const insertIdx = base.findIndex((s) => s.startsWith("Keep ") && s.includes("releases"));
    if (insertIdx >= 0) {
      const next = [...base];
      next.splice(insertIdx, 0, ...extraSteps);
      return next;
    }
    return [...base, ...extraSteps];
  }
  if (kind === "desktop")
    return info.desktopSteps ?? [];
  if (kind === "steam") {
    const base = info.steamSteps ?? [];
    if (base.length === 0)
      return [];
    const first = storeOpts.steamBuild
      ? `Ship the deployed build ${storeOpts.steamBuild} (the one the server runs since ${info.deployedBuild?.deployedAt ? formatClockTime(Date.parse(info.deployedBuild.deployedAt)) : "the last deploy"}), with all compiled assets bundled for offline SteamPipe launch`
      : `Build a new web client (newer than the server: Steam players cannot join until the server is deployed too) with all compiled assets bundled for offline SteamPipe launch`;
    return [first, ...base.slice(1, -1), steamPromotionStepSummary(info, storeOpts.promoteSteamLive)];
  }
  if (kind === "msstore") {
    const base = info.msStoreSteps ?? [];
    if (base.length === 0)
      return [];
    const finalStep = storeOpts.commitMsStore
      ? "Commit the submission to Microsoft Store certification automatically"
      : "Leave the uploaded submission as a draft in Partner Center for manual review and certification";
    return [...base.slice(0, -1), finalStep];
  }
  return [
    `Build the web client (or plan against the newest build: ${info.latestBuild ?? "none yet"} in Dry Run)`,
    `Diff content hashes against ${info.destination} so only new or changed files upload`,
    info.target === "pages"
      ? `Stage the client on Cloudflare Pages preview branch and verify it responds`
      : `Upload an undeployed Cloudflare Worker version and verify its preview URL`,
    info.customDomain
      ? `Ensure Custom Domain ${info.customDomain} and zone rules are attached`
      : `Serve on the default workers.dev / pages.dev URL (no Custom Domain set)`,
    info.target === "pages"
      ? `Promote the preview to production and purge changed unversioned URLs`
      : `Promote the staged Worker version to 100% traffic and verify ${info.site || "the live site"} (auto-rolls back on failure)`,
    ...(info.publishDesktopOnDeploy && info.desktopDomain
      ? [`Package and upload the desktop launcher installer to R2 (${info.desktopDownloadUrl || info.desktopDomain})`]
      : []),
  ];
}

/** Missing configuration items for a given mode, linked to Project Settings groups. */
function missingFor(kind: DeployJobKind, info: DeployPlanView | null, storeOpts: StoreRunSelection): MissingRequirement[] {
  if (!info)
    return [];
  const items: MissingRequirement[] = [];
  const needsSteam = kind === "steam" || (kind === "deploy" && storeOpts.includeSteam);
  if (needsSteam) {
    if (!info.steamAppId)
      items.push({ label: "Steam > App ID", settingsGroup: "Engine.SteamSettings" });
    if (!info.steamDepotId)
      items.push({ label: "Steam > Depot ID for this OS", settingsGroup: "Engine.SteamSettings" });
    if (!info.steamHasBuildUsername)
      items.push({ label: "Steam > Steam Build Account", settingsGroup: "Engine.SteamSettings" });
    // A Full Deploy sets the build live after the health check through the Web API, whatever the branch; a standalone
    // upload of a beta branch sets it live through the VDF and needs the key only for the public branch.
    if (storeOpts.promoteSteamLive && (kind === "deploy" || isPublicBranchName(info.steamBranch)) && !info.steamHasPublisherApiKey)
      items.push({ label: kind === "deploy" ? "Steam > Publisher Web API Key (to set the build live after the health check)" : "Steam > Publisher Web API Key (for public live promotion)", settingsGroup: "Engine.SteamSettings" });
    if (kind === "steam")
      return items;
  }
  const needsMsStore = kind === "msstore" || (kind === "deploy" && storeOpts.includeMsStore);
  if (needsMsStore) {
    if (!info.msStoreApplicationId)
      items.push({ label: "Microsoft Store > Application ID (Store ID)", settingsGroup: "Engine.MicrosoftStoreSettings" });
    if (!info.msStoreIdentityName)
      items.push({ label: "Microsoft Store > Package Identity Name", settingsGroup: "Engine.MicrosoftStoreSettings" });
    if (!info.msStorePublisher || !/^CN=/i.test(info.msStorePublisher))
      items.push({ label: "Microsoft Store > Package Publisher", settingsGroup: "Engine.MicrosoftStoreSettings" });
    if (!info.msStoreHasEntraApp)
      items.push({ label: "Microsoft Store > Entra Tenant ID & Client ID", settingsGroup: "Engine.MicrosoftStoreSettings" });
    if (!info.msStoreHasClientSecret)
      items.push({ label: "Microsoft Store > Entra Client Secret", settingsGroup: "Engine.MicrosoftStoreSettings" });
    if (kind === "msstore")
      return items;
  }
  if (kind !== "desktop" && !info.project)
    items.push({ label: info.target === "workers" ? "Cloudflare > Worker Name" : "Cloudflare > Pages Project", settingsGroup: "Engine.CloudflareSettings" });
  if (!info.hasToken)
    items.push({ label: "Cloudflare > API Token", settingsGroup: "Engine.CloudflareSettings" });
  if (kind === "desktop" && !info.desktopDomain)
    items.push({ label: "Cloudflare > Desktop Download Domain", settingsGroup: "Engine.CloudflareSettings" });
  if (kind === "desktop" && (!info.site || !info.site.startsWith("https://")))
    items.push({ label: "Cloudflare > Custom Domain (or Site URL)", settingsGroup: "Engine.CloudflareSettings" });
  if (kind === "deploy" && !info.host)
    items.push({ label: "Game Server Host > SSH Login", settingsGroup: "Engine.DeploySettings" });
  if (kind === "deploy" && info.host && info.hostKeys === 0)
    items.push({ label: "Server SSH host key (Scan and Trust in the left panel)" });
  return items;
}

/** Copy text to clipboard and show brief feedback. */
function useCopyFeedback() {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current)
      clearTimeout(timerRef.current);
  }, []);

  const copy = (key: string, text: string) => {
    void navigator.clipboard.writeText(text).catch(() => {});
    setCopiedKey(key);
    if (timerRef.current)
      clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopiedKey(null), 1400);
  };

  return { copiedKey, copy };
}

/** Rich Deploy Console modal with target tabs, preflight checks, stage timeline, and searchable log stream. */
function DeployDialog() {
  const open = dialog.value;
  const info = plan.value;
  const loadingPlan = planLoading.value;
  const history = jobHistory.value;
  const scan = hostKeyScan.value;
  const checkState = preflight.value;

  const [now, setNow] = useState(() => Date.now());
  const [logMode, setLogMode] = useState<"grouped" | "raw">("grouped");
  const [logFilter, setLogFilter] = useState<"all" | "errors" | "commands">("all");
  const [timeMode, setTimeMode] = useState<"relative" | "clock">("relative");
  const [search, setSearch] = useState("");
  const [selectedStage, setSelectedStage] = useState<number | null>(null);
  const [collapsedStages, setCollapsedStages] = useState<Record<number, boolean>>({});
  const [followOutput, setFollowOutput] = useState(true);
  const [isAtBottom, setIsAtBottom] = useState(true);

  const streamRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const { copiedKey, copy } = useCopyFeedback();

  const activeJob = useMemo(() => {
    if (!open || open.view !== "run")
      return null;
    if (open.jobId)
      return history.find((j) => j.id === open.jobId) ?? (deployJob.value?.id === open.jobId ? deployJob.value : null);
    return history.find((j) => j.kind === open.kind) ?? (deployJob.value?.kind === open.kind ? deployJob.value : null);
  }, [open, history, deployJob.value]);

  const anyRunningJob = useMemo(() => history.find((j) => j.status === "running") ?? (deployJob.value?.status === "running" ? deployJob.value : null), [history, deployJob.value]);
  const running = activeJob?.status === "running";

  // Live elapsed timer while any run is active in the console.
  useEffect(() => {
    if (!open || !running)
      return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [open, running]);

  // Reset per-run view controls when switching inspected jobs.
  useEffect(() => {
    setSelectedStage(null);
    setCollapsedStages({});
    setLogFilter("all");
    setSearch("");
    setFollowOutput(true);
    setIsAtBottom(true);
  }, [activeJob?.id]);

  // Global keyboard shortcuts while Deploy Console is open.
  useEffect(() => {
    if (!open)
      return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && open.view === "run") {
        e.preventDefault();
        e.stopPropagation();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (document.activeElement === searchRef.current && search) {
          setSearch("");
          return;
        }
        dialog.value = null;
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, search]);

  const stages = useMemo<DeployLogStage[]>(() => {
    if (!activeJob)
      return [];
    return parseDeployLog(activeJob.log, activeJob.status, activeJob.startedAt || now, activeJob.finishedAt, now);
  }, [activeJob, now]);

  const counts = useMemo(() => {
    let total = 0;
    let errors = 0;
    let commands = 0;
    for (const s of stages) {
      total += s.lines.length;
      errors += s.errorCount;
      commands += s.commandCount;
    }
    return { total, errors, commands };
  }, [stages]);

  const query = search.trim().toLowerCase();

  const lineMatches = (line: ParsedDeployLine): boolean => {
    if (logFilter === "errors" && line.kind !== "error")
      return false;
    if (logFilter === "commands" && line.kind !== "command")
      return false;
    if (query && !line.displayText.toLowerCase().includes(query) && !line.text.toLowerCase().includes(query))
      return false;
    return true;
  };

  const visibleStages = useMemo(() => {
    return stages
      .filter((s) => selectedStage === null || s.index === selectedStage)
      .map((s) => ({
        stage: s,
        lines: s.lines.filter(lineMatches),
      }))
      .filter(({ stage, lines }) => {
        if (query || logFilter !== "all")
          return lines.length > 0 || (query && stage.title.toLowerCase().includes(query));
        return true;
      });
  }, [stages, selectedStage, logFilter, query]);

  // Auto-scroll when following live output.
  useEffect(() => {
    const el = streamRef.current;
    if (!el || !followOutput)
      return;
    el.scrollTop = el.scrollHeight;
  }, [activeJob?.log.length, logMode, logFilter, selectedStage, followOutput]);

  if (!open)
    return null;

  const close = () => (dialog.value = null);
  const meta = MODE_META[open.kind];
  const showRun = open.view === "run" && !!activeJob;
  const defaultPromoteLive = Boolean(info?.steamPromoteLiveOnDeploy || (info?.steamBranch && !isPublicBranchName(info.steamBranch)));
  const deployedBuild = info?.deployedBuild ?? null;
  const storeOpts: StoreRunSelection = {
    includeSteam: includeSteamOverride.value ?? Boolean(info?.steamPublishOnDeploy && info?.steamAppId),
    promoteSteamLive: promoteSteamLiveOverride.value ?? defaultPromoteLive,
    includeMsStore: includeMsStoreOverride.value ?? Boolean(info?.msStorePublishOnDeploy),
    commitMsStore: commitMsStoreOverride.value ?? Boolean(info?.msStoreCommitOnDeploy),
    steamBuild: deployedBuild && (shipDeployedBuildOverride.value ?? true) ? deployedBuild.build : null,
  };
  const retrySteam = activeJob?.kind === "deploy" && activeJob.status !== "running" && activeJob.steam && activeJob.steam.status === "failed" ? activeJob.steam : null;
  const missing = missingFor(open.kind, info, storeOpts);
  const steps = planStepsFor(open.kind, info, storeOpts);
  const runElapsedMs = activeJob ? Math.max(0, (activeJob.finishedAt ?? now) - (activeJob.startedAt || now)) : 0;

  const liveUrl = activeJob?.kind === "desktop" ? info?.desktopDownloadUrl : info?.site;
  const canOpenLiveUrl = !!liveUrl && liveUrl.startsWith("http") && activeJob?.status === "succeeded" && !activeJob.dryRun;

  const handleScroll = () => {
    const el = streamRef.current;
    if (!el)
      return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
    setIsAtBottom(nearBottom);
    if (!nearBottom && followOutput)
      setFollowOutput(false);
    else if (nearBottom && !followOutput)
      setFollowOutput(true);
  };

  const jumpToBottom = () => {
    const el = streamRef.current;
    if (!el)
      return;
    el.scrollTop = el.scrollHeight;
    setFollowOutput(true);
    setIsAtBottom(true);
  };

  const jumpToFirstError = () => {
    const errStage = stages.find((s) => s.errorCount > 0);
    if (errStage) {
      setSelectedStage(errStage.index);
      setCollapsedStages((prev) => ({ ...prev, [errStage.index]: false }));
    }
    setLogFilter("errors");
  };

  const toggleStageOpen = (idx: number) => {
    setCollapsedStages((prev) => ({ ...prev, [idx]: !prev[idx] }));
  };

  const isStageOpen = (stage: DeployLogStage): boolean => {
    if (collapsedStages[stage.index] !== undefined)
      return !collapsedStages[stage.index];
    if (selectedStage === stage.index || query || logFilter !== "all")
      return true;
    // Keep active, failed, and last stage expanded; keep small runs expanded.
    if (stages.length <= 5 || stage.status === "running" || stage.status === "failed" || stage.index === stages.length - 1)
      return true;
    return false;
  };

  const formatLineTime = (ms: number): string =>
    timeMode === "relative" && activeJob ? formatRelativeTime(ms, activeJob.startedAt || ms) : formatClockTime(ms);

  const openSettingsGroup = (group?: string) => {
    close();
    openProjectSettings(group);
  };

  const headerStatusClass = showRun && activeJob ? activeJob.status : "";

  return (
    <EditorPortal>
      <div
        class="modal-backdrop dc-backdrop"
        style={{ zIndex: "calc(var(--z-modal, 10000) + 10)" }}
        onMouseDown={(e) => e.target === e.currentTarget && !running && close()}
      >
        <div class="dc-window" role="dialog" aria-modal="true" aria-label="Deploy Console" onKeyDown={(e) => e.stopPropagation()}>
        {/* Header */}
        <div class="dc-header">
          <span class={`dc-header-badge ${headerStatusClass}`}>
            <span class={`icon${running ? " spin" : ""}`}>
              {showRun && activeJob
                ? activeJob.status === "running"
                  ? "progress_activity"
                  : activeJob.status === "succeeded"
                    ? "check_circle"
                    : "error"
                : meta.icon}
            </span>
          </span>
          <div class="dc-header-title">
            <h2>Deploy Console</h2>
            <span class="dc-header-sub">
              {showRun && activeJob
                ? `${MODE_META[activeJob.kind].label}${activeJob.dryRun ? " (Dry Run)" : ""}`
                : meta.label}
            </span>
          </div>

          {showRun && activeJob && (
            <>
              <span class={`dc-pill ${activeJob.status}`}>
                {activeJob.status === "running" && <span class="dc-pulse" />}
                {activeJob.status === "running" ? "Running" : activeJob.status === "succeeded" ? "Succeeded" : "Failed"}
              </span>
              {activeJob.dryRun && <span class="dc-pill dry">Dry Run</span>}
              {activeJob.version && <span class="dc-pill mono">{activeJob.version}</span>}
              <span class="dc-pill mono">
                <span class="icon">schedule</span>
                {formatDuration(runElapsedMs)}
              </span>
            </>
          )}

          <span class="spacer" />

          <button
            class="icon-button"
            title="Open Project Settings"
            aria-label="Open Project Settings"
            onClick={() => openSettingsGroup(
              open.kind === "deploy"
                ? "Engine.DeploySettings"
                : open.kind === "steam"
                  ? "Engine.SteamSettings"
                  : open.kind === "msstore"
                    ? "Engine.MicrosoftStoreSettings"
                    : "Engine.CloudflareSettings",
            )}
          >
            <span class="icon">tune</span>
          </button>
          <button
            class="icon-button"
            title={running ? "Close (the deploy keeps running in the background)" : "Close (Esc)"}
            aria-label="Close Deploy Console"
            onClick={close}
          >
            <span class="icon">close</span>
          </button>
        </div>

        {/* Subbar: Mode Tabs + Plan/Run Switcher + History */}
        <div class="dc-subbar">
          <div class="dc-tabs" role="tablist">
            {MODES.map((kind) => {
              const modeInfo = MODE_META[kind];
              const latestForKind = history.find((j) => j.kind === kind);
              const isActive = open.kind === kind;
              return (
                <button
                  key={kind}
                  role="tab"
                  aria-selected={isActive}
                  class={`dc-tab${isActive ? " active" : ""}`}
                  onClick={() => {
                    const runningSame = anyRunningJob?.kind === kind ? anyRunningJob : null;
                    dialog.value = {
                      kind,
                      view: runningSame ? "run" : "plan",
                      jobId: runningSame?.id,
                    };
                    startError.value = null;
                  }}
                >
                  <span class="icon">{modeInfo.icon}</span>
                  <span>{modeInfo.label}</span>
                  {latestForKind && <span class={`dc-tab-dot ${latestForKind.status}`} title={`Last run: ${latestForKind.status}`} />}
                </button>
              );
            })}
          </div>

          <span class="spacer" />

          <div class="dc-view-switch">
            {history.length > 0 && (
              <select
                class="dc-history-select"
                title="Switch between runs from this editor session"
                value={showRun && activeJob ? activeJob.id : ""}
                onChange={(e) => {
                  const id = (e.currentTarget as HTMLSelectElement).value;
                  if (!id) {
                    dialog.value = { kind: open.kind, view: "plan" };
                    return;
                  }
                  const picked = history.find((j) => j.id === id);
                  if (picked)
                    dialog.value = { kind: picked.kind, view: "run", jobId: picked.id };
                }}
              >
                <option value="">Plan & Pre-flight</option>
                {history.map((j) => {
                  const tag = j.status === "running" ? "RUNNING" : j.status === "succeeded" ? "OK" : "FAILED";
                  return (
                    <option key={j.id} value={j.id}>
                      {`[${tag}] ${MODE_META[j.kind].shortLabel}${j.dryRun ? " Dry Run" : ""}${j.version ? ` (${j.version})` : ""} ${formatClockTime(j.startedAt || Date.now())}`}
                    </option>
                  );
                })}
              </select>
            )}
            {showRun && (
              <button class="btn" title="Switch back to the pre-flight plan" onClick={() => (dialog.value = { kind: open.kind, view: "plan" })}>
                <span class="icon">checklist</span>
                Plan
              </button>
            )}
            {!showRun && history.some((j) => j.kind === open.kind) && (
              <button
                class="btn"
                title="View the latest console output for this target"
                onClick={() => {
                  const latest = history.find((j) => j.kind === open.kind);
                  if (latest)
                    dialog.value = { kind: open.kind, view: "run", jobId: latest.id };
                }}
              >
                <span class="icon">terminal</span>
                Latest Log
              </button>
            )}
          </div>
        </div>

        {/* Main Body */}
        <div class="dc-body">
          {showRun && activeJob ? (
            <>
              {/* Top Run Status Banner */}
              <div class={`dc-run-banner ${activeJob.status}`}>
                <span class={`icon dc-run-banner-icon${running ? " spin" : ""}`}>
                  {running ? "progress_activity" : activeJob.status === "succeeded" ? "check_circle" : "error"}
                </span>
                <div class="dc-run-banner-text">
                  <div class="dc-run-banner-title">
                    {running
                      ? `${activeJob.dryRun ? "Planning" : MODE_META[activeJob.kind].runningLabel}: ${activeJob.step}`
                      : activeJob.status === "succeeded"
                        ? `${activeJob.dryRun ? "Dry Run Completed" : MODE_META[activeJob.kind].doneLabel}${activeJob.version ? ` (${activeJob.version})` : ""}`
                        : `${MODE_META[activeJob.kind].failLabel} at ${activeJob.step}`}
                  </div>
                  {activeJob.steam && (
                    <div class="dc-run-banner-meta" title={activeJob.steam.message}>
                      <span class={`dc-pill compact ${activeJob.steam.status === "live" ? "succeeded" : activeJob.steam.status === "failed" ? "failed" : "warn"}`}>
                        Steam {activeJob.steam.status === "live" ? "live" : activeJob.steam.status === "pending" ? "pending confirmation" : activeJob.steam.status === "uploaded" ? "uploaded, not live" : "failed"}
                      </span>
                      <span>{activeJob.steam.buildId ? `BuildID ${activeJob.steam.buildId}` : "no BuildID"}{activeJob.steam.branch ? ` on ${activeJob.steam.branch}` : ""}{activeJob.steam.previousBuildId ? ` (was ${activeJob.steam.previousBuildId})` : ""}</span>
                    </div>
                  )}
                  <div class="dc-run-banner-meta">
                    <span>Started {formatClockTime(activeJob.startedAt || now)}</span>
                    <span>{stages.length} {stages.length === 1 ? "stage" : "stages"}</span>
                    <span>{counts.total} lines</span>
                    {counts.errors > 0 && <span style={{ color: "var(--danger)", fontWeight: 600 }}>{counts.errors} {counts.errors === 1 ? "error" : "errors"}</span>}
                  </div>
                </div>
                {activeJob.status === "failed" && counts.errors > 0 && (
                  <button class="btn danger" onClick={jumpToFirstError}>
                    <span class="icon">error</span>
                    Jump To Error
                  </button>
                )}
                {canOpenLiveUrl && liveUrl && (
                  <a class="btn primary" href={liveUrl} target="_blank" rel="noreferrer" style={{ textDecoration: "none" }}>
                    <span class="icon">open_in_new</span>
                    {activeJob.kind === "desktop" ? "Open Installer URL" : "Open Live Site"}
                  </a>
                )}
                {retrySteam && (
                  <button
                    class="btn danger"
                    disabled={!!anyRunningJob}
                    title={`Upload build ${retrySteam.build} (the one the server runs) to Steam again`}
                    onClick={() => void start("steam", false, { ...storeOpts, steamBuild: retrySteam.build })}
                  >
                    <span class="icon">sports_esports</span>
                    Retry Steam ({retrySteam.build})
                  </button>
                )}
                {running && (
                  <div class="dc-progress-track">
                    <div class="dc-progress-bar" />
                  </div>
                )}
              </div>

              {/* 2-Column Stage Stepper + Console Output */}
              <div class="dc-run-layout">
                <aside class="dc-stages">
                  <div class="dc-stages-head">
                    <span>Stages</span>
                    <span>
                      {stages.filter((s) => s.status === "succeeded").length}/{stages.length}
                    </span>
                  </div>
                  <div class="dc-stages-list">
                    <button
                      class={`dc-stage-btn${selectedStage === null ? " selected" : ""}`}
                      onClick={() => setSelectedStage(null)}
                    >
                      <span class="icon">format_list_bulleted</span>
                      <span class="dc-stage-name">All Stages</span>
                      <span class="dc-stage-dur">{counts.total}</span>
                    </button>
                    {stages.map((stage) => (
                      <button
                        key={stage.index}
                        class={`dc-stage-btn ${stage.status}${selectedStage === stage.index ? " selected" : ""}`}
                        title={`${stage.title} (${formatDuration(stage.durationMs)})`}
                        onClick={() => {
                          setSelectedStage(selectedStage === stage.index ? null : stage.index);
                          setCollapsedStages((prev) => ({ ...prev, [stage.index]: false }));
                        }}
                      >
                        <span class={`icon${stage.status === "running" ? " spin" : ""}`}>
                          {stage.status === "running" ? "progress_activity" : stage.status === "succeeded" ? "check_circle" : "error"}
                        </span>
                        <span class="dc-stage-name">{stage.title}</span>
                        {stage.errorCount > 0 ? (
                          <span class="dc-stage-err">{stage.errorCount}</span>
                        ) : (
                          <span class="dc-stage-dur">{formatDuration(stage.durationMs)}</span>
                        )}
                      </button>
                    ))}
                  </div>
                </aside>

                <section class="dc-console-pane">
                  <div class="dc-console-toolbar">
                    <button
                      class={`dc-filter-chip${logFilter === "all" ? " on" : ""}`}
                      onClick={() => setLogFilter("all")}
                    >
                      All <span class="count">{counts.total}</span>
                    </button>
                    <button
                      class={`dc-filter-chip errors${logFilter === "errors" ? " on" : ""}${counts.errors > 0 ? " has-errors" : ""}`}
                      onClick={() => setLogFilter(logFilter === "errors" ? "all" : "errors")}
                    >
                      Errors <span class="count">{counts.errors}</span>
                    </button>
                    <button
                      class={`dc-filter-chip${logFilter === "commands" ? " on" : ""}`}
                      onClick={() => setLogFilter(logFilter === "commands" ? "all" : "commands")}
                    >
                      Commands <span class="count">{counts.commands}</span>
                    </button>

                    <span class="spacer" />

                    <div class="search-field dc-search">
                      <span class="icon">search</span>
                      <input
                        ref={searchRef}
                        placeholder="Filter output (Ctrl+F)..."
                        value={search}
                        onInput={(e) => setSearch((e.currentTarget as HTMLInputElement).value)}
                      />
                      {search && (
                        <button class="search-clear" title="Clear filter" onClick={() => setSearch("")}>
                          <span class="icon">close</span>
                        </button>
                      )}
                    </div>

                    <button
                      class={`icon-button small${logMode === "grouped" ? " active" : ""}`}
                      title={logMode === "grouped" ? "Grouped by stage (click for raw stream)" : "Raw stream (click to group by stage)"}
                      onClick={() => setLogMode(logMode === "grouped" ? "raw" : "grouped")}
                    >
                      <span class="icon">{logMode === "grouped" ? "view_agenda" : "notes"}</span>
                    </button>
                    <button
                      class={`icon-button small${timeMode === "clock" ? " active" : ""}`}
                      title={timeMode === "relative" ? "Showing elapsed time (+mm:ss). Click for clock timestamps" : "Showing clock time (HH:MM:SS). Click for elapsed timestamps"}
                      onClick={() => setTimeMode(timeMode === "relative" ? "clock" : "relative")}
                    >
                      <span class="icon">schedule</span>
                    </button>
                    <button
                      class={`icon-button small${followOutput ? " active" : ""}`}
                      title={followOutput ? "Following output (auto-scroll on)" : "Follow output (auto-scroll off)"}
                      onClick={() => {
                        if (!followOutput)
                          jumpToBottom();
                        else
                          setFollowOutput(false);
                      }}
                    >
                      <span class="icon">vertical_align_bottom</span>
                    </button>
                    <button
                      class={`btn${copiedKey === "all-log" ? " primary" : ""}`}
                      style={{ height: "22px", padding: "0 8px", fontSize: "11px" }}
                      title="Copy full deploy log to clipboard"
                      onClick={() => copy("all-log", formatLogForCopy(activeJob.log))}
                    >
                      <span class="icon">{copiedKey === "all-log" ? "check" : "content_copy"}</span>
                      {copiedKey === "all-log" ? "Copied" : "Copy"}
                    </button>
                  </div>

                  <div class="dc-stream" ref={streamRef} onScroll={handleScroll}>
                    {visibleStages.length === 0 ? (
                      <div class="dc-empty-console">
                        <span class="icon">terminal</span>
                        <div>{activeJob.log.length === 0 ? "Waiting for output..." : "No log lines match the current filter."}</div>
                        {(query || logFilter !== "all" || selectedStage !== null) && (
                          <button
                            class="btn"
                            onClick={() => {
                              setSearch("");
                              setLogFilter("all");
                              setSelectedStage(null);
                            }}
                          >
                            Reset Filters
                          </button>
                        )}
                      </div>
                    ) : logMode === "grouped" ? (
                      visibleStages.map(({ stage, lines }) => {
                        const expanded = isStageOpen(stage);
                        const stageCopyKey = `stage:${stage.index}`;
                        return (
                          <div key={stage.index} class={`dc-stage-card ${stage.status}${expanded ? " open" : ""}`}>
                            <div class="dc-stage-card-head" onClick={() => toggleStageOpen(stage.index)}>
                              <span class="icon dc-chevron">chevron_right</span>
                              <span class={`icon dc-st-icon${stage.status === "running" ? " spin" : ""}`}>
                                {stage.status === "running" ? "progress_activity" : stage.status === "succeeded" ? "check_circle" : "error"}
                              </span>
                              <span>
                                <HighlightText text={stage.title} query={query} />
                              </span>
                              <span class="spacer" />
                              <span class="dc-stage-card-meta">
                                {stage.errorCount > 0 && <span class="dc-stage-err">{stage.errorCount} err</span>}
                                <span>{lines.length} {lines.length === 1 ? "line" : "lines"}</span>
                                <span>{formatDuration(stage.durationMs)}</span>
                              </span>
                              <button
                                class={`icon-button small${copiedKey === stageCopyKey ? " active" : ""}`}
                                title="Copy this stage's output"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  copy(stageCopyKey, [`== ${stage.title}`, ...stage.lines.map((l) => l.text)].join("\n"));
                                }}
                              >
                                <span class="icon">{copiedKey === stageCopyKey ? "check" : "content_copy"}</span>
                              </button>
                            </div>
                            {expanded && (
                              <div class="dc-stage-card-body">
                                {lines.length === 0 ? (
                                  <div class="dc-line detail">
                                    <span class="dc-line-text">(no lines in this stage)</span>
                                  </div>
                                ) : (
                                  lines.map((line) => (
                                    <div key={line.index} class={`dc-line ${line.kind}`}>
                                      <span class="dc-line-time">{formatLineTime(line.time)}</span>
                                      {line.kind === "command" && <span class="dc-line-prompt">$</span>}
                                      <span class="dc-line-text">
                                        <HighlightText text={line.displayText} query={query} />
                                      </span>
                                      <button
                                        class={`dc-line-copy${copiedKey === `line:${line.index}` ? " copied" : ""}`}
                                        title="Copy line"
                                        onClick={() => copy(`line:${line.index}`, line.text)}
                                      >
                                        <span class="icon">{copiedKey === `line:${line.index}` ? "check" : "content_copy"}</span>
                                      </button>
                                    </div>
                                  ))
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })
                    ) : (
                      visibleStages.map(({ stage, lines }) => (
                        <div key={stage.index}>
                          {(logFilter === "all" || !!query) && (
                            <div class="dc-line step-divider">
                              <span class="dc-line-time">{formatLineTime(stage.startedAt)}</span>
                              <span class="dc-line-text">
                                <HighlightText text={stage.title} query={query} />
                              </span>
                            </div>
                          )}
                          {lines.map((line) => (
                            <div key={line.index} class={`dc-line ${line.kind}`}>
                              <span class="dc-line-time">{formatLineTime(line.time)}</span>
                              {line.kind === "command" && <span class="dc-line-prompt">$</span>}
                              <span class="dc-line-text">
                                <HighlightText text={line.displayText} query={query} />
                              </span>
                              <button
                                class={`dc-line-copy${copiedKey === `raw:${line.index}` ? " copied" : ""}`}
                                title="Copy line"
                                onClick={() => copy(`raw:${line.index}`, line.text)}
                              >
                                <span class="icon">{copiedKey === `raw:${line.index}` ? "check" : "content_copy"}</span>
                              </button>
                            </div>
                          ))}
                        </div>
                      ))
                    )}
                  </div>

                  {!isAtBottom && (
                    <button class="dc-jump-bottom" onClick={jumpToBottom}>
                      <span class="icon">arrow_downward</span>
                      Jump to latest
                    </button>
                  )}
                </section>
              </div>
            </>
          ) : (
            /* Plan & Pre-flight View */
            <div class="dc-plan-layout">
              {/* Left Rail: Target Summary, Readiness, Host Key, Preflight */}
              <aside class="dc-plan-rail">
                {/* Web Client Target Card */}
                {open.kind !== "desktop" && open.kind !== "steam" && open.kind !== "msstore" && (
                  <div class="dc-card">
                    <div class="dc-card-head">
                      <span class="icon">language</span>
                      <span class="dc-card-title">Web Client Target</span>
                      <span class="spacer" />
                      {info && <span class="dc-pill">{info.target === "workers" ? "Workers" : "Pages"}</span>}
                    </div>
                    <div class="dc-kv-list">
                      <div class="dc-kv">
                        <span class="dc-kv-label">Site URL</span>
                        {info?.site ? (
                          <a class="dc-link" href={info.site} target="_blank" rel="noreferrer" title={info.site}>
                            <span>{info.site.replace(/^https?:\/\//, "")}</span>
                            <span class="icon">open_in_new</span>
                          </a>
                        ) : (
                          <span class="dc-kv-value unset">Not configured</span>
                        )}
                      </div>
                      <div class="dc-kv">
                        <span class="dc-kv-label">{info?.target === "pages" ? "Project" : "Worker"}</span>
                        <span class={`dc-kv-value${info?.project ? "" : " unset"}`}>{info?.project || "Not set"}</span>
                      </div>
                      <div class="dc-kv">
                        <span class="dc-kv-label">API Token</span>
                        <span class={`dc-pill compact ${info?.hasToken ? "succeeded" : "warn"}`}>
                          {info?.hasToken ? "Configured" : "Missing"}
                        </span>
                      </div>
                      <div class="dc-kv">
                        <span class="dc-kv-label">Latest Build</span>
                        <span class={`dc-kv-value${info?.latestBuild ? "" : " unset"}`}>{info?.latestBuild || "None yet"}</span>
                      </div>
                    </div>
                  </div>
                )}

                {/* Game Server Card (Full Deploy) */}
                {open.kind === "deploy" && (
                  <div class="dc-card">
                    <div class="dc-card-head">
                      <span class="icon">dns</span>
                      <span class="dc-card-title">Game Server Host</span>
                      <span class="spacer" />
                      {info && (
                        <span class={`dc-pill compact ${info.hostKeys > 0 ? "succeeded" : "warn"}`}>
                          {info.hostKeys > 0 ? `${info.hostKeys} Key${info.hostKeys === 1 ? "" : "s"} Pinned` : "Untrusted"}
                        </span>
                      )}
                    </div>
                    <div class="dc-kv-list">
                      <div class="dc-kv">
                        <span class="dc-kv-label">SSH Login</span>
                        <span class={`dc-kv-value${info?.host ? "" : " unset"}`}>{info?.host || "Not set"}</span>
                      </div>
                      {info?.signalingHost && (
                        <div class="dc-kv">
                          <span class="dc-kv-label">Signaling</span>
                          <span class="dc-kv-value">{info.signalingHost}</span>
                        </div>
                      )}
                      <div class="dc-kv">
                        <span class="dc-kv-label">Countdown</span>
                        <span class="dc-kv-value">{info?.countdown ?? 60}s warning</span>
                      </div>
                      <div class="dc-kv">
                        <span class="dc-kv-label">Pre-deploy Tests</span>
                        <span class={`dc-pill compact ${info?.runChecks !== false ? "succeeded" : "warn"}`}>
                          {info?.runChecks !== false ? "Typecheck + Tests" : "Skipped"}
                        </span>
                      </div>
                    </div>
                  </div>
                )}

                {/* Desktop R2 Card */}
                {(open.kind === "desktop" || (open.kind === "deploy" && info?.publishDesktopOnDeploy)) && (
                  <div class="dc-card">
                    <div class="dc-card-head">
                      <span class="icon">desktop_windows</span>
                      <span class="dc-card-title">Desktop Installer (R2)</span>
                    </div>
                    <div class="dc-kv-list">
                      <div class="dc-kv">
                        <span class="dc-kv-label">Bucket</span>
                        <span class="dc-kv-value">{info?.desktopBucket || "<ident>-downloads"}</span>
                      </div>
                      <div class="dc-kv">
                        <span class="dc-kv-label">Download URL</span>
                        {info?.desktopDownloadUrl ? (
                          <a class="dc-link" href={info.desktopDownloadUrl} target="_blank" rel="noreferrer" title={info.desktopDownloadUrl}>
                            <span>{info.desktopDownloadUrl.replace(/^https?:\/\//, "")}</span>
                            <span class="icon">open_in_new</span>
                          </a>
                        ) : (
                          <span class="dc-kv-value unset">Domain not set</span>
                        )}
                      </div>
                      <div class="dc-kv">
                        <span class="dc-kv-label">Update Origin</span>
                        <span class={`dc-kv-value${info?.site ? "" : " unset"}`}>{info?.site || "Site URL unset"}</span>
                      </div>
                    </div>
                  </div>
                )}

                {/* SteamPipe Target & Options Card */}
                {(open.kind === "steam" || open.kind === "deploy") && (
                  <div class="dc-card">
                    <div class="dc-card-head">
                      <span class="icon">sports_esports</span>
                      <span class="dc-card-title">Steam (SteamPipe)</span>
                      <span class="spacer" />
                      <button class="dc-mini-btn" title="Open Project Settings > Steam" onClick={() => openSettingsGroup("Engine.SteamSettings")}>
                        <span class="icon">tune</span>
                        Settings
                      </button>
                    </div>
                    <div class="dc-toggle-list">
                      {open.kind === "deploy" && (
                        <label class="dc-toggle-row">
                          <input
                            type="checkbox"
                            checked={storeOpts.includeSteam}
                            onChange={(e) => {
                              includeSteamOverride.value = (e.currentTarget as HTMLInputElement).checked;
                            }}
                          />
                          <div class="dc-toggle-copy">
                            <span class="dc-toggle-label">Include Steam build</span>
                            <span class="dc-toggle-hint">Upload the SteamPipe depot before the server restarts and set it live only after the new server passes its health check, so Steam players never meet a server newer than their build.</span>
                          </div>
                        </label>
                      )}
                      {open.kind === "steam" && (
                        <label class={`dc-toggle-row${deployedBuild ? "" : " disabled"}`}>
                          <input
                            type="checkbox"
                            disabled={!deployedBuild}
                            checked={!!storeOpts.steamBuild}
                            onChange={(e) => {
                              shipDeployedBuildOverride.value = (e.currentTarget as HTMLInputElement).checked;
                            }}
                          />
                          <div class="dc-toggle-copy">
                            <span class="dc-toggle-label">{deployedBuild ? `Ship the deployed build ${deployedBuild.build}` : "Ship the deployed build"}</span>
                            <span class="dc-toggle-hint">
                              {!deployedBuild
                                ? "No Full Deploy recorded from this machine: a new client is built, which is newer than the server until the server is deployed too."
                                : storeOpts.steamBuild
                                  ? `The build the server has run since ${formatClockTime(Date.parse(deployedBuild.deployedAt))}${deployedBuild.steam?.buildId ? `; its last upload was BuildID ${deployedBuild.steam.buildId} (${deployedBuild.steam.status})` : ""}.`
                                  : "Builds a new client with a new stamp. Steam players cannot join the current server with it."}
                            </span>
                          </div>
                        </label>
                      )}
                      {(open.kind === "steam" || storeOpts.includeSteam) && (
                        <label class="dc-toggle-row">
                          <input
                            type="checkbox"
                            checked={storeOpts.promoteSteamLive}
                            onChange={(e) => {
                              promoteSteamLiveOverride.value = (e.currentTarget as HTMLInputElement).checked;
                            }}
                          />
                          <div class="dc-toggle-copy">
                            <span class="dc-toggle-label">Promote live on Steamworks</span>
                            <span class="dc-toggle-hint">
                              {storeOpts.promoteSteamLive
                                ? isPublicBranchName(info?.steamBranch)
                                  ? `Calls Steamworks Web API SetAppBuildLive for "public" (released apps prompt Steam Mobile confirmation).`
                                  : `Sets beta branch "${(info?.steamBranch ?? "").trim()}" live automatically via SteamPipe.`
                                : "Uploads depot only; promote the BuildID manually in Steamworks."}
                            </span>
                          </div>
                        </label>
                      )}
                    </div>
                    {(open.kind === "steam" || storeOpts.includeSteam) && (
                      <div class="dc-kv-list" style={{ marginTop: "6px" }}>
                        <div class="dc-kv">
                          <span class="dc-kv-label">App ID</span>
                          <span class={`dc-kv-value${info?.steamAppId ? "" : " unset"}`}>{info?.steamAppId || "Not set"}</span>
                        </div>
                        <div class="dc-kv">
                          <span class="dc-kv-label">Depot ID</span>
                          <span class={`dc-kv-value${info?.steamDepotId ? "" : " unset"}`}>{info?.steamDepotId || "Not set"}</span>
                        </div>
                        <div class="dc-kv">
                          <span class="dc-kv-label">Target Branch</span>
                          <span class="dc-kv-value">
                            {storeOpts.promoteSteamLive
                              ? isPublicBranchName(info?.steamBranch)
                                ? "public (default live)"
                                : (info?.steamBranch ?? "").trim()
                              : "Manual promotion"}
                          </span>
                        </div>
                        <div class="dc-kv">
                          <span class="dc-kv-label">Build Account</span>
                          <span class={`dc-pill compact ${info?.steamHasBuildUsername ? "succeeded" : "warn"}`}>
                            {info?.steamHasBuildUsername ? "Configured" : "Missing"}
                          </span>
                        </div>
                        {storeOpts.promoteSteamLive && isPublicBranchName(info?.steamBranch) && (
                          <>
                            <div class="dc-kv">
                              <span class="dc-kv-label">Publisher Key</span>
                              <span class={`dc-pill compact ${info?.steamHasPublisherApiKey ? "succeeded" : "warn"}`}>
                                {info?.steamHasPublisherApiKey ? "Configured" : "Missing"}
                              </span>
                            </div>
                            <div class="dc-kv">
                              <span class="dc-kv-label">Approver ID</span>
                              <span class={`dc-kv-value${info?.steamPromoteLiveSteamId ? "" : " unset"}`}>
                                {info?.steamPromoteLiveSteamId || "Optional (needed if released)"}
                              </span>
                            </div>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Microsoft Store Target & Options Card */}
                {(open.kind === "msstore" || open.kind === "deploy") && (
                  <div class="dc-card">
                    <div class="dc-card-head">
                      <span class="icon">storefront</span>
                      <span class="dc-card-title">Microsoft Store (MSIX)</span>
                      <span class="spacer" />
                      <button class="dc-mini-btn" title="Open Project Settings > Microsoft Store" onClick={() => openSettingsGroup("Engine.MicrosoftStoreSettings")}>
                        <span class="icon">tune</span>
                        Settings
                      </button>
                    </div>
                    <div class="dc-toggle-list">
                      {open.kind === "deploy" && (
                        <label class="dc-toggle-row">
                          <input
                            type="checkbox"
                            checked={storeOpts.includeMsStore}
                            onChange={(e) => {
                              includeMsStoreOverride.value = (e.currentTarget as HTMLInputElement).checked;
                            }}
                          />
                          <div class="dc-toggle-copy">
                            <span class="dc-toggle-label">Include Microsoft Store build</span>
                            <span class="dc-toggle-hint">Package an MSIX build and upload to Partner Center after server and web go live.</span>
                          </div>
                        </label>
                      )}
                      {(open.kind === "msstore" || storeOpts.includeMsStore) && (
                        <label class="dc-toggle-row">
                          <input
                            type="checkbox"
                            checked={storeOpts.commitMsStore}
                            onChange={(e) => {
                              commitMsStoreOverride.value = (e.currentTarget as HTMLInputElement).checked;
                            }}
                          />
                          <div class="dc-toggle-copy">
                            <span class="dc-toggle-label">Submit for certification automatically</span>
                            <span class="dc-toggle-hint">
                              {storeOpts.commitMsStore
                                ? "Commits the Partner Center submission into Microsoft Store certification automatically."
                                : "Uploads the MSIX as a Partner Center draft so you can review before certifying."}
                            </span>
                          </div>
                        </label>
                      )}
                    </div>
                    {(open.kind === "msstore" || storeOpts.includeMsStore) && (
                      <div class="dc-kv-list" style={{ marginTop: "6px" }}>
                        <div class="dc-kv">
                          <span class="dc-kv-label">Store ID</span>
                          <span class={`dc-kv-value${info?.msStoreApplicationId ? "" : " unset"}`}>{info?.msStoreApplicationId || "Not set"}</span>
                        </div>
                        <div class="dc-kv">
                          <span class="dc-kv-label">Identity Name</span>
                          <span class={`dc-kv-value${info?.msStoreIdentityName ? "" : " unset"}`}>{info?.msStoreIdentityName || "Not set"}</span>
                        </div>
                        {info?.msStoreFlightId && (
                          <div class="dc-kv">
                            <span class="dc-kv-label">Package Flight</span>
                            <span class="dc-kv-value">{info.msStoreFlightId}</span>
                          </div>
                        )}
                        <div class="dc-kv">
                          <span class="dc-kv-label">Entra App</span>
                          <span class={`dc-pill compact ${info?.msStoreHasEntraApp ? "succeeded" : "warn"}`}>
                            {info?.msStoreHasEntraApp ? "Configured" : "Missing"}
                          </span>
                        </div>
                        <div class="dc-kv">
                          <span class="dc-kv-label">Client Secret</span>
                          <span class={`dc-pill compact ${info?.msStoreHasClientSecret ? "succeeded" : "warn"}`}>
                            {info?.msStoreHasClientSecret ? "Configured" : "Missing"}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Missing Config Card */}
                {missing.length > 0 && (
                  <div class="dc-card warn">
                    <div class="dc-card-head">
                      <span class="icon">warning</span>
                      <span class="dc-card-title">Required Before Live Run</span>
                    </div>
                    <div class="dc-missing-list">
                      {missing.map((item, i) => (
                        <div key={i} class="dc-missing-item">
                          <span class="dc-missing-text">{item.label}</span>
                          {item.settingsGroup && (
                            <button class="dc-mini-btn" onClick={() => openSettingsGroup(item.settingsGroup)}>
                              <span class="icon">tune</span>
                              Fix
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* SSH Host Key Trust Card */}
                {open.kind === "deploy" && info && info.host && info.hostKeys === 0 && (
                  <div class="dc-card">
                    <div class="dc-card-head">
                      <span class="icon">fingerprint</span>
                      <span class="dc-card-title">Trust Server Host Key</span>
                    </div>
                    <div style={{ fontSize: "11px", color: "var(--text-dim)", lineHeight: 1.45 }}>
                      Pin this host's SSH fingerprint once. Deploy refuses any other key afterwards.
                    </div>
                    <div style={{ marginTop: "8px", display: "flex", flexDirection: "column", gap: "6px" }}>
                      {scan === null && (
                        <button class="btn" onClick={() => void scanHostKey()}>
                          <span class="icon">fingerprint</span>
                          Scan Host Key
                        </button>
                      )}
                      {scan === "scanning" && (
                        <div class="dc-pill running">
                          <span class="icon spin">progress_activity</span>
                          Scanning {info.host}...
                        </div>
                      )}
                      {scan && typeof scan === "object" && "error" in scan && (
                        <>
                          <div style={{ color: "var(--danger)", fontSize: "11px" }}>{scan.error}</div>
                          <button class="btn" onClick={() => void scanHostKey()}>
                            <span class="icon">refresh</span>
                            Retry Scan
                          </button>
                        </>
                      )}
                      {scan && typeof scan === "object" && "keys" in scan && scan.keys.length > 0 && (
                        <>
                          <div class="dc-fingerprint">
                            {scan.hostname}:{scan.port}
                            <br />
                            {scan.keys[0].type} {scan.keys[0].fingerprint}
                          </div>
                          <div class="dc-verify-hint">
                            Verify against the server console:
                            <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>
                          </div>
                          <div style={{ display: "flex", gap: "6px", marginTop: "2px" }}>
                            <button class="btn primary" style={{ flex: 1 }} onClick={() => void trustHostKey(scan.keys[0].line)}>
                              <span class="icon">verified_user</span>
                              Trust This Key
                            </button>
                            <button class="btn" title="Rescan host key" onClick={() => void scanHostKey()}>
                              <span class="icon">refresh</span>
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                )}

                {/* Live Pre-flight Check Card */}
                <div class="dc-card">
                  <div class="dc-card-head">
                    <span class="icon">fact_check</span>
                    <span class="dc-card-title">Pre-flight Check</span>
                    <span class="spacer" />
                    <button
                      class="dc-mini-btn"
                      disabled={checkState === "running"}
                      onClick={() => void runPreflight()}
                    >
                      <span class={`icon${checkState === "running" ? " spin" : ""}`}>
                        {checkState === "running" ? "progress_activity" : "play_arrow"}
                      </span>
                      {checkState === "running" ? "Checking" : checkState ? "Re-check" : "Run Check"}
                    </button>
                  </div>
                  {checkState === null && (
                    <div style={{ fontSize: "11px", color: "var(--text-faint)", lineHeight: 1.45 }}>
                      Verify SSH, Cloudflare credentials, DNS, and server readiness before running a live deploy.
                    </div>
                  )}
                  {checkState && typeof checkState === "object" && "error" in checkState && (
                    <div style={{ color: "var(--danger)", fontSize: "11px" }}>{checkState.error}</div>
                  )}
                  {checkState && typeof checkState === "object" && "checks" in checkState && (
                    <>
                      <div style={{ fontSize: "11px", fontWeight: 600, color: checkState.ok ? "var(--ok)" : "var(--warning)" }}>
                        {checkState.message}
                      </div>
                      <div class="dc-check-list">
                        {checkState.checks.map((c, idx) => (
                          <div key={idx} class={`dc-check-row ${c.ok === true ? "ok" : c.ok === false ? "fail" : "skip"}`}>
                            <span class="icon">
                              {c.ok === true ? "check_circle" : c.ok === false ? "error" : "remove_circle_outline"}
                            </span>
                            <div class="dc-check-body">
                              <div class="dc-check-label">{c.label}</div>
                              {c.detail && <div class="dc-check-detail">{c.detail}</div>}
                            </div>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              </aside>

              {/* Right Main Pane: Hero + Step Timeline + Accordions */}
              <main class="dc-plan-main">
                <div class="dc-hero">
                  <span class="icon">{meta.icon}</span>
                  <div>
                    <div class="dc-hero-title">
                      {open.kind === "deploy"
                        ? "Zero-Guesswork Full Release With Automatic Rollback"
                        : open.kind === "desktop"
                          ? "Slim Auto-Updating Desktop Launcher to Cloudflare R2"
                          : open.kind === "steam"
                            ? "SteamPipe Desktop Build & Steamworks Promotion"
                            : open.kind === "msstore"
                              ? "Microsoft Store MSIX Build & Partner Center Upload"
                              : `Incremental Web Client Publish (${info?.destination ?? "Cloudflare"})`}
                    </div>
                    <p class="dc-hero-desc">
                      {open.kind === "deploy"
                        ? `Players on ${info?.host || "the game server"} receive a ${info?.countdown ?? 60}s restart countdown before the server saves and switches to the new release. If anything fails after the stop, the previous release, data backup, and live web version are restored automatically.`
                        : open.kind === "desktop"
                          ? `Packages the slim desktop installer pointing at ${info?.site || "your Site URL"} and uploads it to R2 bucket ${info?.desktopBucket || "<ident>-downloads"}. Future game updates continue auto-updating inside the launcher whenever you deploy the web client.`
                          : open.kind === "steam"
                            ? `Packages the unpacked Steam desktop client (App ID ${info?.steamAppId || "<App ID>"}) with Steamworks SDK enabled and uploads Depot ${info?.steamDepotId || "<Depot ID>"} via steamcmd. Enable Promote live on Steamworks to push a beta branch automatically or call SetAppBuildLive for the public default branch.`
                            : open.kind === "msstore"
                              ? `Packages an unsigned Windows x64 MSIX/AppX (${info?.msStoreIdentityName || "<Identity Name>"}) with self-updating disabled, Steamworks excluded, and Microsoft Store Policy 10.8 billing compliance enabled, then uploads it to Partner Center (${info?.msStoreApplicationId || "<Store ID>"}).`
                              : `Builds the web client, uploads only files ${info?.destination ?? "Cloudflare"} does not already store, verifies a preview URL first, and switches production traffic only after the preview passes.`}
                    </p>
                  </div>
                </div>

                {startError.value && (
                  <div class="dc-card danger">
                    <div class="dc-card-head" style={{ marginBottom: "4px" }}>
                      <span class="icon">error</span>
                      <span class="dc-card-title">Could Not Start Job</span>
                    </div>
                    <div style={{ fontSize: "11.5px", color: "#ffb3b3" }}>{startError.value}</div>
                  </div>
                )}

                <div>
                  <div class="dc-section-head">
                    <span class="dc-section-label">Execution Pipeline</span>
                    <span class="dc-pill">{loadingPlan ? "Loading plan..." : `${steps.length} steps`}</span>
                  </div>
                  <div class="dc-timeline">
                    {steps.map((step, i) => {
                      const tone = classifyPlanStepTone(step);
                      return (
                        <div key={i} class={`dc-timeline-step ${tone}`}>
                          <span class="dc-step-num">{i + 1}</span>
                          <span>{step}</span>
                        </div>
                      );
                    })}
                    {!loadingPlan && steps.length === 0 && (
                      <div class="dc-empty-console">
                        <span class="icon">cloud_off</span>
                        <div>Could not load the deployment plan from the editor backend.</div>
                      </div>
                    )}
                  </div>
                </div>

                {open.kind === "deploy" && info && info.setup.length > 0 && (
                  <details class="dc-accordion">
                    <summary>
                      <span class="icon dc-chevron">chevron_right</span>
                      <span>First-Run Machine Setup (Automatic)</span>
                      <span class="spacer" />
                      <span class="dc-pill">{info.setup.length} items</span>
                    </summary>
                    <ul class="dc-accordion-body">
                      {info.setup.map((line, i) => (
                        <li key={i}>{line}</li>
                      ))}
                    </ul>
                  </details>
                )}

                {info && info.manual.length > 0 && (
                  <details class="dc-accordion" open>
                    <summary>
                      <span class="icon dc-chevron">chevron_right</span>
                      <span>One-Time Manual Checklist (Deploy Never Changes These)</span>
                      <span class="spacer" />
                      <span class="dc-pill warn">{info.manual.length}</span>
                    </summary>
                    <ul class="dc-accordion-body">
                      {info.manual.map((line, i) => (
                        <li key={i}>{line}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </main>
            </div>
          )}
        </div>

        {/* Footer */}
        <div class="dc-footer">
          {showRun && activeJob ? (
            <>
              <button
                class="dc-log-path"
                title={`Click to copy log path:\n${activeJob.logFile}`}
                onClick={() => copy("log-path", activeJob.logFile)}
              >
                <span class="icon">{copiedKey === "log-path" ? "check" : "receipt_long"}</span>
                <span class="path-text">{copiedKey === "log-path" ? "Log path copied" : activeJob.logFile}</span>
              </button>
              <span class="spacer" />
              {!running && (
                <>
                  <button class="btn" disabled={!!anyRunningJob} onClick={() => void start(activeJob.kind, true, storeOpts)}>
                    <span class="icon">fact_check</span>
                    Dry Run Again
                  </button>
                  <button class="btn" onClick={() => (dialog.value = { kind: activeJob.kind, view: "plan" })}>
                    <span class="icon">checklist</span>
                    New Plan
                  </button>
                </>
              )}
              <button class="btn ghost" onClick={close}>
                {running ? "Run In Background" : "Close"}
              </button>
            </>
          ) : (
            <>
              <span class="dc-footer-note">
                {missing.length > 0
                  ? "Dry Run works without credentials or host keys."
                  : open.kind === "deploy"
                    ? "Dry Run writes preview host files locally without touching the server or Cloudflare."
                    : "Dry Run plans every step without uploading or modifying production."}
              </span>
              <span class="spacer" />
              <div class="dc-footer-actions">
                <button class="btn ghost" onClick={close}>
                  Cancel
                </button>
                <button class="btn" disabled={!!anyRunningJob} onClick={() => void start(open.kind, true, storeOpts)}>
                  <span class="icon">fact_check</span>
                  Dry Run
                </button>
                <button
                  class={`btn ${open.kind === "deploy" ? "danger" : "primary"}`}
                  disabled={missing.length > 0 || !!anyRunningJob}
                  title={anyRunningJob ? "Wait for the active deploy job to finish" : missing.length > 0 ? "Fix the required settings first" : undefined}
                  onClick={() => void start(open.kind, false, storeOpts)}
                >
                  <span class="icon">{meta.icon}</span>
                  {meta.actionLabel}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
      </div>
    </EditorPortal>
  );
}
