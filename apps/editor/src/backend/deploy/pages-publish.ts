import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { UPLOAD_BUCKET_BYTES, UPLOAD_BUCKET_FILES, type CloudflareClient, type PagesDeployment } from "./cloudflare-api.ts";
import { PURGE_BATCH, formatBytes, pagesManifest, stateEntry, type KeyCache, type PagesDeployState, type PagesFile, type PagesPlan } from "./pages-plan.ts";

/** Where a Pages publish goes, from Project Settings > Cloudflare. */
export interface PagesTarget {
  /** Account id. */
  accountId: string;
  /** Pages project. */
  project: string;
  /** Production branch. */
  productionBranch: string;
  /** Branch of the check deployment. */
  previewBranch: string;
  /** Public origin, e.g. https://play.example.com, or "" to check only `<project>.pages.dev`. */
  siteUrl: string;
  /** Zone id for purges, or "" to skip them. */
  zoneId: string;
  /** Hashed files of this many earlier deployments stay in each new one. */
  keepPrevious: number;
}

/** Log callback. */
export type Log = (line: string) => void;

/** Read the deploy state, or null when there is none. */
export async function readPagesState(file: string): Promise<PagesDeployState | null> {
  if (!existsSync(file))
    return null;

  const json = JSON.parse(await readFile(file, "utf8")) as PagesDeployState;
  return json.version === 1 && Array.isArray(json.deployments) ? json : null;
}

/** Record a production deployment in the state file, keeping the last few. */
export async function recordPagesDeployment(file: string, previous: PagesDeployState | null, entry: PagesDeployState["deployments"][number], keep: number): Promise<void> {
  const state: PagesDeployState = { version: 1, deployments: [entry, ...(previous?.deployments ?? [])].slice(0, Math.max(1, keep + 1)) };
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(state)}\n`);
}

/** Read the key cache (SHA-256 + extension to Pages key). */
export async function readKeyCache(file: string): Promise<KeyCache> {
  try {
    return new Map(Object.entries(JSON.parse(await readFile(file, "utf8")) as Record<string, string>));
  } catch {
    return new Map();
  }
}

/** Write the key cache. */
export async function writeKeyCache(file: string, cache: KeyCache): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(Object.fromEntries(cache)));
}

/** The plan as log lines: what would be uploaded, kept, removed and purged, in order. */
export function describePagesPlan(plan: PagesPlan, target: PagesTarget): string[] {
  const lines: string[] = [];
  const uploadBytes = plan.upload.reduce((sum, f) => sum + f.size, 0);
  lines.push(`Cloudflare Pages project ${target.project || "<Pages Project not set>"}: build ${plan.build}, ${plan.buildFiles} files (${formatBytes(plan.bytes)}), ${plan.carried.length} hashed files carried over from earlier deployments, ${plan.files.length} in the deployment`);
  if (!plan.hasPrevious)
    lines.push("  No previous deployment recorded for this project: every file counts as new (Cloudflare still skips blobs it already holds)");

  lines.push(`  New ${plan.added.length}, changed ${plan.changed.length}, removed ${plan.removed.length}; at most ${plan.upload.length} files (${formatBytes(uploadBytes)}) to upload, Cloudflare's check-missing decides`);
  const reasons = new Map<string, number>();
  for (const skip of plan.skipped)
    reasons.set(skip.reason, (reasons.get(skip.reason) ?? 0) + 1);

  for (const [reason, count] of reasons)
    lines.push(`  Not uploaded: ${count} files, ${reason}`);

  lines.push("  Order:");
  lines.push(`    1. Upload missing blobs (buckets of up to ${UPLOAD_BUCKET_FILES} files / ${formatBytes(UPLOAD_BUCKET_BYTES)}), then upsert all ${plan.files.length} keys. Nothing is live yet`);
  lines.push(`    2. Deploy the manifest to the "${target.previewBranch}" preview branch and check it serves the new files`);
  lines.push(`    3. Deploy the same manifest to "${target.productionBranch}" (production, atomic: no upload), so the page and its assets switch together`);
  lines.push(`    4. Purge ${plan.purge.length} unversioned URL(s) in the zone${target.zoneId ? "" : " (skipped: no Zone ID)"}: ${plan.purge.slice(0, 12).join(", ")}${plan.purge.length > 12 ? ", ..." : ""}`);
  lines.push(`    5. Check ${target.siteUrl || `https://${target.project || "<project>"}.pages.dev`} serves build ${plan.build}`);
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

/** Group files into upload buckets by base64 size and count. */
export function uploadBuckets(files: readonly PagesFile[]): PagesFile[][] {
  const buckets: PagesFile[][] = [];
  let current: PagesFile[] = [];
  let bytes = 0;
  for (const file of [...files].sort((a, b) => b.size - a.size)) {
    const encoded = Math.ceil(file.size / 3) * 4;
    if (current.length > 0 && (bytes + encoded > UPLOAD_BUCKET_BYTES || current.length >= UPLOAD_BUCKET_FILES)) {
      buckets.push(current);
      current = [];
      bytes = 0;
    }

    current.push(file);
    bytes += encoded;
  }

  if (current.length > 0)
    buckets.push(current);

  return buckets;
}

/** Wait until a deployment's latest stage succeeded. */
async function waitForDeployment(client: CloudflareClient, project: string, deployment: PagesDeployment, log: Log, timeoutMs = 120_000): Promise<PagesDeployment> {
  const started = Date.now();
  let current = deployment;
  while (current.latest_stage && current.latest_stage.status !== "success") {
    if (current.latest_stage.status === "failure" || current.latest_stage.status === "canceled")
      throw new Error(`Pages deployment ${current.id} ${current.latest_stage.status} at ${current.latest_stage.name}`);

    if (Date.now() - started > timeoutMs)
      throw new Error(`Pages deployment ${current.id} still ${current.latest_stage.status} after ${timeoutMs / 1000} s`);

    await new Promise((r) => setTimeout(r, 1500));
    current = await client.deployment(project, current.id);
  }

  log(`  Deployment ${current.id} is live at ${current.url}`);
  return current;
}

/** The files a check fetches: the page, the service worker, the manifest and a sample of what changed. */
function checkSample(plan: PagesPlan, count: number): PagesFile[] {
  const byPath = new Map(plan.files.filter((f) => f.source).map((f) => [f.path, f]));
  const picks: PagesFile[] = [];
  for (const path of ["index.html", "sw.js", "assets/manifest.json", ...plan.changed, ...plan.added]) {
    const file = byPath.get(path);
    if (file && !picks.includes(file) && file.size <= 8 * 1024 * 1024)
      picks.push(file);

    if (picks.length >= count)
      break;
  }

  return picks;
}

/**
 * Fetch files from a site and compare their SHA-256 with the build (fetch decodes Brotli and gzip, so the bytes match
 * whatever the encoding). Revalidated files get a throwaway query so no cache answers for them. Returns the problems.
 */
export async function verifySite(base: string, plan: PagesPlan, fetchImpl: typeof fetch, log: Log, count = 12): Promise<string[]> {
  const problems: string[] = [];
  const root = base.replace(/\/+$/, "");
  const nonce = Date.now().toString(36);
  for (const file of checkSample(plan, count)) {
    const url = `${root}/${file.path.split("/").map(encodeURIComponent).join("/")}${file.cache === "immutable" ? "" : `?deploy-check=${nonce}`}`;
    try {
      const response = await fetchImpl(url, { cache: "no-store", redirect: "follow" });
      if (!response.ok) {
        problems.push(`${file.path}: HTTP ${response.status}`);
        continue;
      }

      const body = Buffer.from(await response.arrayBuffer());
      const sha = createHash("sha256").update(body).digest("hex");
      if (sha !== file.sha256)
        problems.push(`${file.path}: served bytes differ from the build`);

      const type = response.headers.get("content-type") ?? "";
      if (type.split(";")[0].trim() !== file.contentType.split(";")[0].trim())
        problems.push(`${file.path}: Content-Type ${type || "(none)"}, expected ${file.contentType}`);

      const cache = response.headers.get("cache-control") ?? "";
      if (file.cache === "immutable" && !cache.includes("immutable"))
        problems.push(`${file.path}: Cache-Control "${cache}", expected immutable`);

      if (file.cache === "shell" && cache.includes("immutable"))
        problems.push(`${file.path}: Cache-Control "${cache}" on a file that must be revalidated`);
    } catch (error) {
      problems.push(`${file.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  log(`  Checked ${Math.min(count, plan.files.length)} files at ${root}: ${problems.length === 0 ? "all match the build" : `${problems.length} problem(s)`}`);
  return problems;
}

/** What {@link stagePages} leaves for {@link promotePages}. */
export interface StagedPages {
  /** The plan. */
  plan: PagesPlan;
  /** The verified preview deployment. */
  preview: PagesDeployment;
  /** The production deployment that was live before (for rollback), when known. */
  previousProductionId: string | null;
}

/**
 * Stage a publish: upload the blobs Cloudflare lacks, upsert every key, deploy the manifest to the preview branch and
 * verify it. Production is untouched: players keep the current page.
 */
export async function stagePages(client: CloudflareClient, target: PagesTarget, plan: PagesPlan, log: Log, fetchImpl: typeof fetch): Promise<StagedPages> {
  if (plan.errors.length > 0)
    throw new Error(`The client does not fit Cloudflare Pages: ${plan.errors.join("; ")}`);

  const project = await client.project(target.project);
  if (project.production_branch !== target.productionBranch)
    log(`  Warning: the project's production branch is "${project.production_branch}", settings say "${target.productionBranch}"; using "${project.production_branch}"`);

  target.productionBranch = project.production_branch;
  if (target.previewBranch === target.productionBranch)
    throw new Error(`The check branch must differ from the production branch (${target.productionBranch})`);

  const keys = [...new Set(plan.files.map((f) => f.key))];
  const missing = new Set(await client.missing(target.project, keys));
  const carriedMissing = plan.carried.filter((f) => missing.has(f.key));
  if (carriedMissing.length > 0) {
    log(`  ${carriedMissing.length} carried-over files are no longer on Cloudflare; leaving them out`);
    const drop = new Set(carriedMissing);
    plan.files = plan.files.filter((f) => !drop.has(f));
    plan.carried = plan.carried.filter((f) => !drop.has(f));
  }

  const toUpload = plan.files.filter((f) => f.source && missing.has(f.key));
  const unique = [...new Map(toUpload.map((f) => [f.key, f])).values()];
  const total = unique.reduce((sum, f) => sum + f.size, 0);
  log(`  Cloudflare already has ${keys.length - missing.size} of ${keys.length} blobs; uploading ${unique.length} (${formatBytes(total)})`);
  let sent = 0;
  for (const bucket of uploadBuckets(unique)) {
    const payload = await Promise.all(bucket.map(async (f) => ({ key: f.key, base64: (await readFile(f.source!)).toString("base64"), contentType: f.contentType })));
    await client.upload(target.project, payload);
    sent += bucket.reduce((sum, f) => sum + f.size, 0);
    log(`  Uploaded ${formatBytes(sent)} of ${formatBytes(total)}`);
  }

  await client.upsert(target.project, [...new Set(plan.files.map((f) => f.key))]);

  log(`  Deploying build ${plan.build} to the "${target.previewBranch}" preview branch`);
  const preview = await waitForDeployment(client, target.project, await client.deploy(target.project, { manifest: pagesManifest(plan), branch: target.previewBranch, headers: plan.headers, message: `${plan.build} (check)` }), log);
  const problems = await verifySite(preview.url, plan, fetchImpl, log);
  if (problems.length > 0)
    throw new Error(`The preview deployment does not serve the build: ${problems.slice(0, 5).join("; ")}`);

  return { plan, preview, previousProductionId: project.canonical_deployment?.id ?? null };
}

/**
 * Promote a staged publish: deploy the same manifest to production (no upload; the page and its assets switch in one
 * step), purge the unversioned URLs that changed and verify the live site. Returns the production deployment.
 */
export async function promotePages(client: CloudflareClient, target: PagesTarget, staged: StagedPages, log: Log, fetchImpl: typeof fetch, stateFile: string, previousState: PagesDeployState | null): Promise<PagesDeployment> {
  const { plan } = staged;
  log(`  Deploying build ${plan.build} to production ("${target.productionBranch}")`);
  const production = await waitForDeployment(client, target.project, await client.deploy(target.project, { manifest: pagesManifest(plan), branch: target.productionBranch, headers: plan.headers, message: plan.build }), log);
  await recordPagesDeployment(stateFile, previousState, stateEntry(plan, production.id), target.keepPrevious);

  const site = target.siteUrl || `https://${target.project}.pages.dev`;
  if (target.zoneId && target.siteUrl && plan.purge.length > 0) {
    const urls = plan.purge.map((path) => `${target.siteUrl.replace(/\/+$/, "")}${path}`);
    for (let i = 0; i < urls.length; i += PURGE_BATCH)
      await client.purge(target.zoneId, urls.slice(i, i + PURGE_BATCH));

    log(`  Purged ${urls.length} URL(s) from the zone's cache`);
  } else {
    log(`  No purge${target.zoneId ? "" : " (no Zone ID)"}${plan.purge.length ? "" : " needed"}`);
  }

  const problems = await verifySite(site, plan, fetchImpl, log);
  if (problems.length > 0)
    throw new Error(`${site} does not serve the new build yet: ${problems.slice(0, 5).join("; ")}. Production deployment ${production.id} is live; check the custom domain and any Cache Rules`);

  return production;
}
