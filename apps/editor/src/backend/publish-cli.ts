// Publish from the command line, the same build as the editor's Publish button:
//
//   npm run publish -- [--target linux-x64|linux-arm64|linux-x64-musl|win32-x64] [--server-only | --client-only] [--project <dir|file>]
//
//   npm run publish -- --cloudflare [--build <builds/<ident>/<version>>] [--dry-run]
//
// --cloudflare also uploads the web client to Cloudflare Pages (Project Settings > Cloudflare) after the build, or
// uploads an existing build with --build. --dry-run plans that upload against the newest (or the given) build without
// credentials or network access. Prints the log as it runs and exits non-zero when anything fails.
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { displayPath, projectFromEnvironment, REPO_ROOT } from "@radianengine/build";
import { DEFAULT_SERVER_TARGET, SERVER_TARGETS } from "@radianengine/server/publish";
import { join, resolve } from "node:path";
import { publish } from "./builder.ts";
import { startCloudflarePublish, startSteamPublish } from "./deploy/deploy.ts";
import { projectPaths } from "./paths.ts";

const { values } = parseArgs({
  strict: true,
  options: {
    target: { type: "string", default: DEFAULT_SERVER_TARGET },
    "server-only": { type: "boolean", default: false },
    "client-only": { type: "boolean", default: false },
    desktop: { type: "boolean", default: false },
    "desktop-dist": { type: "boolean", default: false },
    "update-url": { type: "string" },
    project: { type: "string" },
    cloudflare: { type: "boolean", default: false },
    steam: { type: "boolean", default: false },
    branch: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    build: { type: "string" },
    help: { type: "boolean", default: false },
  },
});

if (values.help) {
  console.log(`npm run publish -- [--target <target>] [--server-only | --client-only] [--desktop [--desktop-dist] [--update-url <url>]] [--project <dir|file>] [--cloudflare [--build <dir>] [--dry-run]] [--steam [--branch <name>] [--build <dir>] [--dry-run]]\n\nTargets:\n${SERVER_TARGETS.map((t) => `  ${t.id.padEnd(16)}${t.label}${t.id === DEFAULT_SERVER_TARGET ? " (default)" : ""}`).join("\n")}`);
  process.exit(0);
}

if (!SERVER_TARGETS.some((t) => t.id === values.target)) {
  console.error(`Unknown target "${values.target}" - expected one of ${SERVER_TARGETS.map((t) => t.id).join(", ")}`);
  process.exit(2);
}

const paths = projectPaths(projectFromEnvironment());
const printLine = (line: { level: string; text: string }) => (line.level === "error" ? console.error : console.log)(line.text);
if (values.steam) {
  const { done } = startSteamPublish(paths, {
    dryRun: values["dry-run"],
    buildDir: values.build ? resolve(values.build) : undefined,
    branch: values.branch,
    onLog: printLine,
  });
  process.exit((await done).status === "succeeded" ? 0 : 1);
}
const cloudflare = values.cloudflare || values["dry-run"];
if (cloudflare && (values.build || values["dry-run"])) {
  const { done } = startCloudflarePublish(paths, { dryRun: values["dry-run"], buildDir: values.build ? resolve(values.build) : undefined, onLog: printLine });
  process.exit((await done).status === "succeeded" ? 0 : 1);
}

console.log(`Publishing ${paths.project.title} (${displayPath(paths.project.file)}) for ${values.target}${values["server-only"] ? ", server only" : ""}`);

const job = await publish(paths, {
  target: values.target,
  serverOnly: values["server-only"],
  clientOnly: values["client-only"],
  onLog: (line) => (line.level === "error" ? console.error : console.log)(line.text),
});

if (job.status === "succeeded") {
  console.log(`\nBuild: ${displayPath(job.outputDir)}`);
  if (job.archive)
    console.log(`Server archive: ${displayPath(job.archive)}`);

  if (values.desktop || values["desktop-dist"]) {
    if (values["server-only"]) {
      console.error("Cannot combine --desktop with --server-only.");
      process.exit(2);
    }
    const desktopOut = join(job.outputDir, "desktop");
    const packScript = join(REPO_ROOT, "apps/desktop/scripts/pack-desktop.mjs");
    const packArgs = [
      packScript,
      "--client-dir",
      join(job.outputDir, "client"),
      "--out-dir",
      desktopOut,
      "--project",
      paths.project.file,
    ];
    if (values["update-url"])
      packArgs.push("--update-url", values["update-url"]);
    if (values["desktop-dist"])
      packArgs.push("--dist");
    execFileSync(process.execPath, packArgs, { cwd: REPO_ROOT, stdio: "inherit" });
    console.log(`Desktop package: ${displayPath(desktopOut)}`);
  }

  if (cloudflare && !values["server-only"]) {
    const { done } = startCloudflarePublish(paths, { buildDir: job.outputDir, onLog: printLine });
    process.exit((await done).status === "succeeded" ? 0 : 1);
  }
}

process.exit(job.status === "succeeded" ? 0 : 1);
