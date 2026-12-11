/**
 * One open link to a remote peer: a reliable ordered channel plus an unreliable unordered one.
 * Transports own the wire; the session layer above handles handshakes, fragmentation and dispatch.
 */
export interface TransportLink {
  /** Send one message. Unreliable sends may be dropped or arrive out of order. */
  send(data: Uint8Array, reliable: boolean): void;
  /** Close the link. Safe to call more than once. */
  close(reason?: string): void;
  /** False once closed. */
  readonly open: boolean;
  /** Bytes queued on the reliable channel, when the transport can tell. */
  bufferedAmount?(): number;
  /** Remote address for logs, when known. */
  readonly remoteAddress?: string;
  /** What the transport verified before opening the link (e.g. the account from a signed-in offer), if anything. */
  readonly auth?: unknown;
  /** Client side: the link's outgoing audio track, when the transport negotiated one (WebRTC in a browser). */
  readonly audioUplink?: AudioUplink;
}

/**
 * A client link's outgoing audio (an RTP sender on the WebRTC connection to the host). The host receives it as
 * `MessageType.AudioFrame` messages, so the session layer above sees the same frames whichever way they came.
 */
export interface AudioUplink {
  /** Send this microphone track (a browser `MediaStreamTrack`), or stop sending with null. Never renegotiates. */
  setTrack(track: unknown | null): Promise<void>;
  /** The track being sent, or null. */
  readonly track: unknown | null;
}

/** Receives one link's traffic. Callbacks may fire at any time; the session queues them for its poll. */
export interface LinkReceiver {
  onMessage(data: Uint8Array, reliable: boolean): void;
  onClosed(reason: string): void;
}

/** Host side: accepts incoming links. */
export interface ServerTransport {
  /** Begin accepting peers; `onLinkOpened` is called for each one and returns its receiver. */
  start(handler: { onLinkOpened(link: TransportLink): LinkReceiver }): Promise<void>;
  stop(): Promise<void>;
}

/** Client side: opens one link to a host. */
export interface ClientTransport {
  connect(receiver: LinkReceiver): Promise<TransportLink>;
}
