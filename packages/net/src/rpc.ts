import { Guid, Log, TypeLibrary, stableHash } from "@radianengine/engine";
import { ByteReader, ByteWriter } from "./bytestream.ts";
import { readArgs, writeArgs } from "./codecs.ts";
import { MessageType } from "./protocol.ts";
import { RateLimits } from "./rate-limit.ts";
import { Connection, NetworkContext, registerMessageHandler, type RpcFilter } from "./session.ts";

/** Options for the static RPC decorators (engine `[Rpc.Broadcast( NetFlags... )]`). */
export interface RpcOptions {
  /** Ride the unreliable channel (engine `NetFlags.Unreliable` / `UnreliableNoDelay`). */
  unreliable?: boolean;
  /**
   * `@Rpc.broadcast` only: let a client originate the broadcast, which the host then runs and relays to everyone
   * else. Off by default, so a broadcast is host-originated unless it says otherwise: the host drops a client's
   * attempt to call it (logging the first few), since relaying it would let any player put words, notices or UI
   * state in front of every other player. Engine `NetFlags.HostOnly` is the default here, not the exception.
   */
  clientCallable?: boolean;
  /**
   * The {@link RateLimits} budget a remote caller's calls count against (`@Rpc.host` and client-callable broadcasts):
   * calls over it are dropped, and a caller that keeps sending is disconnected. Unset: unlimited.
   */
  budget?: string;
}

type RpcMode = "broadcast" | "host";

/** A decorated static method. */
interface RpcMethod {
  mode: RpcMode;
  name: string;
  options: RpcOptions;
  impl: (...args: unknown[]) => unknown;
  owner: Function | null;
  id: number;
  /** Slot of {@link RpcOptions.budget} in {@link RateLimits}: -1 unlimited, undefined not looked up yet. */
  budgetIndex?: number;
}

/** Whether a remote `sender` may run `method` now under its budget (always, without one). */
function withinBudget(method: RpcMethod, sender: Connection): boolean {
  if (method.options.budget === undefined)
    return true;

  method.budgetIndex ??= RateLimits.indexOf(method.options.budget);
  return RateLimits.allowIndex(sender, method.budgetIndex);
}

const byId = new Map<number, RpcMethod>();
const unresolved: RpcMethod[] = [];
const warnedUnregistered = new Set<Function>();

/** Relay flag: a client-originated broadcast re-sent by the host, carrying the original caller. */
const FLAG_RELAYED = 1;

/** Identity of a static RPC: stable hash of "Registered.TypeName.method". */
function identityOf(method: RpcMethod): number {
  if (method.id)
    return method.id;

  const owner = method.owner!;
  let typeName = TypeLibrary.nameOf(owner);
  if (!typeName) {
    typeName = (owner as { name: string }).name;
    if (!warnedUnregistered.has(owner)) {
      warnedUnregistered.add(owner);
      Log.warning(`Rpc: ${typeName} is not @register()ed - its RPC identities will break once class names are minified`);
    }
  }

  method.id = stableHash(`${typeName}.${method.name}`);
  const existing = byId.get(method.id);
  // The same registered name and method from a newer class is code hotload replacing it, not a collision.
  const reloaded = existing?.owner && TypeLibrary.isRetired(existing.owner) && TypeLibrary.nameOf(existing.owner) === typeName && existing.name === method.name;
  if (existing && existing !== method && !reloaded)
    throw new Error(`Rpc identity collision for ${typeName}.${method.name}`);

  byId.set(method.id, method);
  return method.id;
}

function resolvePending(): void {
  for (let i = unresolved.length - 1; i >= 0; i--) {
    const method = unresolved[i];
    if (!method.owner)
      continue;

    identityOf(method);
    unresolved.splice(i, 1);
  }
}

function lookup(id: number): RpcMethod | undefined {
  let method = byId.get(id);
  if (!method && unresolved.length) {
    resolvePending();
    method = byId.get(id);
  }

  return method;
}

/** Send a host-originated broadcast directly without allocating a recipient list, and report whether local runs. */
function sendHostBroadcast(context: NetworkContext, id: number, args: readonly unknown[], reliable: boolean): boolean {
  const filter: RpcFilter | undefined = context._filters[context._filters.length - 1];
  let data: Uint8Array | null = null;

  if (filter?.include) {
    for (const targetId of filter.include) {
      const connection = context.connections.get(targetId);
      if (connection && connection !== context.local && connection.state !== "disconnected" && !filter.exclude?.has(targetId)) {
        data ??= encode(MessageType.RpcBroadcast, id, 0, null, args);
        context.sendTo(connection, data, reliable);
      }
    }

    return filter.include.has(context.local.id) && !filter.exclude?.has(context.local.id);
  }

  for (const connection of context.connections.values()) {
    if (connection !== context.local && connection.state === "active" && !filter?.exclude?.has(connection.id)) {
      data ??= encode(MessageType.RpcBroadcast, id, 0, null, args);
      context.sendTo(connection, data, reliable);
    }
  }

  return !filter?.exclude?.has(context.local.id);
}

function invoke(method: RpcMethod, args: unknown[], caller: Connection): void {
  const context = NetworkContext.current;
  const previous = context._caller;
  context._caller = caller;

  try {
    method.impl.apply(method.owner, args);
  } catch (error) {
    Log.error(`Rpc ${method.name} failed`, error);
  } finally {
    context._caller = previous;
  }
}

function encode(type: number, id: number, flags: number, caller: Guid | null, args: readonly unknown[]): Uint8Array {
  const writer = ByteWriter.rent();
  try {
    writer.u8(type).u32(id).u8(flags);
    if (flags & FLAG_RELAYED)
      writer.guid(caller);
    writeArgs(writer, args);
    return writer.toBytes();
  } finally {
    ByteWriter.release(writer);
  }
}

function wrap(mode: RpcMode, options: RpcOptions, impl: (...args: unknown[]) => unknown, context: ClassMethodDecoratorContext): (...args: unknown[]) => unknown {
  if (!context.static)
    throw new Error(`@Rpc.${mode} decorates static methods; use @Entity.${mode === "broadcast" ? "broadcast" : "host"} for entity instance RPCs`);

  const method: RpcMethod = { mode, name: String(context.name), options, impl, owner: null, id: 0 };
  unresolved.push(method);

  context.addInitializer(function (this: unknown) {
    method.owner = this as Function;
  });

  return function rpcWrapper(this: unknown, ...args: unknown[]): unknown {
    const session = NetworkContext.current;

    // Not networked: run locally, like the engine with no lobby.
    if (session.role === "offline" || !session.isActive) {
      invoke(method, args, session.local);
      return undefined;
    }

    const id = identityOf(method);

    if (mode === "host") {
      if (session.isHost)
        invoke(method, args, session.local);
      else
        session.sendToHost(encode(MessageType.RpcHost, id, 0, null, args), !options.unreliable);

      return undefined;
    }

    if (session.isHost) {
      const includesLocal = sendHostBroadcast(session, id, args, !options.unreliable);
      if (includesLocal)
        invoke(method, args, session.local);

      return undefined;
    }

    // A client-originated broadcast: run here now, the host runs and relays it to everyone else.
    session.sendToHost(encode(MessageType.RpcBroadcast, id, 0, null, args), !options.unreliable);
    invoke(method, args, session.local);
    return undefined;
  };
}

type MethodDecorator = (value: (...args: never[]) => unknown, context: ClassMethodDecoratorContext) => (...args: unknown[]) => unknown;

function decoratorFor(mode: RpcMode) {
  function decorate(value: (...args: never[]) => unknown, context: ClassMethodDecoratorContext): (...args: unknown[]) => unknown;
  function decorate(options?: RpcOptions): MethodDecorator;
  function decorate(arg?: unknown, context?: ClassMethodDecoratorContext): unknown {
    if (typeof arg === "function" && context)
      return wrap(mode, {}, arg as (...args: unknown[]) => unknown, context);

    const options = (arg as RpcOptions | undefined) ?? {};
    return (value: (...args: never[]) => unknown, ctx: ClassMethodDecoratorContext) => wrap(mode, options, value as (...args: unknown[]) => unknown, ctx);
  }

  return decorate;
}

function toIdSet(connections: Connection | Iterable<Connection | null | undefined> | null | undefined): Set<Guid> {
  const set = new Set<Guid>();
  if (!connections)
    return set;

  if (connections instanceof Connection) {
    set.add(connections.id);
    return set;
  }

  for (const connection of connections)
    if (connection)
      set.add(connection.id);

  return set;
}

/**
 * Static RPCs (engine `Rpc`). Decorate static methods of an `@register`ed class:
 *
 * - `@Rpc.broadcast` runs on every client (and the host). Called on a client it runs locally and
 *   the host relays it to everyone else.
 * - `@Rpc.host` runs on the host; called on a client it is forwarded.
 *
 * Target specific connections with `Rpc.filterInclude(connections, () => Chat.receive(text))`;
 * inside the body `Rpc.caller` is the connection that made the call.
 */
export const Rpc = {
  broadcast: decoratorFor("broadcast"),
  host: decoratorFor("host"),

  /** The connection that invoked the RPC currently executing (the local connection for local calls). */
  get caller(): Connection | null {
    return NetworkContext.current._caller;
  },

  /** Id of {@link caller}, or the empty guid. */
  get callerId(): Guid {
    return NetworkContext.current._caller?.id ?? Guid.empty;
  },

  /** Run `fn` with broadcasts limited to `connections` (engine `Rpc.FilterInclude`). */
  filterInclude<T>(connections: Connection | Iterable<Connection | null | undefined> | null | undefined, fn: () => T): T {
    const context = NetworkContext.current;
    context._filters.push({ include: toIdSet(connections), exclude: null });
    try {
      return fn();
    } finally {
      context._filters.pop();
    }
  },

  /** Run `fn` with broadcasts skipping `connections` (engine `Rpc.FilterExclude`). */
  filterExclude<T>(connections: Connection | Iterable<Connection | null | undefined> | null | undefined, fn: () => T): T {
    const context = NetworkContext.current;
    context._filters.push({ include: null, exclude: toIdSet(connections) });
    try {
      return fn();
    } finally {
      context._filters.pop();
    }
  },
};

function readCall(reader: ByteReader): { method: RpcMethod | undefined; id: number; flags: number; caller: Guid | null; args: unknown[] } {
  const id = reader.u32();
  const flags = reader.u8();
  const caller = flags & FLAG_RELAYED ? reader.guid() : null;
  const args = readArgs(reader);
  return { method: lookup(id), id, flags, caller, args };
}

registerMessageHandler(MessageType.RpcHost, (reader, sender) => {
  const context = NetworkContext.current;
  if (!context.isHost)
    return;

  const call = readCall(reader);
  if (!call.method || call.method.mode !== "host") {
    Log.warning(`Rpc: unknown host method ${call.id} from ${sender}`);
    return;
  }

  if (sender !== context.local && !withinBudget(call.method, sender))
    return;

  invoke(call.method, call.args, sender);
});

/** Client-originated broadcasts the host refused, per method, so a flood logs a few lines rather than one each. */
const refusedBroadcasts = new Map<number, number>();

registerMessageHandler(MessageType.RpcBroadcast, (reader, sender, reliable) => {
  const context = NetworkContext.current;
  const call = readCall(reader);
  if (!call.method || call.method.mode !== "broadcast") {
    Log.warning(`Rpc: unknown broadcast method ${call.id} from ${sender}`);
    return;
  }

  if (context.isHost) {
    // A client asked us to broadcast: only methods that opted in may be client-originated. Everything else is a
    // host -> clients push, and a client sending one is spoofing it.
    if (sender !== context.local && !call.method.options.clientCallable) {
      const seen = (refusedBroadcasts.get(call.id) ?? 0) + 1;
      refusedBroadcasts.set(call.id, seen);
      if (seen <= 3)
        Log.warning(`Rpc: refused client-originated broadcast ${call.method.name} from ${sender}`);
      return;
    }

    if (sender !== context.local && !withinBudget(call.method, sender))
      return;

    // Run it here and relay to everyone except the caller (who already ran it).
    if (sender !== context.local) {
      let data: Uint8Array | null = null;
      for (const connection of context.connections.values()) {
        if (connection !== context.local && connection.state === "active" && connection !== sender) {
          data ??= encode(MessageType.RpcBroadcast, call.id, FLAG_RELAYED, sender.id, call.args);
          context.sendTo(connection, data, reliable);
        }
      }
    }

    invoke(call.method, call.args, sender);
    return;
  }

  const caller = call.caller ? Connection.find(call.caller) ?? sender : sender;
  invoke(call.method, call.args, caller);
});
