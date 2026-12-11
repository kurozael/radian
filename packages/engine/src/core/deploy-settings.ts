import { property, register } from "./type-library.ts";
import { projectSettings, type SettingsIssue, type SettingsTest, type SettingsValidationContext } from "./project-settings.ts";
import { ORIGIN_PATTERN } from "./engine-settings.ts";

/** A Cloudflare account, zone or similar id: 32 hexadecimal characters. */
const CLOUDFLARE_ID = /^[0-9a-f]{32}$/;

/** An SSH destination: a ~/.ssh/config host alias, `host` or `user@host` (no spaces, no options). */
const SSH_DESTINATION = /^(?:[a-z_][a-z0-9_.-]*@)?[a-z0-9][a-z0-9.:_-]*$/i;

/** One OpenSSH public host key line: `<type> <base64>` (as `ssh-keyscan` prints after the host name). */
const HOST_KEY = /^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa|rsa-sha2-(?:256|512)) [A-Za-z0-9+/]+={0,3}$/;

/** An absolute Linux path without spaces or shell metacharacters. */
const LINUX_PATH = /^\/[A-Za-z0-9._/-]*$/;

/** A DNS host name such as play.example.com. */
const HOST_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/** A Linux user name. */
const USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;

/** The read-only checks of the whole deploy setup, offered on both Deploy groups. */
const CHECK_SETUP: SettingsTest = {
  label: "Check Setup",
  url: "",
  action: "deploy.check-setup",
  description: "Read-only checks of everything Deploy needs: the token's permissions, the zones and Custom Domain, DNS, SSH with the pinned host key, root or sudo, the OS, free disk, and what the website backend's .env must say. Each red line names its fix. Changes nothing.",
};

/** Which Cloudflare product serves the web client. */
export enum CloudflareTarget {
  /** Workers static assets: an assets-only Worker (no script), versions with preview URLs, deployments, rollback. */
  Workers = "workers",
  /** A Cloudflare Pages Direct Upload project. */
  Pages = "pages",
}

/**
 * Where Publish uploads the web client on Cloudflare (docs/deploy-cloudflare.md): by default an assets-only Worker
 * (Workers static assets) served on its Custom Domain, with workers.dev as the preview and fallback, or a Cloudflare
 * Pages project. Only the API token and the names need entering: the account and zones are found from the token, and
 * Deploy creates the Worker, attaches the Custom Domain and sets the zone rules itself. The token is a per-user secret.
 */
@projectSettings("Cloudflare", {
  file: "ProjectSettings/cloudflare.json",
  icon: "cloud_upload",
  category: "Deploy",
  order: 0,
  description: "Enter the API token and the names; Deploy finds the account and zones, creates the Worker, attaches the Custom Domain and sets the zone rules. The token stays in your per-user secret store.",
  tests: [
    {
      label: "Test Token",
      url: "",
      action: "deploy.cloudflare-token",
      description: "Checks every permission Deploy uses with read-only or rejected requests (nothing is created) and lists exactly which are missing.",
    },
    CHECK_SETUP,
  ],
})
@register("Engine.CloudflareSettings")
export class CloudflareSettings {
  /** API token for every Cloudflare step. */
  @property({
    serializedName: "ApiToken",
    title: "API Token",
    group: "Required",
    secret: true,
    pattern: /^[A-Za-z0-9_-]{32,}$/,
    patternMessage: "paste the token Cloudflare showed once when you created it",
    description: "One custom token (docs/deploy-cloudflare.md lists its permissions; Test Token says which are missing). Never a Global API Key.",
  })
  apiToken = "";

  /** Worker name. */
  @property({ serializedName: "WorkerName", title: "Worker Name", group: "Required", placeholder: "<ident>", pattern: /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, patternMessage: "lowercase letters, digits and dashes, as in <name>.<subdomain>.workers.dev", description: "The Worker that serves the client as static assets (no script); Deploy creates it if missing. Empty uses the project's ident. Also served at <name>.<subdomain>.workers.dev, the preview and fallback." })
  workerName = "";

  /** The client's own domain. */
  @property({ serializedName: "CustomDomain", title: "Custom Domain", group: "Required", placeholder: "play.example.com", pattern: HOST_NAME, patternMessage: "a host name such as play.example.com (no https://)", description: "The host players open. Deploy attaches it to the Worker (Cloudflare adds its DNS record and certificate) when its zone is in the token's account. Use a subdomain of the website backend's domain so sign-in cookies work in every browser." })
  customDomain = "";

  /** Which product serves the client. */
  @property({ serializedName: "Target", title: "Target", group: "Cloudflare", advanced: true, enum: CloudflareTarget, description: "Workers (static assets, the default) or Pages. Both serve the same files with the same cache rules; Cloudflare recommends Workers for new projects." })
  target: string = CloudflareTarget.Workers;

  /** Account that owns the Worker or Pages project. */
  @property({ serializedName: "AccountId", title: "Account ID", group: "Cloudflare", advanced: true, placeholder: "Found from the token", pattern: CLOUDFLARE_ID, patternMessage: "an account id is 32 lowercase hexadecimal characters (dashboard: Workers & Pages, right-hand column)", description: "Only needed when the token reaches several accounts: Dashboard > Workers & Pages, Account ID in the right-hand column." })
  accountId = "";

  /** The public origin of the client, when it is neither the Custom Domain nor workers.dev. */
  @property({ serializedName: "SiteUrl", title: "Site URL", group: "Cloudflare", advanced: true, placeholder: "https://<Custom Domain>", pattern: ORIGIN_PATTERN, patternMessage: "an origin such as https://play.example.com (no path)", description: "Empty uses https://<Custom Domain>, else the Worker's workers.dev URL. Checked after every publish." })
  siteUrl = "";

  /** Content-addressed files of earlier builds kept in each deployment. */
  @property({ serializedName: "KeepPreviousBuilds", kind: "int", title: "Keep Previous Builds", group: "Cloudflare", advanced: true, range: { min: 0, max: 5, step: 1 }, description: "Hashed bundles, textures, meshes and packs of this many earlier versions stay in each new one, so players still running an older page keep loading. They cost no upload." })
  keepPreviousBuilds = 2;

  /** Pages project name. */
  @property({ serializedName: "PagesProject", title: "Pages Project", group: "Pages Target", advanced: true, placeholder: "vast", pattern: /^[a-z0-9][a-z0-9-]{0,57}$/, patternMessage: "lowercase letters, digits and dashes, as in <name>.pages.dev", description: "Pages target only: a Direct Upload project (Create > Pages > Upload assets), served at <name>.pages.dev and on its custom domain." })
  pagesProject = "";

  /** Branch of production deployments. */
  @property({ serializedName: "ProductionBranch", title: "Production Branch", group: "Pages Target", advanced: true, pattern: /^[A-Za-z0-9._/-]+$/, patternMessage: "a branch name such as main", description: "Pages target only: the project's production branch." })
  productionBranch = "main";

  /** Branch of the check deployment made before production. */
  @property({ serializedName: "PreviewBranch", title: "Check Branch", group: "Pages Target", advanced: true, pattern: /^[A-Za-z0-9._/-]+$/, patternMessage: "a branch name such as deploy-check", description: "Pages target only: each publish first deploys to this preview branch and checks it." })
  previewBranch = "deploy-check";

  /** Zone of the site's domain, for Pages purges. */
  @property({ serializedName: "ZoneId", title: "Zone ID", group: "Pages Target", advanced: true, placeholder: "Found by name", pattern: CLOUDFLARE_ID, patternMessage: "a zone id is 32 lowercase hexadecimal characters (the domain's Overview page)", description: "Pages target only, for purges; empty finds the zone of the Custom Domain by name. A Worker needs no purge." })
  zoneId = "";

  /** Automatically package and upload the standalone desktop installer to Cloudflare R2 during Deploy. */
  @property({ serializedName: "PublishDesktopOnDeploy", title: "Publish Desktop Installer On Deploy", group: "Desktop App", description: "When on, Deploy also builds the slim desktop launcher installer pointing at your Custom Domain and uploads it to Cloudflare R2. Even when off, existing desktop installs auto-update game files on every web deploy, and you can run Publish Desktop Installer on demand." })
  publishDesktopOnDeploy = false;

  /** Cloudflare R2 bucket that hosts the desktop app installer. */
  @property({ serializedName: "DesktopBucket", title: "Desktop R2 Bucket", group: "Desktop App", placeholder: "<ident>-downloads", pattern: /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, patternMessage: "3 to 63 lowercase letters, digits and dashes", description: "Cloudflare R2 bucket where Deploy uploads the desktop installer. Created automatically if missing (needs Workers R2 Storage: Edit on the API token)." })
  desktopBucket = "";

  /** Public custom domain attached to the desktop R2 bucket. */
  @property({ serializedName: "DesktopDomain", title: "Desktop Download Domain", group: "Desktop App", placeholder: "downloads.example.com", pattern: HOST_NAME, patternMessage: "a host name such as downloads.example.com (no https://)", description: "Public host attached to the R2 bucket for player downloads (for example downloads.example.com). Deploy attaches it automatically when its zone is in the token's account." })
  desktopDomain = "";

  /** Public filename for the uploaded desktop installer inside the R2 bucket. */
  @property({ serializedName: "DesktopInstallerName", title: "Desktop Installer Filename", group: "Desktop App", advanced: true, placeholder: "<Title>-Setup.exe", pattern: /^[A-Za-z0-9._-]+$/, patternMessage: "letters, digits, dots, dashes and underscores (no slashes)", description: "Stable filename served at https://<Desktop Download Domain>/<filename>, so DESKTOP_DOWNLOAD_URL never changes across releases. Empty uses <Title>-Setup.exe on Windows." })
  desktopInstallerName = "";

  /** Missing values. */
  static validate(context: SettingsValidationContext): SettingsIssue[] {
    const issues: SettingsIssue[] = [];
    const { values } = context;
    if (!context.secrets.apiToken?.set)
      issues.push({ level: "info", field: "apiToken", message: "Paste an API token to publish to Cloudflare. Deploy (Dry Run) shows every step without it." });

    if (values.target === CloudflareTarget.Pages && !values.pagesProject)
      issues.push({ level: "warning", field: "pagesProject", message: "The Pages target needs the Pages Project." });

    if (typeof values.siteUrl === "string" && values.siteUrl.startsWith("http:"))
      issues.push({ level: "error", field: "siteUrl", message: "The site must be https: browsers only allow WebGPU on secure pages." });

    if (!values.customDomain && values.target !== CloudflareTarget.Pages)
      issues.push({ level: "warning", field: "customDomain", message: "Without a Custom Domain players use workers.dev, another site than your backend's: sign-in needs SameSite=None cookies there, which Safari and strict Firefox block." });

    if (values.publishDesktopOnDeploy && !values.desktopDomain)
      issues.push({ level: "warning", field: "desktopDomain", message: "Set Desktop Download Domain (for example downloads.example.com) so Deploy can attach it to R2 and serve the installer." });

    return issues;
  }
}

/** How Deploy sets up nginx in front of the game server's signaling (POST /rtc/offer, GET /status). */
export enum SignalingProxy {
  /** Deploy leaves nginx alone: the server serves signaling itself (Dedicated Server > TLS) or you run your own proxy. */
  Off = "off",
  /** The signaling host is proxied by Cloudflare (orange cloud): nginx uses a Cloudflare origin certificate and takes the real client address from Cloudflare. */
  CloudflareOrigin = "cloudflare-origin",
  /** The signaling host is DNS only (grey cloud): nginx gets a Let's Encrypt certificate with certbot, renewed automatically. */
  LetsEncrypt = "letsencrypt",
}

/**
 * The Linux machine the dedicated server runs on, for Deploy (docs/deploy-cloudflare.md, docs/deploy-linux.md). Enter
 * the SSH login (root or a sudo user, with a key or ssh-agent), the signaling host name and an e-mail for Let's Encrypt;
 * Deploy pins the host key on first use, sets the machine up (Debian or Ubuntu: packages, Node, a deploy user with its
 * own key, firewall, certificate) and keeps it current. Keys stay in the per-user secret store or your agent.
 */
@projectSettings("Game Server Host", {
  file: "ProjectSettings/deploy.json",
  icon: "rocket_launch",
  category: "Deploy",
  order: 10,
  description: "Enter the SSH login, the signaling host and an e-mail; Deploy pins the host key on first use, sets the machine up and installs each release with a countdown.",
  tests: [CHECK_SETUP],
})
@register("Engine.DeploySettings")
export class DeploySettings {
  /** SSH destination of the admin login. */
  @property({ serializedName: "SshHost", title: "SSH Login", group: "Required", placeholder: "root@203.0.113.10 or admin@host", pattern: SSH_DESTINATION, patternMessage: "user@host, host, or a Host alias from ~/.ssh/config", description: "root, or a user with sudo, on a fresh Debian or Ubuntu machine. Deploy uses it to set the machine up, then works as its own deploy user. Your system ssh runs it, so ssh-agent and ~/.ssh/config work. Never a password." })
  sshHost = "";

  /** Private key of the admin login, when not using ssh-agent. */
  @property({
    serializedName: "SshPrivateKey",
    title: "SSH Private Key",
    group: "Required",
    secret: true,
    textArea: true,
    pattern: /^-----BEGIN (?:OPENSSH|RSA|EC) PRIVATE KEY-----[\s\S]+-----END (?:OPENSSH|RSA|EC) PRIVATE KEY-----\s*$/,
    patternMessage: "paste the whole private key file, from -----BEGIN to -----END",
    description: "Optional: empty uses ssh-agent and ~/.ssh/config. Kept in your per-user secret store; written to an owner-only temporary file for each ssh call and deleted after.",
  })
  sshPrivateKey = "";

  /** Passphrase of the private key. */
  @property({ serializedName: "SshKeyPassphrase", title: "Key Passphrase", group: "Required", secret: true, description: "Only if the key has one. Handed to ssh through SSH_ASKPASS, never on a command line." })
  sshKeyPassphrase = "";

  /** Host name of the server's signaling. */
  @property({ serializedName: "SignalingHost", title: "Game Server Host Name", group: "Required", placeholder: "game.example.com", pattern: HOST_NAME, patternMessage: "a host name such as game.example.com", description: "The name clients send their offers to (https://<host>, listed in Project Settings > Server List). Deploy points its A and AAAA records at the machine (DNS only) when its zone is in the Cloudflare account. Not the client's own domain." })
  signalingHost = "";

  /** Let's Encrypt account e-mail. */
  @property({ serializedName: "LetsEncryptEmail", title: "Let's Encrypt E-mail", group: "Required", placeholder: "ops@example.com", pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/, patternMessage: "an e-mail address", description: "For certbot (expiry notices). Running Deploy with Let's Encrypt accepts its subscriber agreement. The certificate is issued and renewed automatically." })
  letsEncryptEmail = "";

  /** Pinned host keys. */
  @property({ serializedName: "HostKeys", kind: "array", of: "string", title: "Host Keys", group: "Required", pattern: HOST_KEY, patternMessage: "a public host key line such as ssh-ed25519 AAAAC3...", description: "Filled in on first use: the Deploy dialog shows the server's fingerprint and Trust saves it. Deploy refuses any other key afterwards." })
  hostKeys: string[] = [];

  /** SSH port. */
  @property({ serializedName: "SshPort", kind: "int", title: "SSH Port", group: "SSH", advanced: true, range: { min: 1, max: 65535, step: 1 }, description: "0 or 22 keeps ssh's own choice (~/.ssh/config Port)." })
  sshPort = 22;

  /** Set the machine up. */
  @property({ serializedName: "ManageHost", title: "Set Up The Machine", group: "SSH", advanced: true, description: "On Debian or Ubuntu Deploy installs nginx, certbot, ufw and the pinned Node release, creates the deploy user and opens the firewall. Off expects all of that done by hand (docs/deploy-linux.md) and logs in as the SSH Login for everything." })
  manageHost = true;

  /** The limited user Deploy works as after setup. */
  @property({ serializedName: "DeployUser", title: "Deploy User", group: "SSH", advanced: true, placeholder: "deploy", pattern: USER_NAME, patternMessage: "a Linux user name", description: "Created by Deploy with key-only login; it may only run Deploy's helper with sudo." })
  deployUser = "deploy";

  /** The deploy user's key. */
  @property({ serializedName: "DeployUserKey", title: "Deploy User Key", group: "SSH", advanced: true, secret: true, generate: "ssh-ed25519", rotateWarning: "Deploy installs the new key with the SSH Login on its next run.", description: "Generated by Deploy on first use and installed for the deploy user. Equivalent to root on the machine: never leaves your secret store." })
  deployUserKey = "";

  /** systemd service, user and folder name. */
  @property({ serializedName: "Service", title: "Service Name", group: "Server", advanced: true, placeholder: "<ident>-server", pattern: /^[a-z][a-z0-9-]*$/, patternMessage: "lowercase letters, digits and dashes", description: "The systemd unit, service user and /opt and /var/lib folder name. Empty uses <ident>-server, as publishing does." })
  service = "";

  /** Release root. */
  @property({ serializedName: "ReleaseRoot", title: "Release Folder", group: "Server", advanced: true, placeholder: "/opt/<service>", pattern: LINUX_PATH, patternMessage: "an absolute Linux path", description: "Holds releases/<version> and the current symlink (docs/deploy-linux.md, Installing)." })
  releaseRoot = "";

  /** Data folder. */
  @property({ serializedName: "DataDir", title: "Data Folder", group: "Server", advanced: true, placeholder: "/var/lib/<service>", pattern: LINUX_PATH, patternMessage: "an absolute Linux path", description: "VAST_DATA: the unit's StateDirectory. Backed up before every switch." })
  dataDir = "";

  /** Health check URL. */
  @property({ serializedName: "HealthUrl", title: "Status URL", group: "Server", advanced: true, placeholder: "https://<Game Server Host Name>/status", pattern: /^https?:\/\/\S+$/, patternMessage: "an http(s) URL", description: "The server's public GET /status. After the restart Deploy waits for it to report the new version. Empty uses https://<Game Server Host Name>/status behind nginx, else checks on the host only." })
  healthUrl = "";

  /** nginx in front of signaling. */
  @property({ serializedName: "NginxMode", title: "nginx Proxy", group: "nginx", advanced: true, enum: SignalingProxy, description: "Deploy installs and keeps an nginx site for the signaling host (only its own file, never other sites). Off leaves nginx untouched." })
  nginxMode: string = SignalingProxy.LetsEncrypt;

  /** Cloudflare origin certificate. */
  @property({ serializedName: "OriginCertificate", title: "Origin Certificate", group: "nginx", advanced: true, textArea: true, pattern: /^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----\s*$/, patternMessage: "paste the PEM certificate Cloudflare showed (SSL/TLS > Origin Server)", description: "Cloudflare origin certificate for the signaling host (public). Only for the Cloudflare proxied mode." })
  originCertificate = "";

  /** Its private key. */
  @property({ serializedName: "OriginPrivateKey", title: "Origin Private Key", group: "nginx", advanced: true, secret: true, textArea: true, pattern: /^-----BEGIN (?:RSA |EC )?PRIVATE KEY-----[\s\S]+-----END (?:RSA |EC )?PRIVATE KEY-----\s*$/, patternMessage: "paste the PEM private key Cloudflare showed once", description: "Installed on the host as root-only (mode 600)." })
  originPrivateKey = "";

  /** Console line that starts the game's restart countdown. */
  @property({ serializedName: "CountdownCommand", title: "Countdown Command", group: "Restart", advanced: true, placeholder: "game.restart_in {seconds}", description: "Run on the server's console (over its console socket) to warn players; {seconds} is the countdown. Empty skips the warning and stops at once." })
  countdownCommand = "";

  /** Countdown length. */
  @property({ serializedName: "CountdownSeconds", kind: "int", title: "Countdown (s)", group: "Restart", advanced: true, range: { min: 0, max: 900, step: 5 }, description: "How long players are warned before the server stops for the update." })
  countdownSeconds = 60;

  /** Releases kept on the host. */
  @property({ serializedName: "KeepReleases", kind: "int", title: "Releases Kept", group: "Retention", advanced: true, range: { min: 2, max: 50, step: 1 }, description: "Older release folders are deleted after a successful deploy. The previous one always stays for rollback." })
  keepReleases = 5;

  /** Save backups kept on the host. */
  @property({ serializedName: "KeepBackups", kind: "int", title: "Backups Kept", group: "Retention", advanced: true, range: { min: 1, max: 200, step: 1 }, description: "Copies of the data folder taken while the server is stopped, before each new release starts." })
  keepBackups = 20;

  /** Run the typecheck and tests first. */
  @property({ serializedName: "RunChecks", title: "Typecheck And Test First", group: "Safety", advanced: true, description: "Deploy runs npm run typecheck and npm test before building, and stops if either fails." })
  runChecks = true;

  /** Missing values. */
  static validate(context: SettingsValidationContext): SettingsIssue[] {
    const issues: SettingsIssue[] = [];
    const { values } = context;
    if (!values.sshHost)
      issues.push({ level: "info", field: "sshHost", message: "Set the SSH Login (root or a sudo user) to deploy the dedicated server. Deploy (Dry Run) shows every step without it." });

    if (values.sshHost && (!Array.isArray(values.hostKeys) || values.hostKeys.length === 0))
      issues.push({ level: "warning", field: "hostKeys", message: "No host key pinned yet: open Deploy, check the fingerprint it shows and click Trust (or run Check Setup)." });

    if (values.nginxMode === SignalingProxy.LetsEncrypt && values.signalingHost && !values.letsEncryptEmail)
      issues.push({ level: "error", field: "letsEncryptEmail", message: "Let's Encrypt needs an e-mail address." });

    if (values.nginxMode === SignalingProxy.CloudflareOrigin && (!values.originCertificate || !context.secrets.originPrivateKey?.set))
      issues.push({ level: "error", field: "originCertificate", message: "The Cloudflare proxied mode needs the origin certificate and its private key (SSL/TLS > Origin Server > Create Certificate)." });

    if (values.nginxMode !== SignalingProxy.Off && !values.signalingHost)
      issues.push({ level: "warning", field: "signalingHost", message: "Set the Game Server Host Name: nginx serves signaling on it." });

    const server = context.group("Engine.DedicatedServerSettings");
    if (values.nginxMode !== SignalingProxy.Off && server && (server.values.host !== "127.0.0.1" || server.values.trustProxy !== true))
      issues.push({ level: "warning", field: "nginxMode", message: "Behind nginx, set Dedicated Server > Listen Address to 127.0.0.1 and turn on Behind A Reverse Proxy." });

    if (values.countdownCommand && !String(values.countdownCommand).includes("{seconds}"))
      issues.push({ level: "warning", field: "countdownCommand", message: "The countdown command has no {seconds}: players are not told how long they have." });

    return issues;
  }
}

/**
 * Steamworks and SteamPipe publishing configuration for distributing the desktop app on Steam. Public fields live in
 * `ProjectSettings/steam.json`; the Steam build account username and Publisher Web API key stay in your per-user
 * secret store (`secrets.json`) and never touch the repository.
 */
@projectSettings("Steam", {
  file: "ProjectSettings/steam.json",
  icon: "sports_esports",
  category: "Deploy",
  order: 20,
  description: "Configure your Steamworks App ID, SteamPipe depot IDs, and build account to package and upload Steam builds from the editor or CLI. Credentials stay in your per-user secret store.",
  tests: [
    {
      label: "Check Steam Setup",
      url: "",
      action: "deploy.steam-check",
      description: "Verifies App ID, Depot ID, build account, steamcmd availability, and latest client build without uploading anything.",
    },
  ],
})
@register("Engine.SteamSettings")
export class SteamSettings {
  /** Steamworks App ID assigned to this product. */
  @property({
    serializedName: "AppId",
    kind: "int",
    title: "App ID",
    group: "Required",
    env: { backend: "STEAM_APP_ID" },
    description: "Your Steamworks App ID (from the Steamworks Partner Portal). Used when packaging the Steam build and generating SteamPipe VDF manifests.",
  })
  appId = 0;

  /** SteamPipe depot ID for Windows x64 builds. */
  @property({
    serializedName: "WindowsDepotId",
    kind: "int",
    title: "Windows x64 Depot ID",
    group: "Required",
    description: "SteamPipe depot ID for the Windows 64-bit desktop build (Steamworks > SteamPipe > Depots, typically App ID + 1).",
  })
  windowsDepotId = 0;

  /** SteamPipe depot ID for Linux x64 builds (optional; packaged and uploaded alongside Windows when set). */
  @property({
    serializedName: "LinuxDepotId",
    kind: "int",
    title: "Linux x64 Depot ID",
    group: "Required",
    description: "Optional SteamPipe depot ID for the Linux 64-bit desktop build (packaged and uploaded alongside Windows when set; 0 disables Linux uploads).",
  })
  linuxDepotId = 0;

  /** SteamPipe depot ID for macOS Universal builds (optional; packaged on macOS or via GitHub Actions). */
  @property({
    serializedName: "MacDepotId",
    kind: "int",
    title: "macOS Depot ID",
    group: "Required",
    description: "Optional SteamPipe depot ID for the macOS Universal (Apple Silicon + Intel) build. Packaged on macOS or via the cross-platform Steam Release GitHub workflow (0 disables macOS uploads).",
  })
  macDepotId = 0;

  /** Steam build account username for `steamcmd +login`. */
  @property({
    serializedName: "BuildUsername",
    title: "Steam Build Account",
    group: "Required",
    secret: true,
    placeholder: "steam_build_bot",
    description: "Dedicated Steam build account username used by steamcmd. Sign in once interactively with steamcmd so its Steam Guard credentials are cached on this machine.",
  })
  buildUsername = "";

  /** Steamworks Publisher Web API key for backend ticket verification and ISteamMicroTxn recurring billing. */
  @property({
    serializedName: "PublisherApiKey",
    title: "Publisher Web API Key",
    group: "Required",
    secret: true,
    pattern: /^[0-9A-Fa-f]{32}$/,
    patternMessage: "a 32-character hexadecimal Steamworks Publisher Web API key",
    env: { backend: "STEAM_PUBLISHER_API_KEY" },
    description: "Server-side Steamworks Publisher Web API key (Users & Permissions > Manage Groups > Create WebAPI Key). Exported to the website backend .env for Steam auth tickets and ISteamMicroTxn subscriptions; never shipped in the client.",
  })
  publisherApiKey = "";

  /** Optional Steamworks beta/staging branch, or empty / "public" for the default live branch. */
  @property({
    serializedName: "Branch",
    title: "Target Branch",
    group: "SteamPipe",
    placeholder: "public (default live) or staging",
    pattern: /^[A-Za-z0-9._-]*$/,
    patternMessage: "letters, digits, dots, dashes and underscores (no spaces)",
    description: "Steamworks branch to promote when Promote Live is enabled. Leave empty or enter 'public' for the default live branch (promoted via Steamworks Web API SetAppBuildLive), or enter a beta branch such as 'staging' (promoted directly via SteamPipe).",
  })
  branch = "";

  /** Whether Steam uploads automatically promote the new build live on Steamworks. */
  @property({
    serializedName: "PromoteLiveOnDeploy",
    title: "Promote Build Live Automatically",
    group: "SteamPipe",
    description: "Automatically set the uploaded Steam build live on the target branch (beta branch via SteamPipe SetLive, or the public default branch via Steamworks Web API SetAppBuildLive). Can also be toggled per run in the Deploy Console.",
  })
  promoteLiveOnDeploy = false;

  /** 64-bit SteamID of the Steamworks partner account approving live public branch promotions via Steam Mobile App. */
  @property({
    serializedName: "PromoteLiveSteamId",
    title: "Live Promotion Approver SteamID64",
    group: "SteamPipe",
    placeholder: "76561198000000000",
    pattern: /^(?:|7656119\d{10})$/,
    patternMessage: "a 17-digit SteamID64 starting with 7656119 (or empty)",
    description: "64-bit SteamID of a partner account with Edit App and Publish permissions. Required by Valve when promoting the public default branch of a released app via SetAppBuildLive (sends a one-tap Steam Mobile App confirmation).",
  })
  promoteLiveSteamId = "";

  /** Path to the `steamcmd` executable, or empty to search PATH and standard install folders. */
  @property({
    serializedName: "SteamCmdPath",
    title: "steamcmd Path",
    group: "SteamPipe",
    advanced: true,
    placeholder: "Auto-detect (PATH or C:\\steamcmd\\steamcmd.exe)",
    description: "Full path to steamcmd.exe / steamcmd. Empty searches PATH and common SteamCMD install locations.",
  })
  steamCmdPath = "";

  /**
   * Whether Full Deploy also packages and uploads a Steam build (on by default once an App ID is set): a server deploy
   * without a matching Steam build leaves Steam players on a build they cannot join with.
   */
  @property({
    serializedName: "PublishOnDeploy",
    title: "Include Steam Build In Full Deploy",
    group: "SteamPipe",
    description: "Default state of the Include Steam Build checkbox in Full Deploy. On (the default once an App ID is set), the Steam build is uploaded before the server restarts and set live only after the new server passes its health check, so Steam players never face a server newer than their build. Turn off only for a project that is not on Steam.",
  })
  publishOnDeploy = true;

  /** Validate Steamworks configuration. */
  static validate(context: SettingsValidationContext): SettingsIssue[] {
    const issues: SettingsIssue[] = [];
    const { values } = context;
    const appId = typeof values.appId === "number" ? values.appId : 0;
    const winDepot = typeof values.windowsDepotId === "number" ? values.windowsDepotId : 0;
    const branch = typeof values.branch === "string" ? values.branch.trim().toLowerCase() : "";
    const promoteLive = values.promoteLiveOnDeploy === true;
    const isPublicBranch = !branch || branch === "default" || branch === "public";

    if (appId <= 0)
      issues.push({ level: "info", field: "appId", message: "Enter your Steamworks App ID to build and upload SteamPipe builds. Dry Run works without it." });
    if (appId > 0 && winDepot <= 0)
      issues.push({ level: "warning", field: "windowsDepotId", message: "Set Windows x64 Depot ID (Steamworks > SteamPipe > Depots) before uploading Windows builds." });
    if (promoteLive && isPublicBranch && !context.secrets.publisherApiKey?.set)
      issues.push({ level: "warning", field: "publisherApiKey", message: "Promoting the public default branch via Steamworks Web API requires Publisher Web API Key." });
    if (promoteLive && isPublicBranch && !values.promoteLiveSteamId)
      issues.push({ level: "info", field: "promoteLiveSteamId", message: "Set Live Promotion Approver SteamID64 if your app is already released on Steam (triggers a Steam Mobile App confirmation for public branch changes)." });
    if (appId > 0 && !context.secrets.buildUsername?.set)
      issues.push({ level: "info", field: "buildUsername", message: "Set Steam Build Account to run steamcmd uploads from the editor." });
    if (appId > 0 && !context.secrets.publisherApiKey?.set)
      issues.push({ level: "info", field: "publisherApiKey", message: "Add your Publisher Web API Key for Steamworks live promotion and exporting STEAM_PUBLISHER_API_KEY to the website backend." });

    return issues;
  }
}

/** A UUID / GUID used by Microsoft Entra ID (Tenant ID, Client ID, Flight ID). */
const GUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Microsoft Partner Center and MSIX packaging configuration for publishing the desktop app to the Microsoft Store.
 * Public identity fields live in `ProjectSettings/msstore.json`; the Entra ID client secret stays in your per-user
 * secret store (`secrets.json`) and never touches the repository.
 */
@projectSettings("Microsoft Store", {
  file: "ProjectSettings/msstore.json",
  icon: "storefront",
  category: "Deploy",
  order: 25,
  description: "Configure your Partner Center Product Identity and Microsoft Entra ID app registration to package MSIX builds and upload submissions directly from the editor or CLI. The client secret stays in your per-user secret store.",
  tests: [
    {
      label: "Check Microsoft Store Setup",
      url: "",
      action: "deploy.msstore-check",
      description: "Verifies Partner Center Product Identity, MSIX tile assets, Entra ID OAuth credentials, and read-only access to the application in Partner Center without creating a submission.",
    },
  ],
})
@register("Engine.MicrosoftStoreSettings")
export class MicrosoftStoreSettings {
  /** Microsoft Store Product ID (Store ID from Partner Center, e.g. `9NXXXXXXXXXX`). */
  @property({
    serializedName: "ApplicationId",
    title: "Application ID (Store ID)",
    group: "Required",
    placeholder: "9NXXXXXXXXXX",
    pattern: /^[A-Za-z0-9]{10,16}$/,
    patternMessage: "the alphanumeric Store ID shown in Partner Center > Product Identity (for example 9NXXXXXXXXXX)",
    description: "Your app's Store ID from Partner Center > Product management > Product Identity. Used by the Microsoft Store Submission API.",
  })
  applicationId = "";

  /** MSIX Package/Identity/Name from Partner Center Product Identity. */
  @property({
    serializedName: "IdentityName",
    title: "Package Identity Name",
    group: "Required",
    placeholder: "ConclaveGamesLtd.Vast",
    pattern: /^[A-Za-z0-9.-]{3,50}$/,
    patternMessage: "the Package/Identity/Name string from Partner Center > Product Identity",
    description: "Exact Package/Identity/Name assigned in Partner Center > Product management > Product Identity.",
  })
  identityName = "";

  /** MSIX Package/Identity/Publisher CN string from Partner Center Product Identity. */
  @property({
    serializedName: "Publisher",
    title: "Package Publisher",
    group: "Required",
    placeholder: "CN=XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX",
    pattern: /^CN=.+$/,
    patternMessage: "must match Partner Center's Package/Identity/Publisher (starts with CN=)",
    description: "Exact Package/Identity/Publisher value from Partner Center > Product management > Product Identity (starts with CN=).",
  })
  publisher = "";

  /** MSIX Package/Properties/PublisherDisplayName from Partner Center Product Identity. */
  @property({
    serializedName: "PublisherDisplayName",
    title: "Publisher Display Name",
    group: "Required",
    placeholder: "Conclave Games Ltd",
    description: "Exact Package/Properties/PublisherDisplayName shown in Partner Center > Product management > Product Identity.",
  })
  publisherDisplayName = "Conclave Games Ltd";

  /** Microsoft Entra ID Directory (tenant) ID linked to Partner Center. */
  @property({
    serializedName: "TenantId",
    title: "Entra Tenant ID",
    group: "Required",
    placeholder: "00000000-0000-0000-0000-000000000000",
    pattern: GUID_PATTERN,
    patternMessage: "a Microsoft Entra ID Directory (tenant) GUID",
    description: "Directory (tenant) ID from Microsoft Entra admin center for the tenant associated with your Partner Center account.",
  })
  tenantId = "";

  /** Microsoft Entra ID Application (client) ID registered in Partner Center User Management. */
  @property({
    serializedName: "ClientId",
    title: "Entra Client ID",
    group: "Required",
    placeholder: "00000000-0000-0000-0000-000000000000",
    pattern: GUID_PATTERN,
    patternMessage: "a Microsoft Entra ID Application (client) GUID",
    description: "Application (client) ID of the Entra app registration added under Partner Center > Account settings > User management > Microsoft Entra applications.",
  })
  clientId = "";

  /** Microsoft Entra ID client secret value for OAuth2 client-credentials authentication. */
  @property({
    serializedName: "ClientSecret",
    title: "Entra Client Secret",
    group: "Required",
    secret: true,
    description: "Client secret Value from Microsoft Entra ID > App registrations > Certificates & secrets. Kept in your per-user secret store (or MSSTORE_CLIENT_SECRET).",
  })
  clientSecret = "";

  /** Whether Full Deploy also packages and uploads a Microsoft Store MSIX submission after deploying the server and web client. */
  @property({
    serializedName: "PublishOnDeploy",
    title: "Include Microsoft Store Build In Full Deploy",
    group: "Partner Center",
    description: "Default state of the Include Microsoft Store build checkbox in Full Deploy. Turn on to automatically build an MSIX and upload it to Partner Center at the end of Full Deploy.",
  })
  publishOnDeploy = false;

  /** Whether uploads commit the submission for Microsoft Store certification automatically or leave it as a draft. */
  @property({
    serializedName: "CommitSubmissionOnDeploy",
    title: "Submit For Certification Automatically",
    group: "Partner Center",
    description: "When on, commits the uploaded submission to Microsoft Store certification automatically. When off (recommended initially), leaves the uploaded MSIX as a draft submission in Partner Center for manual review.",
  })
  commitSubmissionOnDeploy = false;

  /** Optional Partner Center Package Flight ID (empty targets the main Store submission). */
  @property({
    serializedName: "FlightId",
    title: "Package Flight ID",
    group: "Partner Center",
    advanced: true,
    placeholder: "Empty for main Store submission",
    pattern: /^(?:|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/,
    patternMessage: "a Partner Center Flight GUID (or empty for the main Store listing)",
    description: "Optional Package Flight ID from Partner Center for uploading test builds to a private flight instead of the main Store submission.",
  })
  flightId = "";

  /** Delete an existing uncommitted draft submission before cloning a new submission. */
  @property({
    serializedName: "ReplacePendingSubmission",
    title: "Replace Existing Draft Submission",
    group: "Partner Center",
    advanced: true,
    description: "When on, if an uncommitted draft submission already exists in Partner Center, delete that draft before creating a new submission. When off, Deploy stops and reports the pending submission ID.",
  })
  replacePendingSubmission = false;

  /** Relative folder inside the project directory holding the 4 required MSIX visual tile PNGs. */
  @property({
    serializedName: "AssetsDir",
    title: "MSIX Tile Assets Folder",
    group: "MSIX Packaging",
    advanced: true,
    placeholder: "store/msstore",
    description: "Folder relative to the project directory containing StoreLogo.png (50x50), Square44x44Logo.png (44x44), Square150x150Logo.png (150x150), and Wide310x150Logo.png (310x150).",
  })
  assetsDir = "store/msstore";

  /** Validate Microsoft Store configuration. */
  static validate(context: SettingsValidationContext): SettingsIssue[] {
    const issues: SettingsIssue[] = [];
    const { values } = context;
    const hasAppId = typeof values.applicationId === "string" && values.applicationId.trim().length > 0;
    const hasIdentity = typeof values.identityName === "string" && values.identityName.trim().length > 0;
    const hasPublisher = typeof values.publisher === "string" && values.publisher.trim().length > 0;
    const hasTenant = typeof values.tenantId === "string" && values.tenantId.trim().length > 0;
    const hasClient = typeof values.clientId === "string" && values.clientId.trim().length > 0;

    if (!hasAppId)
      issues.push({ level: "info", field: "applicationId", message: "Enter your Store ID from Partner Center > Product Identity to upload Microsoft Store builds. Dry Run works without it." });
    if (hasAppId && (!hasIdentity || !hasPublisher))
      issues.push({ level: "warning", field: !hasIdentity ? "identityName" : "publisher", message: "Set Package Identity Name and Package Publisher from Partner Center > Product Identity so MSIX packages match your Store reservation." });
    if (hasAppId && (!hasTenant || !hasClient))
      issues.push({ level: "warning", field: !hasTenant ? "tenantId" : "clientId", message: "Set Entra Tenant ID and Entra Client ID to authenticate with the Microsoft Store Submission API." });
    if (hasAppId && !context.secrets.clientSecret?.set)
      issues.push({ level: "info", field: "clientSecret", message: "Paste your Entra Client Secret (or set MSSTORE_CLIENT_SECRET) to upload MSIX submissions from the editor." });

    return issues;
  }
}
