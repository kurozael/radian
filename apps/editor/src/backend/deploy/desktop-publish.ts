import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { displayPath } from "@radianengine/build";
import type { ProjectPaths } from "../paths.ts";
import type { CloudflareClient } from "./cloudflare-api.ts";
import type { ZoneInfo } from "./cloudflare-setup.ts";
import { formatBytes } from "./pages-plan.ts";
import type { CloudflareTargetSettings } from "./settings.ts";

/** Logs one line. */
type Log = (line: string) => void;

/** Result of packaging and uploading one standalone desktop installer to Cloudflare R2. */
export interface DesktopPublishResult {
  /** Local path of the built installer file. */
  readonly installerPath: string;
  /** Object key uploaded to R2 (e.g. `Vast-Setup.exe`). */
  readonly objectKey: string;
  /** Public HTTPS URL where players download the installer. */
  readonly downloadUrl: string;
  /** Installer size in bytes. */
  readonly bytes: number;
  /** Hex SHA-256 checksum of the uploaded installer. */
  readonly sha256: string;
}

/** Public download URL for the desktop installer when `desktopDomain` is set, else `""`. */
export function desktopDownloadUrlOf(cloudflare: CloudflareTargetSettings): string {
  if (!cloudflare.desktopDomain)
    return "";

  const name = cloudflare.desktopInstallerName || "App-Setup.exe";
  return `https://${cloudflare.desktopDomain}/${encodeURIComponent(name)}`;
}

/** Human-readable plan steps for publishing the standalone desktop installer to Cloudflare R2. */
export function desktopPublishSteps(cloudflare: CloudflareTargetSettings, updateUrl: string): string[] {
  const downloadUrl = desktopDownloadUrlOf(cloudflare) || "https://<Desktop Download Domain>/<installer>";
  return [
    `Package the slim desktop launcher installer pointing at ${updateUrl || "<Site URL>"} (auto-updates game files from desktop-manifest.json on launch)`,
    `Ensure Cloudflare R2 bucket "${cloudflare.desktopBucket}" exists and attach custom domain ${cloudflare.desktopDomain || "<Desktop Download Domain>"} (Cloudflare adds DNS and TLS)`,
    `Upload ${cloudflare.desktopInstallerName} and desktop-release.json to R2 bucket "${cloudflare.desktopBucket}" and verify ${downloadUrl}`,
  ];
}

/** Find the built platform installer inside an `electron-builder` output directory. */
export function findBuiltInstaller(outDir: string, platform: NodeJS.Platform = process.platform): string | null {
  if (!existsSync(outDir))
    return null;

  const preferredExt = platform === "darwin" ? ".dmg" : platform === "linux" ? ".appimage" : ".exe";
  const entries = readdirSync(outDir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .sort();

  const match = entries.find((name) => name.toLowerCase().endsWith(preferredExt) && !name.toLowerCase().endsWith(".blockmap"));
  return match ? join(outDir, match) : null;
}

/** Content-Type header for a desktop installer file extension. */
function installerContentType(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".exe"))
    return "application/vnd.microsoft.portable-executable";
  if (lower.endsWith(".dmg"))
    return "application/x-apple-diskimage";
  return "application/octet-stream";
}

/** Create the R2 bucket if missing and attach `cloudflare.desktopDomain` if not yet attached. */
export async function ensureR2BucketAndDomain(
  client: CloudflareClient,
  cloudflare: CloudflareTargetSettings,
  zone: ZoneInfo | null,
  log: Log,
): Promise<void> {
  const bucket = cloudflare.desktopBucket;
  const existing = await client.r2Bucket(bucket);
  if (existing) {
    log(`  ok     R2 bucket ${bucket} exists`);
  } else {
    log(`  create R2 bucket ${bucket}`);
    await client.createR2Bucket(bucket);
  }

  if (!cloudflare.desktopDomain)
    return;

  if (!zone)
    throw new Error(`No Cloudflare zone found for ${cloudflare.desktopDomain}: add its domain to this Cloudflare account and include it under the API token's Zone Resources`);

  const domains = await client.r2CustomDomains(bucket);
  if (domains.some((d) => d.domain.toLowerCase() === cloudflare.desktopDomain.toLowerCase())) {
    log(`  ok     R2 custom domain ${cloudflare.desktopDomain} is attached to ${bucket}`);
    return;
  }

  log(`  create R2 custom domain ${cloudflare.desktopDomain} on ${bucket} (zone ${zone.name}); Cloudflare adds its DNS record and TLS certificate`);
  await client.attachR2CustomDomain(bucket, cloudflare.desktopDomain, zone.id);
}

/** Options for {@link publishDesktopToR2}. */
export interface PublishDesktopOptions {
  /** Project paths (project file, repo root, builds folder). */
  readonly paths: ProjectPaths;
  /** Authenticated Cloudflare client (account already resolved). */
  readonly client: CloudflareClient;
  /** Resolved Cloudflare settings (including R2 bucket and desktop download domain). */
  readonly cloudflare: CloudflareTargetSettings;
  /** Version label recorded in `desktop-release.json` and the output folder. */
  readonly version: string;
  /** HTTPS origin serving `desktop-manifest.json` (e.g. `https://play.vastmmo.com`). */
  readonly updateUrl: string;
  /** Cloudflare zone owning `cloudflare.desktopDomain`. */
  readonly desktopZone: ZoneInfo | null;
  /** Optional `fetch` implementation for the live `HEAD` verification. */
  readonly fetchImpl: typeof fetch;
  /** Command runner for invoking `apps/desktop/scripts/pack-desktop.mjs` (injectable for tests). */
  readonly command: (cmd: string, args: string[], log: Log) => Promise<void>;
  /** Output logger. */
  readonly log: Log;
  /** Optional output directory override (defaults to `builds/<ident>/<version>/desktop`). */
  readonly outDir?: string;
}

/**
 * Package a slim auto-updating desktop installer pointing at `updateUrl`, ensure the Cloudflare R2 bucket and custom
 * domain exist, upload the installer plus `desktop-release.json`, and verify the live download URL responds 200.
 */
export async function publishDesktopToR2(options: PublishDesktopOptions): Promise<DesktopPublishResult> {
  const { paths, client, cloudflare, version, updateUrl, desktopZone, fetchImpl, command, log } = options;
  if (!cloudflare.desktopDomain)
    throw new Error("Set Project Settings > Cloudflare > Desktop Download Domain (for example downloads.example.com) first");
  if (!updateUrl || !updateUrl.startsWith("https://"))
    throw new Error("Desktop installer publishing needs an https:// client Site URL (set Custom Domain or Site URL in Project Settings > Cloudflare)");

  const outDir = options.outDir ?? join(paths.builds, version, "desktop");
  const packScript = join(paths.root, "apps", "desktop", "scripts", "pack-desktop.mjs");
  log(`Packaging slim desktop launcher installer pointing at ${updateUrl}`);
  await command(
    process.execPath,
    [packScript, "--dist", "--launcher-only", "--update-url", updateUrl, "--out-dir", outDir, "--project", paths.project.file],
    log,
  );

  const installerPath = findBuiltInstaller(outDir);
  if (!installerPath)
    throw new Error(`No desktop installer was written to ${displayPath(outDir)}`);

  const data = readFileSync(installerPath);
  const sha256 = createHash("sha256").update(data).digest("hex");
  const objectKey = cloudflare.desktopInstallerName;
  const downloadUrl = desktopDownloadUrlOf(cloudflare);

  log(`Ensuring R2 bucket ${cloudflare.desktopBucket} and domain ${cloudflare.desktopDomain}`);
  await ensureR2BucketAndDomain(client, cloudflare, desktopZone, log);

  log(`Uploading ${objectKey} (${formatBytes(data.byteLength)}) to R2 bucket ${cloudflare.desktopBucket}`);
  await client.putR2Object(cloudflare.desktopBucket, objectKey, data, installerContentType(objectKey));

  const releaseJson = Buffer.from(
    JSON.stringify(
      {
        version,
        file: objectKey,
        downloadUrl,
        updateUrl,
        platform: process.platform,
        bytes: data.byteLength,
        sha256,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  await client.putR2Object(cloudflare.desktopBucket, "desktop-release.json", releaseJson, "application/json; charset=utf-8");

  // Verify the public download URL serves the uploaded file.
  let verified = false;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      const head = await fetchImpl(downloadUrl, { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(10_000) });
      if (head.ok) {
        verified = true;
        break;
      }
    } catch {
      // Newly attached R2 custom domains may take a few seconds to propagate DNS/TLS.
    }
    if (attempt < 6)
      await new Promise((r) => setTimeout(r, 1500));
  }

  if (verified)
    log(`  ok     Verified live download at ${downloadUrl}`);
  else
    log(`  note   Uploaded to R2 (${downloadUrl}); DNS/TLS for a brand-new R2 custom domain can take a minute to finish activating`);

  return { installerPath, objectKey, downloadUrl, bytes: data.byteLength, sha256 };
}
