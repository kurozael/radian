import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readTarGz } from "./tar.ts";

/** A registry package downloaded, verified and unpacked into the cache. */
export interface FetchedPackage {
  /** Package name, e.g. `@node-datachannel/linux-x64-gnu`. */
  name: string;
  /** Exact version. */
  version: string;
  /** The verified Subresource Integrity string (`sha512-...`). */
  integrity: string;
  /** Where the integrity was checked against: the lockfile, the registry, or both. */
  verifiedAgainst: string[];
  /** The cached tarball. */
  tarball: string;
  /** The unpacked package folder (the tarball's `package/`). */
  directory: string;
}

/** Options for {@link fetchNpmPackage}. */
export interface FetchPackageOptions {
  /** Cache folder for tarballs and unpacked packages (e.g. `<repo>/.cache/native-packages`). */
  cacheDir: string;
  /** package-lock.json whose recorded integrity the tarball must match, when it lists the package. */
  lockfile?: string;
  /** Progress lines. */
  log?: (line: string) => void;
}

/** Marker written into an unpacked package recording the tarball integrity it came from. */
const UNPACKED_MARKER = ".vast-integrity";

/** SHA-512 Subresource Integrity string of `bytes`, as npm writes it. */
export function sha512Integrity(bytes: Uint8Array): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** The sha512 entries of an SRI string (which may list several hashes). */
function sha512Entries(integrity: string): string[] {
  return integrity.split(/\s+/).filter((part) => part.startsWith("sha512-"));
}

/** Whether `actual` (one sha512 SRI) is among the hashes `expected` allows. */
function integrityMatches(actual: string, expected: string): boolean {
  return sha512Entries(expected).includes(actual);
}

/** The integrity package-lock.json records for `name@version`, or null when it does not list that version. */
export async function lockfileIntegrity(lockfile: string, name: string, version: string): Promise<string | null> {
  if (!existsSync(lockfile))
    return null;

  const lock = JSON.parse(await readFile(lockfile, "utf8")) as { packages?: Record<string, { version?: string; integrity?: string }> };
  for (const [path, entry] of Object.entries(lock.packages ?? {}))
    if ((path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`)) && entry.version === version && entry.integrity)
      return entry.integrity;

  return null;
}

/** Quote one argument for cmd.exe, which `npm.cmd` needs on Windows. */
function quoteForCmd(arg: string): string {
  return /^[\w@./:=+-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`;
}

/**
 * Run npm and return its stdout. Uses the npm that launched this process when there is one (npm scripts set
 * `npm_execpath`), so the user's registry, proxy and auth configuration apply; otherwise `npm` from PATH.
 */
function runNpm(args: string[], cwd: string): Promise<string> {
  const execPath = process.env.npm_execpath;
  const viaNode = execPath && /npm-cli\.[cm]?js$/.test(execPath);
  const child = viaNode
    ? spawn(process.execPath, [execPath, ...args], { cwd })
    : process.platform === "win32"
      ? spawn(["npm", ...args].map(quoteForCmd).join(" "), { cwd, shell: true })
      : spawn("npm", args, { cwd });

  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(stdout) : reject(new Error(`npm ${args.join(" ")} exited with ${code}: ${stderr.trim().split(/\r?\n/).slice(-5).join(" | ")}`))));
  });
}

/** The integrity the registry publishes for `name@version` (`npm view <spec> dist.integrity`). */
export async function registryIntegrity(name: string, version: string, cwd: string): Promise<string> {
  const integrity = (await runNpm(["view", `${name}@${version}`, "dist.integrity"], cwd)).trim();
  if (!integrity.startsWith("sha512-"))
    throw new Error(`The registry returned no sha512 integrity for ${name}@${version} (got "${integrity}")`);

  return integrity;
}

/** Unpack a verified npm tarball's `package/` folder into `target`, refusing anything that would escape it. */
async function unpack(tarball: string, target: string): Promise<void> {
  for (const entry of await readTarGz(tarball)) {
    if (!entry.path.startsWith("package/") || entry.path.split("/").some((part) => part === ".." || part === "") || entry.path.includes("\\"))
      throw new Error(`${tarball} contains an unexpected path: ${entry.path}`);

    const relative = entry.path.slice("package/".length);
    const destination = join(target, ...relative.split("/"));
    if (entry.type === "directory") {
      await mkdir(destination, { recursive: true });
    } else if (entry.type === "file") {
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, entry.data, { mode: entry.mode & 0o111 ? 0o755 : 0o644 });
    } else {
      throw new Error(`${tarball} contains a link or special file: ${entry.path}`);
    }
  }
}

/**
 * Fetch `name@version` from the npm registry into the cache, verify it and unpack it. A cached tarball is reused; it
 * is checked against package-lock.json's recorded integrity (when the lockfile lists that version) on every call, and
 * a fresh download is also checked against the integrity the registry publishes, so a tampered cache, mirror or
 * lockfile fails the build instead of shipping. `npm pack` does the download, honouring the user's npm configuration.
 */
export async function fetchNpmPackage(name: string, version: string, options: FetchPackageOptions): Promise<FetchedPackage> {
  const { cacheDir } = options;
  const log = options.log ?? (() => {});
  const key = `${name.replace(/^@/, "").replace(/\//g, "+")}-${version}`;
  const tarball = join(cacheDir, `${key}.tgz`);
  const recorded = `${tarball}.integrity`;
  const directory = join(cacheDir, key);
  await mkdir(cacheDir, { recursive: true });

  const fromLock = options.lockfile ? await lockfileIntegrity(options.lockfile, name, version) : null;
  const verifiedAgainst: string[] = [];
  let expected: string;

  if (!existsSync(tarball)) {
    log(`Downloading ${name}@${version}`);
    const fromRegistry = await registryIntegrity(name, version, cacheDir);
    if (fromLock && !sha512Entries(fromLock).some((hash) => integrityMatches(hash, fromRegistry)))
      throw new Error(`${name}@${version}: package-lock.json integrity ${fromLock} does not match the registry's ${fromRegistry}`);

    // Download into a private folder first so a half-written or unverified tarball never lands in the cache.
    const staging = await mkdtemp(join(cacheDir, ".download-"));
    try {
      const packed = JSON.parse(await runNpm(["pack", `${name}@${version}`, "--pack-destination", staging, "--json", "--ignore-scripts"], staging)) as Array<{ filename: string }>;
      const file = join(staging, packed[0].filename.replace(/^@/, "").replace(/\//g, "-"));
      const actual = sha512Integrity(await readFile(file));
      if (!integrityMatches(actual, fromRegistry))
        throw new Error(`${name}@${version}: downloaded tarball ${actual} does not match the registry's ${fromRegistry}`);

      await rename(file, tarball);
      await writeFile(recorded, `${fromRegistry}\n`);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }

    verifiedAgainst.push("registry");
    expected = fromRegistry;
  } else {
    // A cached tarball: check it against what the registry said when it was downloaded, and the lockfile.
    const atDownload = existsSync(recorded) ? (await readFile(recorded, "utf8")).trim() : null;
    expected = atDownload ?? fromLock ?? (await registryIntegrity(name, version, cacheDir));
    if (atDownload)
      verifiedAgainst.push("registry (at download)");
    else if (!fromLock)
      verifiedAgainst.push("registry");
  }

  if (fromLock)
    verifiedAgainst.push("package-lock.json");

  const integrity = sha512Integrity(await readFile(tarball));
  if (!integrityMatches(integrity, expected) || (fromLock && !integrityMatches(integrity, fromLock)))
    throw new Error(`${name}@${version}: cached tarball ${tarball} has integrity ${integrity}, expected ${expected} - delete it to download again`);

  const marker = join(directory, UNPACKED_MARKER);
  if (!existsSync(marker) || (await readFile(marker, "utf8")).trim() !== integrity) {
    await rm(directory, { recursive: true, force: true });
    await unpack(tarball, directory);
    await writeFile(marker, `${integrity}\n`);
  }

  const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as { name?: string; version?: string };
  if (manifest.name !== name || manifest.version !== version)
    throw new Error(`${tarball} unpacked as ${manifest.name}@${manifest.version}, expected ${name}@${version}`);

  return { name, version, integrity, verifiedAgainst, tarball, directory };
}
