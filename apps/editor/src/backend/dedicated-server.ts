import { spawn, type ChildProcess } from "node:child_process";
import type { ProjectPaths } from "./paths.ts";
import { settingsStore } from "./settings/publish.ts";

/** A dedicated server started from the editor for multiplayer testing. */
interface DedicatedServer {
  /** The `npm run dev -w @radianengine/server` process. */
  process: ChildProcess;
  /** When it was started (ms since epoch). */
  startedAt: number;
  /** Recent output lines. */
  log: string[];
}

/** The running server, if any. */
let current: DedicatedServer | null = null;

/** Whether a start is in progress (reading settings), so a second click doesn't start a second server. */
let starting = false;

/** Whether the local dedicated server is running, plus its recent output. */
export function dedicatedServerStatus(): { running: boolean; startedAt: number | null; log: string[] } {
  return { running: !!current, startedAt: current?.startedAt ?? null, log: current?.log.slice(-200) ?? [] };
}

/** The settings profile of the server target the local server runs with. */
const LOCAL_PROFILE = "local";

/**
 * Environment from Project Settings for the local server: the `server` target's local profile (deployment-only values
 * cleared), with unset values left out so the server keeps its defaults. Returns the variables and a log line that
 * names them without values.
 */
export async function localServerEnv(paths: ProjectPaths): Promise<{ env: Record<string, string>; note: string }> {
  try {
    const store = settingsStore(paths);
    const schema = await store.schema();
    const target = schema?.targets.find((t) => t.id === "server");
    if (!target)
      return { env: {}, note: "Project settings: none cached yet, the server runs with its defaults" };

    const profile = target.profiles.some((p) => p.id === LOCAL_PROFILE) ? LOCAL_PROFILE : undefined;
    const plan = await store.plan("server", profile);
    const env: Record<string, string> = {};
    for (const entry of plan.entries)
      if (entry.value !== "")
        env[entry.name] = entry.value;

    const names = Object.keys(env);
    return { env, note: names.length ? `Project settings: ${names.join(", ")}` : "Project settings: nothing set, the server runs with its defaults" };
  } catch (error) {
    return { env: {}, note: `Project settings not applied: ${(error as Error).message}` };
  }
}

/** Start the dedicated server for the open project in dev mode with its Project Settings (no-op when running). */
export async function startDedicatedServer(paths: ProjectPaths): Promise<void> {
  if (current || starting)
    return;

  starting = true;
  let settings: Awaited<ReturnType<typeof localServerEnv>>;
  try {
    settings = await localServerEnv(paths);
  } finally {
    starting = false;
  }

  const child = spawn("npm", ["run", "dev", "-w", "@radianengine/server"], {
    cwd: paths.root,
    shell: process.platform === "win32",
    env: { ...process.env, ...settings.env, FORCE_COLOR: "0", VAST_PROJECT: paths.project.file },
  });
  const server: DedicatedServer = { process: child, startedAt: Date.now(), log: [settings.note] };

  const pipe = (chunk: Buffer) => {
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (!line.trim())
        continue;

      server.log.push(line);
      if (server.log.length > 2000)
        server.log.splice(0, 1000);
    }
  };

  child.stdout?.on("data", pipe);
  child.stderr?.on("data", pipe);
  child.on("close", () => {
    if (current === server)
      current = null;
  });

  current = server;
}

/** Stop the dedicated server, killing the whole process tree on Windows. */
export function stopDedicatedServer(): void {
  const server = current;
  if (!server)
    return;

  current = null;
  if (process.platform === "win32" && server.process.pid)
    spawn("taskkill", ["/pid", String(server.process.pid), "/t", "/f"]);
  else
    server.process.kill("SIGINT");
}
