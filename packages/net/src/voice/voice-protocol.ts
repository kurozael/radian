import { ByteWriter } from "../bytestream.ts";
import { MessageType } from "../protocol.ts";

/**
 * Wire format of voice chat. Audio is relayed by the host, never peer to peer, so no player learns another's address:
 *
 * - **Uplink** (client -> host): {@link MessageType.AudioFrame}, one Opus frame each. Over WebRTC the browser sends
 *   them as RTP on the link's audio track and the server transport rewrites each packet into this message; other
 *   transports (loopback, tests) send the message itself on the unreliable channel. Layout: `u32 timestamp` (48 kHz
 *   media clock), `u8 level` (RFC 6464 dBov, 0 loudest, 127 silence or unknown), then the Opus payload.
 * - **Control** ({@link VoiceMessage.Control}, reliable, both ways): what a client is doing (talking on a channel,
 *   listening, muting and blocking) and what the host tells it (speaker descriptions, status).
 * - **Downlink** ({@link VoiceMessage.Frames}, unreliable, host -> client): every frame a listener should hear since the
 *   last flush, batched into as few datagrams as fit {@link UNRELIABLE_BUDGET}: per frame `varUint speaker`, `u8
 *   channel`, `u8 proximity`, `u32 timestamp`, `varUint length`, payload.
 *
 * Channel numbers are the game's (0 means not talking); the relay only routes them through its router.
 */
export const VoiceMessage = {
  /** Reliable control, both ways. First byte after the type is a {@link VoiceControl} kind. */
  Control: 56,
  /** Unreliable batch of frames, host -> client. */
  Frames: 57,
} as const;

/** Kinds of {@link VoiceMessage.Control}. */
export const VoiceControl = {
  /** Client -> host: `u8 channel` the client talks on from now on, 0 to stop. */
  Talk: 1,
  /** Client -> host: `bool` whether the client wants to hear voice at all (voice turned off: nothing is sent to it). */
  Listen: 2,
  /** Client -> host: `varUint count` then that many identity strings whose voice this client does not want. */
  Mutes: 3,
  /** Client -> host: like {@link Mutes}, and these speakers do not hear this client either. */
  Blocks: 4,
  /** Host -> client: `varUint id`, `guid connection`, `string identity`, `string name`, `varInt tag`: who a speaker id is. */
  Speaker: 10,
  /** Host -> client: `u8` {@link VoiceStatus} for the client's own talking. */
  Status: 11,
} as const;

/** Why the host is or is not relaying a client's voice ({@link VoiceControl.Status}). */
export const VoiceStatus = {
  /** Relayed. */
  Ok: 0,
  /** Too many people are talking server-wide; the client is queued until a slot frees up. */
  Busy: 1,
  /** The game does not let this client talk on that channel now (not in the world, no squad...). */
  NotAllowed: 2,
  /** The client sends more or larger frames than the host accepts; frames are being dropped. */
  RateLimited: 3,
} as const;

/** Biggest Opus payload the host relays (bytes). 20 ms of speech at 32 kbps is about 80. */
export const MAX_VOICE_PAYLOAD = 400;

/** Opus media clock rate: frame timestamps count samples at 48 kHz. */
export const VOICE_CLOCK_RATE = 48_000;

/** Audio level meaning "silence or not measured" (RFC 6464). */
export const VOICE_LEVEL_UNKNOWN = 127;

/** Most identities one mute or block list may carry. */
export const MAX_VOICE_LIST = 1000;

/** Longest identity string kept from a mute or block list. */
export const MAX_VOICE_IDENTITY = 128;

/**
 * Build an in-band {@link MessageType.AudioFrame} into `writer` (reset first): what a client without an audio track
 * sends, and what the WebRTC server transport makes of each RTP packet.
 */
export function writeAudioFrame(writer: ByteWriter, timestamp: number, level: number, payload: Uint8Array): Uint8Array {
  writer.reset().u8(MessageType.AudioFrame).u32(timestamp >>> 0).u8(level & 0x7f).raw(payload);
  return writer.view();
}

/** RTP payload type numbers RTCP uses (200 SR to 206 PSFB, 207 XR); RTP never carries these with audio. */
function isRtcp(packet: Uint8Array): boolean {
  const type = packet[1];
  return type >= 200 && type <= 207;
}

/**
 * Turn one RTP packet from a client's audio track into an {@link MessageType.AudioFrame} message, or null for RTCP,
 * malformed or empty packets. `levelExtension` is the negotiated id of the RFC 6464 audio level header extension (0
 * when none), read from the one-byte header extension block. Only the header is parsed: the Opus payload is copied
 * as it is, never decoded.
 */
export function rtpToAudioFrame(packet: Uint8Array, levelExtension: number): Uint8Array | null {
  if (packet.byteLength < 12 || packet[0] >> 6 !== 2 || isRtcp(packet))
    return null;

  const padding = (packet[0] & 0x20) !== 0;
  const hasExtension = (packet[0] & 0x10) !== 0;
  const csrcCount = packet[0] & 0x0f;
  let offset = 12 + csrcCount * 4;
  let level = VOICE_LEVEL_UNKNOWN;
  if (hasExtension) {
    if (offset + 4 > packet.byteLength)
      return null;

    const profile = (packet[offset] << 8) | packet[offset + 1];
    const words = (packet[offset + 2] << 8) | packet[offset + 3];
    const start = offset + 4;
    const end = start + words * 4;
    if (end > packet.byteLength)
      return null;

    // One-byte header extensions (RFC 8285): id in the high nibble, length - 1 in the low one, 0 is padding.
    if (profile === 0xbede && levelExtension > 0) {
      let at = start;
      while (at < end) {
        const header = packet[at];
        if (header === 0) {
          at++;
          continue;
        }

        const id = header >> 4;
        const length = (header & 0x0f) + 1;
        if (id === 15)
          break;

        if (id === levelExtension && at + 1 < end)
          level = packet[at + 1] & 0x7f;

        at += 1 + length;
      }
    }

    offset = end;
  }

  let length = packet.byteLength - offset;
  if (padding && length > 0)
    length -= packet[packet.byteLength - 1];

  if (length <= 0)
    return null;

  const timestamp = ((packet[4] << 24) | (packet[5] << 16) | (packet[6] << 8) | packet[7]) >>> 0;
  const frame = new Uint8Array(6 + length);
  frame[0] = MessageType.AudioFrame;
  // Little-endian, as ByteWriter writes it.
  frame[1] = timestamp & 0xff;
  frame[2] = (timestamp >>> 8) & 0xff;
  frame[3] = (timestamp >>> 16) & 0xff;
  frame[4] = (timestamp >>> 24) & 0xff;
  frame[5] = level;
  frame.set(packet.subarray(offset, offset + length), 6);
  return frame;
}
