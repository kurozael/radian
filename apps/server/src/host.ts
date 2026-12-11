// The generic dedicated server: hosts any project's authoritative world and accepts browser clients over
// WebRTC. `main.ts` (dev) and the publish build's generated entry both call runServer with the project's
// evaluated code.
import { existsSync, readFileSync } from "node:fs";
import { totalmem } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { getHeapStatistics } from "node:v8";
import { createInterface } from "node:readline";
import { Application, ConsoleSystem, CookieContainer, FileSystem, Game, Language, Log, Physics, Project, ResourceLibrary, Scene, loadSceneJson, type ProjectConfig, type ServerEntry } from "@radianengine/engine";
import { FileAssetProvider, FileCookieStore, NodeFileStore } from "@radianengine/engine/node";
import {
  JoinQueue,
  NetworkHost,
  RateLimits,
  WebRtcServerTransport,
  shutdownWebRtc,
  type NetworkContext,
} from "@radianengine/net/server";
import { ServerOptionError, parseServerOptions, serverHelp, type ServerOptions } from "./options.ts";
import { AUTH_OPTIONS, AuthConfigError, createServerAuth } from "./auth.ts";
import { FixedTicker } from "./ticker.ts";
import { openConsoleSocket } from "./console-socket.ts";
import { installCrashHandlers, type CrashCounters } from "./crash.ts";

/** What {@link runServer} needs: the project and its already-evaluated server entry. */
export interface ServerLaunch {
  /** The project being served. */
  project: ProjectConfig;
  /** Default export of the project's server entry module, or null when the project has none. */
  entry: ServerEntry<NetworkContext> | null;
  /** Assets folder used when neither `--assets` nor `VAST_ASSETS` is given. */
  defaultAssets: string;
  /** Command line arguments (default `process.argv.slice(2)`). */
  argv?: string[];
}

/** The Node major version the server is built and tested for (the current LTS). */
const RECOMMENDED_NODE_MAJOR = 24;

/** Exit code for a configuration the server cannot start with. */
const EXIT_CONFIG = 2;

/**
 * Exit code after a graceful shutdown the game asked for to come back up (engine `Game.Load`, such as Vast's daily
 * restart): the service manager restarts the process on its installed build (docs/deploy-linux.md). 75 is
 * EX_TEMPFAIL, "try again".
 */
export const EXIT_RESTART = 75;

/** The process's soft open-file limit on Linux (from /proc), or null where it cannot be read. */
function openFileLimit(): number | null {
  if (process.platform !== "linux")
    return null;

  try {
    const line = readFileSync("/proc/self/limits", "utf8").split("\n").find((l) => l.startsWith("Max open files"));
    const soft = line?.slice("Max open files".length).trim().split(/\s+/)[0];
    return soft === "unlimited" ? Infinity : soft ? Number(soft) : null;
  } catch {
    return null;
  }
}

/** The `+name arg...` groups of a command line as console lines: each `+word` starts one, following plain words are its arguments. */
export function launchConsoleLines(argv: readonly string[]): string[] {
  const groups: string[][] = [];
  let current: string[] | null = null;
  for (const arg of argv) {
    if (arg.startsWith("+") && arg.length > 1) {
      current = [arg.slice(1)];
      groups.push(current);
    } else if (arg.startsWith("-")) {
      current = null;
    } else if (current) {
      current.push(/\s/.test(arg) ? `"${arg}"` : arg);
    }
  }

  return groups.map((words) => words.join(" "));
}

/**
 * Log the runtime and network setup, and warn about anything that will hurt a public deployment: an old Node, too few
 * file descriptors or UDP ports for the player limit, ICE candidates nobody outside the LAN can reach, and signaling
 * that only localhost pages may use.
 */
function logEnvironment(options: ServerOptions, maxPeers: number): void {
  const major = Number(process.versions.node.split(".")[0]);
  const heapMb = Math.round(getHeapStatistics().heap_size_limit / 2 ** 20);
  const constrained = process.constrainedMemory?.() ?? 0;
  const memoryLimit = constrained > 0 && constrained < totalmem() ? `, container memory limit ${Math.round(constrained / 2 ** 20)} MB` : "";
  Log.info(`[Server] Node ${process.versions.node} on ${process.platform}-${process.arch}, V8 heap limit ${heapMb} MB${memoryLimit}`);
  if (major < RECOMMENDED_NODE_MAJOR)
    Log.warning(`[Server] Node ${process.versions.node} is older than the supported Node ${RECOMMENDED_NODE_MAJOR} LTS`);

  // libdatachannel holds one UDP socket per peer (none extra with the mux); browsers also keep the signaling HTTP
  // connection alive for a few seconds after joining. Node raises the soft limit to the hard limit at startup.
  const needed = (options.iceUdpMux ? 0 : maxPeers) + maxPeers + 512;
  const limit = openFileLimit();
  if (limit !== null) {
    if (limit < needed)
      Log.warning(`[Server] open-file limit is ${limit} but ${options.maxPlayers} players need about ${needed}: raise LimitNOFILE (systemd) or ulimit -n (see docs/deploy-linux.md)`);
    else
      Log.info(`[Server] open-file limit ${limit === Infinity ? "unlimited" : limit} (about ${needed} needed for ${options.maxPlayers} players)`);
  }

  const range = options.portRange;
  if (range) {
    const ports = range.end - range.begin + 1;
    Log.info(`[Server] WebRTC UDP ${options.iceUdpMux ? `port ${range.begin} shared by every peer` : `ports ${range.begin}-${range.end} (one per peer)`}`);
    if (!options.iceUdpMux && ports < maxPeers)
      Log.warning(`[Server] --port-range has ${ports} ports but up to ${maxPeers} peers may connect; connections beyond that fail to gather`);
  } else {
    Log.info("[Server] WebRTC UDP on ephemeral ports (set --port-range to open a fixed range in the firewall)");
  }

  if (options.publicIp)
    Log.info(`[Server] ICE candidates advertise ${options.publicIp}${options.bind ? `, sockets bound to ${options.bind}` : ""}`);
  else if (options.iceServers.length)
    Log.info(`[Server] ICE discovers its public address through ${options.iceServers.join(", ")}`);
  else
    Log.info(`[Server] ICE candidates are ${options.bind ?? "this machine's interface addresses"}; behind NAT set --public-ip or --stun`);

  if (options.origins === undefined)
    Log.warning("[Server] only localhost pages may connect - set --origins to the client's site (e.g. https://play.example.com)");
}

/**
 * Start the dedicated server: set up assets, create the scene (loading `--scene` or the project's startup scene),
 * open the WebRTC host, hand the session to the project's server entry and tick at the project's tick rate until
 * SIGINT/SIGTERM, which shut down gracefully and exit 0. Unknown command line options are passed to the entry as
 * `argv`. Project code must already be imported so its types and systems exist before the scene does.
 */
export async function runServer(launch: ServerLaunch): Promise<void> {
  const { project, entry } = launch;
  const argv = launch.argv ?? process.argv.slice(2);
  const env = process.env;

  let options: ServerOptions;
  try {
    options = parseServerOptions(argv, env, { assets: launch.defaultAssets, tickRate: project.tickRate, maxPlayers: project.maxPlayers });
  } catch (error) {
    if (!(error instanceof ServerOptionError))
      throw error;

    Log.error(`[Server] ${error.message} (--help lists the options)`);
    process.exit(EXIT_CONFIG);
  }

  if (options.help) {
    console.log(serverHelp(project.title, [{ heading: "Sign-in options:", options: AUTH_OPTIONS }]));
    process.exit(0);
  }

  let auth: ReturnType<typeof createServerAuth>;
  try {
    auth = createServerAuth(argv, env);
  } catch (error) {
    if (!(error instanceof AuthConfigError))
      throw error;

    Log.error(`[Server] ${error.message}`);
    process.exit(EXIT_CONFIG);
  }

  const { tickRate, maxPlayers } = options;
  const serverName = options.name ?? project.title;
  const assets = resolve(options.assets);
  const startedAt = Date.now();
  // Room for players still connecting or being dropped, without letting offers open unlimited sockets.
  const maxPeers = maxPlayers + Math.max(16, Math.ceil(maxPlayers / 20));

  Application.isDedicatedServer = true;
  Project.current = project;

  // Game.cookies, saved console variables and the game's own saves (FileSystem.data) live in files beside the server
  // (VAST_DATA, default ./data).
  const dataFolder = resolve(env.VAST_DATA ?? "data");
  CookieContainer.defaultStore = new FileCookieStore(resolve(dataFolder, "cookies"));
  FileSystem.data.setStore(new NodeFileStore(dataFolder));
  Log.info(`[Server] ${serverName} (${project.fullIdent}), data in ${dataFolder}`);
  logEnvironment(options, maxPeers);

  if (existsSync(assets)) {
    ResourceLibrary.setProvider(new FileAssetProvider(assets));
    Log.info(`[Server] assets: ${assets}`);
    // Phrases resolve on the server too (logs, published catalogues), in English like an engine dedicated server.
    await Language.load("en");
  } else {
    Log.warning(`[Server] assets folder ${assets} not found - running without content`);
  }

  // Box3D (WASM) and the project's collision rules load before the scene exists, so bodies build as it loads.
  const physicsStarted = Date.now();
  await Physics.init();
  Log.info(`[Server] physics ready (${Date.now() - physicsStarted} ms)`);

  // `+name value` arguments run as console lines before the world starts (the engine's `+convar` launch options), e.g.
  // `+vast.skip_tutorial 1`.
  for (const line of launchConsoleLines(argv)) {
    Log.info(`[Server] ${line}`);
    ConsoleSystem.run(line);
  }

  const scene = new Scene({ tickRate });

  // `--scene none` starts empty even when the project has a startup scene. Asset paths are normalized like every
  // other asset lookup (lowercase, forward slashes), so a mixed-case path that works on Windows also works on Linux.
  const scenePath = options.scene ?? project.startupScene;
  if (scenePath && scenePath !== "none") {
    const file = isAbsolute(scenePath) ? scenePath : resolve(assets, ResourceLibrary.normalizePath(scenePath));
    if (existsSync(file)) {
      loadSceneJson(scene, JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>);
      await scene.finishLoading();
      Log.info(`[Server] loaded scene ${scenePath} (${scene.getAllObjects().length} objects)`);
    } else {
      Log.warning(`[Server] scene ${scenePath} not found in ${assets}`);
    }
  }

  let session: NetworkContext | null = null;
  let transport: WebRtcServerTransport | null = null;
  let crashes: CrashCounters | null = null;

  // Connected players by account id, kept by the session listener below: the join queue asks on every signaling
  // request (and for every queued entry it sweeps), so this must not scan the connection list each time.
  const activeAccounts = new Map<string, number>();
  const hasActiveAccount = (accountId: string): boolean => activeAccounts.has(accountId);

  const joinQueue = new JoinQueue({
    activeCount: () => Math.max(session ? session.connections.size - 1 : 0, transport?.peerCount ?? 0),
    maxPlayers,
    hasActiveAccount,
  });

  transport = new WebRtcServerTransport({
    port: options.port,
    host: options.host,
    allowedOrigins: options.origins,
    iceServers: options.iceServers,
    portRangeBegin: options.portRange?.begin,
    portRangeEnd: options.portRange?.end,
    enableIceUdpMux: options.iceUdpMux || undefined,
    bindAddress: options.bind,
    publicIp: options.publicIp,
    tls: options.tls,
    trustProxy: options.trustProxy,
    peerThread: options.peerThread,
    maxPeers,
    authorizeOffer: auth.authorizeOffer,
    joinQueue,
    resolveQueueAccount: auth.resolveQueueAccount,
    profile: entry?.profile
      ? (account) => (session ? session.run(() => entry.profile!(account)) : { hasSave: false, characterCount: 0, characters: [] })
      : undefined,
    status: () => ({
      name: serverName,
      ident: project.fullIdent,
      version: Application.version,
      players: session ? session.connections.size - 1 : 0,
      maxPlayers,
      tickRate,
      startedAt,
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      auth: { mode: auth.mode, issuer: auth.issuer },
      // Health that is otherwise only in the log: errors nothing handled, and clients the request budgets refused.
      errors: { unhandledRejections: crashes?.unhandledRejections ?? 0, uncaughtExceptions: crashes?.uncaughtExceptions ?? 0 },
      rateLimits: { refused: RateLimits.stats.refused, kicked: RateLimits.stats.kicked },
      ...(session && entry?.status ? session.run(() => entry.status!()) : {}),
    }),
  });

  try {
    session = await NetworkHost.start(transport, {
      scene,
      tickRate,
      hostName: `${serverName} Dedicated Server`,
      maxConnections: maxPlayers,
      authenticate: auth.authenticate,
      accounts: auth,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    Log.error(`[Server] cannot listen on port ${options.port}${code === "EADDRINUSE" ? " - it is already in use" : code === "EACCES" ? " - permission denied (ports below 1024 need privileges)" : ""}`, error);
    shutdownWebRtc();
    process.exit(1);
  }

  const host = session;
  host.addListener({
    isNetworkListener: true,
    onConnected(connection) {
      if (!connection.isHost && connection.accountId)
        activeAccounts.set(connection.accountId, (activeAccounts.get(connection.accountId) ?? 0) + 1);
    },
    onDisconnected(connection) {
      if (connection.isHost || !connection.accountId)
        return;

      const left = (activeAccounts.get(connection.accountId) ?? 0) - 1;
      if (left > 0)
        activeAccounts.set(connection.accountId, left);
      else
        activeAccounts.delete(connection.accountId);
    },
  });

  if (entry?.start)
    await host.run(() => entry.start!({ scene, session: host, project, argv, env }));

  const ticker = new FixedTicker(tickRate, (dt) => {
    host.poll();
    scene.tick(dt);
  });

  ticker.start();
  Log.info(`[Server] running at ${tickRate} Hz on port ${transport.port}`);

  // The server console: each line of standard input runs as console commands (`help` lists them), in the session.
  if (process.stdin.readable && !process.stdin.closed) {
    const console = createInterface({ input: process.stdin, terminal: false });
    console.on("line", (line) => {
      if (line.trim().length > 0)
        host.run(() => ConsoleSystem.run(line));
    });
  }

  // The same console over a local socket, for tools on the machine (Deploy's restart countdown) when stdin is not attached.
  const consoleSocket = options.consoleSocket ? openConsoleSocket(options.consoleSocket, (line) => host.run(() => ConsoleSystem.run(line)), (message) => Log.info(message)) : null;

  let shuttingDown = false;

  /**
   * Graceful shutdown, in order: stop accepting players (the signaling listener closes), stop the simulation, let the
   * project flush its state while everyone is still connected, then tell every client why and close their links.
   * Exits 0 when that completes, 1 when it fails or overruns `--shutdown-timeout`; a second signal exits at once.
   */
  const shutdown = async (signal: string, cleanExitCode = 0, reason = "Server shutting down"): Promise<void> => {
    if (shuttingDown) {
      Log.warning(`[Server] ${signal} during shutdown - exiting immediately`);
      process.exit(1);
    }

    shuttingDown = true;
    Log.info(`[Server] ${signal} - shutting down (${host.connections.size - 1} players connected)`);
    const watchdog = setTimeout(() => {
      Log.error(`[Server] shutdown took longer than ${options.shutdownTimeoutSeconds} s - exiting`);
      process.exit(1);
    }, options.shutdownTimeoutSeconds * 1000);

    let exitCode = cleanExitCode;
    try {
      consoleSocket?.close();
      await transport.stopAccepting();
      ticker.stop();
      try {
        await host.run(() => entry?.stop?.());
      } catch (error) {
        Log.error("[Server] project stop failed", error);
        exitCode = 1;
      }

      await host.disconnect(reason);
    } catch (error) {
      Log.error("[Server] shutdown failed", error);
      exitCode = 1;
    }

    shutdownWebRtc();
    clearTimeout(watchdog);
    Log.info(`[Server] stopped after ${Math.round((Date.now() - startedAt) / 1000)} s`);
    process.exit(exitCode);
  };

  // An uncaught exception saves the world through the same shutdown and exits 1 (systemd restarts the server); an
  // unhandled rejection is logged and counted (engine semantics: game code's unawaited async work failing carries on).
  crashes = installCrashHandlers(process, { shutdown, timeoutMs: (options.shutdownTimeoutSeconds + 5) * 1000 });

  // The game asked to load its package again (engine `Game.Load`): the same graceful shutdown, exiting with the restart
  // code so the service manager brings the server back on its installed build.
  Game.loadHandler = (ident) => void shutdown(`Game.Load(${ident})`, EXIT_RESTART, "Server restarting");

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  // Ctrl+Break in a Windows console; SIGTERM is never delivered there.
  if (process.platform === "win32")
    process.on("SIGBREAK", () => void shutdown("SIGBREAK"));

  // Certificate renewals (certbot deploy hooks) send SIGHUP; without TLS it keeps its default of ending the process.
  if (options.tls)
    process.on("SIGHUP", () => {
      try {
        transport.reloadTls();
      } catch (error) {
        Log.error("[Server] TLS reload failed - keeping the current certificate", error);
      }
    });
}
