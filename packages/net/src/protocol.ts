/** Bumped whenever the wire format changes incompatibly. Mismatched clients are rejected at hello. */
export const PROTOCOL_VERSION = 1;

/**
 * First byte of every transport message. 1-31 are the session layer, 32-95 are reserved for engine
 * libraries (the entity kernel uses 32-47) and 96-126 are free for game systems.
 */
export const MessageType = {
  /** Client -> host: protocol version, display name, auth token. */
  Hello: 1,
  /** Host -> client: assigned connection id, host id, tick rate, connection list. */
  Welcome: 2,
  /** Client -> host: finished loading, ready for gameplay traffic (engine OnActive). */
  Ready: 3,
  Ping: 4,
  Pong: 5,
  /** Either way: closing, with a reason. */
  Disconnect: 6,
  /** Host -> clients: another connection joined. */
  ConnectionAdded: 7,
  /** Host -> clients: a connection left. */
  ConnectionRemoved: 8,
  /** Host -> client: hello refused, with a reason. */
  Reject: 9,

  /** Static `@Rpc.broadcast` call. */
  RpcBroadcast: 16,
  /** Static `@Rpc.host` call. */
  RpcHost: 17,

  /**
   * Client -> host: one encoded audio frame (Opus) from the client's microphone. The WebRTC server transport makes
   * these from the link's audio track; a transport without one carries them in band (see `voice/voice-protocol.ts`).
   */
  AudioFrame: 18,

  /** A slice of a reliable message too large to send whole. */
  Fragment: 127,
} as const;

/** Reliable messages above this size are split into fragments. */
export const FRAGMENT_THRESHOLD = 16 * 1024;

/** Payload bytes carried per fragment. */
export const FRAGMENT_CHUNK = 16 * 1024 - 16;

/** Upper bound for one reassembled message a client accepts from its host (snapshots, the welcome's player list). */
export const MAX_MESSAGE_SIZE = 64 * 1024 * 1024;

/**
 * Upper bound for one reassembled message the host accepts from a client. Everything a client sends (hellos, RPC
 * calls, inventory requests, console lines, voice control) is a few kilobytes; the cap is what a hostile peer can
 * make the host hold for it, not a size any honest message approaches.
 */
export const MAX_INBOUND_MESSAGE_SIZE = 1024 * 1024;

/** Seconds between heartbeat pings. */
export const PING_INTERVAL = 1;

/** Seconds of silence before a peer is dropped. */
export const DEFAULT_TIMEOUT = 20;

/** Target size for one unreliable datagram (keeps SCTP from splitting it across packets). */
export const UNRELIABLE_BUDGET = 1100;
