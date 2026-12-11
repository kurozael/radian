// One-click deploy from the command line, the same code as the editor's Deploy button (docs/deploy-cloudflare.md):
//
//   npm run deploy -- --dry-run                 every step and the files it would send; no network, no credentials
//   npm run deploy                              build, stage the client, install and restart the server, promote
//   npm run deploy -- --with-steam              Full Deploy plus package & upload Steam build
//   npm run deploy -- --with-steam --promote-steam-live   Full Deploy + Steam build + promote live on Steamworks
//   npm run deploy -- --steam [--promote-steam-live]      standalone SteamPipe upload of the build the server runs (the last deploy's)
//   npm run deploy -- --steam --fresh-build     build a new client for Steam instead (newer than the server: Steam clients then wait for a deploy)
//   npm run deploy -- --with-msstore [--msstore-commit]   Full Deploy + Microsoft Store MSIX upload
//   npm run deploy -- --msstore [--msstore-commit]        standalone Microsoft Store MSIX build & Partner Center upload
//   npm run deploy -- --desktop                 package and upload the standalone desktop installer to Cloudflare R2
//   npm run deploy -- --build <dir>             deploy an existing build instead of building
//   npm run deploy -- --yes                     skip the confirmation prompt
//
// Settings: Project Settings > Cloudflare, Game Server Host, Steam, and Microsoft Store. The log is saved under builds/<ident>/deploys/.
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { displayPath, projectFromEnvironment } from "@radianengine/build";
import { projectPaths } from "../paths.ts";
import { deploySteps, destinationOf, startDeploy, startDesktopPublish, startMsStorePublish, startSteamPublish } from "./deploy.ts";
import { readDeploySettings } from "./settings.ts";

const { values } = parseArgs({
  strict: true,
  options: {
    "dry-run": { type: "boolean", default: false },
    desktop: { type: "boolean", default: false },
    steam: { type: "boolean", default: false },
    "with-steam": { type: "boolean" },
    "promote-steam-live": { type: "boolean" },
    "steam-branch": { type: "string" },
    msstore: { type: "boolean", default: false },
    "with-msstore": { type: "boolean" },
    "msstore-commit": { type: "boolean" },
    "msstore-flight": { type: "string" },
    build: { type: "string" },
    "fresh-build": { type: "boolean", default: false },
    yes: { type: "boolean", default: false },
    "skip-checks": { type: "boolean", default: false },
    project: { type: "string" },
    help: { type: "boolean", default: false },
  },
});

if (values.help) {
  console.log("npm run deploy -- [--dry-run] [--desktop] [--steam] [--with-steam] [--promote-steam-live] [--steam-branch <name>] [--msstore] [--with-msstore] [--msstore-commit] [--msstore-flight <id>] [--build <builds/<ident>/<version>>] [--fresh-build] [--yes] [--skip-checks] [--project <dir|file>]");
  process.exit(0);
}

const paths = projectPaths(projectFromEnvironment());
if (values.desktop) {
  const { done } = startDesktopPublish(paths, {
    dryRun: values["dry-run"],
    onLog: (line) => (line.level === "error" ? console.error : console.log)(line.text),
  });
  process.exit((await done).status === "succeeded" ? 0 : 1);
}

if (values.steam) {
  const { done } = startSteamPublish(paths, {
    dryRun: values["dry-run"],
    buildDir: values.build ? resolve(values.build) : undefined,
    freshBuild: values["fresh-build"],
    promoteSteamLive: values["promote-steam-live"],
    branch: values["steam-branch"],
    onLog: (line) => (line.level === "error" ? console.error : console.log)(line.text),
  });
  process.exit((await done).status === "succeeded" ? 0 : 1);
}

if (values.msstore) {
  const { done } = startMsStorePublish(paths, {
    dryRun: values["dry-run"],
    buildDir: values.build ? resolve(values.build) : undefined,
    commitMsStore: values["msstore-commit"],
    msStoreFlightId: values["msstore-flight"],
    onLog: (line) => (line.level === "error" ? console.error : console.log)(line.text),
  });
  process.exit((await done).status === "succeeded" ? 0 : 1);
}

if (!values["dry-run"] && !values.yes) {
  const settings = await readDeploySettings(paths);
  console.log(`Deploy ${paths.project.title} (${displayPath(paths.project.file)}) to ${settings.host.sshHost || "<no SSH Host>"} and Cloudflare ${destinationOf(settings.cloudflare)}:`);
  deploySteps(settings, {
    includeSteam: values["with-steam"],
    promoteSteamLive: values["promote-steam-live"],
    branch: values["steam-branch"],
    includeMsStore: values["with-msstore"],
    commitMsStore: values["msstore-commit"],
    msStoreFlightId: values["msstore-flight"],
  }).forEach((step, i) => console.log(`  ${i + 1}. ${step}`));
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await prompt.question("Players will be disconnected for the restart. Type deploy to continue: ")).trim();
  prompt.close();
  if (answer !== "deploy") {
    console.log("Cancelled");
    process.exit(1);
  }
}

const { done } = startDeploy(paths, {
  dryRun: values["dry-run"],
  buildDir: values.build ? resolve(values.build) : undefined,
  includeSteam: values["with-steam"],
  promoteSteamLive: values["promote-steam-live"],
  branch: values["steam-branch"],
  includeMsStore: values["with-msstore"],
  commitMsStore: values["msstore-commit"],
  msStoreFlightId: values["msstore-flight"],
  skipChecks: values["skip-checks"],
  onLog: (line) => (line.level === "error" ? console.error : console.log)(line.text),
});

process.exit((await done).status === "succeeded" ? 0 : 1);
