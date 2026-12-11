// Development entry for the dedicated server: finds the project (`--project <dir|file>`, `VAST_PROJECT`, or
// games/vast), evaluates its shared and server code, then runs the generic host. Published builds use a
// generated entry that bundles the same code instead (see build.mjs).
import { pathToFileURL } from "node:url";
import { displayPath, projectFromEnvironment } from "@radianengine/build";
import { Log, ProjectConfig, type ServerEntry } from "@radianengine/engine";
import type { NetworkContext } from "@radianengine/net/server";
import { runServer } from "./host.ts";

const info = projectFromEnvironment();
const project = ProjectConfig.parse(info.json, info.directory);
Log.info(`[Server] project ${displayPath(info.file)}`);

// Shared code first: it registers the game's types and systems, which the scene needs at creation.
if (info.code.shared)
  await import(pathToFileURL(info.code.shared).href);

const serverModule = info.code.server ? ((await import(pathToFileURL(info.code.server).href)) as { default?: ServerEntry<NetworkContext> }) : null;

await runServer({ project, entry: serverModule?.default ?? null, defaultAssets: info.assets });
