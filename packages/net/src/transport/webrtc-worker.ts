/**
 * A peer thread of {@link WebRtcServerTransport} (see `webrtc-worker-protocol.ts`): owns the libdatachannel peer
 * connections assigned to it, sends the datagrams the game thread queues in its {@link DatagramRing}, and reports
 * answers, channel opens, received messages and closes back in batches. A libdatachannel send encrypts and writes the
 * datagram on the calling thread (tens of microseconds each), so doing it here keeps that cost off the game thread.
 */
import { parentPort, workerData } from "node:worker_threads";
import nodeDataChannel, { type DataChannel, type PeerConnection, type Track } from "node-datachannel";
import { DatagramRing } from "./datagram-ring.ts";
import { RING_CLOSE, RING_RELIABLE, type PeerThreadBatch, type PeerThreadCommand, type PeerThreadData, type PeerThreadEvent } from "./webrtc-worker-protocol.ts";

/** One peer connection and its channels. */
interface ThreadPeer {
  /** The game thread's id for it. */
  id: number;
  /** The connection (holds the UDP socket). */
  pc: PeerConnection;
  /** The ordered, reliable channel. */
  reliable: DataChannel | null;
  /** The unordered channel without retransmits. */
  unreliable: DataChannel | null;
  /** The voice uplink track. */
  audio: Track | null;
  /** False once closed. */
  open: boolean;
}

/** Records handled before the thread yields to its event loop (received messages, signaling). */
const DRAIN_SLICE = 512;

/** The channel to the game thread. */
const port = parentPort!;
/** Datagrams and closes the game thread queued. */
const ring = new DatagramRing((workerData as PeerThreadData).ring);
/** Peers by the game thread's id. */
const peers = new Map<number, ThreadPeer>();
/** Decodes a queued close's reason. */
const decoder = new TextDecoder();

/** Events for the next batch, in order. */
let events: PeerThreadEvent[] = [];
/** Payloads the next batch's events point into, in order. */
let payloads: Uint8Array[] = [];
/** Total bytes of {@link payloads}. */
let payloadBytes = 0;
/** Whether a flush of the next batch is scheduled. */
let flushQueued = false;

/** Post the events gathered so far as one batch, their payloads copied into one transferred buffer. */
function flush(): void {
  flushQueued = false;
  if (events.length === 0)
    return;

  const data = new ArrayBuffer(payloadBytes);
  const bytes = new Uint8Array(data);
  let offset = 0;
  for (const payload of payloads) {
    bytes.set(payload, offset);
    offset += payload.byteLength;
  }

  const batch: PeerThreadBatch = { events, data };
  events = [];
  payloads = [];
  payloadBytes = 0;
  port.postMessage(batch, [data]);
}

/** Queue an event for the next batch (posted once this turn of the event loop is done). */
function emit(event: PeerThreadEvent): void {
  events.push(event);
  if (!flushQueued) {
    flushQueued = true;
    setImmediate(flush);
  }
}

/** Queue a payload for the next batch; returns its offset there. */
function keep(payload: Uint8Array): number {
  const offset = payloadBytes;
  payloads.push(payload);
  payloadBytes += payload.byteLength;
  return offset;
}

/** A received message as bytes (strings are not part of the protocol). */
function toBytes(msg: string | Buffer | ArrayBuffer): Uint8Array | null {
  if (typeof msg === "string")
    return null;

  if (msg instanceof ArrayBuffer)
    return new Uint8Array(msg);

  return new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength);
}

/** Close a peer's channels and connection; tell the game thread when it did not ask for it. */
function closePeer(peer: ThreadPeer, reason: string, report: boolean): void {
  if (!peer.open)
    return;

  peer.open = false;
  peers.delete(peer.id);
  // Each close on its own: a channel already torn down throws, and the connection must still be closed after it.
  for (const close of [() => peer.reliable?.close(), () => peer.unreliable?.close(), () => peer.audio?.close(), () => peer.pc.close()]) {
    try {
      close();
    } catch {
      // Already torn down.
    }
  }

  if (report)
    emit({ kind: "closed", id: peer.id, reason });
}

/** Create a peer connection for an offer and report the answer once ICE has gathered (at most 2 s). */
function create(command: Extract<PeerThreadCommand, { op: "create" }>): void {
  const pc = new nodeDataChannel.PeerConnection(command.name, command.config);
  const peer: ThreadPeer = { id: command.id, pc, reliable: null, unreliable: null, audio: null, open: true };
  peers.set(peer.id, peer);

  pc.onDataChannel((channel) => {
    const label = channel.getLabel();
    if (label === "reliable") {
      peer.reliable = channel;
      emit({ kind: "open", id: peer.id });
    } else if (label === "unreliable") {
      peer.unreliable = channel;
    } else {
      channel.close();
      return;
    }

    const reliable = label === "reliable";
    channel.onMessage((msg) => {
      const bytes = toBytes(msg);
      if (bytes && peer.open)
        emit({ kind: "message", id: peer.id, reliable, offset: keep(bytes), length: bytes.byteLength });
    });

    channel.onClosed(() => {
      if (reliable)
        closePeer(peer, "Channel closed", true);
    });
  });

  pc.onTrack((track) => {
    if (track.type() !== "audio" || peer.audio) {
      track.close();
      return;
    }

    peer.audio = track;
    track.onMessage((packet) => {
      if (peer.open)
        emit({ kind: "audio", id: peer.id, offset: keep(packet), length: packet.byteLength });
    });
  });

  pc.onStateChange((state) => {
    if (state === "failed" || state === "closed" || state === "disconnected")
      closePeer(peer, `Peer ${state}`, true);
  });

  let settled = false;
  const finish = () => {
    if (settled)
      return;

    settled = true;
    const description = peer.open ? pc.localDescription() : null;
    if (!description) {
      closePeer(peer, "No local description", false);
      emit({ kind: "answerError", id: peer.id, message: "No local description" });
      return;
    }

    emit({ kind: "answer", id: peer.id, sdp: description.sdp, type: description.type });
  };

  pc.onGatheringStateChange((state) => {
    if (state === "complete")
      finish();
  });

  try {
    pc.setRemoteDescription(command.sdp, "offer");
  } catch (error) {
    settled = true;
    closePeer(peer, "Bad offer", false);
    emit({ kind: "answerError", id: peer.id, message: error instanceof Error ? error.message : String(error) });
    return;
  }

  // Host candidates are gathered almost instantly; don't hang a client on a slow STUN server.
  setTimeout(finish, 2000).unref?.();
}

/** Send one queued datagram, or carry out a queued close. */
function handleRecord(id: number, flags: number, payload: Uint8Array): void {
  const peer = peers.get(id);
  if (!peer || !peer.open)
    return;

  if ((flags & RING_CLOSE) !== 0) {
    closePeer(peer, decoder.decode(payload), false);
    return;
  }

  const reliable = (flags & RING_RELIABLE) !== 0;
  const channel = !reliable && peer.unreliable?.isOpen() ? peer.unreliable : peer.reliable;
  if (!channel || (channel !== peer.unreliable && !channel.isOpen()))
    return;

  // Shed unreliable traffic when the peer can't keep up instead of queueing stale snapshots.
  if (!reliable && channel.bufferedAmount() > 256 * 1024)
    return;

  try {
    channel.sendMessageBinary(payload);
  } catch (error) {
    closePeer(peer, `Send failed: ${error instanceof Error ? error.message : error}`, true);
  }
}

/** Send queued datagrams as they come, yielding to the event loop between slices. */
async function pump(): Promise<void> {
  for (;;) {
    while (ring.pending) {
      ring.drain(handleRecord, DRAIN_SLICE);
      if (ring.pending)
        await new Promise((resolve) => setImmediate(resolve));
    }

    await ring.waitForRecords();
  }
}

port.on("message", (command: PeerThreadCommand) => {
  if (command.op === "create") {
    create(command);
    return;
  }

  for (const peer of [...peers.values()])
    closePeer(peer, "Server stopped", false);
  // The peer thread is the only user of node-datachannel in its process, so it releases libdatachannel itself.
  nodeDataChannel.cleanup();
  emit({ kind: "stopped" });
  flush();
});

void pump();
