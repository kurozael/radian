import { readFile } from "node:fs/promises";
import type { CloudflareClient, WorkerAssetsConfig } from "./cloudflare-api.ts";
import { formatBytes, stateEntry, workerAssetManifest, type PagesDeployState, type PagesFile, type PagesPlan } from "./pages-plan.ts";
import { recordPagesDeployment, verifySite, type Log } from "./pages-publish.ts";

/** Where a Workers static assets publish goes, from Project Settings > Cloudflare. */
export interface WorkersTarget {
  /** Account id. */
  accountId: string;
  /** Worker name (its workers.dev host is `<name>.<subdomain>.workers.dev`). */
  workerName: string;
  /** Public origin players open, e.g. https://vast.example.workers.dev or a Custom Domain; "" checks workers.dev. */
  siteUrl: string;
  /** Hashed files of this many earlier versions stay in each new one. */
  keepPrevious: number;
}

/**
 * Compatibility date of the assets-only Worker. Without one the API defaults to 2021-11-02; an assets-only Worker runs
 * no code, so any settled date works.
 */
export const WORKER_COMPATIBILITY_DATE = "2025-11-01";

/**
 * Asset routing: `auto-trailing-slash` serves `/` from `/index.html` (and redirects `/index.html` to `/`), like Pages;
 * `none` answers unknown paths with a plain 404 (no SPA fallback: a missing bundle must fail loudly, not load HTML).
 */
export const WORKER_ASSETS_ROUTING: Pick<WorkerAssetsConfig, "html_handling" | "not_found_handling"> = { html_handling: "auto-trailing-slash", not_found_handling: "none" };

/** `https://<name>.<subdomain>.workers.dev`. */
export function workersDevUrl(name: string, subdomain: string): string {
  return `https://${name}.${subdomain}.workers.dev`;
}

/** A version's preview URL: the first 8 characters of its id before the Worker's workers.dev host. */
export function versionPreviewUrl(versionId: string, name: string, subdomain: string): string {
  return `https://${versionId.slice(0, 8)}-${name}.${subdomain}.workers.dev`;
}

/** Whether an upload JWT asks for one file per request (wrangler reads the same claim). Never logs the token. */
export function singleAssetUploads(jwt: string): boolean {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as { wrangler_single_asset_uploads?: unknown };
    return payload.wrangler_single_asset_uploads === true;
  } catch {
    return false;
  }
}

/** The plan as log lines: what would be uploaded and kept, and the order of the Workers steps. */
export function describeWorkersPlan(plan: PagesPlan, target: WorkersTarget): string[] {
  const lines: string[] = [];
  const name = target.workerName || "<Worker Name not set>";
  const uploadBytes = plan.upload.reduce((sum, f) => sum + f.size, 0);
  lines.push(`Cloudflare Worker ${name} (static assets only, no script): build ${plan.build}, ${plan.buildFiles} files (${formatBytes(plan.bytes)}), ${plan.carried.length} hashed files carried over from earlier versions, ${plan.files.length} in the version`);
  if (!plan.hasPrevious)
    lines.push("  No previous version recorded for this Worker: every file counts as new (Cloudflare still skips files it already holds)");

  lines.push(`  New ${plan.added.length}, changed ${plan.changed.length}, removed ${plan.removed.length}; at most ${plan.upload.length} files (${formatBytes(uploadBytes)}) to upload, the upload session decides`);
  const reasons = new Map<string, number>();
  for (const skip of plan.skipped)
    reasons.set(skip.reason, (reasons.get(skip.reason) ?? 0) + 1);

  for (const [reason, count] of reasons)
    lines.push(`  Not uploaded: ${count} files, ${reason}`);

  const site = target.siteUrl || `https://${name}.<subdomain>.workers.dev`;
  lines.push("  Order:");
  lines.push(`    1. Start an assets upload session with the manifest of all ${plan.files.length} files; upload only the files Cloudflare lacks, in the buckets it returns (base64, the session's upload token), until it hands back the completion token. Nothing is live yet`);
  lines.push(`    2. Upload a Worker version with those assets and no script (html_handling ${WORKER_ASSETS_ROUTING.html_handling}, not_found_handling ${WORKER_ASSETS_ROUTING.not_found_handling}, the _headers rules), without deploying it`);
  lines.push(`    3. Check the version's preview URL (https://<version>-${name}.<subdomain>.workers.dev) serves the new files; production still serves the old version`);
  lines.push("    4. Deploy that version to 100% of traffic (no upload; each request then uses its asset manifest), so the page and its assets switch together");
  lines.push("    5. No cache purge: a Worker answers in front of the zone cache, from the deployed version's assets");
  lines.push(`    6. Check ${site} serves build ${plan.build}; if it does not, deploy the previous version again`);
  for (const sample of plan.changed.slice(0, 8))
    lines.push(`  Changed: ${sample}`);

  for (const sample of plan.added.slice(0, plan.hasPrevious ? 8 : 0))
    lines.push(`  New: ${sample}`);

  for (const warning of plan.warnings)
    lines.push(`  Warning: ${warning}`);

  for (const error of plan.errors)
    lines.push(`  Error: ${error}`);

  return lines;
}

/** What {@link stageWorker} leaves for {@link promoteWorker}. */
export interface StagedWorker {
  /** The plan (carried files Cloudflare no longer had are dropped from it). */
  plan: PagesPlan;
  /** The uploaded, not yet deployed version. */
  versionId: string;
  /** The version's preview URL when the Worker has preview URLs, else null. */
  previewUrl: string | null;
  /** The account's workers.dev subdomain, when known. */
  subdomain: string | null;
  /** The version serving 100% (or the most) of the traffic before, for rollback; null for a new Worker. */
  previousVersionId: string | null;
  /** The Worker did not exist: this publish created it, and the version is live already. */
  created: boolean;
}

/** Verify a site, retrying while a deployment propagates (it takes seconds to reach every location). */
export async function verifyWithRetry(base: string, plan: PagesPlan, fetchImpl: typeof fetch, log: Log, attempts = 6, delayMs = 5000): Promise<string[]> {
  let problems: string[] = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    problems = await verifySite(base, plan, fetchImpl, attempt === attempts || attempt === 1 ? log : () => {});
    if (problems.length === 0 || attempt === attempts)
      return problems;

    await new Promise((r) => setTimeout(r, delayMs));
  }

  return problems;
}

/** Timing of checks, shortened by tests. */
export interface WorkerCheckTiming {
  /** Attempts per check. */
  attempts?: number;
  /** Delay between attempts in ms. */
  delayMs?: number;
}

/**
 * Stage a publish: start an upload session with the full manifest, upload the files Cloudflare lacks, upload an
 * assets-only Worker version without deploying it, and check its preview URL. Production is untouched (except when the
 * Worker did not exist yet: creating it deploys the first version, as nothing was live on it).
 */
export async function stageWorker(client: CloudflareClient, target: WorkersTarget, plan: PagesPlan, log: Log, fetchImpl: typeof fetch, timing: WorkerCheckTiming = {}): Promise<StagedWorker> {
  if (plan.errors.length > 0)
    throw new Error(`The client does not fit Workers static assets: ${plan.errors.join("; ")}`);

  const name = target.workerName;
  const deployments = await client.workerDeployments(name);
  const current = deployments?.[0];
  const ranked = [...(current?.versions ?? [])].sort((a, b) => b.percentage - a.percentage);
  const previousVersionId = ranked[0]?.version_id ?? null;
  if (ranked.length > 1)
    log(`  Warning: the Worker is in a gradual deployment (${ranked.map((v) => `${v.version_id.slice(0, 8)} ${v.percentage}%`).join(", ")}); this publish replaces it with one version at 100%`);

  let session = await client.assetsUploadSession(name, workerAssetManifest(plan));
  const sources = new Map<string, PagesFile>();
  for (const file of plan.files)
    if (file.source && !sources.has(file.key))
      sources.set(file.key, file);

  const lacking = new Set(session.buckets.flat());
  const carriedMissing = plan.carried.filter((f) => lacking.has(f.key) && !sources.has(f.key));
  if (carriedMissing.length > 0) {
    log(`  ${carriedMissing.length} carried-over files are no longer on Cloudflare; leaving them out`);
    const drop = new Set(carriedMissing);
    plan.files = plan.files.filter((f) => !drop.has(f));
    plan.carried = plan.carried.filter((f) => !drop.has(f));
    session = await client.assetsUploadSession(name, workerAssetManifest(plan));
  }

  const buckets = session.buckets.map((bucket) => bucket.map((hash) => {
    const file = sources.get(hash);
    if (!file)
      throw new Error(`Cloudflare asked for a file this build does not have (${hash})`);

    return file;
  }));
  const files = buckets.flat();
  const total = files.reduce((sum, f) => sum + f.size, 0);
  log(`  Cloudflare already has ${plan.files.length - files.length} of ${plan.files.length} files; uploading ${files.length} (${formatBytes(total)}) in ${buckets.length} bucket(s)`);
  let completion: string | null = buckets.length === 0 ? session.jwt : null;
  const single = singleAssetUploads(session.jwt);
  let sent = 0;
  for (const bucket of buckets) {
    if (single) {
      for (const file of bucket)
        completion = (await client.uploadAssetSingle(session.jwt, file.key, await readFile(file.source!), file.contentType)) ?? completion;
    } else {
      const payload = await Promise.all(bucket.map(async (f) => ({ hash: f.key, base64: (await readFile(f.source!)).toString("base64"), contentType: f.contentType })));
      completion = (await client.uploadAssetBucket(session.jwt, payload)) ?? completion;
    }

    sent += bucket.reduce((sum, f) => sum + f.size, 0);
    log(`  Uploaded ${formatBytes(sent)} of ${formatBytes(total)}`);
  }

  if (!completion)
    throw new Error("Cloudflare did not return a completion token after the last upload bucket");

  const assets = { jwt: completion, config: { ...WORKER_ASSETS_ROUTING, _headers: plan.headers } };
  const annotations = { "workers/message": `Build ${plan.build}`, "workers/tag": plan.build.slice(0, 100) };
  let subdomain: string | null = null;
  try {
    subdomain = await client.workersSubdomain();
  } catch (error) {
    log(`  Warning: could not read the account's workers.dev subdomain (${error instanceof Error ? error.message : String(error)})`);
  }

  if (!deployments) {
    log(`  The Worker ${name} does not exist yet: creating it with build ${plan.build}. Nothing was live on it, so this first version serves at once`);
    await client.createWorker(name, { assets, compatibility_date: WORKER_COMPATIBILITY_DATE });
    const versionId = (await client.workerDeployments(name))?.[0]?.versions[0]?.version_id ?? "";
    return { plan, versionId, previewUrl: null, subdomain, previousVersionId: null, created: true };
  }

  log(`  Uploading an assets-only version of ${name} (not deployed)`);
  const version = await client.uploadWorkerVersion(name, { assets, compatibility_date: WORKER_COMPATIBILITY_DATE, annotations });
  log(`  Version ${version.id} uploaded`);
  let previewUrl: string | null = null;
  if (subdomain) {
    const flags = await client.workerSubdomain(name).catch(() => null);
    if (flags?.previews_enabled && version.metadata?.has_preview !== false)
      previewUrl = versionPreviewUrl(version.id, name, subdomain);
  }

  if (previewUrl) {
    log(`  Checking the version's preview URL ${previewUrl}`);
    const problems = await verifyWithRetry(previewUrl, plan, fetchImpl, log, timing.attempts, timing.delayMs);
    if (problems.length > 0)
      throw new Error(`The new version does not serve the build at its preview URL: ${problems.slice(0, 5).join("; ")}. It was not deployed; production is unchanged`);
  } else {
    log("  Preview URLs are off for this Worker (Settings > Domains & Routes > Preview URLs), so the version cannot be fetched before it goes live: the API confirmed the upload, and the live site is checked right after the switch (the previous version is deployed again if it fails)");
  }

  return { plan, versionId: version.id, previewUrl, subdomain, previousVersionId, created: false };
}

/**
 * Promote a staged version: deploy it to 100% (no upload; the page and its assets switch together), then check the
 * live site. If the site does not serve the build, the previous version is deployed again and this throws. The state
 * file records the version only once the site serves it.
 */
export async function promoteWorker(client: CloudflareClient, target: WorkersTarget, staged: StagedWorker, log: Log, fetchImpl: typeof fetch, stateFile: string, previousState: PagesDeployState | null, timing: WorkerCheckTiming = {}): Promise<void> {
  const { plan } = staged;
  const name = target.workerName;
  if (!staged.created) {
    log(`  Deploying version ${staged.versionId} (build ${plan.build}) to 100% of ${name}`);
    await client.deployWorkerVersion(name, staged.versionId, `Deploy ${plan.build}`);
  }

  log("  No cache purge needed: the Worker serves each request from the deployed version's assets, in front of the zone cache");
  const site = target.siteUrl || (staged.subdomain ? workersDevUrl(name, staged.subdomain) : "");
  if (!site)
    throw new Error("No Site URL and no workers.dev subdomain to check the live site at");

  const problems = await verifyWithRetry(site, plan, fetchImpl, log, timing.attempts, timing.delayMs);
  if (problems.length > 0) {
    if (staged.previousVersionId) {
      log(`  ${site} does not serve build ${plan.build}: deploying the previous version ${staged.previousVersionId} again`);
      await client.deployWorkerVersion(name, staged.previousVersionId, `Rollback from ${plan.build}`);
    }

    throw new Error(`${site} does not serve the new build: ${problems.slice(0, 5).join("; ")}.${staged.previousVersionId ? " The previous version is live again" : ""}`);
  }

  await recordPagesDeployment(stateFile, previousState, stateEntry(plan, staged.versionId), target.keepPrevious);
}

/** Deploy an earlier version to 100% again (rollback). */
export async function rollbackWorker(client: CloudflareClient, target: WorkersTarget, versionId: string, log: Log): Promise<void> {
  log(`  Deploying version ${versionId} of ${target.workerName} again`);
  await client.deployWorkerVersion(target.workerName, versionId, "Rollback");
}
