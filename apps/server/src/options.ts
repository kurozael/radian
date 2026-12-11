import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { parseArgs } from "node:util";

/** One command line option of the dedicated server. */
export interface ServerOptionSpec {
  /** Long option name, without the dashes. */
  name: string;
  /** Environment variable used when the option is not given; empty for none. */
  env: string;
  /** Placeholder for the value in `--help`; absent for switches. */
  value?: string;
  /** One-line description for `--help`. */
  description: string;
}

/** The parsed and validated server configuration. */
export interface ServerOptions {
  /** Signaling and status port. */
  port: number;
  /** Display name advertised in `GET /status`, or undefined for the project's title. */
  name: string | undefined;
  /** Address the signaling listener binds, or undefined for all. */
  host: string | undefined;
  /** Assets folder (not yet resolved against the working directory). */
  assets: string;
  /** Scene to load instead of the project's startup scene ("none" for an empty world). */
  scene: string | undefined;
  /** Simulation rate in Hz. */
  tickRate: number;
  /** Player limit. */
  maxPlayers: number;
  /** Origins allowed to signal: a list, `"*"`, or undefined for the localhost-only default. */
  origins: string[] | "*" | undefined;
  /** STUN/TURN server URLs. */
  iceServers: string[];
  /** UDP port range for ICE, or null for ephemeral ports. */
  portRange: { begin: number; end: number } | null;
  /** All peers share the first port of the range. */
  iceUdpMux: boolean;
  /** Local address for the ICE UDP sockets. */
  bind: string | undefined;
  /** Address advertised in ICE candidates (1:1 NAT). */
  publicIp: string | undefined;
  /** PEM certificate and key for HTTPS signaling. */
  tls: { certFile: string; keyFile: string } | undefined;
  /** Client addresses from X-Forwarded-For. */
  trustProxy: boolean;
  /** libdatachannel (every WebRTC send and receive) runs on a thread of its own instead of the game thread. */
  peerThread: boolean;
  /** Seconds a graceful shutdown may take before the process exits with code 1. */
  shutdownTimeoutSeconds: number;
  /** Unix socket whose lines run as console commands (Deploy's restart countdown), or undefined for none. */
  consoleSocket: string | undefined;
  /** `--help` was given. */
  help: boolean;
}

/** A command line or environment value the server cannot run with. */
export class ServerOptionError extends Error {}

/** Every option `runServer` understands, in `--help` order. Anything else is passed to the project's server entry. */
export const SERVER_OPTIONS: readonly ServerOptionSpec[] = [
  { name: "port", env: "VAST_PORT", value: "<port>", description: "Port for signaling (POST /rtc/offer) and GET /status. Default 7777." },
  { name: "name", env: "VAST_SERVER_NAME", value: "<name>", description: "Display name advertised in GET /status. Default: the project's Title." },
  { name: "host", env: "VAST_HOST", value: "<address>", description: "Address the signaling listener binds. Default all interfaces." },
  { name: "assets", env: "VAST_ASSETS", value: "<folder>", description: "Assets folder. Default: assets next to main.js." },
  { name: "scene", env: "VAST_SCENE", value: "<path|none>", description: "Scene to load instead of the project's startup scene." },
  { name: "tick", env: "VAST_TICK_RATE", value: "<hz>", description: "Simulation rate. Default: the project's TickRate." },
  { name: "max-players", env: "VAST_MAX_PLAYERS", value: "<count>", description: "Player limit. Default: the project's MaxPlayers." },
  { name: "origins", env: "VAST_ALLOWED_ORIGINS", value: "<list|*>", description: "Comma-separated page origins allowed to connect (the client's site). Default: localhost only." },
  { name: "port-range", env: "VAST_ICE_PORT_RANGE", value: "<first-last>", description: "UDP ports for WebRTC, one per player (open them in the firewall). Default: ephemeral ports." },
  { name: "ice-udp-mux", env: "VAST_ICE_UDP_MUX", description: "Every player shares the first port of --port-range instead (experimental)." },
  { name: "bind", env: "VAST_BIND", value: "<address>", description: "Local address the WebRTC UDP sockets bind; only it is offered to clients. Default all." },
  { name: "public-ip", env: "VAST_PUBLIC_IP", value: "<address>", description: "Advertise this address in ICE candidates: the public IP of a 1:1 NAT (cloud VMs)." },
  { name: "stun", env: "VAST_STUN", value: "<urls>", description: "Comma-separated STUN/TURN servers to discover a public address instead (stun:host:port)." },
  { name: "tls-cert", env: "VAST_TLS_CERT", value: "<file>", description: "PEM certificate chain: serve signaling over HTTPS (needed for clients on https pages)." },
  { name: "tls-key", env: "VAST_TLS_KEY", value: "<file>", description: "PEM private key for --tls-cert. SIGHUP reloads both." },
  { name: "trust-proxy", env: "VAST_TRUST_PROXY", description: "Take client addresses from X-Forwarded-For (one reverse proxy in front)." },
  { name: "peer-thread", env: "VAST_PEER_THREAD", description: "Run WebRTC (every datagram's encryption and send) on a thread of its own, off the game thread." },
  { name: "shutdown-timeout", env: "VAST_SHUTDOWN_TIMEOUT", value: "<seconds>", description: "Exit with code 1 if a graceful shutdown takes longer. Default 15." },
  { name: "console-socket", env: "VAST_CONSOLE_SOCKET", value: "<path>", description: "Unix socket (mode 600) whose lines run as console commands, for local tools such as Deploy. Linux and macOS." },
  { name: "help", env: "", description: "Show this help and exit." },
];

/** True for the usual spellings of an enabled environment switch. */
function envSwitch(value: string | undefined): boolean {
  return value !== undefined && /^(?:1|true|yes|on)$/i.test(value.trim());
}

/** A whole number within [min, max], or a {@link ServerOptionError} naming the option. */
function integer(name: string, text: string, min: number, max: number): number {
  const value = Number(text);
  if (!/^\s*\d+\s*$/.test(text) || value < min || value > max)
    throw new ServerOptionError(`--${name} must be a whole number from ${min} to ${max}, got "${text}"`);

  return value;
}

/** A titled group of options for `--help`, such as the sign-in options from auth.ts. */
export interface ServerOptionSection {
  /** Heading printed above the options. */
  heading: string;
  /** The options, in order. */
  options: readonly ServerOptionSpec[];
}

/** `--help` text: {@link SERVER_OPTIONS}, then `sections`, aligned as one list. */
export function serverHelp(title: string, sections: readonly ServerOptionSection[] = []): string {
  const all = [{ heading: "Options (each also read from the environment variable in brackets):", options: SERVER_OPTIONS }, ...sections];
  const flag = (o: ServerOptionSpec) => `--${o.name}${o.value ? ` ${o.value}` : ""}`;
  const width = Math.max(...all.flatMap((s) => s.options.map((o) => flag(o).length)));
  const lines = all.flatMap((section, i) => [
    ...(i > 0 ? [""] : []),
    section.heading,
    ...section.options.map((o) => `  ${flag(o).padEnd(width)}  ${o.description}${o.env ? ` [${o.env}]` : ""}`),
  ]);

  return [`${title} dedicated server`, "", ...lines, "", "Other options are passed to the project's server entry."].join("\n");
}

/**
 * Parse the server's command line, falling back to `VAST_*` environment variables and the project's settings, and
 * validate every value so a misconfigured deployment stops at startup with a clear message instead of failing later
 * (a port range the kernel refuses, a public IP that is a host name, half a TLS configuration).
 */
export function parseServerOptions(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, defaults: { assets: string; tickRate: number; maxPlayers: number }): ServerOptions {
  const switches = new Set(["ice-udp-mux", "trust-proxy", "peer-thread", "help"]);
  const { values } = parseArgs({
    args: [...argv],
    strict: false,
    options: {
      project: { type: "string" },
      ...Object.fromEntries(SERVER_OPTIONS.map((o) => [o.name, { type: switches.has(o.name) ? ("boolean" as const) : ("string" as const) }])),
    },
  });

  const text = (name: string): string | undefined => {
    const value = values[name];
    if (value === true && !switches.has(name))
      throw new ServerOptionError(`--${name} needs a value`);

    if (typeof value === "string")
      return value;

    const spec = SERVER_OPTIONS.find((o) => o.name === name);
    const fromEnv = spec?.env ? env[spec.env] : undefined;
    return fromEnv !== undefined && fromEnv !== "" ? fromEnv : undefined;
  };

  const flag = (name: string): boolean => {
    if (values[name] === true)
      return true;

    const spec = SERVER_OPTIONS.find((o) => o.name === name);
    return !!spec?.env && envSwitch(env[spec.env]);
  };

  const address = (name: string): string | undefined => {
    const value = text(name);
    if (value !== undefined && isIP(value) === 0)
      throw new ServerOptionError(`--${name} must be an IP address, got "${value}"`);

    return value;
  };

  let portRange: ServerOptions["portRange"] = null;
  const rangeText = text("port-range");
  if (rangeText !== undefined) {
    const match = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(rangeText);
    if (!match)
      throw new ServerOptionError(`--port-range must look like 40000-42999, got "${rangeText}"`);

    // libdatachannel ignores a range starting at or below 1024, silently using ephemeral ports instead.
    const begin = integer("port-range", match[1], 1025, 65535);
    const end = integer("port-range", match[2] ?? match[1], begin, 65535);
    portRange = { begin, end };
  }

  const iceUdpMux = flag("ice-udp-mux");
  if (iceUdpMux && !portRange)
    throw new ServerOptionError("--ice-udp-mux needs --port-range to pick its port, e.g. --port-range 40000-40000");

  const certFile = text("tls-cert");
  const keyFile = text("tls-key");
  if (!!certFile !== !!keyFile)
    throw new ServerOptionError("--tls-cert and --tls-key go together");

  for (const file of [certFile, keyFile])
    if (file && !existsSync(file))
      throw new ServerOptionError(`TLS file ${file} does not exist`);

  const origins = text("origins");
  const stun = text("stun");
  const tick = text("tick");
  const maxPlayers = text("max-players");
  const shutdown = text("shutdown-timeout");

  const tickRate = tick === undefined ? defaults.tickRate : Number(tick);
  if (!(tickRate > 0 && tickRate <= 1000))
    throw new ServerOptionError(`--tick must be a rate in Hz from 1 to 1000, got "${tick}"`);

  const shutdownTimeoutSeconds = shutdown === undefined ? 15 : Number(shutdown);
  if (!(shutdownTimeoutSeconds > 0))
    throw new ServerOptionError(`--shutdown-timeout must be a positive number of seconds, got "${shutdown}"`);

  const serverName = text("name")?.trim();

  return {
    port: integer("port", text("port") ?? "7777", 0, 65535),
    name: serverName && serverName.length > 0 ? serverName : undefined,
    host: text("host"),
    assets: text("assets") ?? defaults.assets,
    scene: text("scene"),
    tickRate,
    maxPlayers: maxPlayers === undefined ? defaults.maxPlayers : integer("max-players", maxPlayers, 1, 1_000_000),
    origins: origins === undefined ? undefined : origins.trim() === "*" ? "*" : origins.split(",").map((o) => o.trim().replace(/\/+$/, "")).filter(Boolean),
    iceServers: stun ? stun.split(",").map((s) => s.trim()).filter(Boolean) : [],
    portRange,
    iceUdpMux,
    bind: address("bind"),
    publicIp: address("public-ip"),
    tls: certFile && keyFile ? { certFile, keyFile } : undefined,
    trustProxy: flag("trust-proxy"),
    peerThread: flag("peer-thread"),
    shutdownTimeoutSeconds,
    consoleSocket: text("console-socket"),
    help: values.help === true,
  };
}
