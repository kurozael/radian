import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isInside } from "./store.ts";

/** The work tree holding `file`: the nearest folder with a `.git` entry above it, or null. */
export function gitWorkTree(file: string): string | null {
  let dir = dirname(resolve(file));
  for (;;) {
    if (existsSync(join(dir, ".git")))
      return dir;

    const parent = dirname(dir);
    if (parent === dir)
      return null;

    dir = parent;
  }
}

/**
 * Whether git ignores `file` in `workTree` (`git check-ignore`, which also says no for a tracked file, since edits to
 * it would be committed); null when git cannot answer.
 */
export function gitIgnores(workTree: string, file: string): boolean | null {
  const result = spawnSync("git", ["-C", workTree, "check-ignore", "-q", resolve(file)], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  if (result.error || (result.status !== 0 && result.status !== 1))
    return null;

  return result.status === 0;
}

/**
 * Refuse a destination for an exported file that holds secrets: it must be an absolute path to a file in an existing
 * folder, outside the repository and project (`protectedRoots`), and, inside any other git work tree, a path git
 * ignores (vast-backend's `.env` is). Returns the resolved path, or throws with the reason.
 */
export function checkSecretDestination(path: string, protectedRoots: readonly string[], ignores: typeof gitIgnores = gitIgnores): string {
  if (!path || !isAbsolute(path))
    throw new Error("Choose an absolute path for the exported file");

  const file = resolve(path);
  if (existsSync(file) && statSync(file).isDirectory())
    throw new Error(`${file} is a folder; include the file name`);

  if (!existsSync(dirname(file)))
    throw new Error(`The folder ${dirname(file)} does not exist`);

  for (const root of protectedRoots)
    if (isInside(root, file))
      throw new Error(`${file} is inside ${root}; files with secrets never go into the repository, the project or a build`);

  const workTree = gitWorkTree(file);
  if (workTree) {
    const ignored = ignores(workTree, file);
    if (ignored === null)
      throw new Error(`${file} is in the git work tree ${workTree} and git could not confirm it is ignored`);

    if (!ignored)
      throw new Error(`${file} is in the git work tree ${workTree} and is not git-ignored, so it could be committed; add it to that repository's .gitignore first`);
  }

  return file;
}
