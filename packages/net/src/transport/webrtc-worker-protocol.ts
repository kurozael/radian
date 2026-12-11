/**
 * Messages between {@link WebRtcServerTransport} and its peer threads (`webrtc-worker.ts`). Each thread owns the
 * libdatachannel peer connections of the peers assigned to it. The game thread hands it outgoing datagrams and peer
 * closes through a {@link DatagramRing} (so a close is ordered after the sends before it) and everything else by
 * `postMessage`; the thread answers with batches of events in the order they happened.
 */

/** Ring record flag: send on the reliable channel. */
export const RING_RELIABLE = 1;
/** Ring record flag: close the peer; the payload is the reason as UTF-8. */
export const RING_CLOSE = 2;

/** What a peer thread starts with (`workerData`). */
export interface PeerThreadData {
  /** The outgoing datagram ring's shared buffers. */
  ring: { control: SharedArrayBuffer; bytes: SharedArrayBuffer };
}

/** libdatachannel `RtcConfig` fields the transport sets, as a peer thread receives them. */
export interface PeerThreadConfig {
  iceServers: string[];
  portRangeBegin?: number;
  portRangeEnd?: number;
  enableIceUdpMux?: boolean;
  bindAddress?: string;
}

/** Game thread to peer thread. */
export type PeerThreadCommand =
  /** Create a peer connection for an offer and answer it once ICE has gathered (at most 2 s). */
  | { op: "create"; id: number; name: string; config: PeerThreadConfig; sdp: string }
  /** Close every peer, release libdatachannel and report `stopped`. */
  | { op: "stop" };

/** Peer thread to game thread; `data` ranges index the batch's shared payload buffer. */
export type PeerThreadEvent =
  /** The answer for a `create`, ICE gathered. */
  | { kind: "answer"; id: number; sdp: string; type: string }
  /** A `create` failed; the peer is gone. */
  | { kind: "answerError"; id: number; message: string }
  /** The reliable channel opened: the link is live. */
  | { kind: "open"; id: number }
  /** A message on one of the channels. */
  | { kind: "message"; id: number; reliable: boolean; offset: number; length: number }
  /** An RTP packet on the voice uplink track. */
  | { kind: "audio"; id: number; offset: number; length: number }
  /** The thread closed the peer (its channel or connection closed, or a send failed). */
  | { kind: "closed"; id: number; reason: string }
  /** Answer to `stop`. */
  | { kind: "stopped" };

/** One `postMessage` from a peer thread: its events in order, and the payloads they point into. */
export interface PeerThreadBatch {
  events: PeerThreadEvent[];
  data: ArrayBuffer;
}
