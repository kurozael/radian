import { ConVarFlags, ConsoleSystem, Log, splitConsoleLine, type ConsoleCaller, type ConVarEntry } from "@radianengine/engine";
import { ByteWriter } from "./bytestream.ts";
import { NetworkContext, registerMessageHandler, type Connection } from "./session.ts";

/**
 * Console traffic between host and clients (engine `ConVarFlags.Replicated` and `ConVarFlags.Server`). Library message
 * types sit beside the entity kernel's (32-47).
 */
export const ConsoleMessage = {
  /** Host -> client: replicated variables as (name, value) pairs; the whole set on join, then each change. */
  ConVars: 48,
  /** Client -> host: a console line whose commands run on the server. */
  Command: 49,
} as const;

/** Longest console line a client may forward, so a hostile peer cannot make the host parse megabytes. */
const MAX_LINE = 2048;

/**
 * Console networking: replicated variables follow the host, and server commands typed on a client run on the host as
 * that client. Installed by importing `@radianengine/net`; game code decides who is an admin through {@link isAdmin}.
 *
 * - When a client finishes loading, the host sends every {@link ConVarFlags.Replicated} variable; afterwards each change
 *   on the host is broadcast. Clients apply them with `ConsoleSystem.applyReplicated` and refuse local changes.
 * - A client running a {@link ConVarFlags.Server} command forwards the line (`ConsoleSystem.forwardToServer`); the host
 *   runs only its server commands, and replicated variable changes only from admins, with the client as the caller.
 */
export const ConsoleNetwork = {
  /** Host: whether a connection has admin rights (admin commands, replicated variables). Set by game code. */
  isAdmin: ((connection: Connection) => connection.isHost) as (connection: Connection) => boolean,

  /** The console caller for a remote connection. */
  callerFor(connection: Connection): ConsoleCaller {
    return { name: connection.displayName, isAdmin: ConsoleNetwork.isAdmin(connection) };
  },

  /** Host: the replicated variables as one message (all of them, or just `entries`). */
  snapshot(entries?: ReadonlyArray<[name: string, value: string]>): Uint8Array {
    const values = entries ?? ConsoleSystem.replicatedValues();
    const writer = new ByteWriter().u8(ConsoleMessage.ConVars).u16(values.length);
    for (const [name, value] of values)
      writer.string(name).string(value);

    return writer.toBytes();
  },

  /** Host: run a forwarded console line from `sender`. Only server commands, and replicated variables for admins. */
  runForwarded(line: string, sender: Connection): void {
    const caller = ConsoleNetwork.callerFor(sender);
    for (const [name, ...args] of splitConsoleLine(line)) {
      const entry = ConsoleSystem.find(name);
      if (!entry) {
        Log.warning(`[Console] ${caller.name} ran unknown command ${name}`);
        continue;
      }

      if (entry.kind === "command") {
        if ((entry.flags & (ConVarFlags.Server | ConVarFlags.Admin)) === 0) {
          Log.warning(`[Console] ${caller.name} tried to run client command ${entry.name} on the server`);
          continue;
        }

        Log.info(`[Console] ${caller.name}: ${[entry.name, ...args].join(" ")}`);
        ConsoleSystem.withCaller(caller, sender, () => ConsoleSystem.invoke(entry, args, caller));
        continue;
      }

      if ((entry.flags & ConVarFlags.Replicated) === 0 || args.length === 0)
        continue;

      if (!caller.isAdmin) {
        Log.warning(`[Console] ${caller.name} may not change ${entry.name}`);
        continue;
      }

      Log.info(`[Console] ${caller.name} set ${entry.name} ${args.join(" ")}`);
      ConsoleSystem.withCaller(caller, sender, () => ConsoleSystem.setValue(entry.name, args.join(" "), caller));
    }
  },
};

/** Broadcast a replicated variable's change from the host to every active client. */
function onChanged(entry: ConVarEntry): void {
  if ((entry.flags & ConVarFlags.Replicated) === 0)
    return;

  const context = NetworkContext.current;
  if (!context || context.role !== "host")
    return;

  const message = ConsoleNetwork.snapshot([[entry.name, ConsoleSystem.getValue(entry.name) ?? ""]]);
  for (const connection of context.connections.values()) {
    if (!connection.isHost && connection.isActive)
      context.sendTo(connection, message, true);
  }
}

ConsoleSystem.onChanged = onChanged;

// A client of a remote host forwards server commands and takes replicated values from the host.
Object.defineProperty(ConsoleSystem, "isRemoteClient", {
  get: () => NetworkContext.current?.role === "client",
  configurable: true,
});

ConsoleSystem.forwardToServer = (line) => {
  const context = NetworkContext.current;
  if (context?.role !== "client")
    return;

  context.sendToHost(new ByteWriter().u8(ConsoleMessage.Command).string(line.slice(0, MAX_LINE)).toBytes(), true);
};

NetworkContext.clientActiveHooks.add((context, connection) => {
  if (ConsoleSystem.replicatedValues().length > 0)
    context.sendTo(connection, ConsoleNetwork.snapshot(), true);
});

registerMessageHandler(ConsoleMessage.ConVars, (reader) => {
  if (NetworkContext.current.role !== "client")
    return;

  const count = reader.u16();
  for (let i = 0; i < count; i++) {
    const name = reader.string();
    const value = reader.string();
    ConsoleSystem.applyReplicated(name, value);
  }
});

registerMessageHandler(ConsoleMessage.Command, (reader, sender) => {
  if (NetworkContext.current.role !== "host" || sender.isHost)
    return;

  const line = reader.string();
  if (line.length > MAX_LINE)
    return;

  ConsoleNetwork.runForwarded(line, sender);
});
