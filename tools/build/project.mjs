import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Content hashes by `path|size|mtime`, so repeated calls do not re-read unchanged files. */
const hashCache = new Map();

/**
 * A file's content hash (12 hex digits of SHA-256): the version published asset URLs carry (`?v=`), so hosts can
 * cache them forever while a changed file gets a new URL.
 * @param {string} file Absolute path.
 * @returns {string}
 */
export function contentHash(file) {
  const stat = statSync(file);
  const key = `${file}|${stat.size}|${stat.mtimeMs}`;
  let hash = hashCache.get(key);
  if (!hash) {
    hash = createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 12);
    hashCache.set(key, hash);
  }

  return hash;
}

/** The repository root (tools/build/../..). */
export const REPO_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));

/** Project opened when nothing else is asked for, relative to the repository root. */
export const DEFAULT_PROJECT = "examples/sandbox";

/** Project files end in this; the analogue of the engine's `.sbproj`. */
export const PROJECT_EXTENSION = ".project.json";

/**
 * Find the project file for `input`: a `*.project.json` path, or a folder holding exactly one. Relative
 * inputs resolve against `cwd`.
 * @param {string} input
 * @param {string} [cwd]
 * @returns {string}
 */
export function resolveProjectFile(input, cwd = process.cwd()) {
  const target = isAbsolute(input) ? input : resolve(cwd, input);
  if (!existsSync(target))
    throw new Error(`Project ${target} does not exist`);

  if (statSync(target).isFile())
    return target;

  const files = readdirSync(target).filter((name) => name.endsWith(PROJECT_EXTENSION));
  if (files.length === 0)
    throw new Error(`No *${PROJECT_EXTENSION} file in ${target}`);

  if (files.length > 1)
    throw new Error(`Several project files in ${target} (${files.join(", ")}) - pass the file itself`);

  return join(target, files[0]);
}

/**
 * Read a project file into the paths the toolchain needs. Code entries and the assets folder are
 * resolved to absolute paths; `json` is the file as written.
 * @param {string} file
 * @returns {import("./index.d.ts").ProjectInfo}
 */
export function readProject(file) {
  /** @type {Record<string, any>} */
  const json = JSON.parse(readFileSync(file, "utf8"));
  if (typeof json.Title !== "string" || !json.Title.trim())
    throw new Error(`${file} needs a Title`);

  const directory = dirname(file);
  const code = json.Code ?? {};
  /** @param {unknown} entry */
  const entry = (entry) => (typeof entry === "string" && entry ? resolve(directory, entry) : null);
  const ident = typeof json.Ident === "string" && json.Ident ? json.Ident : json.Title.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");

  return {
    file,
    directory,
    json,
    title: json.Title,
    ident,
    org: typeof json.Org === "string" && json.Org ? json.Org : "local",
    assets: resolve(directory, typeof json.Assets === "string" && json.Assets ? json.Assets : "assets"),
    code: { shared: entry(code.Shared), client: entry(code.Client), server: entry(code.Server) },
  };
}

/**
 * The project a dev tool should open: `--project <path>` on the command line, else the `VAST_PROJECT`
 * environment variable, else {@link DEFAULT_PROJECT}. Relative paths resolve against the directory npm
 * was started from (`INIT_CWD`), so `npm run dev:editor -- --project games/foo` works from the repo root.
 * @param {{ argv?: readonly string[], env?: Record<string, string | undefined>, cwd?: string }} [options]
 * @returns {import("./index.d.ts").ProjectInfo}
 */
export function projectFromEnvironment(options = {}) {
  const argv = options.argv ?? process.argv;
  const env = options.env ?? process.env;
  const flag = argv.findIndex((arg) => arg === "--project" || arg.startsWith("--project="));
  const fromArgs = flag < 0 ? undefined : argv[flag].includes("=") ? argv[flag].slice(argv[flag].indexOf("=") + 1) : argv[flag + 1];
  const input = fromArgs ?? env.VAST_PROJECT;
  const cwd = options.cwd ?? env.INIT_CWD ?? process.cwd();
  if (input)
    return readProject(resolveProjectFile(input, cwd));

  // Outside the monorepo (e.g., standalone projects created with create-radian), pick the *.project.json in cwd.
  if (existsSync(cwd) && statSync(cwd).isDirectory()) {
    const localProjects = readdirSync(cwd).filter((name) => name.endsWith(PROJECT_EXTENSION));
    if (localProjects.length === 1)
      return readProject(join(cwd, localProjects[0]));
  }

  return readProject(resolveProjectFile(DEFAULT_PROJECT, REPO_ROOT));
}

/**
 * Forward-slash path of `file` relative to the repository root when inside it, else absolute. Used for
 * log lines and Vite import specifiers.
 * @param {string} file
 * @returns {string}
 */
export function displayPath(file) {
  const rel = relative(REPO_ROOT, file);
  return (rel.startsWith("..") || isAbsolute(rel) ? file : rel).split("\\").join("/");
}
