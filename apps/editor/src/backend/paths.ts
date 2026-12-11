import { existsSync } from "node:fs";
import { isAbsolute, resolve, relative, sep } from "node:path";
import { REPO_ROOT, type ProjectInfo } from "@radianengine/build";

/** Absolute folders the editor backend works with. */
export interface ProjectPaths {
  /** The toolchain root (monorepo root in workspace dev, or the project directory for standalone npm installs). */
  root: string;
  /** The open project. */
  project: ProjectInfo;
  /** The project's content, served to the editor at `/assets/`. */
  assets: string;
  /** Published builds of this project land here, one folder per version. */
  builds: string;
}

/** Paths for an open project; builds go to `builds/<ident>/` in the monorepo or `<project>/builds/` standalone. */
export function projectPaths(project: ProjectInfo): ProjectPaths {
  const inMonorepo = existsSync(resolve(REPO_ROOT, "apps", "editor", "package.json")) && existsSync(resolve(REPO_ROOT, "packages", "engine", "package.json"));
  const root = inMonorepo ? REPO_ROOT : project.directory;
  const builds = inMonorepo ? resolve(REPO_ROOT, "builds", project.ident) : resolve(project.directory, "builds");
  return { root, project, assets: project.assets, builds };
}

/**
 * Map an asset-relative path from a request to an absolute path, refusing anything that escapes the
 * assets folder (`..`, absolute paths, drive letters).
 */
export function safeAssetPath(paths: ProjectPaths, assetPath: string): string {
  const cleaned = assetPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const full = resolve(paths.assets, cleaned);
  const rel = relative(paths.assets, full);

  if (rel === "" || rel.startsWith("..") || isAbsolute(rel))
    throw new Error(`Path escapes the assets folder: ${assetPath}`);

  return full;
}

/** Asset-relative, forward-slash form of an absolute path inside the assets folder. */
export function toAssetPath(paths: ProjectPaths, absolute: string): string {
  return relative(paths.assets, absolute).split(sep).join("/");
}
