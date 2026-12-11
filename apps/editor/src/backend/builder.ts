import { spawn } from "node:child_process";
import { chmod, cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  DEFAULT_SERVER_TARGET,
  isServerAsset,
  SERVER_TARGETS,
  archiveServer,
  isRuntimeAsset,
  packageServer,
  serverAssetIndex,
  serverTarget,
  verifyServerArchive,
  verifyServerFolder,
  type PublishedProject,
  type ServerTargetId,
  type ShippedPackage,
} from "@radianengine/server/publish";
import { finalizeClientBuild } from "@radianengine/build";
import type { ProjectPaths } from "./paths.ts";
import { findSecretsInFolder, publishSettings, settingsStore } from "./settings/publish.ts";

/** One line of build output. */
export interface BuildLogLine {
  /** When it was written (ms since epoch). */
  time: number;
  /** Severity. */
  level: "info" | "error";
  /** The line. */
  text: string;
}

/** The state of a publish job, polled by the editor UI. */
export interface BuildJob {
  /** Job id (the version stamp). */
  id: string;
  /** Version stamp, e.g. 2026.11.30-141500. */
  version: string;
  /** Project being published, `org.ident`. */
  project: string;
  /** Platform the dedicated server is packaged for. */
  target: ServerTargetId;
  /** Progress. */
  status: "running" | "succeeded" | "failed";
  /** Start time (ms since epoch). */
  startedAt: number;
  /** End time (ms since epoch). */
  finishedAt?: number;
  /** Build output so far. */
  log: BuildLogLine[];
  /** Absolute output folder. */
  outputDir: string;
  /** The server archive for Linux targets, once written. */
  archive?: string;
}

/** Written to `builds/<ident>/<version>/build.json`. */
export interface BuildManifest {
  /** Version stamp. */
  version: string;
  /** Project title. */
  title: string;
  /** Project `org.ident`. */
  project: string;
  /** Platform the dedicated server is packaged for. */
  target: ServerTargetId;
  /** ISO creation time. */
  createdAt: string;
  /** Commit the build was made from. */
  gitCommit: string | null;
  /** Client bundle size (zero for a server-only publish). */
  client: { files: number; bytes: number };
  /** Server bundle size. */
  server: { files: number; bytes: number };
  /** Packages in the server's node_modules, with how the native ones were verified. */
  serverPackages: ShippedPackage[];
  /** The server archive (`<service>-<version>-<target>.tar.gz`) for Linux targets, relative to the build folder. */
  serverArchive: string | null;
}

/** What to publish. */
export interface BuildOptions {
  /** Platform for the dedicated server (default linux-x64). */
  target?: string;
  /** Skip the browser client (and its texture/mesh compile): only the dedicated server is built. */
  serverOnly?: boolean;
  /** Skip the dedicated server: only the browser client is built (testing a client build, measuring its loading). */
  clientOnly?: boolean;
  /** Called with every log line as it is written (the CLI streams them). */
  onLog?: (line: BuildLogLine) => void;
}

/** The targets Publish offers, for the editor UI. */
export interface BuildTargetList {
  /** Every target, the default first. */
  targets: Array<{ id: ServerTargetId; label: string }>;
  /** The target used when none is chosen. */
  defaultTarget: ServerTargetId;
}

/** Publish jobs started by this editor process. */
const jobs = new Map<string, BuildJob>();

/** Log callbacks of running jobs. */
const listeners = new Map<string, (line: BuildLogLine) => void>();

/** A publish job by id. */
export function getBuildJob(id: string): BuildJob | undefined {
  return jobs.get(id);
}

/** The platforms the dedicated server can be published for. */
export function buildTargets(): BuildTargetList {
  return { targets: SERVER_TARGETS.map((t) => ({ id: t.id, label: t.label })), defaultTarget: DEFAULT_SERVER_TARGET };
}

/** A sortable, human-readable version stamp: 2026.11.30-1415. */
function makeVersion(): string {
  const d = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}.${two(d.getMonth() + 1)}.${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
}

/** Append a line to a job's log and hand it to the job's listener. */
function write(job: BuildJob, level: BuildLogLine["level"], text: string): void {
  const line = { time: Date.now(), level, text };
  job.log.push(line);
  listeners.get(job.id)?.(line);
}

/** Quote one argument for cmd.exe; Windows needs the shell to run `npm.cmd`, and the shell splits on spaces. */
function quoteForCmd(arg: string): string {
  return /^[\w@./:=+\\-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`;
}

/** Run a command for a job, streaming its output into the job log. `env` is added to the process environment. */
function run(job: BuildJob, command: string, args: string[], cwd: string, env: Record<string, string> = {}): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    write(job, "info", `> ${command} ${args.join(" ")}`);
    const options = { cwd, env: { ...process.env, FORCE_COLOR: "0", ...env } };
    const child = process.platform === "win32" ? spawn([command, ...args].map(quoteForCmd).join(" "), { ...options, shell: true }) : spawn(command, args, options);

    const pipe = (level: BuildLogLine["level"]) => (chunk: Buffer) => {
      for (const line of chunk.toString().split(/\r?\n/))
        if (line.trim()) write(job, level, line);
    };

    // Build tools (esbuild, npm) write normal progress to stderr; only a failing exit code is an error.
    child.stdout.on("data", pipe("info"));
    child.stderr.on("data", pipe("info"));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolvePromise() : reject(new Error(`${command} ${args.join(" ")} exited with ${code}`))));
  });
}

/** File count and total size of a folder tree. */
async function folderStats(dir: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  if (!existsSync(dir))
    return { files, bytes };

  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile())
      continue;

    files++;
    bytes += (await stat(join(entry.parentPath, entry.name))).size;
  }

  return { files, bytes };
}

/** HEAD commit of the repository, read without spawning git. */
async function gitCommit(root: string): Promise<string | null> {
  try {
    const head = (await readFile(join(root, ".git", "HEAD"), "utf8")).trim();
    if (!head.startsWith("ref: "))
      return head;

    const ref = join(root, ".git", head.slice(5));
    return existsSync(ref) ? (await readFile(ref, "utf8")).trim() : null;
  } catch {
    return null;
  }
}

/** A new job for the open project, registered so the UI can poll it. */
function createJob(paths: ProjectPaths, options: BuildOptions): BuildJob {
  const target = serverTarget(options.target ?? DEFAULT_SERVER_TARGET);
  const version = makeVersion();
  const { project } = paths;
  const job: BuildJob = { id: version, version, project: `${project.org}.${project.ident}`, target: target.id, status: "running", startedAt: Date.now(), log: [], outputDir: join(paths.builds, version) };
  jobs.set(job.id, job);
  if (options.onLog)
    listeners.set(job.id, options.onLog);

  return job;
}

/** Drops the importer's `source` (the engine folder it imported from) from a published asset manifest, if present. */
async function stripImportSource(manifestPath: string): Promise<void> {
  if (!existsSync(manifestPath))
    return;

  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
  if (!("source" in manifest))
    return;

  delete manifest.source;
  await writeFile(manifestPath, JSON.stringify(manifest));
}

/** The publish steps for one job; records success or failure on the job rather than throwing. */
async function runBuild(job: BuildJob, paths: ProjectPaths, options: BuildOptions): Promise<void> {
  const { project } = paths;
  const { outputDir, version } = job;
  const target = serverTarget(job.target);
  const projectEnv = { VAST_PROJECT: project.file };
  const info = (text: string) => write(job, "info", text);

  try {
    await mkdir(outputDir, { recursive: true });

    // Public project settings only: the client build's VITE_* values, the server's issuer and server.env.example.
    const settings = await publishSettings(paths);
    for (const note of settings.notes)
      info(note);

    if (!options.serverOnly) {
      info(`Building the ${project.title} client`);
      await run(job, "npm", ["run", "build", "-w", "@radianengine/client", "--", "--outDir", join(outputDir, "client"), "--emptyOutDir"], paths.root, { ...projectEnv, ...settings.clientEnv, VAST_BUILD_VERSION: version });

      const clientAssets = join(outputDir, "client", "assets");
      if (!existsSync(join(clientAssets, "manifest.json"))) {
        info("Copying client assets");
        await cp(paths.assets, clientAssets, {
          recursive: true,
          filter: (src) => {
            const path = relative(paths.assets, src).split(sep).join("/");
            return !path.split("/").some((part) => part.startsWith(".")) && !src.endsWith(".hlsl") && !src.endsWith(".shader");
          },
        });
      }

      // The asset index stays (the client lists assets from it), without the importer's record of the engine folder.
      await stripImportSource(join(clientAssets, "manifest.json"));

      // GPU-ready textures (Basis KTX2) and meshes (meshopt GLB) into client/assets/_compiled with their manifest.
      // Incremental: only sources without a cached output (.cache/compiled, keyed by content hash) are encoded.
      info("Compiling client textures and meshes");
      await run(job, "npm", ["run", "compile:assets", "--", "--out", clientAssets], paths.root, projectEnv);

      // Cache-safe loading: content hashes in the asset manifest, the boot and language packs, the boot config, the
      // service worker, cache rules and precompressed files.
      info("Packing and hashing the client for caching");
      // The policy's connect-src: every URL the build was given (the account backend) and the project's servers.
      await finalizeClientBuild({ clientDir: join(outputDir, "client"), project, version, log: info, connect: Object.values(settings.clientEnv) });
    }

    if (options.clientOnly) {
      await writeFile(join(outputDir, "build.json"), `${JSON.stringify({ version, title: project.title, project: job.project, target: target.id, createdAt: new Date().toISOString(), gitCommit: await gitCommit(paths.root), client: await folderStats(join(outputDir, "client")), server: { files: 0, bytes: 0 }, serverPackages: [], serverArchive: null } satisfies BuildManifest, null, 2)}
`);
      info(`Published the ${project.title} client ${version}`);
      job.status = "succeeded";
      return;
    }

    info(`Building the ${project.title} dedicated server for ${target.id}`);
    const serverDir = join(outputDir, "server");
    await run(job, "npm", ["run", "build", "-w", "@radianengine/server", "--", "--outfile", join(serverDir, "main.js")], paths.root, projectEnv);
    if (!existsSync(join(serverDir, "main.js")))
      throw new Error("The server build produced no main.js");

    // Only what the server loads: no textures, meshes or audio, and no importer bookkeeping (the root manifest.json
    // records the importing machine's engine folder; .import-report.json and other dotfiles are reports).
    info("Copying server assets");
    // The project's own extra server files (vast.project.json `ServerAssets`), beside the types the server always reads.
    const serverAssetPatterns = Array.isArray(project.json.ServerAssets) ? (project.json.ServerAssets as unknown[]).filter((p): p is string => typeof p === "string") : [];
    await cp(paths.assets, join(serverDir, "assets"), {
      recursive: true,
      filter: async (src) => {
        const path = relative(paths.assets, src).split(sep).join("/");
        if (path === "")
          return true;

        if (!isRuntimeAsset(path))
          return false;

        if ((await stat(src)).isDirectory())
          return true;

        return isServerAsset(path, serverAssetPatterns);
      },
    });

    // The index of every asset, the ones left out above included: the server finds its phrase files and the folders
    // ported code lists (character portraits) through it, as the browser does through the client's manifest.
    await writeFile(join(serverDir, "assets", "manifest.json"), await serverAssetIndex(paths.assets));

    // Self-contained: package.json, the external packages and the target's native WebRTC binary (fetched and verified),
    // the project file and the target's start script and deploy files. Nothing resolves outside server/ afterwards.
    const meta = (project.json.Metadata ?? {}) as Record<string, unknown>;
    const published: PublishedProject = {
      title: project.title,
      ident: project.ident,
      fullIdent: job.project,
      file: project.file,
      startupScene: typeof meta.StartupScene === "string" && meta.StartupScene ? meta.StartupScene : null,
    };
    info(`Packaging the server for ${target.label} (${target.id})`);
    const packaged = await packageServer({ serverDir, target, repoRoot: paths.root, project: published, version, authIssuer: settings.authIssuer, log: info });
    if (settings.serverEnvExample) {
      await writeFile(join(serverDir, "server.env.example"), settings.serverEnvExample);
      info(`Wrote server.env.example (secrets as placeholders): copy it to server.env next to start-server.sh or /etc/${packaged.serviceName}/${packaged.serviceName}.env (mode 600) and fill in the secrets, or use Project Settings > Export Server Environment`);
    }

    const report = await verifyServerFolder(serverDir, target, published, [paths.root]);
    for (const note of report.notes)
      info(`  ${note}`);

    for (const warning of report.warnings)
      info(`  Warning: ${warning}`);

    if (report.errors.length > 0) {
      for (const error of report.errors)
        write(job, "error", `  ${error}`);

      throw new Error(`The ${target.id} server failed ${report.errors.length} check(s)`);
    }

    // Thin launchers at the top of the build that run the server folder's own start script.
    if (target.platform === "linux") {
      const launcher = join(outputDir, "start-server.sh");
      await writeFile(launcher, `#!/bin/sh\nexec /bin/sh "$(dirname "$0")/server/start-server.sh" "$@"\n`);
      if (process.platform !== "win32")
        await chmod(launcher, 0o755);
    } else {
      await writeFile(join(outputDir, "start-server.cmd"), `@echo off\r\ncall "%~dp0server\\start-server.cmd" %*\r\n`);
    }

    // Secrets live only in the editor's per-user store; refuse a build that somehow carries one.
    const leaks = await findSecretsInFolder(outputDir, await settingsStore(paths).allSecretValues());
    if (leaks.length > 0) {
      for (const leak of leaks)
        write(job, "error", `  ${leak} contains a project secret`);

      throw new Error(`The build contains project secrets in ${leaks.length} file(s)`);
    }

    info("Checked the build for project secrets: none found");

    let serverArchive: string | null = null;
    if (target.platform === "linux") {
      serverArchive = `${packaged.serviceName}-${version}-${target.id}.tar.gz`;
      const archive = join(outputDir, serverArchive);
      info(`Archiving the server as ${serverArchive} (Unix permissions kept)`);
      await rm(archive, { force: true });
      await archiveServer(serverDir, archive, packaged.serviceName);
      const archiveReport = await verifyServerArchive(archive, packaged.serviceName, serverDir);
      for (const note of archiveReport.notes)
        info(`  ${note}`);

      if (archiveReport.errors.length > 0) {
        for (const error of archiveReport.errors)
          write(job, "error", `  ${error}`);

        throw new Error(`${serverArchive} failed ${archiveReport.errors.length} check(s)`);
      }

      job.archive = archive;
    }

    const manifest: BuildManifest = {
      version,
      title: project.title,
      project: job.project,
      target: target.id,
      createdAt: new Date().toISOString(),
      gitCommit: await gitCommit(paths.root),
      client: await folderStats(join(outputDir, "client")),
      server: await folderStats(serverDir),
      serverPackages: packaged.packages,
      serverArchive,
    };

    await writeFile(join(outputDir, "build.json"), `${JSON.stringify(manifest, null, 2)}\n`);

    info(`Published ${project.title} ${version} for ${target.id} - ${options.serverOnly ? "server only" : `client ${manifest.client.files} files`}, server ${manifest.server.files} files`);
    job.status = "succeeded";
  } catch (error) {
    write(job, "error", error instanceof Error ? error.message : String(error));
    job.status = "failed";
  } finally {
    job.finishedAt = Date.now();
    listeners.delete(job.id);
  }
}

/**
 * Publish the open project: bundle the browser client with the project's shared and client code, bundle the
 * dedicated server with its shared and server code, copy the assets each side needs, package the server for the
 * target platform (native binary, start script, deploy files and, for Linux, a .tar.gz), verify it and write a
 * manifest into `builds/<ident>/<version>/`. Returns immediately; poll {@link getBuildJob} for progress.
 */
export function startBuild(paths: ProjectPaths, options: BuildOptions = {}): BuildJob {
  const job = createJob(paths, options);
  void runBuild(job, paths, options);
  return job;
}

/** {@link startBuild}, resolving with the finished job (for the command line). */
export async function publish(paths: ProjectPaths, options: BuildOptions = {}): Promise<BuildJob> {
  const job = createJob(paths, options);
  await runBuild(job, paths, options);
  return job;
}

/** Every published build of the open project, newest first. */
export async function listBuilds(paths: ProjectPaths): Promise<BuildManifest[]> {
  if (!existsSync(paths.builds))
    return [];

  const result: BuildManifest[] = [];
  for (const entry of await readdir(paths.builds, { withFileTypes: true })) {
    const manifestPath = join(paths.builds, entry.name, "build.json");
    if (entry.isDirectory() && existsSync(manifestPath))
      result.push(JSON.parse(await readFile(manifestPath, "utf8")) as BuildManifest);
  }

  return result.sort((a, b) => b.version.localeCompare(a.version));
}
