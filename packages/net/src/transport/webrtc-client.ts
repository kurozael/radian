import type { AudioUplink, ClientTransport, LinkReceiver, TransportLink } from "./types.ts";
import type { QueueCounts } from "./join-queue.ts";

// Structural slices of the WebRTC DOM types, so this file typechecks for node (tests use
// node-datachannel's polyfill) as well as the browser.

/** An ICE server entry (DOM `RTCIceServer`). */
export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/** The parts of `RTCDataChannel` this transport uses. */
export interface DataChannelLike extends EventTarget {
  readonly label: string;
  readonly readyState: string;
  readonly bufferedAmount: number;
  binaryType: string;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  send(data: Uint8Array<ArrayBuffer>): void;
}

/** The parts of `RTCRtpSender` the audio uplink uses. */
export interface RtpSenderLike {
  /** Swap the sent track without renegotiating (null stops sending). */
  replaceTrack(track: unknown | null): Promise<void>;
}

/** The parts of `RTCRtpTransceiver` the audio uplink uses. */
export interface RtpTransceiverLike {
  /** The sending half. */
  readonly sender: RtpSenderLike;
}

/** The parts of `RTCPeerConnection` this transport uses. */
export interface PeerConnectionLike extends EventTarget {
  readonly iceGatheringState: string;
  readonly iceConnectionState?: string;
  readonly connectionState: string;
  readonly localDescription: { sdp: string; type: string } | null;
  onconnectionstatechange: ((event: unknown) => void) | null;
  createDataChannel(label: string, options: { ordered?: boolean; maxRetransmits?: number }): DataChannelLike;
  /** Add a media transceiver (browsers; node-datachannel's polyfill throws, so the uplink is optional). */
  addTransceiver?(kind: string, init: { direction: string }): RtpTransceiverLike;
  createOffer(): Promise<{ sdp?: string; type: string }>;
  setLocalDescription(description: { sdp?: string; type: string }): Promise<void>;
  setRemoteDescription(description: { sdp: string; type: string }): Promise<void>;
  close(): void;
}

/** A constructor for {@link PeerConnectionLike} - the browser's RTCPeerConnection or a polyfill. */
export type PeerConnectionConstructor = new (config: { iceServers: IceServerConfig[] }) => PeerConnectionLike;

/** Sub-stage of a WebRTC client connection, reported as the handshake progresses. */
export type WebRtcClientStage = "gathering" | "signaling" | "channels";

/** Machine-readable cause of a client-side WebRTC connection failure. */
export type WebRtcConnectionErrorCode =
  | "webrtc_unavailable"
  | "no_candidates"
  | "signaling_timeout"
  | "ice_failed"
  | "channel_timeout"
  | "channel_closed";

/** Structured client-side WebRTC failure carrying a {@link WebRtcConnectionErrorCode} for actionable UI messaging. */
export class WebRtcConnectionError extends Error {
  constructor(
    readonly code: WebRtcConnectionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WebRtcConnectionError";
  }
}

/**
 * Fallback STUN server used only when the initial zero-STUN ICE gather returns zero candidates on a non-loopback
 * server (e.g. macOS 15+ Local Network privacy or browsers blocking mDNS/LAN interface enumeration while still
 * allowing outbound UDP).
 */
export const FALLBACK_STUN_SERVERS: readonly IceServerConfig[] = [{ urls: "stun:stun.cloudflare.com:3478" }];

/** True when `url` targets a local loopback host (where public STUN cannot help reach the server). */
function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "0.0.0.0";
  } catch {
    return false;
  }
}

/** Options for {@link WebRtcClientTransport}. */
export interface WebRtcClientOptions {
  /** The game server's HTTP base URL, e.g. `http://localhost:7777`. Signaling is `POST {url}/rtc/offer`. */
  url: string;
  /** STUN/TURN servers (not needed when the server has a reachable address). */
  iceServers?: IceServerConfig[];
  /** RTCPeerConnection implementation - the browser's by default; node tests pass node-datachannel's polyfill. */
  peerConnection?: PeerConnectionConstructor;
  /** fetch implementation (defaults to the global). */
  fetch?: typeof fetch;
  /** Milliseconds to wait for the channels to open. */
  timeoutMs?: number;
  /** Sign-in token sent with the offer; servers that require sign-in check it before creating a peer. */
  token?: string;
  /** One-time admission ticket obtained from `POST /queue/join`, sent with the offer to claim a reserved slot. */
  queueTicket?: string;
  /**
   * Negotiate a send-only audio track to the host for voice chat (default {@link WebRtcClientTransport.audioUplink}).
   * Nothing is sent and no microphone is asked for until a track is set on the link's {@link AudioUplink}.
   */
  audioUplink?: boolean;
  /** Optional progress callback invoked as WebRTC moves through ICE gathering, signaling, and channel open. */
  onStage?: (stage: WebRtcClientStage) => void;
}

/**
 * The server refused the offer. `code` is the server's machine-readable reason when it gave one (sign-in refusals use
 * `missing`, `expired`, `invalid`, `unavailable`, and `subscription_required`; full servers use `server_full`), else null.
 */
export class SignalingError extends Error {
  /**
   * @param status HTTP status of the refusal.
   * @param code The server's reason code, or null.
   * @param message English detail for logs.
   * @param queue Queue counts returned alongside `server_full`, if present.
   * @param maxPlayers Server player limit returned alongside `server_full`, if present.
   */
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
    readonly queue: QueueCounts | null = null,
    readonly maxPlayers: number | null = null,
  ) {
    super(message);
    this.name = "SignalingError";
  }

  /** Read a refused signaling response's `{ error, code, queue?, maxPlayers? }` body (or its text) into an error. */
  static async from(response: Response): Promise<SignalingError> {
    const text = await response.text().catch(() => "");
    let code: string | null = null;
    let detail = text;
    let queue: QueueCounts | null = null;
    let maxPlayers: number | null = null;
    try {
      const body = JSON.parse(text) as { error?: unknown; code?: unknown; queue?: unknown; maxPlayers?: unknown };
      code = typeof body.code === "string" ? body.code : null;
      detail = typeof body.error === "string" ? body.error : text;
      if (typeof body.maxPlayers === "number" && Number.isFinite(body.maxPlayers))
        maxPlayers = body.maxPlayers;
      if (typeof body.queue === "object" && body.queue !== null) {
        const q = body.queue as { total?: unknown; priority?: unknown; standard?: unknown };
        if (typeof q.total === "number" && typeof q.priority === "number" && typeof q.standard === "number")
          queue = { total: q.total, priority: q.priority, standard: q.standard };
      }
    } catch {
      // Not JSON: keep the raw text.
    }

    return new SignalingError(response.status, code, `Signaling failed: HTTP ${response.status} ${detail}`.trim(), queue, maxPlayers);
  }
}

/** True when `error` represents a `503 server_full` refusal from signaling. */
export function isServerFullError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "server_full";
}

/** The number of ICE candidates (`a=candidate:` lines) in an SDP. */
export function countIceCandidates(sdp: string): number {
  let count = 0;
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("a=candidate:"))
      count++;
  }

  return count;
}

/**
 * Why a browser offered no ICE candidates, for the error that ends the attempt. Without camera or microphone permission
 * Firefox gathers only the address that routes to the host the page was loaded from; a page loaded over IPv6 loopback
 * (`[::1]`, which `localhost` dev servers often bind) makes it look for an IPv6 route alone, and on a machine without
 * one it gathers nothing (Chromium is unaffected). `pageHost` is the page's hostname, when there is a page.
 */
export function noCandidatesMessage(pageHost: string | undefined): string {
  const base = "WebRTC gathered no local network candidates, so no connection is possible";
  if (pageHost === "localhost" || pageHost === "[::1]" || pageHost === "::1")
    return `${base}. Firefox does this when the page is served over IPv6 loopback ([::1]) on a machine without IPv6: serve the page on 127.0.0.1 (the dev servers do) and open it there or at localhost`;

  return `${base}. Check the network connection and that WebRTC is not disabled in the browser`;
}

/** Normalize whatever a data channel delivered into a byte view. */
function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer)
    return new Uint8Array(data);

  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

  return null;
}

/**
 * Browser-side WebRTC transport: one RTCPeerConnection to the dedicated server with a reliable
 * ordered channel and an unreliable unordered one (maxRetransmits 0). Signaling is a single HTTP
 * POST of the complete offer (ICE gathered up front - no trickle).
 */
export class WebRtcClientTransport implements ClientTransport {
  /** Whether links negotiate an audio uplink unless their options say otherwise. */
  static audioUplink = true;

  constructor(private readonly options: WebRtcClientOptions) {}

  async connect(receiver: LinkReceiver): Promise<TransportLink> {
    const PeerConnection = this.options.peerConnection ?? (globalThis as { RTCPeerConnection?: PeerConnectionConstructor }).RTCPeerConnection;
    if (!PeerConnection)
      throw new WebRtcConnectionError("webrtc_unavailable", "WebRTC is not available in this environment");

    const doFetch = this.options.fetch ?? globalThis.fetch.bind(globalThis);
    const timeoutMs = this.options.timeoutMs ?? 10000;
    const wantAudioUplink = this.options.audioUplink ?? WebRtcClientTransport.audioUplink;

    const createAndGather = async (iceServers: IceServerConfig[]) => {
      const pc = new PeerConnection({ iceServers });
      const reliable = pc.createDataChannel("reliable", { ordered: true });
      const unreliable = pc.createDataChannel("unreliable", { ordered: false, maxRetransmits: 0 });
      reliable.binaryType = "arraybuffer";
      unreliable.binaryType = "arraybuffer";

      // Voice goes up as Opus RTP on a send-only audio track in the same bundle (same UDP port, no renegotiation): the
      // browser's own encoder, with in-band FEC and the audio level header extension, and the host never decodes it.
      let audio: RtpTransceiverLike | null = null;
      if (wantAudioUplink) {
        try {
          audio = pc.addTransceiver?.("audio", { direction: "sendonly" }) ?? null;
        } catch {
          audio = null;
        }
      }

      try {
        await pc.setLocalDescription(await pc.createOffer());
        await waitForGathering(pc, 3000);
        return { pc, reliable, unreliable, audio };
      } catch (error) {
        try {
          pc.close();
        } catch {
          // Already closed.
        }
        throw error;
      }
    };

    this.options.onStage?.("gathering");
    let bundle = await createAndGather(this.options.iceServers ?? []);
    if (
      countIceCandidates(bundle.pc.localDescription?.sdp ?? "") === 0 &&
      !this.options.iceServers?.length &&
      !isLoopbackUrl(this.options.url)
    ) {
      // On macOS 15+ Local Network privacy or browsers blocking mDNS/LAN enumeration, zero-STUN gathering yields
      // zero host candidates even when outbound UDP works. Retry once with public STUN to obtain a srflx candidate.
      try {
        bundle.pc.close();
      } catch {
        // Already closed.
      }
      bundle = await createAndGather([...FALLBACK_STUN_SERVERS]);
    }

    const { pc, reliable, unreliable, audio } = bundle;

    let closed = false;
    let link: WebRtcLink | null = null;
    const fail = (reason: string) => {
      if (closed)
        return;

      closed = true;
      try {
        pc.close();
      } catch {
        // Already closed.
      }

      if (link)
        link.open = false;

      receiver.onClosed(reason);
    };

    try {
      // Signaling sends the gathered offer once (no trickle): an offer without candidates can never connect, so say why
      // now instead of timing out on the data channels.
      if (countIceCandidates(pc.localDescription?.sdp ?? "") === 0)
        throw new WebRtcConnectionError("no_candidates", noCandidatesMessage((globalThis as { location?: { hostname?: string } }).location?.hostname));

      this.options.onStage?.("signaling");
      const base = this.options.url.replace(/\/+$/, "");
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const offerTimer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      let response: Response;
      const offerPayload: { sdp: string; type: string; token: string; queueTicket?: string } = {
        sdp: pc.localDescription!.sdp,
        type: pc.localDescription!.type,
        token: this.options.token ?? "",
      };
      if (this.options.queueTicket)
        offerPayload.queueTicket = this.options.queueTicket;

      try {
        response = await doFetch(`${base}/rtc/offer`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(offerPayload),
          signal: controller?.signal,
        });
      } catch (error) {
        if (controller?.signal.aborted)
          throw new WebRtcConnectionError("signaling_timeout", "Timed out signaling the server");
        throw error;
      } finally {
        if (offerTimer !== null)
          clearTimeout(offerTimer);
      }

      if (!response.ok)
        throw await SignalingError.from(response);

      const answer = (await response.json()) as { sdp: string; type: string };
      this.options.onStage?.("channels");
      await pc.setRemoteDescription({ sdp: answer.sdp, type: answer.type });

      await waitForChannels(pc, reliable, unreliable, timeoutMs);
    } catch (error) {
      closed = true;
      pc.close();
      throw error;
    }

    link = new WebRtcLink(pc, reliable, unreliable, this.options.url, audio ? new RtpAudioUplink(audio.sender) : undefined);

    reliable.onmessage = (event) => {
      const bytes = toBytes(event.data);
      if (bytes)
        receiver.onMessage(bytes, true);
    };

    unreliable.onmessage = (event) => {
      const bytes = toBytes(event.data);
      if (bytes)
        receiver.onMessage(bytes, false);
    };

    reliable.onclose = () => fail("Connection closed");
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed")
        fail(`Connection ${pc.connectionState}`);
    };

    link.onClose = fail;
    return link;
  }
}

class WebRtcLink implements TransportLink {
  open = true;
  onClose: ((reason: string) => void) | null = null;

  constructor(
    private readonly pc: PeerConnectionLike,
    private readonly reliable: DataChannelLike,
    private readonly unreliable: DataChannelLike,
    readonly remoteAddress: string,
    readonly audioUplink?: AudioUplink,
  ) {}

  send(data: Uint8Array, reliable: boolean): void {
    if (!this.open)
      return;

    const channel = reliable || this.unreliable.readyState !== "open" ? this.reliable : this.unreliable;
    if (channel.readyState !== "open")
      return;

    // Unreliable traffic is the first to give way under congestion: drop it rather than queue stale state.
    if (!reliable && channel.bufferedAmount > 256 * 1024)
      return;

    channel.send(data as Uint8Array<ArrayBuffer>);
  }

  close(reason = "Closed"): void {
    if (!this.open)
      return;

    this.open = false;
    try {
      this.pc.close();
    } catch {
      // Already closed.
    }

    this.onClose?.(reason);
  }

  bufferedAmount(): number {
    return this.reliable.bufferedAmount;
  }
}

/** The audio uplink of a browser link: one RTP sender whose track is swapped in and out. */
class RtpAudioUplink implements AudioUplink {
  /** The track being sent, or null. */
  track: unknown | null = null;

  /** @param sender The send-only audio transceiver's sender. */
  constructor(private readonly sender: RtpSenderLike) {}

  /** Send 	rack (or nothing). */
  async setTrack(track: unknown | null): Promise<void> {
    if (track === this.track)
      return;

    this.track = track;
    await this.sender.replaceTrack(track);
  }
}

function channelOpen(channel: DataChannelLike): Promise<void> {
  if (channel.readyState === "open")
    return Promise.resolve();

  return new Promise((resolve, reject) => {
    channel.addEventListener("open", () => resolve(), { once: true });
    channel.addEventListener("close", () => reject(new WebRtcConnectionError("channel_closed", `Channel ${channel.label} closed before opening`)), { once: true });
  });
}

function waitForChannels(pc: PeerConnectionLike, reliable: DataChannelLike, unreliable: DataChannelLike, timeoutMs: number): Promise<void> {
  if (reliable.readyState === "open" && unreliable.readyState === "open")
    return Promise.resolve();

  let timer: ReturnType<typeof setTimeout> | null = null;
  let onStateChange: (() => void) | null = null;

  const iceOrConnFailed = new Promise<never>((_, reject) => {
    const check = () => {
      if (pc.connectionState === "failed" || pc.iceConnectionState === "failed") {
        reject(new WebRtcConnectionError("ice_failed", "WebRTC ICE connection failed (UDP traffic may be blocked by browser privacy settings, VPN, or firewall)"));
      } else if (pc.connectionState === "closed") {
        reject(new WebRtcConnectionError("channel_closed", "WebRTC connection closed before channels opened"));
      }
    };
    onStateChange = check;
    pc.addEventListener("connectionstatechange", check);
    pc.addEventListener("iceconnectionstatechange", check);
    check();
  });

  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new WebRtcConnectionError("channel_timeout", "Timed out opening data channels")), timeoutMs);
  });

  return Promise.race([
    Promise.all([channelOpen(reliable), channelOpen(unreliable)]).then(() => undefined),
    iceOrConnFailed,
    timedOut,
  ]).finally(() => {
    if (timer !== null)
      clearTimeout(timer);
    if (onStateChange) {
      pc.removeEventListener("connectionstatechange", onStateChange);
      pc.removeEventListener("iceconnectionstatechange", onStateChange);
    }
  });
}

function waitForGathering(pc: PeerConnectionLike, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === "complete")
    return Promise.resolve();

  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    const check = () => {
      if (pc.iceGatheringState === "complete") {
        clearTimeout(timer);
        pc.removeEventListener("icegatheringstatechange", check);
        resolve();
      }
    };
    pc.addEventListener("icegatheringstatechange", check);
  });
}
