import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * The editor's per-user configuration folder, outside every project: `%APPDATA%\VastEditor` on Windows,
 * `~/Library/Application Support/VastEditor` on macOS, `$XDG_CONFIG_HOME/vast-editor` (default `~/.config`) elsewhere.
 * `VAST_EDITOR_CONFIG_DIR` overrides it.
 */
export function editorConfigDir(env: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.VAST_EDITOR_CONFIG_DIR)
    return env.VAST_EDITOR_CONFIG_DIR;

  if (platform === "win32")
    return join(env.APPDATA || join(homedir(), "AppData", "Roaming"), "VastEditor");

  if (platform === "darwin")
    return join(homedir(), "Library", "Application Support", "VastEditor");

  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "vast-editor");
}

/** One project's per-user folder: `<config>/projects/<org.ident>`, with the ident reduced to safe characters. */
export function projectUserDir(fullIdent: string, configDir: string = editorConfigDir()): string {
  const safe = fullIdent.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[.-]+/, "") || "project";
  return join(configDir, "projects", safe);
}

/** Create a private folder: mode 700 where the OS has Unix permissions (Windows profile folders are per-user already). */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32")
    await chmod(dir, 0o700);
}

/**
 * Write a file atomically (temp file, then rename). `secret` files get mode 600 where the OS supports it, set on the
 * temp file before any content lands in it.
 */
export async function writeFileAtomic(file: string, text: string, secret = false): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(temp, "", { mode: secret ? 0o600 : 0o644 });
    if (secret && process.platform !== "win32")
      await chmod(temp, 0o600);

    await writeFile(temp, text);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }

  if (secret && process.platform !== "win32")
    await chmod(file, 0o600);
}

/** Read a JSON file, or `fallback` when it is missing or unreadable. */
export async function readJsonFile<T>(file: string, fallback: T): Promise<T> {
  if (!existsSync(file))
    return fallback;

  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}
