import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProjectPaths } from "../paths.ts";
import { settingsStore } from "../settings/publish.ts";
import type { PagesTarget } from "./pages-publish.ts";
import type { WorkersTarget } from "./workers-publish.ts";

/** Registered names of the engine's deploy settings groups (packages/engine/src/core/deploy-settings.ts). */
export const CLOUDFLARE_SETTINGS = "Engine.CloudflareSettings";
export const DEPLOY_SETTINGS = "Engine.DeploySettings";
export const DEDICATED_SERVER_SETTINGS = "Engine.DedicatedServerSettings";
export const STEAM_SETTINGS = "Engine.SteamSettings";
export const MSSTORE_SETTINGS = "Engine.MicrosoftStoreSettings";

/** How nginx fronts the server's signaling. */
export type NginxMode = "off" | "cloudflare-origin" | "letsencrypt";

/** The Game Server Host group's values, with defaults filled in. Secrets are read only when asked for. */
export interface DeployHostSettings {
  /** ssh destination, "" when unset. */
  sshHost: string;
  /** ssh port, 0 for ssh's own choice. */
  sshPort: number;
  /** Pinned host keys. */
  hostKeys: string[];
  /** systemd service. */
  service: string;
  /** Release root. */
  releaseRoot: string;
  /** Data folder. */
  dataDir: string;
  /** Public /status URL, "" to check over SSH. */
  healthUrl: string;
  /** Console line with {seconds}, "" for none. */
  countdownCommand: string;
  /** Countdown seconds. */
  countdownSeconds: number;
  /** Releases kept. */
  keepReleases: number;
  /** Backups kept. */
  keepBackups: number;
  /** Typecheck and test first. */
  runChecks: boolean;
  /** Signaling host name nginx serves, "" for none. */
  signalingHost: string;
  /** nginx mode. */
  nginx: NginxMode;
  /** Let's Encrypt account e-mail. */
  letsEncryptEmail: string;
  /** Cloudflare origin certificate (public PEM). */
  originCertificate: string;
  /** Signaling port of the game server (Dedicated Server > Signaling Port). */
  gamePort: number;
  /** UDP range (Dedicated Server > UDP Port Range). */
  udpPortRange: string;
  /** Dedicated Server > Listen Address. */
  listenAddress: string;
  /** Dedicated Server > Behind A Reverse Proxy. */
  trustProxy: boolean;
  /** Dedicated Server > Allowed Origins. */
  allowedOrigins: string[];
  /** Whether the SSH private key secret is set. */
  hasPrivateKey: boolean;
  /** Set the machine up (packages, Node, deploy user, firewall) with the SSH login. */
  manageHost: boolean;
  /** The limited user Deploy works as after setup. */
  deployUser: string;
  /** Dedicated Server > Public IP (1:1 NAT), "" to use the address the host reports. */
  publicIp: string;
}

/** Project Settings > Cloudflare: which product serves the client, both products' values, and optional desktop R2 publishing. */
export interface CloudflareTargetSettings extends PagesTarget, WorkersTarget {
  /** Workers static assets (default) or Pages. */
  target: "workers" | "pages";
  /** The client's own host name, attached to the Worker as a Custom Domain; "" for none. */
  customDomain: string;
  /** Whether Deploy also packages and uploads the standalone desktop installer to Cloudflare R2. */
  publishDesktopOnDeploy: boolean;
  /** R2 bucket name hosting the desktop installer (defaults to `<ident>-downloads`). */
  desktopBucket: string;
  /** Public custom domain attached to the desktop R2 bucket (e.g. `downloads.example.com`); "" when unset. */
  desktopDomain: string;
  /** Public filename for the desktop installer in R2 (e.g. `Vast-Setup.exe`). */
  desktopInstallerName: string;
}

/** Project Settings > Steam: Steamworks App ID, SteamPipe depots, branch, and steamcmd path. */
export interface SteamTargetSettings {
  /** Steamworks App ID (0 when unset). */
  appId: number;
  /** SteamPipe depot ID for Windows x64 (0 when unset). */
  windowsDepotId: number;
  /** SteamPipe depot ID for macOS (0 when unset). */
  macDepotId: number;
  /** SteamPipe depot ID for Linux x64 (0 when unset). */
  linuxDepotId: number;
  /** Optional Steamworks beta/staging branch ("" or "public" for the default live branch). */
  branch: string;
  /** Optional path to steamcmd executable ("" for auto-detect). */
  steamCmdPath: string;
  /** Whether Full Deploy also packages and uploads a Steam build by default (on unless the project file says `false`). */
  publishOnDeploy: boolean;
  /** Whether Steam uploads automatically promote the new build live on Steamworks. */
  promoteLiveOnDeploy: boolean;
  /** 64-bit SteamID of the partner account approving live public branch promotions (Steam Mobile confirmation). */
  promoteLiveSteamId: string;
  /** Whether a Steam build account username is stored in secrets. */
  hasBuildUsername: boolean;
  /** Whether a Steamworks Publisher Web API key is stored in secrets. */
  hasPublisherApiKey: boolean;
}

/** Project Settings > Microsoft Store: Partner Center Product Identity, Entra ID app registration, and MSIX options. */
export interface MicrosoftStoreTargetSettings {
  /** Microsoft Store Product ID (Store ID, e.g. `9NXXXXXXXXXX`). */
  applicationId: string;
  /** MSIX Package/Identity/Name from Partner Center Product Identity. */
  identityName: string;
  /** MSIX Package/Identity/Publisher CN string from Partner Center Product Identity. */
  publisher: string;
  /** MSIX Package/Properties/PublisherDisplayName. */
  publisherDisplayName: string;
  /** Microsoft Entra ID Directory (tenant) ID. */
  tenantId: string;
  /** Microsoft Entra ID Application (client) ID. */
  clientId: string;
  /** Optional Partner Center Package Flight ID ("" for main Store submission). */
  flightId: string;
  /** Whether Full Deploy also packages and uploads a Microsoft Store submission by default. */
  publishOnDeploy: boolean;
  /** Whether uploads commit the submission for certification automatically (false leaves a draft). */
  commitSubmissionOnDeploy: boolean;
  /** Whether to delete an existing uncommitted draft submission before cloning a fresh one. */
  replacePendingSubmission: boolean;
  /** Relative folder inside project assets holding the 4 MSIX tile PNGs (default `store/msstore`). */
  assetsDir: string;
  /** Whether an Entra ID client secret is stored in secrets (or `MSSTORE_CLIENT_SECRET`). */
  hasClientSecret: boolean;
}

/** Everything Deploy reads from Project Settings. */
export interface DeploySettingsValues {
  /** The Cloudflare target (account, Worker or project, domain). */
  cloudflare: CloudflareTargetSettings;
  /** Whether an API token is stored (never its value). */
  hasToken: boolean;
  /** The host. */
  host: DeployHostSettings;
  /** Steamworks and SteamPipe target settings. */
  steam: SteamTargetSettings;
  /** Microsoft Store and Partner Center target settings. */
  msstore?: MicrosoftStoreTargetSettings;
  /** Notes about missing or default values. */
  notes: string[];
}

/** A string value or "". */
function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A number value or the fallback. */
function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * The group's file as stored (PascalCase keys), so values of fields newer than the editor's cached schema still count
 * when Deploy runs from the command line.
 */
function rawFile(paths: ProjectPaths, file: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(join(paths.project.directory, file), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** The settings store's values for a group, or {} when the group is unknown (the editor never cached the schema). */
async function groupValues(paths: ProjectPaths, type: string): Promise<{ values: Record<string, unknown>; secrets: Map<string, string> | null; known: boolean }> {
  const store = settingsStore(paths);
  const schema = await store.schema();
  const group = schema?.groups.find((g) => g.type === type);
  if (!group)
    return { values: {}, secrets: null, known: false };

  return { values: await store.publicValues(group), secrets: null, known: true };
}

/** Read one secret of a group ("" when unset). Only call when the value is about to be used. */
export async function readSecret(paths: ProjectPaths, type: string, name: string): Promise<string> {
  const store = settingsStore(paths);
  const schema = await store.schema();
  const group = schema?.groups.find((g) => g.type === type);
  const field = group?.fields.find((f) => f.name === name && f.secret);
  return group && field ? store.secretValue(group.type, field) : "";
}

/** Read the Cloudflare and Game Server Host settings, with the defaults publishing uses. */
export async function readDeploySettings(paths: ProjectPaths): Promise<DeploySettingsValues> {
  const notes: string[] = [];
  const cf = await groupValues(paths, CLOUDFLARE_SETTINGS);
  const host = await groupValues(paths, DEPLOY_SETTINGS);
  const server = await groupValues(paths, DEDICATED_SERVER_SETTINGS);
  const steamGroup = await groupValues(paths, STEAM_SETTINGS);
  const msStoreGroup = await groupValues(paths, MSSTORE_SETTINGS);
  if (!cf.known || !host.known)
    notes.push("Project settings: the Cloudflare and Game Server Host groups are not in the cached schema yet (open the project in the editor once); using defaults");

  const { project } = paths;
  const rawCf = rawFile(paths, "ProjectSettings/cloudflare.json");
  const rawHost = rawFile(paths, "ProjectSettings/deploy.json");
  const rawSteam = rawFile(paths, "ProjectSettings/steam.json");
  const rawMsStore = rawFile(paths, "ProjectSettings/msstore.json");
  const ms: Record<string, unknown> = {
    applicationId: rawMsStore.ApplicationId,
    identityName: rawMsStore.IdentityName,
    publisher: rawMsStore.Publisher,
    publisherDisplayName: rawMsStore.PublisherDisplayName,
    tenantId: rawMsStore.TenantId,
    clientId: rawMsStore.ClientId,
    flightId: rawMsStore.FlightId,
    publishOnDeploy: rawMsStore.PublishOnDeploy,
    commitSubmissionOnDeploy: rawMsStore.CommitSubmissionOnDeploy,
    replacePendingSubmission: rawMsStore.ReplacePendingSubmission,
    assetsDir: rawMsStore.AssetsDir,
    ...msStoreGroup.values,
  };
  const st: Record<string, unknown> = {
    appId: rawSteam.AppId,
    windowsDepotId: rawSteam.WindowsDepotId,
    macDepotId: rawSteam.MacDepotId,
    linuxDepotId: rawSteam.LinuxDepotId,
    branch: rawSteam.Branch,
    steamCmdPath: rawSteam.SteamCmdPath,
    publishOnDeploy: rawSteam.PublishOnDeploy,
    promoteLiveOnDeploy: rawSteam.PromoteLiveOnDeploy,
    promoteLiveSteamId: rawSteam.PromoteLiveSteamId,
    ...steamGroup.values,
  };
  const c: Record<string, unknown> = {
    target: rawCf.Target,
    workerName: rawCf.WorkerName,
    customDomain: rawCf.CustomDomain,
    publishDesktopOnDeploy: rawCf.PublishDesktopOnDeploy,
    desktopBucket: rawCf.DesktopBucket,
    desktopDomain: rawCf.DesktopDomain,
    desktopInstallerName: rawCf.DesktopInstallerName,
    ...cf.values,
  };
  const h: Record<string, unknown> = { manageHost: rawHost.ManageHost, deployUser: rawHost.DeployUser, ...host.values };
  const s = server.values;
  const service = str(h.service) || `${project.ident}-server`;
  const signalingHost = str(h.signalingHost).toLowerCase();
  const nginxRaw = str(h.nginxMode) || (h.nginxMode === undefined && signalingHost ? "letsencrypt" : "");
  const nginx = nginxRaw === "cloudflare-origin" || nginxRaw === "letsencrypt" ? nginxRaw : "off";
  const customDomain = str(c.customDomain).toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const desktopDomain = str(c.desktopDomain).toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const defaultSlug = project.ident.toLowerCase().replace(/[^a-z0-9-]/g, "-") || "game";
  const defaultTitleSlug = project.title.replace(/[^A-Za-z0-9._-]+/g, "-") || "App";
  const defaultInstaller = process.platform === "darwin" ? `${defaultTitleSlug}.dmg` : process.platform === "linux" ? `${defaultTitleSlug}.AppImage` : `${defaultTitleSlug}-Setup.exe`;
  return {
    cloudflare: {
      target: str(c.target) === "pages" ? "pages" : "workers",
      workerName: str(c.workerName) || defaultSlug,
      customDomain,
      accountId: str(c.accountId),
      project: str(c.pagesProject),
      productionBranch: str(c.productionBranch) || "main",
      previewBranch: str(c.previewBranch) || "deploy-check",
      siteUrl: str(c.siteUrl).replace(/\/+$/, "") || (customDomain ? `https://${customDomain}` : ""),
      zoneId: str(c.zoneId),
      keepPrevious: num(c.keepPreviousBuilds, 2),
      publishDesktopOnDeploy: c.publishDesktopOnDeploy === true,
      desktopBucket: str(c.desktopBucket).toLowerCase() || `${defaultSlug}-downloads`,
      desktopDomain,
      desktopInstallerName: str(c.desktopInstallerName) || defaultInstaller,
    },
    hasToken: (await readSecret(paths, CLOUDFLARE_SETTINGS, "apiToken")).length > 0,
    host: {
      sshHost: str(h.sshHost),
      sshPort: num(h.sshPort, 22),
      hostKeys: Array.isArray(h.hostKeys) ? h.hostKeys.map(str).filter(Boolean) : [],
      service,
      releaseRoot: str(h.releaseRoot) || `/opt/${service}`,
      dataDir: str(h.dataDir) || `/var/lib/${service}`,
      healthUrl: str(h.healthUrl) || (signalingHost && nginx !== "off" ? `https://${signalingHost}/status` : ""),
      countdownCommand: str(h.countdownCommand),
      countdownSeconds: num(h.countdownSeconds, 60),
      keepReleases: Math.max(2, num(h.keepReleases, 5)),
      keepBackups: Math.max(1, num(h.keepBackups, 20)),
      runChecks: h.runChecks !== false,
      signalingHost,
      nginx,
      letsEncryptEmail: str(h.letsEncryptEmail),
      originCertificate: str(h.originCertificate),
      gamePort: num(s.port, 7777),
      udpPortRange: str(s.udpPortRange) || "40000-42999",
      listenAddress: str(s.host),
      trustProxy: s.trustProxy === true,
      allowedOrigins: Array.isArray(s.allowedOrigins) ? s.allowedOrigins.map(str).filter(Boolean) : [],
      hasPrivateKey: (await readSecret(paths, DEPLOY_SETTINGS, "sshPrivateKey")).length > 0,
      manageHost: h.manageHost !== false,
      deployUser: str(h.deployUser) || "deploy",
      publicIp: str(s.publicIp),
    },
    steam: {
      appId: Math.max(0, Math.trunc(num(st.appId, 0))),
      windowsDepotId: Math.max(0, Math.trunc(num(st.windowsDepotId, 0))),
      macDepotId: Math.max(0, Math.trunc(num(st.macDepotId, 0))),
      linuxDepotId: Math.max(0, Math.trunc(num(st.linuxDepotId, 0))),
      branch: str(st.branch),
      steamCmdPath: str(st.steamCmdPath),
      publishOnDeploy: st.publishOnDeploy !== false,
      promoteLiveOnDeploy: st.promoteLiveOnDeploy === true,
      promoteLiveSteamId: str(st.promoteLiveSteamId),
      hasBuildUsername: (process.env.STEAM_BUILD_USERNAME || (await readSecret(paths, STEAM_SETTINGS, "buildUsername"))).length > 0,
      hasPublisherApiKey: (process.env.STEAM_PUBLISHER_API_KEY || (await readSecret(paths, STEAM_SETTINGS, "publisherApiKey"))).length > 0,
    },
    msstore: {
      applicationId: str(ms.applicationId),
      identityName: str(ms.identityName),
      publisher: str(ms.publisher),
      publisherDisplayName: str(ms.publisherDisplayName) || "Conclave Games Ltd",
      tenantId: str(ms.tenantId),
      clientId: str(ms.clientId),
      flightId: str(ms.flightId),
      publishOnDeploy: ms.publishOnDeploy === true,
      commitSubmissionOnDeploy: ms.commitSubmissionOnDeploy === true,
      replacePendingSubmission: ms.replacePendingSubmission === true,
      assetsDir: str(ms.assetsDir) || "store/msstore",
      hasClientSecret: (process.env.MSSTORE_CLIENT_SECRET || (await readSecret(paths, MSSTORE_SETTINGS, "clientSecret"))).length > 0,
    },
    notes,
  };
}
