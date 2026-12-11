import { Component, Game, Guid, Log, Time, type Scene } from "@radianengine/engine";
import { ByteReader, ByteWriter } from "./bytestream.ts";
import {
  DEFAULT_TIMEOUT,
  FRAGMENT_CHUNK,
  FRAGMENT_THRESHOLD,
  MAX_INBOUND_MESSAGE_SIZE,
  MAX_MESSAGE_SIZE,
  MessageType,
  PING_INTERVAL,
  PROTOCOL_VERSION,
} from "./protocol.ts";
import type { AudioUplink, ClientTransport, LinkReceiver, ServerTransport, TransportLink } from "./transport/types.ts";
import { isAccountInfo, type AccountInfo, type AccountService } from "./auth/account.ts";

const now = () => (globalThis.performance ? performance.now() : Date.now());

/** Where a connection is in its lifecycle. */
export type ConnectionState = "connecting" | "connected" | "active" | "disconnected";

/**
 * Engine `Component.INetworkListener`. Implement on a GameObjectSystem, a Component or any object
 * passed to {@link Networking.addListener}. Scene systems and components opt in with the
 * `isNetworkListener` marker so unrelated methods with the same names never fire by accident.
 */
export interface INetworkListener {
  readonly isNetworkListener: true;
  /** A connection finished its handshake (it is known, not yet ready). */
  onConnected?(connection: Connection): void;
  /** A connection finished loading and is ready for gameplay traffic. */
  onActive?(connection: Connection): void;
  /** A connection left. */
  onDisconnected?(connection: Connection): void;
  /** This process became the host (fires once when a host session starts). */
  onBecameHost?(connection: Connection): void;
}

/** Handler for one message type. `reader` is positioned just after the type byte. */
export type MessageHandler = (reader: ByteReader, sender: Connection, reliable: boolean) => void;

const handlers = new Map<number, MessageHandler>();

/**
 * Register the handler for a message type (32-126). Handlers are process-wide; they run inside the
 * receiving session's context, so `Networking.isHost`, `Connection.local` and the active scene all
 * refer to the receiver.
 */
export function registerMessageHandler(type: number, handler: MessageHandler): void {
  if (type < 16 || type > 126)
    throw new RangeError(`Message type ${type} is reserved`);

  handlers.set(type, handler);
}

/** One participant in the session (engine `Connection`). */
export class Connection {
  /** Round-trip time to this connection in milliseconds (smoothed). Zero for the local connection. */
  ping = 0;

  /** Wall-clock ms when this connection was created. */
  readonly connectedAt = Date.now();

  /** @internal The transport peer behind a remote connection (host side), or the host link (client side). */
  _peer: Peer | null = null;

  /** @internal The voice relay's state for this connection (host side), so the relay's hot paths skip a map lookup. */
  _voice: unknown = null;

  /** @internal Host side: this connection's request budgets (`RateLimiter`), made on its first budgeted call. */
  _rate: Float64Array | null = null;

  /**
   * Host only: the signed-in account (id, name, linked identities, entitlement at sign-in), set by the host's
   * authenticate hook. Never replicated - other peers see only {@link accountId}. Null on clients and before auth.
   */
  account: AccountInfo | null = null;

  constructor(
    /** @internal */ readonly _context: NetworkContext,
    readonly id: Guid,
    public displayName: string,
    /** Platform account id (SteamId on engine). Empty until an auth provider fills it. */
    public accountId: string,
    readonly isHost: boolean,
    public state: ConnectionState,
  ) {}

  /** Alias kept so ported code reading `connection.SteamId` still compiles. */
  get steamId(): string {
    return this.accountId;
  }

  /** Fully joined and ready for gameplay traffic. */
  get isActive(): boolean {
    return this.state === "active";
  }

  /** True for this process's own connection. */
  get isLocal(): boolean {
    return this === this._context.local;
  }

  get address(): string {
    return this._peer?.link?.remoteAddress ?? "";
  }

  /** Send a raw message (first byte = message type). */
  send(data: Uint8Array, reliable = true): void {
    this._context.sendTo(this, data, reliable);
  }

  /** Host only: drop this connection with a reason shown to the player. */
  kick(reason = "Kicked"): void {
    this._context.kick(this, reason);
  }

  toString(): string {
    return `${this.displayName} (${this.id})`;
  }

  /** This process's connection. Never null: offline it is a local, host-flagged placeholder. */
  static get local(): Connection {
    return NetworkContext.current.local;
  }

  /** The host's connection (the local one when hosting or offline). */
  static get host(): Connection | null {
    return NetworkContext.current.host;
  }

  /** Every known connection, the local one included. */
  static get all(): Connection[] {
    return [...NetworkContext.current.connections.values()];
  }

  /** Look up a connection by id. */
  static find(id: Guid | null | undefined): Connection | null {
    if (!id)
      return null;

    return NetworkContext.current.connections.get(id) ?? null;
  }
}

/** @internal Transport-side state for one remote link. */
export class Peer {
  connection: Connection | null = null;
  lastHeardAt = now();
  lastPingAt = 0;
  pingSequence = 0;
  /** A reliable message arriving in pieces: its announced size and the chunks so far (joined once the last one lands). */
  fragment: { total: number; received: number; chunks: Uint8Array[] } | null = null;
  closed = false;
  authenticating = false;
  readonly openedAt = now();

  constructor(public link: TransportLink | null) {}
}

/** What an auth hook decides about a hello. */
export interface AuthResult {
  /** Reject with this reason. */
  reject?: string;
  /** Override the display name the client asked for. */
  displayName?: string;
  /** Platform account id to record on the connection. */
  accountId?: string;
  /** The verified account, recorded as {@link Connection.account}. */
  account?: AccountInfo;
}

/** The client's hello, as seen by the host's auth hook. */
export interface HelloInfo {
  protocol: number;
  displayName: string;
  token: string;
  remoteAddress: string;
  /** What the transport verified before the link opened (e.g. the account from a WebRTC offer's token), if anything. */
  linkAuth?: unknown;
}

/** Options shared by host and client sessions. */
export interface SessionOptions {
  /** Scene made active while this session processes messages (defaults to whatever is active). */
  scene?: Scene | null;
  /** Seconds of silence before a peer is dropped. */
  timeoutSeconds?: number;
  /** Install as {@link NetworkContext.current} (default true). Tests running several peers pass false. */
  makeCurrent?: boolean;
}

/** Options for {@link NetworkContext.startHost}. */
export interface HostOptions extends SessionOptions {
  hostName?: string;
  tickRate?: number;
  /** Decide whether a client may join. Sync or async. Default accepts everyone. */
  authenticate?: (hello: HelloInfo) => AuthResult | Promise<AuthResult>;
  /** Players beyond this are rejected. */
  maxConnections?: number;
  /** Account policy game code queries mid-session (entitlement), exposed as {@link NetworkContext.accounts}. */
  accounts?: AccountService;
}

/** Options for {@link NetworkContext.connect}. */
export interface ConnectOptions extends SessionOptions {
  displayName?: string;
  /** Opaque auth token handed to the host's authenticate hook. */
  token?: string;
  /** Send Ready as soon as the welcome arrives (default true). Pass false and call ready() after loading. */
  autoReady?: boolean;
  /** Milliseconds to wait for the welcome. */
  timeoutMs?: number;
}

type Incoming =
  | { kind: "message"; peer: Peer | null; sender: Connection | null; data: Uint8Array; reliable: boolean }
  | { kind: "closed"; peer: Peer; reason: string }
  | { kind: "action"; run: () => void };

/** Rpc target filter (engine `Rpc.FilterInclude` / `FilterExclude`). */
export interface RpcFilter {
  include: Set<Guid> | null;
  exclude: Set<Guid> | null;
}

/** How a network session role is described. */
export type NetworkRole = "offline" | "host" | "client";

/**
 * One network session: the host's view of every client, or a client's link to its host. Normally
 * there is exactly one per process, installed as {@link NetworkContext.current}; tests run several
 * side by side and switch with {@link run}.
 */
export class NetworkContext {
  /** The session the static `Networking` / `Connection` / `Rpc` APIs read. Offline until a session starts. */
  static current: NetworkContext;

  /**
   * Host-side hooks run when a client finishes loading, before the `onActive` listeners: engine libraries send their
   * join state here (the console's replicated variables).
   */
  static readonly clientActiveHooks = new Set<(context: NetworkContext, connection: Connection) => void>();

  readonly connections = new Map<Guid, Connection>();

  /** This process's connection. */
  local: Connection;

  /** The host connection. */
  host: Connection | null;

  /** Scene activated while processing this session's messages. */
  scene: Scene | null;

  /** Server fixed tick rate, as announced in the welcome. */
  tickRate = 50;

  /** Why a client session ended, once it has. */
  disconnectReason: string | null = null;

  /** Host only: the account policy from {@link HostOptions.accounts} (entitlement checks), or null. */
  accounts: AccountService | null = null;

  /**
   * Host only: the live connection of every signed-in (non-guest) account, by account id. An account holds one
   * connection: a new hello for an account that is already connected replaces the old connection, which is dropped
   * with {@link duplicateAccountReason}, so one account can never hold several peer slots.
   */
  readonly accountConnections = new Map<string, Connection>();

  /**
   * Host only: the disconnect reason an account's earlier connection gets when the same account signs in again. A game
   * may set a localization token its client resolves (Vast: `#ui.account.kicked_elsewhere`).
   */
  duplicateAccountReason = "Signed in elsewhere";

  /** @internal Current Rpc caller while dispatching. */
  _caller: Connection | null = null;

  /** @internal Rpc filter stack. */
  readonly _filters: RpcFilter[] = [];

  /**
   * Work run at the end of every {@link poll}, inside the session, after the queued messages: libraries that batch
   * what those messages produced (the voice relay's per-listener datagrams) flush here.
   */
  readonly afterPoll = new Set<() => void>();

  private readonly peers = new Set<Peer>();
  private queue: Incoming[] = [];
  /** Double-buffer swapped with {@link queue} on each {@link poll} so empty and busy polls never allocate a fresh array. */
  private drainQueue: Incoming[] = [];
  private readonly listeners = new Set<INetworkListener>();
  private readonly endedCallbacks = new Set<(reason: string) => void>();
  private readonly timeoutMs: number;
  private transport: ServerTransport | null = null;
  private hostPeer: Peer | null = null;
  private welcomed = false;
  /** Client-only: whether {@link hostTimeOffset} has been anchored from the host's Welcome or Pong. */
  private hostTimeSynced = false;
  /** Client-only: `hostSceneTime - localSceneTime` in seconds, updated on Welcome and every Pong. */
  private hostTimeOffset = 0;
  private hostOptions: HostOptions = {};
  /**
   * True while {@link disconnect} drops every peer. Departures are then not announced to the peers still connected -
   * they are about to be dropped too, and announcing each to all others costs N²/2 sends (2M for 2,000 players).
   */
  private disconnectingAll = false;

  constructor(readonly role: NetworkRole, options: SessionOptions = {}) {
    this.scene = options.scene ?? null;
    this.timeoutMs = (options.timeoutSeconds ?? DEFAULT_TIMEOUT) * 1000;
    this.local = new Connection(this, Guid.newGuid(), "Local", "", role !== "client", role === "client" ? "connecting" : "active");
    this.host = role === "client" ? null : this.local;
    this.connections.set(this.local.id, this.local);
  }

  /** In a session (hosting, or connected to a host). */
  get isActive(): boolean {
    if (this.role === "host")
      return true;

    return this.role === "client" && this.welcomed && this.disconnectReason === null;
  }

  /** Authoritative: hosting, or offline (engine treats no session as host). */
  get isHost(): boolean {
    return this.role !== "client";
  }

  /**
   * Host's scene clock (`Time.now` on the host). On a connected client, maps the local scene clock onto the host's
   * uptime using the offset synced in Welcome and refined on every Pong so replicated host-clock deadlines (docking,
   * combat lock, aggression, self-destruct) never show server-uptime skew.
   */
  get hostTime(): number {
    if (this.role === "client" && this.hostTimeSynced)
      return (this.scene?.time ?? Time.now) + this.hostTimeOffset;
    return Time.now;
  }

  /** Client-only: update {@link hostTimeOffset} from a host scene-time sample (Welcome or Pong + RTT/2). */
  private updateHostTime(hostSeconds: number): void {
    if (!Number.isFinite(hostSeconds))
      return;
    const localSeconds = this.scene?.time ?? Time.now;
    const measuredOffset = hostSeconds - localSeconds;
    if (!this.hostTimeSynced || Math.abs(measuredOffset - this.hostTimeOffset) > 0.25) {
      this.hostTimeOffset = measuredOffset;
      this.hostTimeSynced = true;
    } else {
      this.hostTimeOffset = this.hostTimeOffset * 0.8 + measuredOffset * 0.2;
    }
  }

  /** Run `fn` with this session (and its scene) active. */
  run<T>(fn: () => T): T {
    const previous = NetworkContext.current;
    const previousScene = Game.activeScene;
    NetworkContext.current = this;
    if (this.scene)
      Game.activeScene = this.scene;

    try {
      return fn();
    } finally {
      NetworkContext.current = previous;
      if (this.scene)
        Game.activeScene = previousScene;
    }
  }

  /** Subscribe a listener outside the scene (engine INetworkListener). */
  addListener(listener: INetworkListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Called once when a client session ends (disconnect, kick, timeout). */
  onEnded(callback: (reason: string) => void): () => void {
    this.endedCallbacks.add(callback);
    return () => this.endedCallbacks.delete(callback);
  }

  /** Start hosting on a transport. */
  static async startHost(transport: ServerTransport, options: HostOptions = {}): Promise<NetworkContext> {
    const context = new NetworkContext("host", options);
    context.hostOptions = options;
    context.accounts = options.accounts ?? null;
    context.tickRate = options.tickRate ?? 50;
    context.local.displayName = options.hostName ?? "Host";
    context.transport = transport;

    await transport.start({ onLinkOpened: (link) => context.acceptLink(link) });

    if (options.makeCurrent ?? true)
      NetworkContext.current = context;

    context.run(() => {
      context.notify("onBecameHost", context.local);
      context.notify("onConnected", context.local);
      context.notify("onActive", context.local);
    });

    return context;
  }

  /** Connections in progress (see {@link Networking.isConnecting}). */
  static connecting = 0;

  /** Connect to a host. Resolves once the welcome arrives. */
  static async connect(transport: ClientTransport, options: ConnectOptions = {}): Promise<NetworkContext> {
    NetworkContext.connecting++;
    try {
      return await NetworkContext.connectNow(transport, options);
    } finally {
      NetworkContext.connecting--;
    }
  }

  /** {@link connect} without the in-progress count. */
  private static async connectNow(transport: ClientTransport, options: ConnectOptions): Promise<NetworkContext> {
    const context = new NetworkContext("client", options);
    context.local.displayName = options.displayName ?? "Pilot";
    const peer = new Peer(null);
    context.hostPeer = peer;
    context.peers.add(peer);

    let resolveWelcome!: () => void;
    let rejectWelcome!: (error: Error) => void;
    const welcome = new Promise<void>((resolve, reject) => {
      resolveWelcome = resolve;
      rejectWelcome = reject;
    });

    const receiver: LinkReceiver = {
      onMessage: (data, reliable) => {
        if (!context.welcomed) {
          // The welcome lists every connected player, so on a busy server it exceeds the fragment threshold and
          // arrives in pieces: reassemble here, since the queue-driven fragment path only runs after the welcome.
          let message: Uint8Array | null = data;
          if (data[0] === MessageType.Fragment) {
            try {
              message = assembleFragment(peer, new ByteReader(data.subarray(1)), MAX_MESSAGE_SIZE);
            } catch (error) {
              rejectWelcome(error instanceof Error ? error : new Error(String(error)));
              return;
            }
          }

          const type = message?.[0];
          if (message && type === MessageType.Welcome) {
            try {
              const welcome = message;
              context.run(() => context.handleWelcome(peer, new ByteReader(welcome.subarray(1))));
              resolveWelcome();
            } catch (error) {
              rejectWelcome(error instanceof Error ? error : new Error(String(error)));
            }
          } else if (message && type === MessageType.Reject) {
            rejectWelcome(new Error(`Rejected: ${new ByteReader(message.subarray(1)).string()}`));
          }

          return;
        }

        context.queue.push({ kind: "message", peer, sender: null, data, reliable });
      },
      onClosed: (reason) => {
        if (!context.welcomed)
          rejectWelcome(new Error(`Connection closed: ${reason}`));

        context.queue.push({ kind: "closed", peer, reason });
      },
    };

    peer.link = await transport.connect(receiver);

    const hello = new ByteWriter(64).u8(MessageType.Hello).u16(PROTOCOL_VERSION).string(context.local.displayName).string(options.token ?? "");
    peer.link.send(hello.view(), true);

    const timeoutMs = options.timeoutMs ?? 10000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        welcome,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Timed out waiting for the server's welcome")), timeoutMs);
        }),
      ]);
    } catch (error) {
      peer.link.close("Handshake failed");
      throw error;
    } finally {
      clearTimeout(timer);
    }

    if (options.makeCurrent ?? true)
      NetworkContext.current = context;

    if (options.autoReady ?? true)
      context.ready();

    return context;
  }

  /** Client: tell the host we finished loading. Fires onActive locally. */
  ready(): void {
    if (this.role !== "client" || !this.hostPeer?.link || this.local.state === "active")
      return;

    this.local.state = "active";
    this.sendPeer(this.hostPeer, new Uint8Array([MessageType.Ready]), true);
    this.run(() => this.notify("onActive", this.local));
  }

  /**
   * Process queued traffic, heartbeats and timeouts. Call once per frame before ticking the scene;
   * all handlers and listener callbacks run inside this call.
   */
  poll(): void {
    this.run(() => {
      if (this.queue.length > 0) {
        const batch = this.queue;
        this.queue = this.drainQueue;
        this.drainQueue = batch;

        for (let i = 0; i < batch.length; i++) {
          try {
            this.process(batch[i]);
          } catch (error) {
            Log.error("Network message failed", error);
          }
        }

        batch.length = 0;
      }

      this.heartbeat();
      for (const hook of this.afterPoll) {
        try {
          hook();
        } catch (error) {
          Log.error("Network after-poll hook failed", error);
        }
      }
    });
  }

  /** Client: the link's outgoing audio track, when the transport has one (WebRTC in a browser); else null. */
  get audioUplink(): AudioUplink | null {
    return this.role === "client" ? this.hostPeer?.link?.audioUplink ?? null : null;
  }

  /** Client: leave the session. Host: stop hosting and drop everyone. */
  async disconnect(reason = "Disconnected"): Promise<void> {
    this.disconnectingAll = true;
    try {
      this.run(() => {
        for (const peer of [...this.peers])
          this.dropPeer(peer, reason, true);
      });
    } finally {
      this.disconnectingAll = false;
    }

    if (this.transport) {
      await this.transport.stop();
      this.transport = null;
    }
  }

  /** Send a raw message to one connection. Sends to the local connection loop back through poll(). */
  sendTo(connection: Connection, data: Uint8Array, reliable = true): void {
    if (connection === this.local) {
      if (this.role !== "offline")
        this.queue.push({ kind: "message", peer: null, sender: this.local, data: data.slice(), reliable });
      return;
    }

    const peer = connection._peer;
    if (!peer || peer.closed)
      return;

    this.sendPeer(peer, data, reliable);
  }

  /** Client: send a raw message to the host. */
  sendToHost(data: Uint8Array, reliable = true): void {
    if (this.role === "client") {
      if (this.hostPeer && !this.hostPeer.closed)
        this.sendPeer(this.hostPeer, data, reliable);
      return;
    }

    this.sendTo(this.local, data, reliable);
  }

  /** Host: whether every player slot ({@link HostOptions.maxConnections}) is taken. */
  get isFull(): boolean {
    return this.connections.size - 1 >= (this.hostOptions.maxConnections ?? Infinity);
  }

  /** Host only: drop a connection. */
  kick(connection: Connection, reason: string): void {
    if (this.role !== "host" || !connection._peer)
      return;

    this.run(() => this.dropPeer(connection._peer!, reason, true));
  }

  /** Every remote connection that has finished joining (host side broadcast set). */
  activeRemoteConnections(into: Connection[] = []): Connection[] {
    for (const connection of this.connections.values())
      if (connection !== this.local && connection.state === "active")
        into.push(connection);

    return into;
  }

  /** @internal Schedule work to run inside the next poll (used for async auth completion). */
  _enqueueAction(run: () => void): void {
    this.queue.push({ kind: "action", run });
  }

  private acceptLink(link: TransportLink): LinkReceiver {
    const peer = new Peer(link);
    this.peers.add(peer);

    return {
      onMessage: (data, reliable) => this.queue.push({ kind: "message", peer, sender: null, data, reliable }),
      onClosed: (reason) => this.queue.push({ kind: "closed", peer, reason }),
    };
  }

  private process(item: Incoming): void {
    if (item.kind === "action") {
      item.run();
      return;
    }

    if (item.kind === "closed") {
      this.dropPeer(item.peer, item.reason, false);
      return;
    }

    if (item.peer) {
      if (item.peer.closed)
        return;

      item.peer.lastHeardAt = now();
    }

    this.handleMessage(item.peer, item.sender, item.data, item.reliable);
  }

  private handleMessage(peer: Peer | null, loopbackSender: Connection | null, data: Uint8Array, reliable: boolean): void {
    if (data.byteLength === 0)
      return;

    const reader = ByteReader.rent(data);
    try {
      this.dispatchMessage(peer, loopbackSender, reader, reliable);
    } finally {
      ByteReader.release(reader);
    }
  }

  /** Dispatch one decoded message frame using a borrowed {@link ByteReader}. */
  private dispatchMessage(peer: Peer | null, loopbackSender: Connection | null, reader: ByteReader, reliable: boolean): void {
    const type = reader.u8();

    switch (type) {
      case MessageType.Fragment:
        // The host takes fragments only from a peer that has said hello (a hello fits in one message), and only up
        // to the inbound cap: an anonymous peer could otherwise park megabytes of reassembly buffer per socket.
        if (peer && (this.role !== "host" || peer.connection))
          this.handleFragment(peer, reader);
        return;

      case MessageType.Ping:
        if (peer) {
          const pong = ByteWriter.rent();
          try {
            pong.u8(MessageType.Pong).raw(reader.rest());
            if (this.role === "host")
              pong.f64(this.scene?.time ?? Time.now);
            this.sendPeer(peer, pong.view(), false);
          } finally {
            ByteWriter.release(pong);
          }
        }
        return;

      case MessageType.Pong:
        if (peer?.connection) {
          reader.u32();
          const rtt = now() - reader.f64();
          const connection = peer.connection;
          connection.ping = connection.ping === 0 ? rtt : connection.ping * 0.8 + rtt * 0.2;

          // A client's own ping is its round trip to the host (what the HUD shows).
          if (this.role === "client") {
            this.local.ping = connection.ping;
            if (reader.remaining >= 8)
              this.updateHostTime(reader.f64() + Math.max(0, rtt) * 0.0005);
          }
        }
        return;

      case MessageType.Disconnect:
        if (peer)
          this.dropPeer(peer, reader.remaining > 0 ? reader.string() : "Disconnected", false);
        return;

      case MessageType.Hello:
        if (peer && this.role === "host")
          this.handleHello(peer, reader);
        return;

      case MessageType.Ready:
        if (peer?.connection && this.role === "host" && peer.connection.state === "connected") {
          peer.connection.state = "active";
          for (const hook of NetworkContext.clientActiveHooks) {
            try {
              hook(this, peer.connection);
            } catch (error) {
              Log.error("Client active hook failed", error);
            }
          }

          this.notify("onActive", peer.connection);
        }
        return;

      case MessageType.ConnectionAdded:
        if (this.role === "client")
          this.readConnectionInfo(reader, "connected");
        return;

      case MessageType.ConnectionRemoved:
        if (this.role === "client") {
          const id = reader.guid();
          const gone = this.connections.get(id);
          if (gone && gone !== this.local && gone !== this.host) {
            gone.state = "disconnected";
            this.connections.delete(id);
            this.notify("onDisconnected", gone);
          }
        }
        return;

      case MessageType.Welcome:
      case MessageType.Reject:
        return;
    }

    const sender = loopbackSender ?? (this.role === "client" ? this.host : peer?.connection ?? null);
    if (!sender)
      return;

    const handler = handlers.get(type);
    if (!handler) {
      Log.warning(`No handler for network message ${type}`);
      return;
    }

    handler(reader, sender, reliable);
  }

  private handleFragment(peer: Peer, reader: ByteReader): void {
    let message: Uint8Array | null;
    try {
      message = assembleFragment(peer, reader, this.role === "host" ? MAX_INBOUND_MESSAGE_SIZE : MAX_MESSAGE_SIZE);
    } catch (error) {
      this.dropPeer(peer, error instanceof Error ? error.message : "Bad fragment", true);
      return;
    }

    if (message)
      this.handleMessage(peer, null, message, true);
  }

  private handleHello(peer: Peer, reader: ByteReader): void {
    if (peer.connection || peer.authenticating)
      return;

    const protocol = reader.u16();
    const requestedName = reader.string();
    const token = reader.string();

    if (protocol !== PROTOCOL_VERSION) {
      this.reject(peer, `Version mismatch (server ${PROTOCOL_VERSION}, client ${protocol}) - refresh to update`);
      return;
    }

    // A full server refuses a hello before authenticating it when the transport already verified the account (a WebRTC
    // offer's token), unless that account is connected already: completeHello then replaces its old connection, so
    // the count ends where it was. A transport that verifies nothing up front is checked after authentication.
    const linkAccountId = isAccountInfo(peer.link?.auth) ? peer.link.auth.id : null;
    const isReconnecting = !!linkAccountId && this.accountConnections.has(linkAccountId);
    if (linkAccountId !== null && !isReconnecting && this.isFull) {
      this.reject(peer, "Server is full");
      return;
    }

    const hello: HelloInfo = { protocol, displayName: requestedName, token, remoteAddress: peer.link?.remoteAddress ?? "", linkAuth: peer.link?.auth };
    const result = this.hostOptions.authenticate?.(hello) ?? {};

    if (result instanceof Promise) {
      peer.authenticating = true;
      result.then(
        (resolved) => this._enqueueAction(() => this.completeHello(peer, hello, resolved)),
        (error) => this._enqueueAction(() => this.reject(peer, `Authentication failed: ${error instanceof Error ? error.message : error}`)),
      );
      return;
    }

    this.completeHello(peer, hello, result);
  }

  private completeHello(peer: Peer, hello: HelloInfo, result: AuthResult): void {
    peer.authenticating = false;
    if (peer.closed)
      return;

    if (result.reject) {
      this.reject(peer, result.reject);
      return;
    }

    const name = sanitizeDisplayName(result.displayName ?? hello.displayName);
    const accountId = result.accountId ?? result.account?.id ?? "";

    // One connection per signed-in account: the account's earlier connection (another tab, a stale session after a
    // network change) leaves first, so a second hello cannot hold a second peer slot, UDP port and session. The cap is
    // checked again here: the account was unknown at the hello on some transports, and the count may have moved while
    // an asynchronous authentication ran.
    const previous = accountId ? this.accountConnections.get(accountId) : undefined;
    const replacing = previous !== undefined && previous.state !== "disconnected" && previous._peer !== null;
    if (!replacing && this.isFull) {
      this.reject(peer, "Server is full");
      return;
    }

    if (replacing) {
      Log.info(`[Net] ${accountId} signed in again from ${peer.link?.remoteAddress || "unknown"} - dropping its earlier connection ${previous.id}`);
      this.dropPeer(previous._peer!, this.duplicateAccountReason, true);
    }

    const connection = new Connection(this, Guid.newGuid(), name, accountId, false, "connected");
    connection.account = result.account ?? null;
    connection._peer = peer;
    peer.connection = connection;
    if (accountId)
      this.accountConnections.set(accountId, connection);

    this.connections.set(connection.id, connection);

    const welcome = new ByteWriter(256)
      .u8(MessageType.Welcome)
      .guid(connection.id)
      .guid(this.local.id)
      .string(this.local.displayName)
      .u16(this.tickRate)
      .f64(Date.now());

    const others = [...this.connections.values()].filter((c) => c !== connection && c !== this.local);
    welcome.varUint(others.length);
    for (const other of others)
      welcome.guid(other.id).string(other.displayName).string(other.accountId).bool(other.isHost);
    welcome.f64(this.scene?.time ?? Time.now);

    this.sendPeer(peer, welcome.view(), true);

    const added = new ByteWriter(64).u8(MessageType.ConnectionAdded).guid(connection.id).string(connection.displayName).string(connection.accountId).bool(false);
    for (const other of others)
      if (other._peer)
        this.sendPeer(other._peer, added.view(), true);

    Log.info(`[Net] ${connection.displayName} connected (${connection.id}) from ${peer.link?.remoteAddress || "unknown"}`);
    this.notify("onConnected", connection);
  }

  private handleWelcome(peer: Peer, reader: ByteReader): void {
    const id = reader.guid();
    const hostId = reader.guid();
    const hostName = reader.string();
    this.tickRate = reader.u16();
    reader.f64();

    this.connections.delete(this.local.id);
    const local = new Connection(this, id, this.local.displayName, "", false, "connected");
    this.local = local;
    this.connections.set(id, local);

    const host = new Connection(this, hostId, hostName, "", true, "active");
    host._peer = peer;
    peer.connection = host;
    this.host = host;
    this.connections.set(hostId, host);

    const count = reader.varUint();
    for (let i = 0; i < count; i++)
      this.readConnectionInfo(reader, "active");
    if (reader.remaining >= 8)
      this.updateHostTime(reader.f64());

    this.welcomed = true;
    this.notify("onConnected", local);
  }

  private readConnectionInfo(reader: ByteReader, state: ConnectionState): void {
    const id = reader.guid();
    const name = reader.string();
    const account = reader.string();
    const isHost = reader.bool();
    if (this.connections.has(id))
      return;

    this.connections.set(id, new Connection(this, id, name, account, isHost, state));
  }

  private reject(peer: Peer, reason: string): void {
    const message = new ByteWriter(64).u8(MessageType.Reject).string(reason);
    this.sendPeer(peer, message.view(), true);
    Log.info(`[Net] Rejected peer from ${peer.link?.remoteAddress || "unknown"}: ${reason}`);
    this.dropPeer(peer, reason, false);
  }

  private dropPeer(peer: Peer, reason: string, notifyRemote: boolean): void {
    if (peer.closed)
      return;

    peer.closed = true;
    this.peers.delete(peer);

    if (notifyRemote && peer.link?.open) {
      try {
        peer.link.send(new ByteWriter(64).u8(MessageType.Disconnect).string(reason).view(), true);
      } catch {
        // The link may already be failing; the close below is what matters.
      }
    }

    peer.link?.close(reason);

    const connection = peer.connection;
    if (!connection)
      return;

    if (this.role === "host") {
      connection.state = "disconnected";
      this.connections.delete(connection.id);
      if (connection.accountId && this.accountConnections.get(connection.accountId) === connection)
        this.accountConnections.delete(connection.accountId);
      Log.info(`[Net] ${connection.displayName} disconnected: ${reason}`);
      this.notify("onDisconnected", connection);
      if (this.disconnectingAll)
        return;

      const removed = new ByteWriter(24).u8(MessageType.ConnectionRemoved).guid(connection.id);
      for (const other of this.connections.values())
        if (other._peer && other !== connection)
          this.sendPeer(other._peer, removed.view(), true);

      return;
    }

    // Client: the host link is the whole session.
    this.disconnectReason = reason;
    this.local.state = "disconnected";
    this.notify("onDisconnected", this.local);
    for (const callback of this.endedCallbacks)
      callback(reason);
  }

  private heartbeat(): void {
    const time = now();

    // Iterated live: dropPeer only deletes the peer being visited, which Set iteration tolerates, and copying
    // every peer into a fresh array each poll was a per-frame allocation proportional to the player count.
    for (const peer of this.peers) {
      if (peer.closed || !peer.link)
        continue;

      if (!peer.connection && this.role === "host" && time - peer.openedAt > 15000 && !peer.authenticating) {
        this.dropPeer(peer, "Handshake timed out", true);
        continue;
      }

      if (time - peer.lastHeardAt > this.timeoutMs) {
        this.dropPeer(peer, "Timed out", true);
        continue;
      }

      if (time - peer.lastPingAt >= PING_INTERVAL * 1000) {
        peer.lastPingAt = time;
        const ping = ByteWriter.rent();
        try {
          ping.u8(MessageType.Ping).u32(++peer.pingSequence).f64(time);
          this.sendPeer(peer, ping.view(), false);
        } finally {
          ByteWriter.release(ping);
        }
      }
    }
  }

  /** @internal Send to a peer, fragmenting large reliable messages. */
  sendPeer(peer: Peer, data: Uint8Array, reliable: boolean): void {
    const link = peer.link;
    if (!link || peer.closed || !link.open)
      return;

    if (!reliable || data.byteLength <= FRAGMENT_THRESHOLD) {
      link.send(data, reliable);
      return;
    }

    const chunk = ByteWriter.rent();
    try {
      for (let offset = 0; offset < data.byteLength; offset += FRAGMENT_CHUNK) {
        chunk.reset().u8(MessageType.Fragment);
        if (offset === 0)
          chunk.u8(1).u32(data.byteLength);
        else
          chunk.u8(0);

        chunk.rawRange(data, offset, Math.min(FRAGMENT_CHUNK, data.byteLength - offset));
        link.send(chunk.view(), true);
      }
    } finally {
      ByteWriter.release(chunk);
    }
  }

  /** @internal Fire one INetworkListener callback on explicit listeners, scene systems and components. */
  notify(method: "onConnected" | "onActive" | "onDisconnected" | "onBecameHost", connection: Connection): void {
    const call = (target: Partial<INetworkListener>) => {
      const fn = target[method];
      if (typeof fn !== "function")
        return;

      try {
        fn.call(target, connection);
      } catch (error) {
        Log.error(`INetworkListener.${method} failed`, error);
      }
    };

    if (this.listeners.size > 0) {
      for (const listener of [...this.listeners])
        call(listener);
    }

    const scene = this.scene ?? Game.activeScene;
    if (!scene)
      return;

    for (const system of scene.systems)
      if ((system as unknown as Partial<INetworkListener>).isNetworkListener === true)
        call(system as unknown as INetworkListener);

    for (const component of scene.getAllComponents(Component, false))
      if ((component as unknown as Partial<INetworkListener>).isNetworkListener === true)
        call(component as unknown as INetworkListener);
  }
}

/**
 * Add one fragment (reader positioned after the Fragment type byte) to the peer's reassembly buffer. Returns the
 * whole message once its last fragment arrived, null while more are expected, and throws on a malformed stream.
 */
function assembleFragment(peer: Peer, reader: ByteReader, limit: number): Uint8Array | null {
  const first = reader.u8() === 1;
  if (first) {
    const total = reader.u32();
    if (total > limit)
      throw new Error("Message too large");

    // Chunks are kept as they arrive and joined at the end, so what a peer makes us hold is what it actually sent,
    // never the size it merely announced.
    peer.fragment = { total, received: 0, chunks: [] };
  }

  const fragment = peer.fragment;
  if (!fragment)
    return null;

  const chunk = reader.rest();
  if (fragment.received + chunk.byteLength > fragment.total) {
    peer.fragment = null;
    throw new Error("Fragment overflow");
  }

  fragment.chunks.push(chunk.slice());
  fragment.received += chunk.byteLength;
  if (fragment.received < fragment.total)
    return null;

  peer.fragment = null;
  const data = new Uint8Array(fragment.total);
  let offset = 0;
  for (const piece of fragment.chunks) {
    data.set(piece, offset);
    offset += piece.byteLength;
  }

  return data;
}

/** A display name safe to show and send: control characters stripped, trimmed, at most 32 characters, never empty. */
export function sanitizeDisplayName(name: string): string {
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 32);
  return clean || "Pilot";
}

NetworkContext.current = new NetworkContext("offline");

/** Engine `Networking`: static view of the current session. */
export const Networking = {
  /** The current session. */
  get context(): NetworkContext {
    return NetworkContext.current;
  },

  /** In a networked session. */
  get isActive(): boolean {
    return NetworkContext.current.isActive;
  },

  /** Authoritative here: hosting, or not networked at all (matching engine). */
  get isHost(): boolean {
    return NetworkContext.current.isHost;
  },

  /** A connection to a host is being made (engine `Networking.IsConnecting`). */
  get isConnecting(): boolean {
    return NetworkContext.connecting > 0;
  },

  /** Connected to someone else's host. */
  get isClient(): boolean {
    const context = NetworkContext.current;
    return context.role === "client" && context.isActive;
  },

  /** Host's scene clock (`Time.now` on the host; synced to host uptime on clients via Welcome and Pong). */
  get hostTime(): number {
    return NetworkContext.current.hostTime;
  },

  /** Every known connection. */
  get connections(): Connection[] {
    return Connection.all;
  },

  /** Host only: the account policy (sign-in mode, entitlement checks), or null when the host has none. */
  get accounts(): AccountService | null {
    return NetworkContext.current.accounts;
  },

  /** Subscribe an INetworkListener on the current session. */
  addListener(listener: INetworkListener): () => void {
    return NetworkContext.current.addListener(listener);
  },

  /** Send a raw message (first byte = message type) to one connection. */
  send(connection: Connection, data: Uint8Array, reliable = true): void {
    NetworkContext.current.sendTo(connection, data, reliable);
  },

  /** Client: send a raw message to the host (runs locally on the host itself). */
  sendToHost(data: Uint8Array, reliable = true): void {
    NetworkContext.current.sendToHost(data, reliable);
  },

  registerMessageHandler,
};
