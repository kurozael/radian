import { existsSync } from "node:fs";
import { chmod, cp, mkdir, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { checkAssetCase, normalizeAssetPath } from "./asset-case.ts";
import { inspectBinary } from "./binary.ts";
import { fetchNpmPackage } from "./npm-package.ts";
import { RECOMMENDED_NODE_MAJOR, SERVER_TARGETS, type ServerTarget } from "./targets.ts";
import { directoryEntries, readTarGz, writeTarGz } from "./tar.ts";

/** The project being published, as far as packaging needs it. */
export interface PublishedProject {
  /** Human-readable title. */
  title: string;
  /** Package ident, e.g. `vast`. */
  ident: string;
  /** `org.ident`. */
  fullIdent: string;
  /** The project file, copied next to the server bundle. */
  file: string;
  /** `Metadata.StartupScene`, relative to the assets folder, when the project has one. */
  startupScene: string | null;
}

/** Options for {@link packageServer}. */
export interface PackageServerOptions {
  /** The published server folder: `main.js` (from apps/server/build.mjs) and `assets/` are already in it. */
  serverDir: string;
  /** Platform to package for. */
  target: ServerTarget;
  /** The toolchain repository: node_modules, package-lock.json, apps/server/deploy templates and .cache. */
  repoRoot: string;
  /** The project. */
  project: PublishedProject;
  /** Build version stamp. */
  version: string;
  /** Account backend the start scripts, Dockerfile and unit default VAST_AUTH_ISSUER to (default {@link DEFAULT_AUTH_ISSUER}). */
  authIssuer?: string;
  /** Progress lines. */
  log?: (line: string) => void;
}

/**
 * The account backend whose game tokens published servers verify by default (docs/auth-contract.md). Production
 * servers refuse to start without an issuer, so every deploy file sets one; VAST_AUTH_ISSUER overrides it.
 */
export const DEFAULT_AUTH_ISSUER = "https://vastmmo.com";

/** One native or external package placed in the server's node_modules. */
export interface ShippedPackage {
  /** Package name. */
  name: string;
  /** Version. */
  version: string;
  /** Where it came from: the repo's node_modules (platform-independent JavaScript) or the registry (verified). */
  source: "node_modules" | "registry";
  /** Registry integrity, for verified downloads. */
  integrity?: string;
  /** What the integrity was checked against. */
  verifiedAgainst?: string[];
}

/** What {@link packageServer} produced. */
export interface PackagedServer {
  /** Packages in the server's node_modules. */
  packages: ShippedPackage[];
  /** systemd unit / Docker image / user name: `<ident>-server`. */
  serviceName: string;
  /** Files written next to main.js (start scripts and deploy files). */
  files: string[];
}

/** Errors, warnings and notes from {@link verifyServerFolder}. */
export interface VerifyReport {
  /** Problems that would stop the server from starting (or working) on the target. */
  errors: string[];
  /** Problems worth knowing about that do not block deployment. */
  warnings: string[];
  /** Facts established, e.g. the native binary's minimum glibc. */
  notes: string[];
}

/** Asset extensions the dedicated server reads; textures, meshes, audio and fonts are client-only. */
export const SERVER_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([".model", ".mat", ".prefab", ".scene", ".sound", ".json", ".item"]);

/**
 * Whether the dedicated server ships an asset (a path relative to the assets folder, forward slashes): a type it reads
 * ({@link SERVER_ASSET_EXTENSIONS}), or a file the project's `ServerAssets` patterns name. Game code that lists files on
 * the host (Vast validates a chosen portrait against `ui/characters/*.png`) needs those files present, as the engine ships
 * every file to its server. A pattern is a folder path ending in `/` (everything under it) or a path whose last part
 * may hold `*` wildcards.
 */
export function isServerAsset(path: string, patterns: readonly string[] = []): boolean {
  const dot = path.lastIndexOf(".");
  if (dot >= 0 && SERVER_ASSET_EXTENSIONS.has(path.slice(dot).toLowerCase()))
    return true;

  const lower = path.toLowerCase();
  return patterns.some((pattern) => {
    const p = pattern.toLowerCase().replace(/^\/+/, "");
    if (p.endsWith("/"))
      return lower.startsWith(p);

    const slash = p.lastIndexOf("/");
    const folder = p.slice(0, slash + 1);
    const name = new RegExp(`^${p.slice(slash + 1).split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`);
    return lower.startsWith(folder) && !lower.slice(folder.length).includes("/") && name.test(lower.slice(folder.length));
  });
}

/**
 * Packages the server bundle leaves external (apps/server/build.mjs `external`, which fails the build if anything else
 * is left out). Each is shipped from the repo's node_modules with its dependency closure; native binaries come from the
 * target's prebuilt package instead.
 */
export const SERVER_EXTERNAL_PACKAGES: readonly string[] = ["node-datachannel"];

/**
 * Files to ship per package, when the package carries more than it needs at runtime. node-datachannel publishes its
 * C++ sources and CMake files for compiling from source; worse, a `build/` folder left by a local compile would be
 * loaded in preference to the platform package - a Windows binary inside a Linux build.
 */
const PACKAGE_FILES: Readonly<Record<string, readonly string[]>> = {
  "node-datachannel": ["package.json", "LICENSE", "README.md", "dist/esm", "dist/cjs"],
};

/** Never shipped from any package: local native builds, nested installs and our own cache marker. */
const EXCLUDED_PACKAGE_ENTRIES = new Set(["build", "node_modules", ".vast-integrity"]);

/** Templates in apps/server/deploy, with the target OS each is written for. */
const DEPLOY_TEMPLATES: ReadonlyArray<{ template: string; output: (service: string) => string; platform: "linux" | "win32" }> = [
  { template: "start-server.sh", output: () => "start-server.sh", platform: "linux" },
  { template: "Dockerfile", output: () => "Dockerfile", platform: "linux" },
  { template: ".dockerignore", output: () => ".dockerignore", platform: "linux" },
  { template: "server.service", output: (service) => `${service}.service`, platform: "linux" },
  { template: "start-server.cmd", output: () => "start-server.cmd", platform: "win32" },
];

/** A name safe for systemd units, Docker images and Unix users: lowercase letters, digits and dashes. */
export function serviceName(ident: string): string {
  return `${ident.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "game"}-server`;
}

/** Read a package.json. */
async function readManifest(dir: string): Promise<{ name?: string; version?: string; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }> {
  return JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
}

/** Where Node would resolve `name` from a package at `fromDir` inside `root/node_modules`. */
function resolvePackageDir(name: string, fromDir: string, root: string): string | null {
  let dir = fromDir;
  for (;;) {
    const candidate = join(dir, "node_modules", ...name.split("/"));
    if (existsSync(join(candidate, "package.json")))
      return candidate;

    if (dir === root || dirname(dir) === dir)
      return null;

    dir = dirname(dir);
  }
}

/** Copy a package folder, restricted to `files` when given, skipping {@link EXCLUDED_PACKAGE_ENTRIES}. */
async function copyPackage(source: string, destination: string, files?: readonly string[]): Promise<void> {
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  const entries = files ?? (await readdir(source)).filter((name) => !EXCLUDED_PACKAGE_ENTRIES.has(name));
  for (const entry of entries) {
    const from = join(source, ...entry.split("/"));
    if (!existsSync(from))
      continue;

    await cp(from, join(destination, ...entry.split("/")), {
      recursive: true,
      filter: (src) => !EXCLUDED_PACKAGE_ENTRIES.has(relative(source, src).split(sep)[0]) || src === source,
    });
  }
}

/** Normalize line endings for a script or config file: LF for Unix files, CRLF for Windows batch files. */
function withLineEndings(text: string, crlf: boolean): string {
  const lf = text.replace(/\r\n?/g, "\n");
  return crlf ? lf.replace(/\n/g, "\r\n") : lf;
}

/**
 * Make a published server folder self-contained for `target`: its package.json, the project file, the external
 * JavaScript packages with their dependencies, the target's node-datachannel prebuilt binary (downloaded from the
 * registry into `.cache/native-packages` and verified against package-lock.json and the registry's integrity), and
 * the target's start script plus, for Linux, a Dockerfile, .dockerignore and example systemd unit. Nothing in it
 * resolves outside the folder afterwards.
 */
export async function packageServer(options: PackageServerOptions): Promise<PackagedServer> {
  const { serverDir, target, repoRoot, project, version } = options;
  const log = options.log ?? (() => {});
  const rootModules = join(repoRoot, "node_modules");
  const outModules = join(serverDir, "node_modules");
  const service = serviceName(project.ident);
  const packages: ShippedPackage[] = [];
  const files: string[] = [];

  await rm(outModules, { recursive: true, force: true });

  // External JavaScript packages and their dependency closure, flattened (Node finds them from server/node_modules).
  const queue = SERVER_EXTERNAL_PACKAGES.map((name) => ({ name, from: repoRoot }));
  const shipped = new Map<string, string>();
  while (queue.length > 0) {
    const { name, from } = queue.shift()!;
    const source = resolvePackageDir(name, from, repoRoot);
    if (!source)
      throw new Error(`Missing server dependency ${name} - run npm install`);

    const manifest = await readManifest(source);
    const known = shipped.get(name);
    if (known !== undefined) {
      if (known !== manifest.version)
        throw new Error(`Two versions of ${name} (${known} and ${manifest.version}) would need to ship in the flat server node_modules`);

      continue;
    }

    shipped.set(name, manifest.version ?? "");
    await copyPackage(source, join(outModules, ...name.split("/")), PACKAGE_FILES[name]);
    packages.push({ name, version: manifest.version ?? "", source: "node_modules" });
    for (const dependency of Object.keys(manifest.dependencies ?? {}))
      queue.push({ name: dependency, from: source });
  }

  // The native binary: the target's prebuilt package, pinned to the version node-datachannel itself depends on.
  const dataChannel = await readManifest(join(outModules, "node-datachannel"));
  const nativeVersion = dataChannel.optionalDependencies?.[target.dataChannelPackage];
  if (!nativeVersion)
    throw new Error(`node-datachannel ${dataChannel.version} has no prebuilt ${target.dataChannelPackage} - this target is not supported by the installed version`);

  const fetched = await fetchNpmPackage(target.dataChannelPackage, nativeVersion, {
    cacheDir: join(repoRoot, ".cache", "native-packages"),
    lockfile: join(repoRoot, "package-lock.json"),
    log,
  });
  log(`${fetched.name}@${fetched.version} verified (${fetched.integrity.slice(0, 22)}..., against ${fetched.verifiedAgainst.join(" and ")})`);
  await copyPackage(fetched.directory, join(outModules, ...fetched.name.split("/")));
  packages.push({ name: fetched.name, version: fetched.version, source: "registry", integrity: fetched.integrity, verifiedAgainst: fetched.verifiedAgainst });

  // package.json: ESM for main.js, the Node it needs, and what it was packaged for (read by npm run check:linux).
  const manifest = {
    name: service,
    version,
    private: true,
    type: "module",
    main: "main.js",
    engines: { node: `>=${RECOMMENDED_NODE_MAJOR}` },
    vast: { project: project.fullIdent, target: target.id, packages: Object.fromEntries(packages.map((p) => [p.name, p.version])) },
  };
  await writeFile(join(serverDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  await cp(project.file, join(serverDir, project.file.split(/[\\/]/).pop()!));

  const replacements: Record<string, string> = {
    TITLE: project.title.replace(/[\r\n]+/g, " "),
    SERVICE: service,
    TARGET: target.id,
    VERSION: version,
    NODE_IMAGE: target.dockerImage ?? "",
    AUTH_ISSUER: options.authIssuer ?? DEFAULT_AUTH_ISSUER,
  };

  for (const { template, output, platform } of DEPLOY_TEMPLATES) {
    if (platform !== target.platform)
      continue;

    const name = output(service);
    // systemd expands %-specifiers in unit files, so a literal % in the title must be doubled there.
    const value = (key: string) => (name.endsWith(".service") ? replacements[key]?.replace(/%/g, "%%") : replacements[key]);
    const text = (await readFile(join(repoRoot, "apps", "server", "deploy", template), "utf8")).replace(/\{\{(\w+)\}\}/g, (match, key: string) => value(key) ?? match);
    const file = join(serverDir, name);
    await writeFile(file, withLineEndings(text, name.endsWith(".cmd")));
    if (name.endsWith(".sh") && process.platform !== "win32")
      await chmod(file, 0o755);

    files.push(name);
  }

  return { packages, serviceName: service, files };
}

/** The archive's permission bits for a server folder entry: scripts executable, everything else read-only data. */
export function archiveMode(path: string, type: "file" | "directory"): number {
  return type === "directory" || path.endsWith(".sh") ? 0o755 : 0o644;
}

/**
 * Write the server folder as `<service>/...` into a .tar.gz with Unix permissions set explicitly (start scripts 0755,
 * files 0644, folders 0755), so a build made on Windows unpacks on Linux ready to run with `tar -xzf`.
 */
export async function archiveServer(serverDir: string, archiveFile: string, rootName: string): Promise<void> {
  const mtime = Math.floor(Date.now() / 1000);
  await writeTarGz(archiveFile, await directoryEntries(serverDir, rootName, archiveMode, mtime));
}

/**
 * Check a server archive from {@link archiveServer}: every entry under one `rootName/` folder with no absolute or
 * parent paths, start scripts executable, everything readable, and (when `serverDir` is given) exactly the folder's
 * files with the same sizes.
 */
export async function verifyServerArchive(archiveFile: string, rootName: string, serverDir?: string): Promise<VerifyReport> {
  const report: VerifyReport = { errors: [], warnings: [], notes: [] };
  const entries = await readTarGz(archiveFile);
  const archived = new Map<string, number>();

  for (const entry of entries) {
    if (entry.path !== rootName && !entry.path.startsWith(`${rootName}/`))
      report.errors.push(`${entry.path} is outside the archive's ${rootName}/ folder`);

    if (entry.path.startsWith("/") || entry.path.split("/").includes("..") || entry.path.includes("\\"))
      report.errors.push(`${entry.path} is not a safe relative path`);

    if (entry.type === "other")
      report.errors.push(`${entry.path} is a link or special file`);

    if (entry.type === "directory" && (entry.mode & 0o755) !== 0o755)
      report.errors.push(`${entry.path}/ has mode ${entry.mode.toString(8)}; folders need 755`);

    if (entry.type === "file") {
      const path = entry.path.slice(rootName.length + 1);
      archived.set(path, entry.data.length);
      if ((entry.mode & 0o444) !== 0o444)
        report.errors.push(`${entry.path} has mode ${entry.mode.toString(8)}; it must be readable by everyone`);

      if (path.endsWith(".sh") && (entry.mode & 0o111) !== 0o111)
        report.errors.push(`${entry.path} has mode ${entry.mode.toString(8)}; scripts need 755`);
    }
  }

  const script = entries.find((e) => e.path === `${rootName}/start-server.sh`);
  report.notes.push(`${archiveFile.split(/[\\/]/).pop()}: ${archived.size} files under ${rootName}/${script ? `, start-server.sh mode ${script.mode.toString(8)}` : ""}`);

  if (serverDir) {
    const files = await listFiles(serverDir);
    for (const file of files) {
      const size = archived.get(file);
      if (size === undefined)
        report.errors.push(`${file} is in the server folder but not in the archive`);
      else if (size !== (await stat(join(serverDir, ...file.split("/")))).size)
        report.errors.push(`${file} differs in size between the folder and the archive`);
    }

    if (archived.size !== files.length)
      report.errors.push(`the archive has ${archived.size} files, the folder ${files.length}`);
  }

  return report;
}

/** Every file under `dir`, as forward-slash relative paths. */
async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true }))
    if (entry.isFile())
      out.push(relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"));

  return out.sort();
}

/** Absolute Windows paths in shipped JavaScript: a drive letter at the start of a string literal or file URL. */
const WINDOWS_PATH_IN_CODE = /(?:["'`]|file:\/\/\/)[A-Za-z]:(?:\\\\|\\|\/)[\w .$-]/g;

/** Absolute Windows paths in JSON, where a real backslash is escaped (`C:\\x`) and `\n` is just a newline. */
const WINDOWS_PATH_IN_JSON = /(?<![\p{L}\p{N}_$])[A-Za-z]:(?:\\\\\\\\|\\\\|\/)[\w .$-]/gu;

/** Absolute Windows paths (or UNC paths) anywhere in a script or config file. */
const WINDOWS_PATH_IN_TEXT = /(?<![\p{L}\p{N}_$])(?:[A-Za-z]:(?:\\\\|\\|\/)[\w .$-]|\\\\[\w.-]+\\)/gu;

/** The forms a local folder can take inside text: native, forward-slash, JSON-escaped and file URL. */
function pathForms(path: string): string[] {
  const forward = path.split("\\").join("/");
  return [...new Set([path, forward, path.split("\\").join("\\\\"), `file:///${forward.replace(/^\//, "")}`])].filter((p) => p.length > 3);
}

/** Line number and excerpt around a match, for reports. */
function locate(text: string, index: number): string {
  const line = text.slice(0, index).split("\n").length;
  const excerpt = text.slice(Math.max(0, index - 30), index + 50).replace(/\s+/g, " ");
  return `line ${line}: ...${excerpt}...`;
}

/**
 * Statically verify a published server folder for `target` without running it: the layout and package.json, every
 * native binary's format, architecture and C library, that no other platform's binaries are inside, that every bare
 * import in main.js resolves inside the folder, Unix scripts with LF endings and a shebang, no absolute Windows paths
 * (or the build machine's folders) baked into the bundle, scripts or config, and assets that resolve with exact case.
 * `forbiddenPaths` are local folders that must not appear (the repository root, say).
 */
export async function verifyServerFolder(serverDir: string, target: ServerTarget, project: PublishedProject, forbiddenPaths: readonly string[] = []): Promise<VerifyReport> {
  const report: VerifyReport = { errors: [], warnings: [], notes: [] };
  const fail = (message: string) => report.errors.push(message);

  if (!existsSync(join(serverDir, "main.js")))
    fail("main.js is missing");

  let manifest: { type?: string; vast?: { target?: string } } = {};
  try {
    manifest = JSON.parse(await readFile(join(serverDir, "package.json"), "utf8"));
  } catch {
    fail("package.json is missing or unreadable");
  }

  if (manifest.type !== "module")
    fail('package.json must have "type": "module" for the ESM bundle');

  if (manifest.vast?.target !== target.id)
    fail(`package.json says target ${manifest.vast?.target ?? "(none)"}, expected ${target.id}`);

  const files = await listFiles(serverDir);

  // Native module packages: exactly the target's node-datachannel binary, nothing for other platforms.
  const modules = join(serverDir, "node_modules");
  const expectedNative = target.dataChannelPackage;
  for (const other of SERVER_TARGETS)
    if (other.dataChannelPackage !== expectedNative && existsSync(join(modules, ...other.dataChannelPackage.split("/"))))
      fail(`node_modules has ${other.dataChannelPackage}, a binary for ${other.id}`);

  const scope = join(modules, "@node-datachannel");
  if (existsSync(scope))
    for (const name of await readdir(scope))
      if (`@node-datachannel/${name}` !== expectedNative)
        fail(`node_modules/@node-datachannel/${name} does not belong in a ${target.id} build`);

  if (!existsSync(join(modules, ...expectedNative.split("/"), "node_datachannel.node")))
    fail(`${expectedNative}/node_datachannel.node is missing - the server cannot load WebRTC on ${target.id}`);

  if (existsSync(join(modules, "node-datachannel", "build")))
    fail("node_modules/node-datachannel/build exists; node-datachannel would load that local build instead of the target's binary");

  try {
    const dataChannel = JSON.parse(await readFile(join(modules, "node-datachannel", "package.json"), "utf8")) as { version?: string; optionalDependencies?: Record<string, string> };
    const native = JSON.parse(await readFile(join(modules, ...expectedNative.split("/"), "package.json"), "utf8")) as { version?: string; os?: string[]; cpu?: string[] };
    if (native.version !== dataChannel.optionalDependencies?.[expectedNative])
      fail(`${expectedNative} is ${native.version}, node-datachannel ${dataChannel.version} expects ${dataChannel.optionalDependencies?.[expectedNative]}`);

    if (!native.os?.includes(target.platform) || !native.cpu?.includes(target.arch))
      fail(`${expectedNative} declares os ${native.os} / cpu ${native.cpu}, not ${target.platform} / ${target.arch}`);

    report.notes.push(`node-datachannel ${dataChannel.version} with ${expectedNative} ${native.version}`);
  } catch (error) {
    fail(`node-datachannel or ${expectedNative} has no readable package.json (${error instanceof Error ? error.message : error})`);
  }

  // Every native binary in the folder: right format, architecture and C library; nothing for another OS.
  for (const file of files) {
    const full = join(serverDir, ...file.split("/"));
    const head = new Uint8Array(4);
    const handle = await open(full, "r");
    try {
      await handle.read(head, 0, 4, 0);
    } finally {
      await handle.close();
    }

    const looksNative = (head[0] === 0x7f && head[1] === 0x45) || (head[0] === 0x4d && head[1] === 0x5a) || head[0] === 0xcf || head[0] === 0xfe || head[0] === 0xca;
    if (!looksNative && !file.endsWith(".node"))
      continue;

    const info = inspectBinary(await readFile(full));
    if (info.format === "unknown") {
      if (file.endsWith(".node"))
        fail(`${file} is not a native binary`);

      continue;
    }

    if (info.format !== target.binaryFormat) {
      fail(`${file} is a ${info.format.toUpperCase()} binary; ${target.id} needs ${target.binaryFormat.toUpperCase()}`);
      continue;
    }

    if (!info.is64LittleEndian || info.machine !== target.machine) {
      fail(`${file} is built for machine 0x${info.machine.toString(16)}, ${target.id} needs 0x${target.machine.toString(16)}`);
      continue;
    }

    if (target.binaryFormat === "elf") {
      const musl = info.needed.some((lib) => lib.startsWith("libc.musl"));
      const glibc = info.needed.includes("libc.so.6");
      if (target.libc === "musl" && !musl)
        fail(`${file} links ${info.needed.join(", ") || "no libc"} - not a musl build`);
      else if (target.libc === "glibc" && !glibc)
        fail(`${file} links ${info.needed.join(", ") || "no libc"} - not a glibc build`);

      const versions = Object.entries(info.requiredVersions).map(([lib, v]) => `${lib} ${v}`);
      report.notes.push(`${file}: ELF64 ${target.arch}, needs ${info.needed.join(", ")}${versions.length ? `; minimum symbol versions ${versions.join(", ")}` : ""}`);
    } else {
      report.notes.push(`${file}: PE ${target.arch}`);
    }
  }

  // Bare imports left in the bundle must resolve inside the folder, never by walking up into a repository.
  const main = existsSync(join(serverDir, "main.js")) ? await readFile(join(serverDir, "main.js"), "utf8") : "";
  const builtins = new Set(builtinModules);
  const bare = new Set<string>();
  for (const match of main.matchAll(/(?:^|[\s;])(?:import|export)\s[^;]*?\sfrom\s*["']([^"'./][^"']*)["']|(?:^|[^\w$.])import\(\s*["']([^"'./][^"']*)["']\s*\)/gm)) {
    const specifier = match[1] ?? match[2];
    if (specifier.startsWith("node:") || builtins.has(specifier) || builtins.has(specifier.split("/")[0]))
      continue;

    bare.add(specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0]);
  }

  for (const name of bare)
    if (!existsSync(join(modules, ...name.split("/"), "package.json")))
      fail(`main.js imports ${name}, which is not in the server's node_modules`);

  report.notes.push(`main.js imports ${bare.size ? [...bare].join(", ") : "no packages"} from node_modules`);

  // Scripts and config: LF endings and a shebang for Unix; no build-machine paths anywhere.
  if (target.platform === "linux") {
    for (const file of files.filter((f) => !f.includes("/") && (f.endsWith(".sh") || f === "Dockerfile" || f === ".dockerignore" || f.endsWith(".service")))) {
      const text = await readFile(join(serverDir, file), "utf8");
      if (text.includes("\r"))
        fail(`${file} has CRLF line endings`);

      if (file.endsWith(".sh") && !/^#!(?:\/bin\/sh|\/bin\/bash|\/usr\/bin\/env (?:ba)?sh)\n/.test(text))
        fail(`${file} does not start with a #!/bin/sh or bash shebang`);
    }

    if (!files.includes("start-server.sh"))
      fail("start-server.sh is missing");

    if (files.some((f) => !f.includes("/") && /\.(?:cmd|bat|ps1|exe|dll)$/i.test(f)))
      fail("Windows scripts or executables are in a Linux build");
  } else if (!files.includes("start-server.cmd")) {
    fail("start-server.cmd is missing");
  }

  // Secrets are supplied at run time (EnvironmentFile, docker --env-file); none may ship inside a build.
  for (const file of files.filter((f) => !f.includes("/") && (/\.env$/i.test(f) || /^\.env/i.test(f))))
    fail(`${file} is in the build - secrets such as VAST_AUTH_KEY belong in the host's environment file, not the archive`);

  for (const file of files.filter((f) => !f.includes("/") && /(?:\.sh|\.cmd|\.service|Dockerfile)$/.test(f))) {
    const lines = (await readFile(join(serverDir, file), "utf8")).split(/\r?\n/);
    if (lines.some((line) => !/^\s*(?:#|rem\b)/i.test(line) && /\b(?:VAST_AUTH_KEY|GAME_SERVER_KEY)\s*=\s*[^\s"'<$%]/.test(line)))
      fail(`${file} sets VAST_AUTH_KEY to a value; pass the key through an environment file instead`);
  }

  const forbidden = forbiddenPaths.flatMap(pathForms);
  const textFiles = files.filter((f) => !f.startsWith("node_modules/") && /(?:\.js|\.json|\.sh|\.cmd|\.service|Dockerfile|\.dockerignore|\.prefab|\.scene|\.mat|\.model|\.sound|\.item)$/.test(f));
  for (const file of textFiles) {
    const text = await readFile(join(serverDir, ...file.split("/")), "utf8");
    const lower = text.toLowerCase();
    for (const path of forbidden) {
      const at = lower.indexOf(path.toLowerCase());
      if (at >= 0)
        fail(`${file} contains the build machine path ${path} (${locate(text, at)})`);
    }

    const pattern = file.endsWith(".js") ? WINDOWS_PATH_IN_CODE : /\.(?:json|prefab|scene|mat|model|sound|item)$/.test(file) ? WINDOWS_PATH_IN_JSON : WINDOWS_PATH_IN_TEXT;
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    if (match)
      fail(`${file} contains an absolute Windows path (${locate(text, match.index)})`);
  }

  const mapFile = join(serverDir, "main.js.map");
  if (existsSync(mapFile)) {
    const map = JSON.parse(await readFile(mapFile, "utf8")) as { sources?: string[]; sourceRoot?: string };
    const absolute = [map.sourceRoot ?? "", ...(map.sources ?? [])].filter((s) => /^(?:[A-Za-z]:|\/|\\\\|file:)/.test(s));
    if (absolute.length)
      fail(`main.js.map lists absolute source paths, e.g. ${absolute[0]}`);
  }

  // Assets: lowercase on disk and every reference resolving exactly, as Linux will look them up.
  const assets = await checkAssetCase(join(serverDir, "assets"), { extensions: SERVER_ASSET_EXTENSIONS });
  for (const name of assets.uppercaseNames)
    fail(`assets/${name} is not lowercase; the runtime asks for lowercase paths, so Linux will not find it`);

  for (const problem of assets.caseMismatches)
    fail(`assets/${problem.from} references ${problem.reference}, which only exists as ${problem.actual}`);

  for (const file of assets.unreadable)
    report.warnings.push(`assets/${file} is not valid JSON`);

  if (assets.missing.length)
    report.warnings.push(`${assets.missing.length} asset reference(s) point at files that do not exist on any platform, e.g. ${assets.missing.slice(0, 3).map((m) => `${m.reference} (in ${m.from})`).join("; ")}`);

  report.notes.push(`assets: ${assets.files} files, ${assets.references} references in ${assets.scanned} JSON assets checked for exact case`);

  if (project.startupScene) {
    const scene = normalizeAssetPath(project.startupScene);
    if (!files.includes(`assets/${scene}`))
      fail(`the startup scene ${project.startupScene} is not at assets/${scene} with exact case`);
  }

  const projectFile = project.file.split(/[\\/]/).pop()!;
  if (!files.includes(projectFile))
    fail(`${projectFile} is missing`);

  if (existsSync(join(serverDir, "main.js")) && (await stat(join(serverDir, "main.js"))).size === 0)
    fail("main.js is empty");

  return report;
}
