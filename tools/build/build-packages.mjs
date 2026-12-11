import { build as esbuild } from "esbuild";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lowerDecorators } from "./index.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));

/** Recursively collect files in `dir`. */
function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory())
      walk(full, out);
    else if (entry.isFile())
      out.push(full);
  }
  return out;
}

/** True for test/fixture/bench files that must never be shipped in npm packages. */
function isExcludedSource(relPath) {
  const norm = relPath.replaceAll("\\", "/");
  return (
    /\.test\.tsx?$/.test(norm) ||
    /\.bench\.tsx?$/.test(norm) ||
    norm.endsWith(".fixture.ts") ||
    norm === "boot/inline/boot-inline.ts"
  );
}

/**
 * Rewrite relative `.ts` / `.tsx` specifiers to `.js` in emitted ESM code (including `import`, `export`,
 * dynamic `import()`, and `new URL("./worker.ts", import.meta.url)`), while preserving Vite query suffixes
 * such as `?raw` / `?url` on non-TS assets.
 */
function rewriteRelativeTsExtensions(code) {
  return code
    .replace(/(from\s+["'])(\.\.?\/[^"']+?)\.tsx?(["'])/g, "$1$2.js$3")
    .replace(/(import\s*\(\s*["'])(\.\.?\/[^"']+?)\.tsx?(["']\s*\))/g, "$1$2.js$3")
    .replace(/(import\s+["'])(\.\.?\/[^"']+?)\.tsx?(["'])/g, "$1$2.js$3")
    .replace(/(new\s+URL\(\s*["'])(\.\.?\/[^"']+?)\.tsx?(["']\s*,\s*import\.meta\.url\s*\))/g, "$1$2.js$3");
}

/** Run `tsc` to emit `.d.ts` declarations for a package. */
function emitDeclarations(tsconfigPath) {
  const tscBin = join(REPO_ROOT, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
  const res = spawnSync(tscBin, ["-p", tsconfigPath], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (res.status !== 0)
    throw new Error(`tsc -p ${relative(REPO_ROOT, tsconfigPath)} failed with exit code ${res.status ?? 1}`);
}

/** Compile a TypeScript workspace package (`packages/engine` or `packages/net`) into `dist/`. */
async function buildTsPackage(pkgDir, options = {}) {
  const srcDir = join(pkgDir, "src");
  const distDir = join(pkgDir, "dist");
  const pkgName = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).name;

  console.log(`[build-packages] Building ${pkgName}...`);
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });

  const files = walk(srcDir);
  let compiled = 0;
  let copied = 0;

  for (const file of files) {
    const rel = relative(srcDir, file);
    if (isExcludedSource(rel))
      continue;

    const ext = extname(file).toLowerCase();
    if (file.endsWith(".d.ts")) {
      const dest = join(distDir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(file, dest);
      copied++;
      continue;
    }

    if (ext === ".ts" || ext === ".tsx") {
      const source = readFileSync(file, "utf8");
      const { code, map } = await lowerDecorators(source, file);
      const rewritten = rewriteRelativeTsExtensions(code);
      const outFile = join(distDir, rel.replace(/\.tsx?$/, ".js"));
      const mapFile = `${outFile}.map`;
      mkdirSync(dirname(outFile), { recursive: true });
      writeFileSync(outFile, `${rewritten}\n//# sourceMappingURL=${relative(dirname(outFile), mapFile)}\n`);
      writeFileSync(mapFile, map);
      compiled++;
      continue;
    }

    // Copy non-TS runtime assets (.css, .json, .ttf, .wasm, etc.)
    const dest = join(distDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(file, dest);
    copied++;
  }

  if (options.extraWorkerMjs) {
    for (const relWorker of options.extraWorkerMjs) {
      const srcWorker = join(distDir, relWorker.replace(/\.ts$/, ".js"));
      const destMjs = join(distDir, relWorker.replace(/\.ts$/, ".mjs"));
      if (existsSync(srcWorker))
        copyFileSync(srcWorker, destMjs);
    }
  }

  emitDeclarations(join(pkgDir, "tsconfig.build.json"));

  // Ensure LICENSE exists in the published package folder.
  const rootLicense = join(REPO_ROOT, "LICENSE");
  if (existsSync(rootLicense))
    copyFileSync(rootLicense, join(pkgDir, "LICENSE"));

  console.log(`[build-packages] ${pkgName}: ${compiled} modules compiled, ${copied} assets copied, .d.ts emitted.`);
}

/** Sync standalone vendor files needed by `@radianengine/build` when installed outside the monorepo. */
async function buildBuildToolPackage() {
  const buildDir = join(REPO_ROOT, "tools", "build");
  const vendorDir = join(buildDir, "vendor");
  console.log("[build-packages] Building @radianengine/build vendor bundle...");

  rmSync(vendorDir, { recursive: true, force: true });
  mkdirSync(vendorDir, { recursive: true });

  await esbuild({
    entryPoints: [join(REPO_ROOT, "packages", "engine", "src", "ui", "css", "panel-css.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "es2022",
    outfile: join(vendorDir, "panel-css.mjs"),
  });

  const engineBoot = join(REPO_ROOT, "packages", "engine", "src", "boot");
  const vendorBoot = join(vendorDir, "boot");
  mkdirSync(vendorBoot, { recursive: true });
  copyFileSync(join(engineBoot, "boot-types.ts"), join(vendorBoot, "boot-types.ts"));
  cpSync(join(engineBoot, "inline"), join(vendorBoot, "inline"), { recursive: true });
  cpSync(join(engineBoot, "phrases"), join(vendorBoot, "phrases"), { recursive: true });

  const rootLicense = join(REPO_ROOT, "LICENSE");
  if (existsSync(rootLicense))
    copyFileSync(rootLicense, join(buildDir, "LICENSE"));

  console.log("[build-packages] @radianengine/build vendor files ready.");
}

/** Copy root LICENSE to editor and create-radian packages so every npm tarball carries MIT license. */
function syncPackageLicenses() {
  const rootLicense = join(REPO_ROOT, "LICENSE");
  if (!existsSync(rootLicense))
    return;
  for (const rel of ["apps/editor", "packages/create-radian"]) {
    const dir = join(REPO_ROOT, rel);
    if (existsSync(dir))
      copyFileSync(rootLicense, join(dir, "LICENSE"));
  }
}

async function main() {
  await buildBuildToolPackage();
  await buildTsPackage(join(REPO_ROOT, "packages", "engine"));
  await buildTsPackage(join(REPO_ROOT, "packages", "net"), {
    extraWorkerMjs: ["transport/webrtc-worker.ts"],
  });
  syncPackageLicenses();
  console.log("[build-packages] All publishable packages built successfully.");
}

main().catch((err) => {
  console.error("[build-packages] Failed:", err);
  process.exit(1);
});
