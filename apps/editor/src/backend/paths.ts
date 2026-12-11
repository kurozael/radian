import { isAbsolute, resolve, relative, sep } from "node:path";
import { REPO_ROOT, type ProjectInfo } from "@radian/build";

/** Absolute folders the editor backend works with. */
export interface ProjectPaths {
  /** The toolchain repository root (where npm workspaces and node_modules live). */
  root: string;
  /** The open project. */
  project: ProjectInfo;
  /** The project's content, served to the editor at `/assets/`. */
  assets: string;
  /** Published builds of this project land here, one folder per version. */
  builds: string;
}

/** Paths for an open project; builds go to `builds/<ident>/` under the repository root. */
export function projectPaths(project: ProjectInfo): ProjectPaths {
  return { root: REPO_ROOT, project, assets: project.assets, builds: resolve(REPO_ROOT, "builds", project.ident) };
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
