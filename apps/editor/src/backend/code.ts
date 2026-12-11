import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ProjectInfo } from "@radianengine/build";
import type { AssetEntry } from "./api.ts";

/** Which code entry module a file is compiled into. */
export type CodeEntryKind = "shared" | "client" | "server";

/** The names one new script is written under. */
export interface ScriptNames {
  /** The exported class, PascalCase ("SpinningLight"). */
  className: string;
  /** The file name, kebab-case like the rest of the project's code ("spinning-light.ts"). */
  fileName: string;
  /** The editor title ("Spinning Light"). */
  title: string;
}

/** What {@link createScript} wrote. */
export interface CreatedScript {
  /** The new file, relative to the code folder. */
  path: string;
  /** The exported class. */
  className: string;
  /** The name the class registers under (`Namespace.ClassName`). */
  typeName: string;
  /** The entry module that now exports the class. */
  entry: CodeEntryKind;
  /** The entry file, relative to the code folder. */
  entryPath: string;
}

/** Folders never listed or written in the code folder. */
const IGNORED = new Set(["node_modules", ".git", "dist"]);

/** Source files the asset browser lists in the code folder. */
const CODE_FILE = /\.(ts|tsx|js|mjs|json|wgsl|css|scss)$/i;

/**
 * The project's code folder: the deepest folder holding every code entry (`code/src` for Vast, whose shared,
 * client and server entries are `code/src/index.ts`, `code/src/client/index.ts` and `code/src/server/index.ts`).
 * Null when the project has no code.
 */
export function codeRoot(project: ProjectInfo): string | null {
  const dirs = Object.values(project.code)
    .filter((file): file is string => !!file)
    .map((file) => dirname(file));

  if (dirs.length === 0)
    return null;

  let root = dirs[0];
  for (const dir of dirs.slice(1)) {
    while (!isInside(root, dir) && dirname(root) !== root)
      root = dirname(root);
  }

  return root;
}

/** True when `file` is `folder` or somewhere below it. */
function isInside(folder: string, file: string): boolean {
  const rel = relative(folder, file);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Map a code-folder-relative path from a request to an absolute path, refusing anything that escapes the code
 * folder or reaches into node_modules.
 */
export function safeCodePath(root: string, path: string): string {
  const cleaned = path.replace(/\\/g, "/").replace(/^\/+/, "");
  const full = resolve(root, cleaned);
  if (!isInside(root, full))
    throw new Error(`Path escapes the code folder: ${path}`);

  if (cleaned.split("/").some((part) => IGNORED.has(part)))
    throw new Error(`Cannot write into ${path}`);

  return full;
}

/** The code folder as an asset-browser tree (folders first, then source files), scanned concurrently. */
export async function buildCodeTree(root: string, dir = root): Promise<AssetEntry[]> {
  const dirEntries = await readdir(dir, { withFileTypes: true });
  const resolved = await Promise.all(
    dirEntries.map(async (entry): Promise<AssetEntry | null> => {
      if (IGNORED.has(entry.name) || entry.name.startsWith("."))
        return null;

      const full = join(dir, entry.name);
      const path = relative(root, full).split(sep).join("/");
      if (entry.isDirectory())
        return { path, name: entry.name, type: "dir", children: await buildCodeTree(root, full) };

      if (entry.isFile() && CODE_FILE.test(entry.name)) {
        const info = await stat(full);
        return { path, name: entry.name, type: "file", size: info.size, mtime: info.mtimeMs };
      }

      return null;
    }),
  );

  const entries = resolved.filter((entry): entry is AssetEntry => entry !== null);
  return entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
}

/**
 * Class, file and title names for a script typed into the editor: "spinning light", "spinning-light" and
 * "SpinningLight" all become `SpinningLight` in `spinning-light.ts`. Throws when no valid class name remains.
 */
export function scriptNames(input: string): ScriptNames {
  const words = input
    .trim()
    .replace(/\.(ts|tsx)$/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);

  const className = words.map((w) => w[0].toUpperCase() + w.slice(1)).join("");
  if (!/^[A-Z][A-Za-z0-9]*$/.test(className))
    throw new Error(`"${input}" is not a valid component name - start it with a letter`);

  const parts = className.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(" ");
  return { className, fileName: `${parts.map((p) => p.toLowerCase()).join("-")}.ts`, title: parts.join(" ") };
}

/** A PascalCase identifier for the project title, used as the namespace of registered type names ("Vast"). */
export function projectNamespace(title: string): string {
  const name = title
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join("");

  return /^[A-Za-z]/.test(name) ? name : `Game${name}`;
}

/** The source of a new component script: a registered, empty Component subclass ready to fill in. */
export function scriptTemplate(names: ScriptNames, namespace: string, category: string): string {
  return `import { Component, property, register } from "@radianengine/engine";

/** ${names.title}: describe what this component does. */
@register(${JSON.stringify(`${namespace}.${names.className}`)}, { title: ${JSON.stringify(names.title)}, category: ${JSON.stringify(category)}, icon: "extension" })
export class ${names.className} extends Component {
  /** An example setting; every @property shows in the inspector and saves with the scene. */
  @property speed = 1;

  /** Called once, before the first update. */
  protected override onStart(): void {}

  /** Called every frame while the component is enabled. */
  protected override onUpdate(): void {}
}
`;
}

/** The code entry a new file belongs to: the one whose folder is the deepest that holds the file. */
export function entryFor(project: ProjectInfo, file: string): { kind: CodeEntryKind; file: string } | null {
  let best: { kind: CodeEntryKind; file: string } | null = null;
  for (const kind of ["shared", "client", "server"] as const) {
    const entry = project.code[kind];
    if (!entry || !isInside(dirname(entry), file))
      continue;

    if (!best || dirname(entry).length > dirname(best.file).length)
      best = { kind, file: entry };
  }

  return best;
}

/** `export { Name } from "./path.ts";` for an entry module, with a forward-slash relative specifier. */
export function exportLine(entryFile: string, file: string, className: string): string {
  const specifier = relative(dirname(entryFile), file).split(sep).join("/");
  return `export { ${className} } from ${JSON.stringify(specifier.startsWith(".") ? specifier : `./${specifier}`)};\n`;
}

/**
 * Write a new component script into `folder` (relative to the code folder) and export it from the entry module
 * that owns that folder, so the project's code imports it. The script is written first: when the dev server sees
 * the entry change it hotloads both, and the new component appears in Add Component without a reload.
 */
export async function createScript(project: ProjectInfo, folder: string, name: string): Promise<CreatedScript> {
  const root = codeRoot(project);
  if (!root)
    throw new Error(`${project.title} has no code entries in its project file`);

  const names = scriptNames(name);
  const file = safeCodePath(root, folder ? `${folder}/${names.fileName}` : names.fileName);
  if (existsSync(file))
    throw new Error(`${relative(root, file).split(sep).join("/")} already exists`);

  const entry = entryFor(project, file);
  if (!entry)
    throw new Error(`No code entry module owns ${folder || "the code folder"}`);

  const source = await readFile(entry.file, "utf8");
  if (new RegExp(`\\b${names.className}\\b`).test(source))
    throw new Error(`${relative(root, entry.file).split(sep).join("/")} already exports ${names.className}`);

  // Keep the entry's line endings (Windows checkouts may use CRLF).
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const namespace = projectNamespace(project.title);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, scriptTemplate(names, namespace, project.title).replace(/\n/g, eol));
  await writeFile(entry.file, `${source}${source.endsWith("\n") || source.length === 0 ? "" : eol}${exportLine(entry.file, file, names.className).replace("\n", eol)}`);

  return {
    path: relative(root, file).split(sep).join("/"),
    className: names.className,
    typeName: `${namespace}.${names.className}`,
    entry: entry.kind,
    entryPath: relative(root, entry.file).split(sep).join("/"),
  };
}
