import { open, readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { REPO_ROOT } from "@radianengine/build";
import type { ProjectPaths } from "../paths.ts";
import { SettingsStore } from "./store.ts";

/** One settings store per project file, shared by the API and publishing. */
const stores = new Map<string, SettingsStore>();

/** The settings store of an open project. */
export function settingsStore(paths: ProjectPaths): SettingsStore {
  let store = stores.get(paths.project.file);
  if (!store) {
    store = new SettingsStore({
      projectDir: paths.project.directory,
      projectFile: paths.project.file,
      assetsDir: paths.assets,
      fullIdent: `${paths.project.org}.${paths.project.ident}`,
      protectedRoots: [paths.root ?? REPO_ROOT, paths.project.directory, paths.builds],
    });
    stores.set(paths.project.file, store);
  }

  return store;
}

/** What publishing takes from project settings. Public values only. */
export interface PublishSettings {
  /** Variables for the client build (the `client` target, which can never hold secrets). */
  clientEnv: Record<string, string>;
  /** VAST_AUTH_ISSUER for the server's start scripts, unit and Dockerfile. */
  authIssuer: string | undefined;
  /** server.env.example: the `server` target with every secret left as a placeholder. */
  serverEnvExample: string | null;
  /** Log lines. */
  notes: string[];
}

/** Public settings for a publish. Without a schema (the editor never opened this project) everything is left out. */
export async function publishSettings(paths: ProjectPaths): Promise<PublishSettings> {
  const store = settingsStore(paths);
  const result: PublishSettings = { clientEnv: {}, authIssuer: undefined, serverEnvExample: null, notes: [] };
  const schema = await store.schema();
  if (!schema) {
    result.notes.push("Project settings: no schema cached yet (open the project in the editor once); publishing with defaults");
    return result;
  }

  if (schema.targets.some((t) => t.id === "client")) {
    const client = await store.plan("client");
    for (const entry of client.entries)
      if (!entry.secret && entry.value !== "")
        result.clientEnv[entry.name] = entry.value;

    if (Object.keys(result.clientEnv).length)
      result.notes.push(`Project settings: client build gets ${Object.keys(result.clientEnv).join(", ")}`);
  }

  if (schema.targets.some((t) => t.id === "server")) {
    const example = await store.renderEnvExample("server");
    result.serverEnvExample = example.text;
    result.authIssuer = example.plan.entries.find((e) => e.name === "VAST_AUTH_ISSUER" && !e.secret && e.value)?.value;
    result.notes.push(`Project settings: server.env.example lists ${example.plan.entries.length} variables, secrets as placeholders${result.authIssuer ? `; VAST_AUTH_ISSUER ${result.authIssuer}` : ""}`);
  }

  return result;
}

/** Extensions scanned for leaked secrets: anything text a build could carry. Binary assets are skipped. */
const TEXT_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".map", ".json", ".html", ".css", ".txt", ".md", ".sh", ".cmd", ".bat", ".ps1", ".service", ".yml", ".yaml", ".toml", ".ini", ".conf", ".env", ".example", ".scene", ".prefab", ".mat", ".model", ".sound", ".item", ".svg", ".xml", ".wgsl"]);

/** Whether a build file is text worth scanning. */
function scannable(name: string): boolean {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot <= 0 || TEXT_EXTENSIONS.has(lower.slice(dot)) || lower.startsWith(".env") || lower === "dockerfile";
}

/**
 * Files under `dir` that contain any of `secrets` (exact text, also with newlines escaped as `\n` for PEM keys), as
 * forward-slash relative paths. Used by publish to refuse a build that would ship a secret.
 */
export async function findSecretsInFolder(dir: string, secrets: readonly string[]): Promise<string[]> {
  const needles = [...new Set(secrets.filter((s) => s.length >= 8).flatMap((s) => [s, s.replace(/\n/g, "\\n"), s.replace(/\n/g, "\\\\n")]))].map((s) => Buffer.from(s));
  if (needles.length === 0)
    return [];

  const leaks: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !scannable(entry.name))
      continue;

    const full = join(entry.parentPath, entry.name);
    if ((await stat(full)).size > 256 * 1024 * 1024)
      continue;

    const handle = await open(full, "r");
    try {
      const data = await handle.readFile();
      if (needles.some((needle) => data.includes(needle)))
        leaks.push(relative(dir, full).split(sep).join("/"));
    } finally {
      await handle.close();
    }
  }

  return leaks.sort();
}
