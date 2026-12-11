import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ProjectPaths } from "../paths.ts";

/** What the last Full Deploy put on the Steam side of a release. */
export interface LastDeploySteam {
  /** Steamworks App ID. */
  appId: number;
  /** The depot uploaded. */
  depotId: number;
  /** The BuildID steamcmd committed, or null when the upload never completed. */
  buildId: number | null;
  /** The branch the build was set live on, "" when it was left for manual promotion. */
  branch: string;
  /** `live` (Steamworks confirmed or set it), `pending` (Steam Mobile confirmation), `uploaded` (not live, promote by hand) or `failed`. */
  status: "live" | "pending" | "uploaded" | "failed";
  /** The BuildID the branch served before this deploy (the rollback target), when Steamworks could say. */
  previousBuildId: number | null;
  /** The last line said about it. */
  message: string;
}

/** The release the server runs since the last Full Deploy, kept so later Steam uploads ship that exact build. */
export interface LastDeployRecord {
  /** Format version. */
  version: 1;
  /** The build stamp (`/status` reports it as `version`). */
  build: string;
  /** The build folder under `builds/<ident>/`. */
  buildDir: string;
  /** ISO time the server's health check passed. */
  deployedAt: string;
  /** The Steam outcome, absent when Steam was not part of the deploy. */
  steam?: LastDeploySteam;
}

/** The record's file: `builds/<ident>/.deploy/last-deploy.json`. */
export function lastDeployFile(paths: ProjectPaths): string {
  return join(paths.builds, ".deploy", "last-deploy.json");
}

/** The last deploy, or null when none was recorded or the file is unreadable. */
export async function readLastDeploy(paths: ProjectPaths): Promise<LastDeployRecord | null> {
  try {
    const parsed = JSON.parse(await readFile(lastDeployFile(paths), "utf8")) as Partial<LastDeployRecord>;
    return parsed.version === 1 && typeof parsed.build === "string" && typeof parsed.buildDir === "string" ? (parsed as LastDeployRecord) : null;
  } catch {
    return null;
  }
}

/** Write the record (the folder is created when missing). */
export async function writeLastDeploy(paths: ProjectPaths, record: LastDeployRecord): Promise<void> {
  const file = lastDeployFile(paths);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`);
}

/**
 * The deployed build's folder when it still exists with a client, so a Steam upload can ship exactly what the server
 * runs; null when nothing was deployed from this machine or the folder is gone.
 */
export async function deployedBuildDir(paths: ProjectPaths): Promise<{ record: LastDeployRecord; buildDir: string } | null> {
  const record = await readLastDeploy(paths);
  if (!record)
    return null;

  // The folder may have moved with the checkout: trust the name under the current builds folder before the stored path.
  for (const candidate of [join(paths.builds, basename(record.buildDir)), record.buildDir])
    if (existsSync(join(candidate, "client", "index.html")))
      return { record, buildDir: candidate };

  return null;
}
