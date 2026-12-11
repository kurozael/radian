import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { ProjectPaths } from "../paths.ts";
import { registerSettingsAction } from "../settings/actions.ts";
import { settingsStore } from "../settings/publish.ts";
import { CloudflareClient } from "./cloudflare-api.ts";
import { checkCloudflare } from "./cloudflare-setup.ts";
import { desktopDownloadUrlOf, desktopPublishSteps } from "./desktop-publish.ts";
import { checkMicrosoftStoreSetup, msStorePublishSteps } from "./msstore-publish.ts";
import { checkSteamLogin, checkSteamSetup, depotIdForPlatform, steamPublishSteps } from "./steam-publish.ts";
import { checkSetup, deploySteps, destinationOf, getDeployJob, hostSetupSteps, latestClientBuild, listDeployJobs, manualSteps, siteOf, spawnCommand, startCloudflarePublish, startDeploy, startDesktopPublish, startMsStorePublish, startSteamPublish } from "./deploy.ts";
import { scanHostKeys, type ScannedKey } from "./host-keys.ts";
import { deployedBuildDir } from "./last-deploy.ts";
import { CLOUDFLARE_SETTINGS, DEPLOY_SETTINGS, MSSTORE_SETTINGS, STEAM_SETTINGS, readDeploySettings, readSecret } from "./settings.ts";

/** Summarize checks as a settings test result. */
function summarize(checks: Array<{ ok: boolean | null; label: string; detail: string }>) {
  const failed = checks.filter((c) => c.ok === false).length;
  return { ok: failed === 0, status: 0, message: failed === 0 ? `All ${checks.filter((c) => c.ok).length} checks passed` : `${failed} of ${checks.filter((c) => c.ok !== null).length} checks need a fix`, checks };
}

registerSettingsAction("deploy.check-setup", async (paths) => summarize(await checkSetup(paths)));

registerSettingsAction("deploy.steam-check", async (paths) => {
  const settings = await readDeploySettings(paths);
  const checks = checkSteamSetup(settings.steam, latestClientBuild(paths));
  // The cached login is what a deploy's steamcmd upload needs: check it the way the upload would, uploading nothing.
  if (checks.find((c) => c.label === "steamcmd")?.ok) {
    const buildUsername = process.env.STEAM_BUILD_USERNAME || (await readSecret(paths, STEAM_SETTINGS, "buildUsername"));
    checks.push(await checkSteamLogin({ steam: settings.steam, buildUsername, command: spawnCommand(paths.root) }));
  }

  return summarize(checks);
});

registerSettingsAction("deploy.msstore-check", async (paths) => {
  const settings = await readDeploySettings(paths);
  if (!settings.msstore)
    return { ok: false, status: 0, message: "Microsoft Store settings unavailable." };
  const clientSecret = process.env.MSSTORE_CLIENT_SECRET || (await readSecret(paths, MSSTORE_SETTINGS, "clientSecret"));
  return summarize(await checkMicrosoftStoreSetup(paths, settings.msstore, latestClientBuild(paths), { clientSecret, verifyApi: true }));
});

registerSettingsAction("deploy.cloudflare-token", async (paths) => {
  const settings = await readDeploySettings(paths);
  const token = process.env.CLOUDFLARE_API_TOKEN || (await readSecret(paths, CLOUDFLARE_SETTINGS, "apiToken"));
  if (!token)
    return { ok: false, status: 0, message: "Paste the API token first (and save)." };

  const cf = settings.cloudflare;
  const client = new CloudflareClient({ token, accountId: cf.accountId });
  return summarize(await checkCloudflare(client, { accountId: cf.accountId, target: cf.target, workerName: cf.workerName, pagesProject: cf.project, customDomain: cf.customDomain, signalingHost: settings.host.signalingHost, desktopDomain: cf.desktopDomain, desktopBucket: cf.desktopBucket }));
});

/** The build folder a dialog names by version: one folder name under `builds/<ident>/`, never a path. */
function buildFolder(paths: ProjectPaths, build: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(build) || build === "." || build === "..")
    throw new Error(`Not a build name: ${build}`);

  const dir = join(paths.builds, build);
  if (!existsSync(join(dir, "client", "index.html")))
    throw new Error(`${build} is not a published build with a client under ${paths.builds}`);

  return dir;
}

/** Keys offered by the last scan of each host, so Trust only pins a key the server really offered. */
const scanned = new Map<string, ScannedKey[]>();

/** Requests must name this machine, like the Project Settings routes. */
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

/** Send JSON. */
function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

/** A JSON request body. */
async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req)
    chunks.push(chunk as Buffer);

  const text = Buffer.concat(chunks).toString();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

/**
 * Cloudflare publish and Deploy routes under `/api/deploy`: start a job, poll it, and read the plan the confirmation
 * dialog shows. Like Project Settings they only answer the editor on this machine (Host header and the
 * `X-Vast-Editor` header a cross-site page cannot send). Returns false for other paths.
 */
export async function handleDeployRoute(paths: ProjectPaths, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith("/api/deploy"))
    return false;

  const origin = req.headers.origin;
  if (!LOCAL_HOST.test(req.headers.host ?? "") || req.headers["x-vast-editor"] !== "1" || (origin && !LOCAL_HOST.test(origin.replace(/^https?:\/\//, "")))) {
    send(res, 403, { error: "Deploy is only served to the editor on this machine" });
    return true;
  }

  try {
    switch (`${req.method} ${url.pathname}`) {
      case "GET /api/deploy/plan": {
        const settings = await readDeploySettings(paths);
        const latest = latestClientBuild(paths);
        const deployed = await deployedBuildDir(paths);
        send(res, 200, {
          steps: deploySteps(settings),
          host: settings.host.sshHost,
          signalingHost: settings.host.signalingHost,
          runChecks: settings.host.runChecks,
          site: siteOf(settings.cloudflare),
          customDomain: settings.cloudflare.customDomain,
          setup: hostSetupSteps(settings.host),
          manual: await manualSteps(paths, settings),
          target: settings.cloudflare.target,
          project: settings.cloudflare.target === "workers" ? settings.cloudflare.workerName : settings.cloudflare.project,
          destination: destinationOf(settings.cloudflare),
          hasAccount: !!settings.cloudflare.accountId,
          hasToken: settings.hasToken,
          hostKeys: settings.host.hostKeys.length,
          countdown: settings.host.countdownSeconds,
          latestBuild: latest ? latest.split(/[\\/]/).pop() : null,
          publishDesktopOnDeploy: settings.cloudflare.publishDesktopOnDeploy,
          desktopBucket: settings.cloudflare.desktopBucket,
          desktopDomain: settings.cloudflare.desktopDomain,
          desktopDownloadUrl: desktopDownloadUrlOf(settings.cloudflare),
          desktopSteps: desktopPublishSteps(settings.cloudflare, siteOf(settings.cloudflare)),
          steamAppId: settings.steam.appId,
          steamDepotId: depotIdForPlatform(settings.steam),
          steamBranch: settings.steam.branch,
          steamHasBuildUsername: settings.steam.hasBuildUsername,
          steamHasPublisherApiKey: settings.steam.hasPublisherApiKey,
          steamPublishOnDeploy: settings.steam.publishOnDeploy,
          steamPromoteLiveOnDeploy: settings.steam.promoteLiveOnDeploy,
          steamPromoteLiveSteamId: settings.steam.promoteLiveSteamId,
          steamSteps: steamPublishSteps(settings.steam),
          msStoreApplicationId: settings.msstore?.applicationId ?? "",
          msStoreIdentityName: settings.msstore?.identityName ?? "",
          msStorePublisher: settings.msstore?.publisher ?? "",
          msStorePublisherDisplayName: settings.msstore?.publisherDisplayName ?? "",
          msStoreHasEntraApp: Boolean(settings.msstore?.tenantId && settings.msstore?.clientId),
          msStoreHasClientSecret: Boolean(settings.msstore?.hasClientSecret),
          msStoreFlightId: settings.msstore?.flightId ?? "",
          msStorePublishOnDeploy: Boolean(settings.msstore?.publishOnDeploy),
          msStoreCommitOnDeploy: Boolean(settings.msstore?.commitSubmissionOnDeploy),
          msStoreSteps: settings.msstore ? msStorePublishSteps(settings.msstore) : [],
        });
        return true;
      }

      case "POST /api/deploy/host-key/scan": {
        const settings = await readDeploySettings(paths);
        if (!settings.host.sshHost)
          throw new Error("Set Project Settings > Game Server Host > SSH Login first");

        const result = await scanHostKeys(settings.host.sshHost, settings.host.sshPort);
        scanned.set(settings.host.sshHost, result.keys);
        send(res, 200, result);
        return true;
      }

      case "POST /api/deploy/host-key/trust": {
        const body = await readJson(req);
        const settings = await readDeploySettings(paths);
        const key = (scanned.get(settings.host.sshHost) ?? []).find((k) => k.line === body.line);
        if (!key)
          throw new Error("Scan the host key again: only a key the server just offered can be trusted");

        await settingsStore(paths).save({ [DEPLOY_SETTINGS]: { values: { hostKeys: [...new Set([...settings.host.hostKeys, key.line])] } } });
        send(res, 200, { trusted: key.line, fingerprint: key.fingerprint });
        return true;
      }

      case "POST /api/deploy": {
        const body = await readJson(req);
        const { job } = startDeploy(paths, {
          dryRun: body.dryRun === true,
          includeSteam: typeof body.includeSteam === "boolean" ? body.includeSteam : undefined,
          promoteSteamLive: typeof body.promoteSteamLive === "boolean" ? body.promoteSteamLive : undefined,
          branch: typeof body.branch === "string" ? body.branch : undefined,
          includeMsStore: typeof body.includeMsStore === "boolean" ? body.includeMsStore : undefined,
          commitMsStore: typeof body.commitMsStore === "boolean" ? body.commitMsStore : undefined,
          msStoreFlightId: typeof body.msStoreFlightId === "string" ? body.msStoreFlightId : undefined,
        });
        send(res, 200, job);
        return true;
      }

      case "POST /api/deploy/cloudflare": {
        const body = await readJson(req);
        const { job } = startCloudflarePublish(paths, { dryRun: body.dryRun === true });
        send(res, 200, job);
        return true;
      }

      case "POST /api/deploy/desktop": {
        const body = await readJson(req);
        const { job } = startDesktopPublish(paths, { dryRun: body.dryRun === true });
        send(res, 200, job);
        return true;
      }

      case "POST /api/deploy/steam": {
        const body = await readJson(req);
        const { job } = startSteamPublish(paths, {
          dryRun: body.dryRun === true,
          buildDir: typeof body.build === "string" && body.build ? buildFolder(paths, body.build) : undefined,
          freshBuild: body.freshBuild === true,
          promoteSteamLive: typeof body.promoteSteamLive === "boolean" ? body.promoteSteamLive : undefined,
          branch: typeof body.branch === "string" ? body.branch : undefined,
        });
        send(res, 200, job);
        return true;
      }

      case "POST /api/deploy/msstore": {
        const body = await readJson(req);
        const { job } = startMsStorePublish(paths, {
          dryRun: body.dryRun === true,
          commitMsStore: typeof body.commitMsStore === "boolean" ? body.commitMsStore : undefined,
          msStoreFlightId: typeof body.msStoreFlightId === "string" ? body.msStoreFlightId : undefined,
        });
        send(res, 200, job);
        return true;
      }

      case "POST /api/deploy/check": {
        send(res, 200, summarize(await checkSetup(paths)));
        return true;
      }

      case "GET /api/deploy/jobs": {
        send(res, 200, { jobs: listDeployJobs() });
        return true;
      }

      case "GET /api/deploy": {
        const job = getDeployJob(url.searchParams.get("id") ?? "");
        send(res, job ? 200 : 404, job ?? { error: "Unknown job" });
        return true;
      }

      default:
        send(res, 404, { error: "Unknown deploy route" });
        return true;
    }
  } catch (error) {
    send(res, 409, { error: error instanceof Error ? error.message : String(error) });
    return true;
  }
}
