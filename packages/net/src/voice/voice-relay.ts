import { Log } from "@radianengine/engine";
import { ByteReader, ByteWriter } from "../bytestream.ts";
import { MessageType, UNRELIABLE_BUDGET } from "../protocol.ts";
import { type Connection, NetworkContext, registerMessageHandler } from "../session.ts";
import {
  MAX_VOICE_IDENTITY,
  MAX_VOICE_LIST,
  MAX_VOICE_PAYLOAD,
  VoiceControl,
  VoiceMessage,
  VoiceStatus,
} from "./voice-protocol.ts";

/** How a speaker is shown to listeners ({@link VoiceRouter.describe}). */
export interface VoiceSpeakerDescription {
  /** Display name (the game's character name, say). */
  name: string;
  /** A game-defined number the client matches its UI by (Vast: the character key); 0 when none. */
  tag: number;
}

/**
 * Control messages a client may send per second, sustained. A mute or block list change re-routes every speaker at
 * once and a talk start routes one, so a client that sends them in a loop would have the host re-route in a loop.
 */
const CONTROL_PER_SECOND = 10;

/** Control messages a client may send in a burst (push-to-talk taps, a settings screen saving several lists). */
const CONTROL_BURST = 30;

/**
 * Control messages refused in a row before the client is dropped: only a client that keeps sending while its messages
 * are already being discarded gets here (at {@link CONTROL_PER_SECOND} the bucket refills a token every 100 ms, so a
 * person's taps never run this long without one being accepted).
 */
const CONTROL_KICK_AFTER = 300;

/** Where a router reports the listeners of the speaker being routed. The relay itself implements it. */
export interface VoiceRouteSink {
  /**
   * `listener` should hear the speaker. Lower `priority` wins when a listener is offered more speakers than it may
   * hear at once (distance for proximity, negative for channels that must always get through). `proximity` (0-1) is
   * the loudness the host computed, sent along for clients that cannot place the speaker themselves.
   */
  add(listener: Connection, priority: number, proximity: number): void;
}

/** The game's rules for who hears whom. The relay enforces mutes, blocks, caps and limits on top. */
export interface VoiceRouter {
  /**
   * Offer every listener of `speaker` talking on `channel` to `sink`. Return a {@link VoiceStatus}: `Ok`, or
   * `NotAllowed` when the speaker may not use that channel now (nothing is relayed then). Called when a speaker
   * starts talking and again on every routing refresh, so it should cost about the number of listeners it offers.
   */
  route(speaker: Connection, channel: number, sink: VoiceRouteSink): number;
  /** Name and tag shown for a speaker; defaults to the connection's display name and 0. */
  describe?(speaker: Connection): VoiceSpeakerDescription;
}

/** Options for {@link VoiceRelay.install}. */
export interface VoiceRelayOptions {
  /** The game's routing rules. */
  router: VoiceRouter;
  /** Most speakers one listener receives at once; the lowest priorities win (default 8). */
  maxHeard?: number;
  /** Most speakers relayed at once server-wide, first come first served; later ones wait (default 256). */
  maxSpeakers?: number;
  /** Seconds between full routing refreshes (default 0.25). Speakers are also routed the moment they start. */
  refreshSeconds?: number;
  /** Sustained frames per second a speaker may send (default 60; 20 ms frames are 50). */
  framesPerSecond?: number;
  /** Frames a speaker may send in a burst above the sustained rate (default 25). */
  burstFrames?: number;
  /** The disconnect reason a client flooding control messages is dropped with (default "Too many requests"). */
  floodKickReason?: string;
  /** Biggest Opus payload relayed, in bytes (default {@link MAX_VOICE_PAYLOAD}). */
  maxPayload?: number;
  /**
   * Least seconds between two flushes of a listener's frames (default 0: every poll). Raising it to two poll periods
   * halves the datagrams the host sends for the same audio, for up to one poll more delay.
   */
  flushSeconds?: number;
  /** Seconds clock (default `performance.now() / 1000`); tests pass their own. */
  clock?: () => number;
}

/** Counters since install (or the last {@link VoiceRelay.resetStats}). */
export interface VoiceRelayStats {
  /** Frames received from talking, admitted speakers. */
  framesIn: number;
  /** Frames dropped: not talking, not admitted, over the rate or size limit. */
  framesDropped: number;
  /** Frame copies queued to listeners. */
  framesOut: number;
  /** Datagrams sent to listeners. */
  messagesOut: number;
  /** Bytes sent to listeners (message payloads, before transport overhead). */
  bytesOut: number;
  /** Payload bytes received. */
  bytesIn: number;
  /** Full routing refreshes run. */
  refreshes: number;
  /** Milliseconds spent in routing refreshes. */
  refreshMs: number;
}

/** One connection's voice state on the host: as a speaker and as a listener. */
class VoicePeer {
  /** Speaker id listeners know this connection's voice by (assigned on first talk, never reused). */
  id = 0;
  /** Bumped when the description changes, so listeners get it again. */
  descriptionVersion = 0;
  /** Name shown to listeners. */
  name = "";
  /** Game tag shown to listeners. */
  tag = 0;
  /** Mute and block key: the account id, or the connection id for guests. */
  readonly identity: string;

  /** The channel being talked on, 0 when silent. */
  channel = 0;
  /** In {@link VoiceRelay.talkers}. */
  talking = false;
  /** Within the server-wide speaker cap. */
  admitted = false;
  /** The router allowed the channel at the last routing. */
  allowed = false;
  /** Last {@link VoiceStatus} sent. */
  status = -1;
  /** Rate limit bucket. */
  tokens = 0;
  /** When the bucket was last refilled (seconds). */
  refilledAt = 0;
  /** When a rate limit status was last sent (seconds). */
  limitedAt = -Infinity;
  /** Control message bucket: talk, listen, mute and block changes each cost one. */
  controlTokens = CONTROL_BURST;
  /** When {@link controlTokens} was last refilled (seconds). */
  controlRefilledAt = -Infinity;
  /** Control messages refused in a row (reset by an accepted one); see {@link CONTROL_KICK_AFTER}. */
  controlRefused = 0;
  /** Listeners receiving this speaker's frames until the next refresh. */
  readonly recipients: VoicePeer[] = [];
  /** Proximity byte per recipient. */
  readonly recipientProximity: number[] = [];

  /** False when the client turned voice off: nothing is sent to it. */
  listening = true;
  /** Identities this listener muted. */
  readonly mutes = new Set<string>();
  /** Identities this listener blocked (they do not hear it either). */
  readonly blocks = new Set<string>();
  /** Speakers this listener hears, best first, the first {@link heardCount} of them; rebuilt each refresh. */
  heard: Array<VoicePeer | null>;
  /** Priority per {@link heard} entry. */
  heardPriority: Float64Array;
  /** Proximity byte per {@link heard} entry. */
  heardProximity: Uint8Array;
  /** How many of {@link heard} are filled. */
  heardCount = 0;
  /** The refresh that last touched {@link heard}. */
  heardStamp = -1;
  /** Speakers who started since the refresh {@link addedStamp} and took one of this listener's free slots. */
  addedCount = 0;
  /** The refresh {@link addedCount} counts from. */
  addedStamp = -1;
  /** Speaker id to the description version this listener was told. */
  readonly announced = new Map<number, number>();
  /** Identity of each speaker routed to this listener lately, to when (seconds): reports check it. */
  readonly recentSpeakers = new Map<string, number>();
  /** Frames queued for the next flush. */
  readonly out = new ByteWriter(UNRELIABLE_BUDGET + MAX_VOICE_PAYLOAD + 32);
  /** In {@link VoiceRelay.dirty}. */
  queued = false;

  /**
   * @param connection The connection this state belongs to.
   * @param relay The relay that owns it.
   * @param maxHeard The relay's per-listener cap.
   */
  constructor(readonly connection: Connection, readonly relay: VoiceRelay, maxHeard: number) {
    this.identity = VoiceRelay.identityOf(connection);
    this.heard = new Array<VoicePeer | null>(maxHeard).fill(null);
    this.heardPriority = new Float64Array(maxHeard);
    this.heardProximity = new Uint8Array(maxHeard);
  }
}

/** The relay state of `connection` when `relay` owns it (stored on the connection, so hot paths skip a map). */
function peerState(connection: Connection, relay: VoiceRelay): VoicePeer | null {
  const peer = connection._voice as VoicePeer | null;
  return peer !== null && peer.relay === relay ? peer : null;
}

/** Speaker ids are unique per process run, so a listener's table never confuses two speakers. */
let nextSpeakerId = 1;

/** Relays by host session. */
const relays = new WeakMap<NetworkContext, VoiceRelay>();

/**
 * The host's voice relay: receives each speaker's Opus frames (never decoding or storing them) and forwards copies
 * only to the listeners the game's {@link VoiceRouter} names, minus anyone who muted or blocked the speaker, capped
 * at the {@link VoiceRelayOptions.maxHeard} best per listener and {@link VoiceRelayOptions.maxSpeakers} speakers
 * server-wide. Frames from one poll are batched into one datagram per listener (or a few, by
 * {@link UNRELIABLE_BUDGET}), so a listener hearing many speakers costs about one send per poll.
 *
 * Routing runs when a speaker starts talking and then every {@link VoiceRelayOptions.refreshSeconds}; forwarding a
 * frame between refreshes is a loop over the speaker's recipient list. Nothing allocates per frame beyond the
 * transport's own buffers.
 */
export class VoiceRelay implements VoiceRouteSink {
  /** Counters for benches and the status page. */
  readonly stats: VoiceRelayStats = { framesIn: 0, framesDropped: 0, framesOut: 0, messagesOut: 0, bytesOut: 0, bytesIn: 0, refreshes: 0, refreshMs: 0 };

  /** Per-connection state. */
  private readonly peers = new Map<Connection, VoicePeer>();
  /** Speakers talking now, in the order they started (the first {@link maxSpeakers} are admitted). */
  private readonly talkers: VoicePeer[] = [];
  /** Listeners with frames queued. */
  private readonly dirty: VoicePeer[] = [];
  /** Listeners whose {@link VoicePeer.heard} the current refresh filled. */
  private readonly touched: VoicePeer[] = [];
  /** The speaker being routed. */
  private routing: VoicePeer | null = null;
  /** Whether {@link add} fills a full refresh (true) or only free slots for a speaker who just started (false). */
  private fullRefresh = false;
  /** Refresh counter, stamped on touched listeners. */
  private refreshStamp = 0;
  /** When the next full refresh is due (seconds). */
  private nextRefreshAt = 0;
  /** When queued frames may next be flushed (seconds). */
  private nextFlushAt = 0;
  /** Scratch writer for control messages. */
  private readonly control = new ByteWriter(256);
  /** One frame's downlink record, encoded once and copied to every recipient. */
  private readonly record = new ByteWriter(MAX_VOICE_PAYLOAD + 32);

  /** Most speakers one listener receives. */
  private maxHeard: number;
  /** Most speakers relayed at once. */
  private maxSpeakers: number;
  /** Seconds between routing refreshes. */
  private readonly refreshSeconds: number;
  /** Sustained frame rate a speaker may send. */
  private readonly framesPerSecond: number;
  /** Frames of burst allowance. */
  private readonly burstFrames: number;
  /** Biggest payload relayed. */
  private readonly maxPayload: number;
  /** Least seconds between flushes. */
  private flushSeconds: number;
  /** Seconds clock. */
  private readonly clock: () => number;

  /** Use {@link VoiceRelay.install}. */
  private constructor(readonly context: NetworkContext, private readonly options: VoiceRelayOptions) {
    this.maxHeard = Math.max(1, options.maxHeard ?? 8);
    this.maxSpeakers = Math.max(1, options.maxSpeakers ?? 256);
    this.refreshSeconds = options.refreshSeconds ?? 0.25;
    this.framesPerSecond = options.framesPerSecond ?? 60;
    this.burstFrames = options.burstFrames ?? 25;
    this.maxPayload = options.maxPayload ?? MAX_VOICE_PAYLOAD;
    this.flushSeconds = Math.max(0, options.flushSeconds ?? 0);
    this.clock = options.clock ?? (() => performance.now() / 1000);
  }

  /**
   * Start relaying voice on a host session. Replaces any relay installed before (hotload, a second start). Returns
   * the relay; {@link uninstall} stops it.
   */
  static install(context: NetworkContext, options: VoiceRelayOptions): VoiceRelay {
    relays.get(context)?.uninstall();
    const relay = new VoiceRelay(context, options);
    relays.set(context, relay);
    context.afterPoll.add(relay.afterPoll);
    relay.removeListener = context.addListener(relay.listener);
    return relay;
  }

  /** The relay installed on `context`, or null. */
  static for(context: NetworkContext = NetworkContext.current): VoiceRelay | null {
    return relays.get(context) ?? null;
  }

  /** Stop relaying: forget every speaker and listener. */
  uninstall(): void {
    if (relays.get(this.context) === this)
      relays.delete(this.context);

    this.context.afterPoll.delete(this.afterPoll);
    this.removeListener?.();
    for (const connection of this.peers.keys())
      if ((connection._voice as VoicePeer | null)?.relay === this)
        connection._voice = null;

    this.peers.clear();
    this.talkers.length = 0;
    this.dirty.length = 0;
  }

  /** Change the caps and the flush interval while running (console variables); routing picks them up at once. */
  configure(options: { maxHeard?: number; maxSpeakers?: number; flushSeconds?: number }): void {
    if (options.maxHeard !== undefined)
      this.maxHeard = Math.max(1, Math.trunc(options.maxHeard));
    if (options.maxSpeakers !== undefined)
      this.maxSpeakers = Math.max(1, Math.trunc(options.maxSpeakers));
    if (options.flushSeconds !== undefined)
      this.flushSeconds = Math.max(0, options.flushSeconds);

    this.refreshNow();
  }

  /** Zero {@link stats}. */
  resetStats(): void {
    for (const key of Object.keys(this.stats) as (keyof VoiceRelayStats)[])
      this.stats[key] = 0;
  }

  /** Speakers talking now (admitted or waiting). */
  get talkingCount(): number {
    return this.talkers.length;
  }

  /** Whether `connection` is talking and relayed. */
  isRelaying(connection: Connection): boolean {
    const peer = peerState(connection, this);
    return !!peer && peer.talking && peer.admitted && peer.allowed;
  }

  /** The channel `connection` talks on (0 when silent). */
  channelOf(connection: Connection): number {
    return peerState(connection, this)?.channel ?? 0;
  }

  /** The connections receiving `speaker`'s frames now (a copy; for tests and tools). */
  recipientsOf(speaker: Connection): Connection[] {
    return (peerState(speaker, this)?.recipients ?? []).map((peer) => peer.connection);
  }

  /** Whether `listener` was routed a speaker with `identity` within the last `seconds` (reports check this). */
  heardRecently(listener: Connection, identity: string, seconds = 600): boolean {
    const at = peerState(listener, this)?.recentSpeakers.get(identity);
    return at !== undefined && this.clock() - at <= seconds;
  }

  /** The identity mute and block lists use for `connection`. */
  static identityOf(connection: Connection): string {
    return connection.accountId || connection.id;
  }

  /** Re-route everyone now instead of at the next refresh (after the game changed who belongs where). */
  refreshNow(): void {
    this.nextRefreshAt = 0;
  }

  /** The after-poll hook: refresh routes when due, then flush every listener's queued frames. */
  private readonly afterPoll = (): void => {
    const now = this.clock();
    if (now >= this.nextRefreshAt) {
      this.nextRefreshAt = now + this.refreshSeconds;
      this.refresh(now);
    }

    // A little slack, so a flush interval of two polls is not pushed to three by timer jitter.
    if (now >= this.nextFlushAt - 0.005) {
      this.nextFlushAt = now + this.flushSeconds;
      this.flush();
    }
  };

  /** Forget a connection that left. */
  private readonly listener = {
    isNetworkListener: true as const,
    onDisconnected: (connection: Connection) => this.forget(connection),
  };

  /** Unsubscribes {@link listener}. */
  private removeListener: (() => void) | null = null;

  /** The state of `connection`, created on first use. */
  private peerOf(connection: Connection): VoicePeer {
    let peer = peerState(connection, this);
    if (!peer) {
      peer = new VoicePeer(connection, this, this.maxHeard);
      connection._voice = peer;
      this.peers.set(connection, peer);
    }

    return peer;
  }

  /** Drop everything about a connection that left. */
  private forget(connection: Connection): void {
    const peer = peerState(connection, this);
    if (!peer)
      return;

    this.peers.delete(connection);
    connection._voice = null;
    if (peer.talking)
      this.stopTalking(peer);

    // Its listener slots empty at the next refresh; until then frames to it are skipped (closed peer).
    for (const talker of this.talkers) {
      const index = talker.recipients.indexOf(peer);
      if (index >= 0) {
        talker.recipients.splice(index, 1);
        talker.recipientProximity.splice(index, 1);
      }
    }
  }

  /** @internal Control message from a client. */
  _receiveControl(sender: Connection, reader: ByteReader): void {
    const peer = this.peerOf(sender);
    // Token bucket on control traffic: past the burst, a client's extra messages are dropped rather than acted on.
    const now = this.clock();
    peer.controlTokens = Math.min(CONTROL_BURST, peer.controlTokens + Math.max(0, now - peer.controlRefilledAt) * CONTROL_PER_SECOND);
    peer.controlRefilledAt = now;
    if (peer.controlTokens < 1) {
      this.stats.framesDropped++;
      if (++peer.controlRefused >= CONTROL_KICK_AFTER) {
        Log.warning(`[Voice] dropping ${sender} after ${peer.controlRefused} refused control messages in a row`);
        sender.kick(this.options.floodKickReason ?? "Too many requests");
      }
      return;
    }

    peer.controlRefused = 0;
    peer.controlTokens -= 1;
    const kind = reader.u8();
    switch (kind) {
      case VoiceControl.Talk: {
        const channel = reader.u8();
        if (channel === 0) {
          if (peer.talking)
            this.stopTalking(peer);
          peer.channel = 0;
          return;
        }

        this.startTalking(peer, channel);
        return;
      }

      case VoiceControl.Listen:
        peer.listening = reader.bool();
        if (!peer.listening)
          this.refreshNow();
        return;

      case VoiceControl.Mutes:
      case VoiceControl.Blocks: {
        const set = kind === VoiceControl.Mutes ? peer.mutes : peer.blocks;
        set.clear();
        const count = Math.min(reader.varUint(), MAX_VOICE_LIST);
        for (let i = 0; i < count; i++) {
          const identity = reader.string();
          if (identity.length > 0 && identity.length <= MAX_VOICE_IDENTITY)
            set.add(identity);
        }

        // A mute takes effect at once: the next frames already skip the muted speaker.
        this.refreshNow();
        this.refresh(this.clock());
        return;
      }
    }
  }

  /** Begin (or switch the channel of) a speaker. */
  private startTalking(peer: VoicePeer, channel: number): void {
    if (peer.id === 0)
      peer.id = nextSpeakerId++;

    const description = this.options.router.describe?.(peer.connection) ?? { name: peer.connection.displayName, tag: 0 };
    if (description.name !== peer.name || description.tag !== peer.tag) {
      peer.name = description.name;
      peer.tag = description.tag;
      peer.descriptionVersion++;
    }

    if (peer.talking && peer.channel === channel)
      return;

    const switched = peer.talking;
    peer.channel = channel;
    if (!peer.talking) {
      peer.talking = true;
      peer.tokens = this.burstFrames;
      peer.refilledAt = this.clock();
      this.talkers.push(peer);
    }

    peer.admitted = this.talkers.indexOf(peer) < this.maxSpeakers;
    peer.recipients.length = 0;
    peer.recipientProximity.length = 0;
    if (switched)
      this.refreshNow();

    this.routeNewSpeaker(peer);
    this.sendStatus(peer);
  }

  /** Stop a speaker: no more frames are relayed, and the next waiting speaker is admitted. */
  private stopTalking(peer: VoicePeer): void {
    peer.talking = false;
    peer.admitted = false;
    peer.channel = 0;
    peer.recipients.length = 0;
    peer.recipientProximity.length = 0;
    const index = this.talkers.indexOf(peer);
    if (index >= 0)
      this.talkers.splice(index, 1);

    // The speaker who now fits under the cap is admitted (and routed) at once.
    if (index >= 0 && index < this.maxSpeakers && this.talkers.length >= this.maxSpeakers) {
      const next = this.talkers[this.maxSpeakers - 1];
      if (!next.admitted) {
        next.admitted = true;
        this.routeNewSpeaker(next);
        this.sendStatus(next);
      }
    }
  }

  /** Route a speaker who just started into listeners' free slots; the next refresh balances everything. */
  private routeNewSpeaker(peer: VoicePeer): void {
    if (!peer.admitted) {
      peer.allowed = true;
      return;
    }

    this.routing = peer;
    this.fullRefresh = false;
    try {
      peer.allowed = this.options.router.route(peer.connection, peer.channel, this) === VoiceStatus.Ok;
    } catch (error) {
      peer.allowed = false;
      Log.error("Voice routing failed", error);
    }

    this.routing = null;
    if (!peer.allowed) {
      peer.recipients.length = 0;
      peer.recipientProximity.length = 0;
    }
  }

  /** Tell a speaker whether it is relayed, when that changed. */
  private sendStatus(peer: VoicePeer): void {
    const status = !peer.allowed ? VoiceStatus.NotAllowed : !peer.admitted ? VoiceStatus.Busy : VoiceStatus.Ok;
    if (status === peer.status)
      return;

    peer.status = status;
    this.sendControl(peer.connection, this.control.reset().u8(VoiceMessage.Control).u8(VoiceControl.Status).u8(status).view());
  }

  /** Send a reliable control message (skipped for connections that are gone). */
  private sendControl(connection: Connection, data: Uint8Array): void {
    if (connection.state !== "disconnected")
      this.context.sendTo(connection, data, true);
  }

  /** VoiceRouteSink: the router offers `listener` to the speaker being routed. */
  add(listener: Connection, priority: number, proximity: number): void {
    const speaker = this.routing;
    if (!speaker || listener === speaker.connection || listener.state !== "active" || listener.isLocal)
      return;

    const peer = peerState(listener, this) ?? this.peerOf(listener);
    if (!peer.listening)
      return;

    if (peer.heard.length < this.maxHeard) {
      // The cap was raised since this listener's arrays were made.
      peer.heard = new Array<VoicePeer | null>(this.maxHeard).fill(null);
      peer.heardPriority = new Float64Array(this.maxHeard);
      peer.heardProximity = new Uint8Array(this.maxHeard);
      peer.heardCount = 0;
      peer.heardStamp = -1;
    }

    if (this.fullRefresh) {
      if (peer.heardStamp !== this.refreshStamp) {
        peer.heardStamp = this.refreshStamp;
        peer.heardCount = 0;
        this.touched.push(peer);
      } else if (peer.heardCount >= this.maxHeard && priority >= peer.heardPriority[peer.heardCount - 1]) {
        // The common case in a crowd: this listener already hears closer speakers.
        return;
      }
    }

    if (peer.mutes.has(speaker.identity) || peer.blocks.has(speaker.identity) || speaker.blocks.has(peer.identity))
      return;

    const prox = proximity >= 1 ? 255 : proximity <= 0 ? 0 : Math.round(proximity * 255);
    if (!this.fullRefresh) {
      // A new speaker takes a free slot only: count who this listener hears now (the last refresh's speakers still
      // talking, plus those who started since).
      if (peer.addedStamp !== this.refreshStamp) {
        peer.addedStamp = this.refreshStamp;
        peer.addedCount = 0;
      }

      let live = peer.addedCount;
      if (peer.heardStamp === this.refreshStamp) {
        for (let i = 0; i < peer.heardCount; i++) {
          const heard = peer.heard[i]!;
          if (heard.talking && heard.allowed && heard !== speaker)
            live++;
        }
      }

      if (live >= this.maxHeard)
        return;

      peer.addedCount++;
      this.addRecipient(speaker, peer, prox, this.clock());
      return;
    }

    // Keep the best maxHeard sorted by priority: shift the worse ones down one place (dropping the last when full).
    const heard = peer.heard;
    const priorities = peer.heardPriority;
    const proximities = peer.heardProximity;
    let at = peer.heardCount < this.maxHeard ? peer.heardCount++ : this.maxHeard - 1;
    while (at > 0 && priorities[at - 1] > priority) {
      heard[at] = heard[at - 1];
      priorities[at] = priorities[at - 1];
      proximities[at] = proximities[at - 1];
      at--;
    }

    heard[at] = speaker;
    priorities[at] = priority;
    proximities[at] = prox;
  }

  /** Make `listener` a recipient of `speaker`, telling it who the speaker is first when it does not know. */
  private addRecipient(speaker: VoicePeer, listener: VoicePeer, proximity: number, now: number): void {
    speaker.recipients.push(listener);
    speaker.recipientProximity.push(proximity);
    listener.recentSpeakers.set(speaker.identity, now);
    if (listener.announced.get(speaker.id) !== speaker.descriptionVersion)
      this.announce(listener, speaker);
  }

  /** Re-route every admitted speaker and rebuild every recipient list. */
  private refresh(now: number): void {
    const started = performance.now();
    this.refreshStamp++;
    this.touched.length = 0;
    this.fullRefresh = true;

    for (let i = 0; i < this.talkers.length; i++) {
      const speaker = this.talkers[i];
      speaker.recipients.length = 0;
      speaker.recipientProximity.length = 0;
      const wasAdmitted = speaker.admitted;
      speaker.admitted = i < this.maxSpeakers;
      if (!speaker.admitted) {
        if (wasAdmitted)
          this.sendStatus(speaker);
        continue;
      }

      this.routing = speaker;
      try {
        speaker.allowed = this.options.router.route(speaker.connection, speaker.channel, this) === VoiceStatus.Ok;
      } catch (error) {
        speaker.allowed = false;
        Log.error("Voice routing failed", error);
      }

      this.sendStatus(speaker);
    }

    this.routing = null;
    this.fullRefresh = false;

    const touched = this.touched;
    for (let t = 0; t < touched.length; t++) {
      const listener = touched[t];
      for (let i = 0; i < listener.heardCount; i++) {
        const speaker = listener.heard[i]!;
        if (speaker.allowed)
          this.addRecipient(speaker, listener, listener.heardProximity[i], now);
      }

      if (listener.recentSpeakers.size > 64)
        pruneOlderThan(listener.recentSpeakers, now - 600);
    }

    this.stats.refreshes++;
    this.stats.refreshMs += performance.now() - started;
  }

  /** @internal One frame from a speaker: rate and size checked, then queued for each recipient. */
  _receiveFrame(sender: Connection, reader: ByteReader): void {
    const peer = peerState(sender, this);
    if (!peer || !peer.talking || !peer.admitted || !peer.allowed || reader.remaining < 6) {
      this.stats.framesDropped++;
      return;
    }

    const timestamp = reader.u32();
    reader.u8();
    const length = reader.remaining;
    if (length === 0 || length > this.maxPayload) {
      this.stats.framesDropped++;
      return;
    }

    // Token bucket: `framesPerSecond` sustained, `burstFrames` of slack for jitter.
    const now = this.clock();
    peer.tokens = Math.min(this.burstFrames, peer.tokens + (now - peer.refilledAt) * this.framesPerSecond);
    peer.refilledAt = now;
    if (peer.tokens < 1) {
      this.stats.framesDropped++;
      if (now - peer.limitedAt > 5) {
        peer.limitedAt = now;
        this.sendControl(peer.connection, this.control.reset().u8(VoiceMessage.Control).u8(VoiceControl.Status).u8(VoiceStatus.RateLimited).view());
        peer.status = VoiceStatus.RateLimited;
      }
      return;
    }

    peer.tokens -= 1;
    this.stats.framesIn++;
    this.stats.bytesIn += length;
    const recipients = peer.recipients;
    if (recipients.length === 0)
      return;

    // Encode the record once; each recipient gets a copy with its own proximity byte.
    const record = this.record.reset().varUint(peer.id).u8(peer.channel);
    const proximityAt = record.length;
    record.u8(0).u32(timestamp).varUint(length).rawRange(reader.data, reader.position, length);
    const size = record.length;
    const proximities = peer.recipientProximity;
    for (let i = 0; i < recipients.length; i++) {
      const listener = recipients[i];
      if (listener.connection.state !== "active")
        continue;

      const out = listener.out;
      // Keep each datagram within the unreliable budget.
      if (out.length > 1 && out.length + size > UNRELIABLE_BUDGET)
        this.send(listener);

      if (out.length === 0)
        out.u8(VoiceMessage.Frames);

      const start = out.length;
      out.rawFrom(record).setByteAt(start + proximityAt, proximities[i]);
      this.stats.framesOut++;
      if (!listener.queued) {
        listener.queued = true;
        this.dirty.push(listener);
      }
    }
  }
  /** Tell `listener` who speaker `peer` is (reliable; frames that beat it there are dropped by the client). */
  private announce(listener: VoicePeer, peer: VoicePeer): void {
    listener.announced.set(peer.id, peer.descriptionVersion);
    const message = this.control.reset().u8(VoiceMessage.Control).u8(VoiceControl.Speaker).varUint(peer.id).guid(peer.connection.id).string(peer.identity).string(peer.name).varInt(peer.tag);
    this.sendControl(listener.connection, message.view());
  }

  /** Send a listener's queued frames now. */
  private send(listener: VoicePeer): void {
    const out = listener.out;
    if (out.length <= 1) {
      out.reset();
      return;
    }

    this.stats.messagesOut++;
    this.stats.bytesOut += out.length;
    this.context.sendTo(listener.connection, out.view(), false);
    out.reset();
  }

  /** Send every queued datagram. */
  private flush(): void {
    const dirty = this.dirty;
    for (let i = 0; i < dirty.length; i++) {
      dirty[i].queued = false;
      this.send(dirty[i]);
    }

    dirty.length = 0;
  }
}

/** Delete every entry of `map` whose time is before `cutoff`. */
function pruneOlderThan(map: Map<string, number>, cutoff: number): void {
  for (const [key, at] of map)
    if (at < cutoff)
      map.delete(key);
}

registerMessageHandler(MessageType.AudioFrame, (reader, sender) => {
  const context = NetworkContext.current;
  if (context.role !== "host")
    return;

  relays.get(context)?._receiveFrame(sender, reader);
});

/** Host side of {@link VoiceMessage.Control}; the client side lives in voice-link.ts. */
export function receiveHostControl(reader: ByteReader, sender: Connection): void {
  relays.get(NetworkContext.current)?._receiveControl(sender, reader);
}
