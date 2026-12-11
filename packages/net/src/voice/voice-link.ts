import { Guid, Log } from "@radianengine/engine";
import { ByteReader, ByteWriter } from "../bytestream.ts";
import { type Connection, NetworkContext, registerMessageHandler } from "../session.ts";
import type { AudioUplink } from "../transport/types.ts";
import { MAX_VOICE_LIST, VOICE_LEVEL_UNKNOWN, VoiceControl, VoiceMessage, VoiceStatus, writeAudioFrame } from "./voice-protocol.ts";
import { receiveHostControl } from "./voice-relay.ts";

/** A speaker as the host described it ({@link VoiceControl.Speaker}). */
export class VoiceSpeaker {
  /** Seconds (the link's clock) of the last frame heard, or -Infinity. */
  lastFrameAt = Number.NEGATIVE_INFINITY;
  /** Channel of the last frame. */
  channel = 0;

  /**
   * @param id The host's id for this voice (unique per server run).
   * @param connectionId The speaker's connection.
   * @param identity Mute and block key (the account id, or the connection id for guests).
   * @param name Display name from the game.
   * @param tag Game-defined number (Vast: the character key).
   */
  constructor(readonly id: number, readonly connectionId: Guid, readonly identity: string, public name: string, public tag: number) {}
}

/** One received frame, valid only during {@link VoiceLink.onFrame}: copy `payload` to keep it. */
export interface VoiceFrame {
  /** Who is talking. */
  speaker: VoiceSpeaker;
  /** The game channel it was said on. */
  channel: number;
  /** The host's loudness hint, 0-1 (1 for channels without distance). */
  proximity: number;
  /** 48 kHz media timestamp. */
  timestamp: number;
  /** The Opus packet (a view into the received datagram). */
  payload: Uint8Array;
}

/** Links by client session. */
const links = new WeakMap<NetworkContext, VoiceLink>();

/**
 * A client's voice connection to the host relay: says what the player is doing (talking on a channel, listening,
 * muting, blocking), receives the frames the host forwards and the speaker table that names them. Audio itself goes
 * up through the session's {@link AudioUplink} when the transport has one (WebRTC), or in band with
 * {@link sendFrame}. Holds no audio: playback is the caller's (see the engine's `VoicePlayback`).
 */
export class VoiceLink {
  /** Called for every frame received. */
  onFrame: ((frame: VoiceFrame) => void) | null = null;
  /** Called when the host reports a {@link VoiceStatus} for this client's talking. */
  onStatus: ((status: number) => void) | null = null;
  /** Speakers the host has described, by id. */
  readonly speakers = new Map<number, VoiceSpeaker>();
  /** The last {@link VoiceStatus} the host reported. */
  status: number = VoiceStatus.Ok;
  /** Frames received. */
  framesReceived = 0;
  /** Frames dropped because their speaker was not described yet. */
  framesUnknown = 0;
  /** Seconds clock, for {@link VoiceSpeaker.lastFrameAt}. */
  clock: () => number = () => performance.now() / 1000;

  /** The channel last sent with {@link talk}. */
  private talking = 0;
  /** What was last sent with {@link listen}, or null before the first call. */
  private listening: boolean | null = null;
  /** Sorted mute list last sent. */
  private mutes = "";
  /** Sorted block list last sent. */
  private blocks = "";
  /** Scratch writer. */
  private readonly writer = new ByteWriter(256);
  /** Reused frame record handed to {@link onFrame}. */
  private readonly frame: VoiceFrame = { speaker: null!, channel: 0, proximity: 0, timestamp: 0, payload: new Uint8Array(0) };

  /** Use {@link VoiceLink.for}. */
  private constructor(readonly context: NetworkContext) {}

  /** The link of a client session (created on first use). */
  static for(context: NetworkContext = NetworkContext.current): VoiceLink {
    let link = links.get(context);
    if (!link) {
      link = new VoiceLink(context);
      links.set(context, link);
    }

    return link;
  }

  /** The session's outgoing audio track, when its transport has one. */
  get uplink(): AudioUplink | null {
    return this.context.audioUplink;
  }

  /** The channel being talked on (0 when silent). */
  get channel(): number {
    return this.talking;
  }

  /** Start talking on `channel` (game-defined, 1-255) or stop with 0. Sent only when it changes. */
  talk(channel: number): void {
    channel = Math.max(0, Math.min(255, Math.trunc(channel)));
    if (channel === this.talking)
      return;

    this.talking = channel;
    this.sendControl(this.writer.reset().u8(VoiceMessage.Control).u8(VoiceControl.Talk).u8(channel).view());
  }

  /** Whether to receive voice at all (false: the host sends nothing). Sent only when it changes. */
  listen(enabled: boolean): void {
    if (enabled === this.listening)
      return;

    this.listening = enabled;
    this.sendControl(this.writer.reset().u8(VoiceMessage.Control).u8(VoiceControl.Listen).bool(enabled).view());
  }

  /** Replace the identities this player muted (sent only when the set changes). */
  setMutes(identities: Iterable<string>): void {
    this.mutes = this.sendList(VoiceControl.Mutes, identities, this.mutes);
  }

  /** Replace the identities this player blocked (sent only when the set changes). */
  setBlocks(identities: Iterable<string>): void {
    this.blocks = this.sendList(VoiceControl.Blocks, identities, this.blocks);
  }

  /** Send one encoded frame in band, for transports without an audio track (loopback, tests). */
  sendFrame(timestamp: number, payload: Uint8Array, level = VOICE_LEVEL_UNKNOWN): void {
    this.context.sendToHost(writeAudioFrame(this.writer, timestamp, level, payload), false);
  }

  /** The speaker currently known for a connection, or null. */
  speakerFor(connectionId: Guid): VoiceSpeaker | null {
    for (const speaker of this.speakers.values())
      if (speaker.connectionId === connectionId)
        return speaker;

    return null;
  }

  /** Forget everything sent, so the next calls send again (after reconnecting). */
  reset(): void {
    this.talking = 0;
    this.listening = null;
    this.mutes = "";
    this.blocks = "";
    this.speakers.clear();
  }

  /** Send a list when it differs from `previous` (the joined sorted form); returns the new form. */
  private sendList(kind: number, identities: Iterable<string>, previous: string): string {
    const list = [...new Set(identities)].filter((id) => id.length > 0).sort().slice(0, MAX_VOICE_LIST);
    const joined = list.join("\n");
    if (joined === previous)
      return previous;

    const writer = this.writer.reset().u8(VoiceMessage.Control).u8(kind).varUint(list.length);
    for (const identity of list)
      writer.string(identity);

    this.sendControl(writer.view());
    return joined;
  }

  /** Send a control message to the host. */
  private sendControl(data: Uint8Array): void {
    this.context.sendToHost(data, true);
  }

  /** @internal A control message from the host. */
  _receiveControl(reader: ByteReader): void {
    const kind = reader.u8();
    if (kind === VoiceControl.Speaker) {
      const id = reader.varUint();
      const connectionId = reader.guid();
      const identity = reader.string();
      const name = reader.string();
      const tag = reader.varInt();
      const known = this.speakers.get(id);
      if (known && known.connectionId === connectionId) {
        known.name = name;
        known.tag = tag;
      } else {
        this.speakers.set(id, new VoiceSpeaker(id, connectionId, identity, name, tag));
      }

      return;
    }

    if (kind === VoiceControl.Status) {
      this.status = reader.u8();
      this.onStatus?.(this.status);
    }
  }

  /** @internal A batch of frames from the host. */
  _receiveFrames(reader: ByteReader): void {
    const now = this.clock();
    const frame = this.frame;
    while (reader.remaining > 0) {
      const id = reader.varUint();
      const channel = reader.u8();
      const proximity = reader.u8();
      const timestamp = reader.u32();
      const payload = reader.bytesView();
      const speaker = this.speakers.get(id);
      if (!speaker) {
        this.framesUnknown++;
        continue;
      }

      this.framesReceived++;
      speaker.lastFrameAt = now;
      speaker.channel = channel;
      if (!this.onFrame)
        continue;

      frame.speaker = speaker;
      frame.channel = channel;
      frame.proximity = proximity / 255;
      frame.timestamp = timestamp;
      frame.payload = payload;
      try {
        this.onFrame(frame);
      } catch (error) {
        Log.error("Voice frame handler failed", error);
      }
    }
  }
}

registerMessageHandler(VoiceMessage.Control, (reader, sender: Connection) => {
  const context = NetworkContext.current;
  if (context.role === "host")
    receiveHostControl(reader, sender);
  else if (context.role === "client")
    VoiceLink.for(context)._receiveControl(reader);
});

registerMessageHandler(VoiceMessage.Frames, (reader) => {
  const context = NetworkContext.current;
  if (context.role === "client")
    VoiceLink.for(context)._receiveFrames(reader);
});
