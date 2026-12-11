import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import { Worker } from "node:worker_threads";
import type { DataChannel, PeerConnection, Track } from "node-datachannel";
import { Log } from "@radianengine/engine";
import {
  AuthError,
  isAccountInfo,
  isEntitledAt,
  type AccountInfo,
  type QueueAccountPurpose,
  type QueueAccountRequest,
  type QueueAccountResolution,
} from "../auth/account.ts";
import { rtpToAudioFrame } from "../voice/voice-protocol.ts";
import type { JoinQueue, ServerProfile } from "./join-queue.ts";
import type { LinkReceiver, ServerTransport, TransportLink } from "./types.ts";
import { DatagramRing } from "./datagram-ring.ts";
import { RING_CLOSE, RING_RELIABLE, type PeerThreadBatch, type PeerThreadCommand, type PeerThreadConfig, type PeerThreadData } from "./webrtc-worker-protocol.ts";

export type { QueueAccountPurpose, QueueAccountRequest, QueueAccountResolution };

/** Default trusted native/desktop origins always allowed to signal alongside `allowedOrigins`. */
const DEFAULT_TRUSTED_ORIGINS: readonly string[] = ["vast-app://app"];

/** node-datachannel's module: loaded on first use, and only by the thread that uses it (see {@link WebRtcServerOptions.peerThread}). */
type NodeDataChannel = typeof import("node-datachannel").default;

/** node-datachannel as loaded on this thread, or null while nothing here has used it. */
let localDataChannel: NodeDataChannel | null = null;

/** Running peer threads in this process (at most one: see {@link WebRtcServerOptions.peerThread}). */
let peerThreadsRunning = 0;

/** Whether a peer thread has run in this process (it releases libdatachannel itself when it stops). */
let peerThreadStarted = false;

/** Load node-datachannel on this thread, refusing while a peer thread owns it. */
async function loadDataChannel(): Promise<NodeDataChannel> {
  if (peerThreadsRunning > 0)
    throw new Error("node-datachannel is in use by a WebRTC peer thread; a process can use it from one thread only");

  return (localDataChannel ??= (await import("node-datachannel")).default);
}

/** Empty profile returned for anonymous callers or servers without a `profile` hook. */
const EMPTY_PROFILE: ServerProfile = { hasSave: false, characterCount: 0, characters: [] };

/** PEM files for serving signaling over HTTPS. */
export interface WebRtcTlsFiles {
  /** Certificate chain (e.g. Let's Encrypt `fullchain.pem`). */
  certFile: string;
  /** Private key (e.g. `privkey.pem`). */
  keyFile: string;
}

/** Options for {@link WebRtcServerTransport}. */
export interface WebRtcServerOptions {
  /** HTTP port for signaling (and the status endpoint). */
  port: number;
  /** Interface to bind the HTTP server to (default all). */
  host?: string;
  /** STUN/TURN servers as libdatachannel URLs, e.g. `stun:stun.l.google.com:19302`, for a server behind NAT. */
  iceServers?: string[];
  /**
   * First UDP port ICE may use. Without a range every peer takes an ephemeral port (32768-60999 on Linux), so a
   * firewall has to open all of them; with one, peers get ports from the range and only it needs opening.
   */
  portRangeBegin?: number;
  /** Last UDP port ICE may use (inclusive). Size the range above the peer limit - each peer holds one port. */
  portRangeEnd?: number;
  /** Share one UDP port (`portRangeBegin`) across every peer instead of one per peer (libjuice mux; experimental). */
  enableIceUdpMux?: boolean;
  /** Local address the ICE UDP sockets bind to (default all interfaces); only that address is offered as a candidate. */
  bindAddress?: string;
  /**
   * Address to advertise in ICE host candidates instead of the local one: the public side of a 1:1 NAT, as on cloud
   * VMs (AWS, GCP, Azure) whose interface only has a private address. Ports are kept, which 1:1 NAT preserves.
   */
  publicIp?: string;
  /** Serve signaling and `/status` over HTTPS - needed when the client page is served over HTTPS (mixed content). */
  tls?: WebRtcTlsFiles;
  /** Take the client address from the last `X-Forwarded-For` hop (one trusted reverse proxy in front). */
  trustProxy?: boolean;
  /** Most peer connections (live or still connecting) at once; further offers get HTTP 503. Caps sockets per process. */
  maxPeers?: number;
  /**
   * Origins allowed to signal. `"*"` allows any; the default allows localhost / 127.0.0.1 on any port
   * (the Vite dev servers) - set the production site's origin explicitly.
   */
  allowedOrigins?: string[] | "*";
  /**
   * Native/packaged-app origins always allowed to signal regardless of `allowedOrigins`
   * (default `["vast-app://app"]`, which web pages cannot forge).
   */
  trustedOrigins?: readonly string[];
  /** Extra JSON merged into `GET /status`. */
  status?: () => Record<string, unknown>;
  /** Milliseconds a peer may take to open its channels after signaling. */
  openTimeoutMs?: number;
  /**
   * Check the `token` a client sends with its offer before any peer is created. Resolve with what the session's
   * authenticate hook should see as `HelloInfo.linkAuth` (the verified account); reject - ideally with an
   * `AuthError` - to answer HTTP 401 (403 for `subscription_required`, 503 for `unavailable`) with `{ error, code }`.
   */
  authorizeOffer?: (request: { token: string; remoteAddress: string }) => Promise<unknown>;
  /**
   * Priority join queue and capacity admission gate. Enables `POST /queue/join`, `POST /queue/leave`,
   * `queue: { total, priority, standard }` in `GET /status`, and `queueTicket` / `503 server_full` on `POST /rtc/offer`.
   */
  joinQueue?: JoinQueue;
  /**
   * Resolve `{ token, remoteAddress }` into the queue/profile identity and verified priority flag.
   * When omitted, falls back to `authorizeOffer` (or token/IP identity in dev/test setups).
   */
  resolveQueueAccount?: (request: QueueAccountRequest) => Promise<QueueAccountResolution>;
  /** Per-account save summary served by `POST /profile`. */
  profile?: (account: AccountInfo) => Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Called if an offer passed `authorizeOffer` but was later rejected by capacity/queue. */
  onOfferRejected?: (auth: unknown) => void;
  /**
   * Run libdatachannel on a thread of its own (default false: the game thread). Every send encrypts and writes its
   * datagram on the calling thread, tens of microseconds each, and the host sends one or more per player per network
   * tick; on the peer thread the game thread only copies each datagram into a shared ring. node-datachannel can be
   * used from one thread per process, so the process must not use it anywhere else (a WebRTC client included).
   */
  peerThread?: boolean;
  /** Bytes of the shared ring that carries outgoing datagrams to the peer thread (default 16 MB). */
  peerThreadRingBytes?: number;
}

/** The RFC 6464 audio level header extension, which tells the host how loud each voice frame is without decoding it. */
const AUDIO_LEVEL_URI = "urn:ietf:params:rtp-hdrext:ssrc-audio-level";

/**
 * Opus parameters the host asks a client's audio uplink for, in the answer (the sender follows the receiver's): mono
 * speech at 24 kbps with in-band FEC, no DTX (push-to-talk and the client's voice detection already stop the track).
 */
const UPLINK_OPUS_FMTP = "minptime=10;useinbandfec=1;stereo=0;sprop-stereo=0;maxaveragebitrate=24000;maxplaybackrate=48000";

/** The id an SDP's audio section gives the audio level header extension, or 0 when it has none. */
export function audioLevelExtensionId(sdp: string): number {
  const match = new RegExp(`^a=extmap:(\\d+)(?:/\\w+)? ${AUDIO_LEVEL_URI.replace(/[.:]/g, "\\$&")}\\s*$`, "m").exec(sdp);
  return match ? Number(match[1]) : 0;
}

/**
 * Shape the answer's audio section for a voice uplink: keep only Opus (the first codec the offer listed is what a
 * browser sends, and offers list others too), set {@link UPLINK_OPUS_FMTP}, and accept the offer's audio level
 * extension. Sections other than audio, and an answer with no audio or no Opus, are left as they are.
 */
export function shapeAudioAnswer(answer: string, offer: string): string {
  const eol = answer.includes("\r\n") ? "\r\n" : "\n";
  const lines = answer.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith("m=audio "));
  if (start < 0)
    return answer;

  let end = lines.findIndex((line, i) => i > start && line.startsWith("m="));
  if (end < 0)
    end = lines.length;

  const section = lines.slice(start, end);
  const opusLine = section.find((line) => /^a=rtpmap:\d+ opus\/48000/i.test(line));
  if (!opusLine)
    return answer;

  const opus = opusLine.slice("a=rtpmap:".length).split(" ")[0];
  const kept: string[] = [];
  for (const line of section) {
    if (line.startsWith("m=audio ")) {
      const parts = line.split(" ");
      kept.push([...parts.slice(0, 3), opus].join(" "));
      continue;
    }

    const format = /^a=(?:rtpmap|fmtp|rtcp-fb):(\d+)/.exec(line);
    if (format && format[1] !== opus)
      continue;

    if (line.startsWith(`a=fmtp:${opus} `) || line.startsWith("a=extmap:"))
      continue;

    kept.push(line);
  }

  const rtpmapAt = kept.findIndex((line) => line.startsWith(`a=rtpmap:${opus} `));
  kept.splice(rtpmapAt + 1, 0, `a=fmtp:${opus} ${UPLINK_OPUS_FMTP}`);
  // Attribute lines come after the section's c= and b= lines, so it goes with the codec's.
  const levelId = audioLevelExtensionId(offer);
  if (levelId > 0)
    kept.splice(rtpmapAt + 2, 0, `a=extmap:${levelId} ${AUDIO_LEVEL_URI}`);

  // The trailing empty line (an SDP ends with its line break) stays last.
  return [...lines.slice(0, start), ...kept, ...lines.slice(end)].join(eol);
}

/** Longest a signaling request takes (ICE gathering is capped at 2 s); stopping waits this long for open requests. */
const SIGNALING_DRAIN_MS = 3000;

const toBytes = (msg: string | Buffer | ArrayBuffer): Uint8Array | null => {
  if (typeof msg === "string")
    return null;

  if (msg instanceof ArrayBuffer)
    return new Uint8Array(msg);

  return new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength);
};

/**
 * Rewrite an SDP's ICE host candidates (and connection line) of the same address family as `publicIp` to advertise
 * `publicIp`, keeping ports, and drop the duplicates that leaves when several local interfaces shared one socket. This
 * is 1:1 NAT announcement (mediasoup's `announcedIp`, Janus's `nat_1_1_mapping`): the server's socket listens on its
 * private address, the NAT forwards the public address to it port for port, and clients are told the public one.
 */
export function announceAddress(sdp: string, publicIp: string): string {
  const family = isIP(publicIp);
  if (family === 0)
    throw new Error(`${publicIp} is not an IP address`);

  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  const seen = new Set<string>();
  const lines: string[] = [];

  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("a=candidate:")) {
      // a=candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> [...]
      const parts = line.split(" ");
      if (parts.length >= 8 && parts[6] === "typ" && parts[7] === "host" && isIP(parts[4]) === family) {
        parts[4] = publicIp;
        const key = `${parts[1]} ${parts[2].toLowerCase()} ${parts[5]}`;
        if (!seen.has(key)) {
          seen.add(key);
          lines.push(parts.join(" "));
        }

        continue;
      }
    } else if (line.startsWith(`c=IN IP${family} `)) {
      lines.push(`c=IN IP${family} ${publicIp}`);
      continue;
    }

    lines.push(line);
  }

  return lines.join(eol);
}

/**
 * Dedicated-server WebRTC transport on libdatachannel (node-datachannel). Clients POST their complete
 * SDP offer to `/rtc/offer`; the server answers with ICE already gathered. Each client opens a
 * "reliable" (ordered) and an "unreliable" (unordered, no retransmits) data channel.
 */
export class WebRtcServerTransport implements ServerTransport {
  /** The signaling and status listener; null before {@link start} and after {@link stopAccepting}. */
  private http: Server | HttpsServer | null = null;
  /** The session accepting links. */
  private handler: { onLinkOpened(link: TransportLink): LinkReceiver } | null = null;
  /** Every peer connection, open or still connecting. */
  private readonly peers = new Set<ServerPeer | ThreadPeer>();
  /** The peer thread, with {@link WebRtcServerOptions.peerThread}; null otherwise or before {@link start}. */
  private thread: PeerThread | null = null;
  /** Source of unique peer connection names. */
  private peerCounter = 0;
  /** False once {@link stopAccepting} has run: new offers are refused. */
  private accepting = false;
  /** Port the listener actually bound, kept after it closes. */
  private boundPort: number;

  /** Validate the options; nothing listens until {@link start}. */
  constructor(private readonly options: WebRtcServerOptions) {
    if (options.publicIp !== undefined && isIP(options.publicIp) === 0)
      throw new Error(`publicIp ${options.publicIp} is not an IP address`);

    if (options.bindAddress !== undefined && isIP(options.bindAddress) === 0)
      throw new Error(`bindAddress ${options.bindAddress} is not an IP address`);

    this.boundPort = options.port;
  }

  /** The bound HTTP port (useful with port 0 in tests). */
  get port(): number {
    const address = this.http?.address();
    return typeof address === "object" && address ? address.port : this.boundPort;
  }

  /** Whether signaling is served over HTTPS. */
  get secure(): boolean {
    return !!this.options.tls;
  }

  /** Peer connections open or still connecting. */
  get peerCount(): number {
    return this.peers.size;
  }

  /** Listen for signaling. Resolves once the port is bound; rejects if it cannot be (in use, no permission). */
  async start(handler: { onLinkOpened(link: TransportLink): LinkReceiver }): Promise<void> {
    this.handler = handler;
    if (this.options.peerThread)
      this.thread = PeerThread.start(this.options.peerThreadRingBytes ?? 16 * 1024 * 1024);
    else
      await loadDataChannel();

    const onRequest = (req: IncomingMessage, res: ServerResponse) => {
      this.handleRequest(req, res).catch((error) => {
        Log.warning(`[WebRTC] signaling request failed: ${error instanceof Error ? error.message : error}`);
        if (!res.headersSent)
          this.reply(req, res, 500, { error: "Internal error" });
      });
    };

    const tls = this.options.tls;
    const http = tls ? createHttpsServer({ cert: readFileSync(tls.certFile), key: readFileSync(tls.keyFile) }, onRequest) : createServer(onRequest);
    this.http = http;

    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(this.options.port, this.options.host, () => {
        http.off("error", reject);
        resolve();
      });
    });

    this.boundPort = this.port;
    this.accepting = true;
    Log.info(`[WebRTC] signaling on ${tls ? "https" : "http"}://${this.options.host ?? "0.0.0.0"}:${this.port}`);
  }

  /** Re-read the TLS certificate and key (after a renewal) without dropping anyone. No-op without TLS. */
  reloadTls(): void {
    const tls = this.options.tls;
    if (!tls || !this.http || !("setSecureContext" in this.http))
      return;

    this.http.setSecureContext({ cert: readFileSync(tls.certFile), key: readFileSync(tls.keyFile) });
    Log.info("[WebRTC] reloaded the TLS certificate");
  }

  /**
   * Stop taking new players: close the signaling listener (and `/status`) while connected peers keep playing. Waits
   * for signaling requests already in flight, then drops any connection still open.
   */
  async stopAccepting(): Promise<void> {
    this.accepting = false;
    const http = this.http;
    if (!http)
      return;

    this.http = null;
    await new Promise<void>((resolve) => {
      const force = setTimeout(() => http.closeAllConnections(), SIGNALING_DRAIN_MS);
      http.close(() => {
        clearTimeout(force);
        resolve();
      });
      http.closeIdleConnections();
    });
  }

  /** Stop accepting and close every peer connection (and the peer thread, once it has closed them). */
  async stop(): Promise<void> {
    await this.stopAccepting();
    for (const peer of [...this.peers])
      peer.close("Server stopped");

    this.peers.clear();
    this.handler = null;
    const thread = this.thread;
    this.thread = null;
    await thread?.stop();
  }

  /**
   * Whether `origin` may signal. Requests without an Origin header (curl, health checks) and configured
   * trusted native origins (default `["vast-app://app"]`, which web pages cannot forge) are always allowed.
   */
  private originAllowed(origin: string | undefined): boolean {
    const trusted = this.options.trustedOrigins ?? DEFAULT_TRUSTED_ORIGINS;
    if (!origin || trusted.includes(origin))
      return true;

    const allowed = this.options.allowedOrigins;
    if (allowed === "*")
      return true;

    if (allowed)
      return allowed.includes(origin);

    try {
      const host = new URL(origin).hostname;
      return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
    } catch {
      return false;
    }
  }

  /** Send a JSON response with CORS headers for an allowed origin. */
  private reply(req: IncomingMessage, res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
    const origin = req.headers.origin;
    const headers: Record<string, string> = { "Content-Type": "application/json", "Cache-Control": "no-store", ...extraHeaders };
    if (origin && this.originAllowed(origin)) {
      headers["Access-Control-Allow-Origin"] = origin;
      headers["Vary"] = "Origin";
    }

    res.writeHead(status, headers);
    res.end(JSON.stringify(body));
  }

  /**
   * The client's address: the last X-Forwarded-For hop behind a trusted proxy (the one hop the proxy itself appended;
   * with Cloudflare in front, nginx's real-IP module already resolved it from CF-Connecting-IP), else the socket peer.
   * Headers a client can send itself, such as its own CF-Connecting-IP, are never believed: they would let one
   * address pose as many to per-address rate limits and queue identity.
   */
  private clientAddress(req: IncomingMessage): string {
    if (this.options.trustProxy) {
      const forwarded = req.headers["x-forwarded-for"];
      const hops = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? "")).split(",").map((hop) => hop.trim()).filter(Boolean);
      if (hops.length > 0)
        return hops[hops.length - 1];
    }

    return req.socket.remoteAddress ?? "";
  }

  /** Route one HTTP request: CORS preflight, `GET /status`, `POST /queue/join`, `POST /queue/leave`, `POST /profile`, or `POST /rtc/offer`. */
  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");

    if (req.method === "OPTIONS") {
      const origin = req.headers.origin;
      const headers: Record<string, string> = {
        "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "600",
      };
      if (origin && this.originAllowed(origin)) {
        headers["Access-Control-Allow-Origin"] = origin;
        headers["Vary"] = "Origin";
      }

      res.writeHead(204, headers);
      res.end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/status") {
      const queue = this.options.joinQueue?.counts();
      this.reply(req, res, 200, {
        ok: true,
        accepting: this.accepting,
        peers: this.peers.size,
        ...(queue ? { queue } : {}),
        ...this.options.status?.(),
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/queue/join") {
      await this.handleQueueJoin(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/queue/leave") {
      await this.handleQueueLeave(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/profile") {
      await this.handleProfile(req, res);
      return;
    }

    if (req.method !== "POST" || url.pathname !== "/rtc/offer") {
      this.reply(req, res, 404, { error: "Not found" });
      return;
    }

    if (!this.originAllowed(req.headers.origin)) {
      this.reply(req, res, 403, { error: "Origin not allowed" });
      return;
    }

    if (!this.accepting) {
      this.reply(req, res, 503, { error: "Server shutting down" }, { "Retry-After": "10" });
      return;
    }

    if (this.options.maxPeers !== undefined && this.peers.size >= this.options.maxPeers) {
      this.reply(
        req,
        res,
        503,
        {
          error: "Server full",
          code: "server_full",
          ...(this.options.joinQueue ? { queue: this.options.joinQueue.counts(), maxPlayers: this.options.joinQueue.maxPlayers } : {}),
        },
        { "Retry-After": "5" },
      );
      return;
    }

    const parsed = await this.readJsonBody(req, res, 64 * 1024);
    if (!parsed)
      return;

    const offer = parsed as { sdp?: unknown; type?: unknown; token?: unknown; queueTicket?: unknown };
    if (typeof offer.sdp !== "string" || offer.type !== "offer") {
      this.reply(req, res, 400, { error: "Expected { sdp, type: 'offer' }" });
      return;
    }

    // Sign-in is checked before any peer exists, so an unauthenticated client costs one request and no UDP socket.
    const remoteAddress = this.clientAddress(req);
    const token = typeof offer.token === "string" ? offer.token : "";
    const queueTicket = typeof offer.queueTicket === "string" && offer.queueTicket.length > 0 ? offer.queueTicket : undefined;
    let auth: unknown;
    if (this.options.authorizeOffer) {
      try {
        auth = await this.options.authorizeOffer({ token, remoteAddress });
      } catch (error) {
        this.replyAuthError(req, res, error);
        return;
      }
    }

    if (this.options.joinQueue) {
      let resolved: QueueAccountResolution;
      try {
        resolved = await this.resolveAccount({ token, remoteAddress, purpose: "offer", offerAuth: auth });
      } catch (error) {
        this.options.onOfferRejected?.(auth);
        this.replyAuthError(req, res, error);
        return;
      }

      const admitted = resolved.accountId !== null && this.options.joinQueue.tryConsumeAdmission(resolved.accountId, queueTicket, {
        allowDevTicketFallback: resolved.allowDevTicketFallback,
      });
      if (!admitted) {
        this.options.onOfferRejected?.(auth);
        this.reply(
          req,
          res,
          503,
          {
            error: "Server full",
            code: "server_full",
            queue: this.options.joinQueue.counts(),
            maxPlayers: this.options.joinQueue.maxPlayers,
          },
          { "Retry-After": "5" },
        );
        return;
      }
    }

    const answer = await this.createPeer(offer.sdp, remoteAddress, auth);
    this.reply(req, res, 200, answer);
  }

  /** `POST /queue/join`: idempotent priority queue join / heartbeat poll (never blocked by `maxPeers`). */
  private async handleQueueJoin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.originAllowed(req.headers.origin)) {
      this.reply(req, res, 403, { error: "Origin not allowed" });
      return;
    }

    if (!this.accepting) {
      this.reply(req, res, 503, { error: "Server shutting down" }, { "Retry-After": "10" });
      return;
    }

    const queue = this.options.joinQueue;
    if (!queue) {
      this.reply(req, res, 404, { error: "Not found" });
      return;
    }

    const parsed = await this.readJsonBody(req, res, 16 * 1024, true);
    if (!parsed)
      return;

    const token = typeof parsed.token === "string" ? parsed.token : "";
    const remoteAddress = this.clientAddress(req);
    let resolved: QueueAccountResolution;
    try {
      resolved = await this.resolveAccount({ token, remoteAddress, purpose: "queue" });
    } catch (error) {
      this.replyAuthError(req, res, error);
      return;
    }

    if (!resolved.accountId) {
      this.reply(req, res, 401, { error: "Sign-in required", code: "missing" });
      return;
    }

    const result = queue.join(resolved.accountId, resolved.priority);
    this.reply(req, res, 200, result);
  }

  /** `POST /queue/leave`: remove the caller from the queue and release any reserved slot ticket. */
  private async handleQueueLeave(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.originAllowed(req.headers.origin)) {
      this.reply(req, res, 403, { error: "Origin not allowed" });
      return;
    }

    const queue = this.options.joinQueue;
    if (!queue) {
      this.reply(req, res, 200, { ok: true });
      return;
    }

    const parsed = await this.readJsonBody(req, res, 16 * 1024, true);
    if (!parsed)
      return;

    const token = typeof parsed.token === "string" ? parsed.token : "";
    const ticket = typeof parsed.ticket === "string" && parsed.ticket.length > 0 ? parsed.ticket : undefined;
    const remoteAddress = this.clientAddress(req);
    let accountId: string | null = null;
    try {
      const resolved = await this.resolveAccount({ token, remoteAddress, purpose: "leave" });
      accountId = resolved.accountId;
    } catch {
      // Even if a token expired while the player clicked Leave, still release the ticket if one was sent.
      accountId = null;
    }

    queue.leave(accountId, ticket);
    this.reply(req, res, 200, { ok: true });
  }

  /** `POST /profile`: return saved character metadata for the verified account. */
  private async handleProfile(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.originAllowed(req.headers.origin)) {
      this.reply(req, res, 403, { error: "Origin not allowed" });
      return;
    }

    const profileHook = this.options.profile;
    if (!profileHook) {
      this.reply(req, res, 200, EMPTY_PROFILE);
      return;
    }

    const parsed = await this.readJsonBody(req, res, 16 * 1024, true);
    if (!parsed)
      return;

    const token = typeof parsed.token === "string" ? parsed.token : "";
    const remoteAddress = this.clientAddress(req);
    let resolved: QueueAccountResolution;
    try {
      resolved = await this.resolveAccount({ token, remoteAddress, purpose: "profile" });
    } catch (error) {
      this.replyAuthError(req, res, error);
      return;
    }

    if (!resolved.account) {
      this.reply(req, res, 200, EMPTY_PROFILE);
      return;
    }

    const profile = await profileHook(resolved.account);
    this.reply(req, res, 200, profile);
  }

  /** Resolve a queue/profile/offer caller using `resolveQueueAccount`, or fall back to `authorizeOffer` / IP identity. */
  private async resolveAccount(request: QueueAccountRequest): Promise<QueueAccountResolution> {
    if (this.options.resolveQueueAccount)
      return this.options.resolveQueueAccount(request);

    if (request.purpose === "offer" && isAccountInfo(request.offerAuth)) {
      const account = request.offerAuth;
      const priority = isEntitledAt(account.entitled, account.entitledUntil, Date.now() / 1000);
      return { accountId: account.id, priority, account };
    }

    const trimmed = request.token.trim();
    if (this.options.authorizeOffer) {
      if (request.purpose === "leave" && !trimmed)
        return { accountId: null, priority: false, account: null };

      const verified = await this.options.authorizeOffer({ token: request.token, remoteAddress: request.remoteAddress });
      if (isAccountInfo(verified)) {
        const priority = isEntitledAt(verified.entitled, verified.entitledUntil, Date.now() / 1000);
        return { accountId: verified.id, priority, account: verified };
      }

      return { accountId: `anon:${request.remoteAddress || "local"}`, priority: false, account: null };
    }

    if (trimmed.length > 0) {
      const account: AccountInfo = { id: trimmed, name: trimmed, identities: [], entitled: false, entitledUntil: 0, expiresAt: 0 };
      return { accountId: trimmed, priority: false, account };
    }

    return {
      accountId: request.purpose === "profile" ? null : `anon:${request.remoteAddress || "local"}`,
      priority: false,
      account: null,
    };
  }

  /** Parse a JSON object request body, replying 400 on malformed JSON. Returns null once an error reply was sent. */
  private async readJsonBody(req: IncomingMessage, res: ServerResponse, limit: number, allowEmpty = false): Promise<Record<string, unknown> | null> {
    const raw = await readBody(req, limit);
    if (allowEmpty && raw.trim().length === 0)
      return {};

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.reply(req, res, 400, { error: "Invalid JSON body" });
      return null;
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.reply(req, res, 400, { error: "Expected a JSON object" });
      return null;
    }

    return parsed as Record<string, unknown>;
  }

  /** Answer HTTP 401 (403 for `subscription_required`, 503 for `unavailable`) with `{ error, code }`. */
  private replyAuthError(req: IncomingMessage, res: ServerResponse, error: unknown): void {
    const code = error instanceof AuthError ? error.code : "invalid";
    const status = code === "unavailable" ? 503 : code === "subscription_required" ? 403 : 401;
    this.reply(
      req,
      res,
      status,
      { error: error instanceof Error ? error.message : "Sign-in refused", code },
    );
  }

  /** Create a peer connection for an offer and resolve with the shaped answer once ICE has gathered (at most 2 s). */
  private async createPeer(sdp: string, remoteAddress: string, auth: unknown): Promise<{ sdp: string; type: string }> {
    const config: PeerThreadConfig = {
      iceServers: this.options.iceServers ?? [],
      portRangeBegin: this.options.portRangeBegin,
      portRangeEnd: this.options.portRangeEnd,
      enableIceUdpMux: this.options.enableIceUdpMux,
      bindAddress: this.options.bindAddress,
    };
    const name = `peer-${++this.peerCounter}`;
    const description = this.thread ? await this.createThreadPeer(this.thread, name, config, sdp, remoteAddress, auth) : await this.createLocalPeer(name, config, sdp, remoteAddress, auth);
    const shaped = shapeAudioAnswer(description.sdp, sdp);
    const answer = this.options.publicIp ? announceAddress(shaped, this.options.publicIp) : shaped;
    if (!/^a=candidate:/m.test(answer)) {
      Log.warning(
        "[WebRTC] SDP answer finished ICE gathering with zero candidates (clients cannot connect). "
        + "On Linux systemd, ensure RestrictAddressFamilies includes AF_NETLINK so getifaddrs() can enumerate host interfaces.",
      );
    }

    return { sdp: answer, type: description.type };
  }

  /** {@link createPeer} on the peer thread: the thread owns the connection, this side the link and its receiver. */
  private createThreadPeer(thread: PeerThread, name: string, config: PeerThreadConfig, sdp: string, remoteAddress: string, auth: unknown): Promise<{ sdp: string; type: string }> {
    const peer = new ThreadPeer(thread, remoteAddress, audioLevelExtensionId(sdp), (p) => this.peers.delete(p));
    peer.auth = auth;
    peer.onOpened = () => {
      // The reliable channel is the session: once it exists the link is live.
      if (this.handler && !peer.receiver && peer.open)
        peer.receiver = this.handler.onLinkOpened(peer);
    };
    this.peers.add(peer);
    this.closeIfNeverOpened(peer);
    return thread.create(peer, name, config, sdp);
  }

  /** Close `peer` if its channels have not opened within the open timeout. */
  private closeIfNeverOpened(peer: { receiver: LinkReceiver | null; close(reason: string): void }): void {
    const openTimeout = this.options.openTimeoutMs ?? 15000;
    setTimeout(() => {
      if (!peer.receiver)
        peer.close("Never opened");
    }, openTimeout).unref?.();
  }

  /** {@link createPeer} on the game thread. */
  private createLocalPeer(name: string, config: PeerThreadConfig, sdp: string, remoteAddress: string, auth: unknown): Promise<{ sdp: string; type: string }> {
    const pc = new localDataChannel!.PeerConnection(name, config);

    const peer = new ServerPeer(pc, remoteAddress, (p) => this.peers.delete(p));
    peer.auth = auth;
    this.peers.add(peer);

    pc.onDataChannel((channel) => {
      const label = channel.getLabel();
      if (label === "reliable") {
        peer.reliable = channel;
        // The reliable channel is the session: once it exists the link is live.
        if (this.handler && !peer.receiver)
          peer.receiver = this.handler.onLinkOpened(peer);
      } else if (label === "unreliable") {
        peer.unreliable = channel;
      } else {
        channel.close();
        return;
      }

      channel.onMessage((msg) => {
        const bytes = toBytes(msg);
        if (bytes)
          peer.receiver?.onMessage(bytes, label === "reliable");
      });

      channel.onClosed(() => {
        if (label === "reliable")
          peer.close("Channel closed");
      });
    });

    // A client's voice uplink: each RTP packet becomes an AudioFrame message on the unreliable path, so the session
    // sees in-band and track frames alike. The payload is copied as it is; the host never decodes audio.
    const levelExtension = audioLevelExtensionId(sdp);
    pc.onTrack((track) => {
      if (track.type() !== "audio" || peer.audio) {
        track.close();
        return;
      }

      peer.audio = track;
      track.onMessage((packet) => {
        const receiver = peer.receiver;
        if (!receiver || !peer.open)
          return;

        const frame = rtpToAudioFrame(packet, levelExtension);
        if (frame)
          receiver.onMessage(frame, false);
      });
    });

    pc.onStateChange((state) => {
      if (state === "failed" || state === "closed" || state === "disconnected")
        peer.close(`Peer ${state}`);
    });

    this.closeIfNeverOpened(peer);

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = () => {
        if (settled)
          return;

        settled = true;
        const description = pc.localDescription();
        if (!description) {
          peer.close("No local description");
          reject(new Error("No local description"));
          return;
        }

        resolve({ sdp: description.sdp, type: description.type });
      };

      pc.onGatheringStateChange((state) => {
        if (state === "complete")
          finish();
      });

      try {
        pc.setRemoteDescription(sdp, "offer");
      } catch (error) {
        settled = true;
        peer.close("Bad offer");
        reject(error);
        return;
      }

      // Host candidates are gathered almost instantly; don't hang a client on a slow STUN server.
      setTimeout(finish, 2000).unref?.();
    });
  }
}

/** One client's peer connection and its two data channels, as a {@link TransportLink}. */
class ServerPeer implements TransportLink {
  /** The ordered, reliable channel; the session lives as long as it does. */
  reliable: DataChannel | null = null;
  /** The unordered channel without retransmits, for snapshots. */
  unreliable: DataChannel | null = null;
  /** The client's voice uplink (an audio track in the same bundle), once negotiated. */
  audio: Track | null = null;
  /** The session's receiver, once the reliable channel opened. */
  receiver: LinkReceiver | null = null;
  /** False once closed. */
  open = true;
  /** What {@link WebRtcServerOptions.authorizeOffer} resolved for this peer's offer (its verified account). */
  auth: unknown = undefined;

  /** Wrap a peer connection; `onClosed` removes it from the transport. */
  constructor(
    private readonly pc: PeerConnection,
    readonly remoteAddress: string,
    private readonly onClosed: (peer: ServerPeer) => void,
  ) {}

  /** Send on the unreliable channel when asked and open, else the reliable one; unreliable data is shed under backlog. */
  send(data: Uint8Array, reliable: boolean): void {
    if (!this.open)
      return;

    const channel = !reliable && this.unreliable?.isOpen() ? this.unreliable : this.reliable;
    if (!channel?.isOpen())
      return;

    // Shed unreliable traffic when the peer can't keep up instead of queueing stale snapshots.
    if (!reliable && channel.bufferedAmount() > 256 * 1024)
      return;

    try {
      channel.sendMessageBinary(data);
    } catch (error) {
      this.close(`Send failed: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** Bytes queued on the reliable channel. */
  bufferedAmount(): number {
    return this.reliable?.bufferedAmount() ?? 0;
  }

  /** Close the channels and the peer connection (releasing its UDP socket) and tell the session. */
  close(reason = "Closed"): void {
    if (!this.open)
      return;

    this.open = false;
    // Each close on its own: a channel that is already torn down throws, and the peer connection (which holds the
    // UDP socket) must still be closed after it.
    for (const close of [() => this.reliable?.close(), () => this.unreliable?.close(), () => this.audio?.close(), () => this.pc.close()]) {
      try {
        close();
      } catch {
        // Already torn down.
      }
    }

    this.onClosed(this);
    this.receiver?.onClosed(reason);
  }
}

/** Read a request body as UTF-8, rejecting (and dropping the request) past `limit` bytes. */
function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > limit) {
        reject(new Error("Body too large"));
        req.destroy();
        return;
      }

      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * The peer thread of a {@link WebRtcServerTransport} with {@link WebRtcServerOptions.peerThread}: a worker running
 * `webrtc-worker.ts`, the ring the game thread queues datagrams and closes in, and the links of its peers.
 */
class PeerThread {
  /** Outgoing datagrams and closes. */
  private readonly ring: DatagramRing;
  /** Records the ring had no room for, in order, until it has (reliable sends and closes only). */
  private readonly overflow: Array<{ id: number; flags: number; data: Uint8Array }> = [];
  /** Whether a retry of {@link overflow} is scheduled. */
  private retrying = false;
  /** Links by id. */
  private readonly peers = new Map<number, ThreadPeer>();
  /** Answers being waited for, by peer id. */
  private readonly answers = new Map<number, { resolve(answer: { sdp: string; type: string }): void; reject(error: Error): void }>();
  /** Source of peer ids. */
  private nextId = 0;
  /** Resolves `stop()` once the thread has closed its peers. */
  private stopped: (() => void) | null = null;
  /** False once the worker exited. */
  private alive = true;
  /** Encodes a close's reason for the ring. */
  private readonly encoder = new TextEncoder();

  /** Wrap a started worker and its ring. */
  private constructor(private readonly worker: Worker, ring: DatagramRing) {
    this.ring = ring;
    worker.on("message", (batch: PeerThreadBatch) => this.receive(batch));
    worker.on("error", (error) => Log.error("[WebRTC] peer thread failed", error));
    worker.on("exit", () => this.exited());
  }

  /** Start the worker with a ring of `ringBytes`. */
  static start(ringBytes: number): PeerThread {
    if (peerThreadsRunning > 0 || localDataChannel)
      throw new Error("node-datachannel is already in use in this process; a WebRTC peer thread needs it to itself");

    const ring = new DatagramRing(ringBytes);
    const workerData: PeerThreadData = { ring: ring.buffers };
    // From source (tsx, tests) the worker is the TypeScript module beside this one and needs tsx itself; a server bundle
    // ships it built beside the bundle (apps/server/build.mjs).
    const fromSource = import.meta.url.endsWith(".ts");
    const url = new URL(fromSource ? "./webrtc-worker.ts" : "./webrtc-worker.mjs", import.meta.url);
    const execArgv = fromSource && !process.execArgv.some((arg) => arg.includes("tsx")) ? [...process.execArgv, "--import", "tsx"] : process.execArgv;
    const worker = new Worker(url, { workerData, execArgv });
    peerThreadsRunning++;
    peerThreadStarted = true;
    return new PeerThread(worker, ring);
  }

  /** Have the thread create the connection for `peer` and resolve with its unshaped answer. */
  create(peer: ThreadPeer, name: string, config: PeerThreadConfig, sdp: string): Promise<{ sdp: string; type: string }> {
    const id = ++this.nextId;
    peer.id = id;
    this.peers.set(id, peer);
    return new Promise((resolve, reject) => {
      if (!this.alive) {
        reject(new Error("The WebRTC peer thread has stopped"));
        return;
      }

      this.answers.set(id, { resolve, reject });
      this.post({ op: "create", id, name, config, sdp });
    });
  }

  /** Queue a datagram for peer `id`. An unreliable one the ring has no room for is shed, as a full channel would. */
  send(id: number, data: Uint8Array, reliable: boolean): void {
    const flags = reliable ? RING_RELIABLE : 0;
    if (this.overflow.length === 0 && this.ring.push(id, flags, data))
      return;

    if (reliable)
      this.queue(id, flags, data.slice());
  }

  /** Queue peer `id`'s close, after everything already queued for it. */
  close(id: number, reason: string): void {
    this.peers.delete(id);
    const data = this.encoder.encode(reason);
    if (this.overflow.length > 0 || !this.ring.push(id, RING_CLOSE, data))
      this.queue(id, RING_CLOSE, data);
  }

  /** Close every peer, then end the thread. */
  async stop(): Promise<void> {
    if (this.alive) {
      const done = new Promise<void>((resolve) => (this.stopped = resolve));
      this.post({ op: "stop" });
      await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 5000).unref?.())]);
    }

    await this.worker.terminate();
  }

  /** Send the thread a command. */
  private post(command: PeerThreadCommand): void {
    this.worker.postMessage(command);
  }

  /** Hold a record until the ring has room, keeping the order. */
  private queue(id: number, flags: number, data: Uint8Array): void {
    this.overflow.push({ id, flags, data });
    if (this.retrying)
      return;

    this.retrying = true;
    const retry = () => {
      while (this.overflow.length > 0 && this.ring.push(this.overflow[0].id, this.overflow[0].flags, this.overflow[0].data))
        this.overflow.shift();

      if (this.overflow.length > 0 && this.alive)
        setTimeout(retry, 1);
      else
        this.retrying = false;
    };
    setTimeout(retry, 1);
  }

  /** Apply one batch of the thread's events, in order. */
  private receive(batch: PeerThreadBatch): void {
    const data = new Uint8Array(batch.data);
    for (const event of batch.events) {
      switch (event.kind) {
        case "answer":
        case "answerError": {
          const waiting = this.answers.get(event.id);
          this.answers.delete(event.id);
          if (event.kind === "answer") {
            waiting?.resolve({ sdp: event.sdp, type: event.type });
          } else {
            this.peers.get(event.id)?.closedByThread("Bad offer");
            waiting?.reject(new Error(event.message));
          }
          break;
        }

        case "open":
          this.peers.get(event.id)?.onOpened?.();
          break;

        case "message":
          this.peers.get(event.id)?.receiver?.onMessage(data.subarray(event.offset, event.offset + event.length), event.reliable);
          break;

        case "audio": {
          const peer = this.peers.get(event.id);
          if (peer?.receiver && peer.open) {
            const frame = rtpToAudioFrame(data.subarray(event.offset, event.offset + event.length), peer.levelExtension);
            if (frame)
              peer.receiver.onMessage(frame, false);
          }
          break;
        }

        case "closed":
          this.peers.get(event.id)?.closedByThread(event.reason);
          break;

        case "stopped":
          this.stopped?.();
          break;
      }
    }
  }

  /** The worker is gone: its peers are too. */
  private exited(): void {
    if (!this.alive)
      return;

    this.alive = false;
    peerThreadsRunning--;
    for (const waiting of this.answers.values())
      waiting.reject(new Error("The WebRTC peer thread has stopped"));
    this.answers.clear();
    for (const peer of [...this.peers.values()])
      peer.closedByThread("Peer thread stopped");
    this.peers.clear();
    this.stopped?.();
  }
}

/** A client's link whose peer connection lives on the {@link PeerThread}. */
class ThreadPeer implements TransportLink {
  /** The thread's id for it, once created. */
  id = 0;
  /** The session's receiver, once the reliable channel opened. */
  receiver: LinkReceiver | null = null;
  /** False once closed. */
  open = true;
  /** What {@link WebRtcServerOptions.authorizeOffer} resolved for this peer's offer (its verified account). */
  auth: unknown = undefined;
  /** Called when the thread reports the reliable channel open. */
  onOpened: (() => void) | null = null;

  /** A link on `thread`; `onClosed` removes it from the transport. */
  constructor(
    private readonly thread: PeerThread,
    readonly remoteAddress: string,
    /** The offer's audio level extension id, for turning voice RTP into frames. */
    readonly levelExtension: number,
    private readonly onClosed: (peer: ThreadPeer) => void,
  ) {}

  /** Queue a datagram for the thread to send (see {@link PeerThread.send}). */
  send(data: Uint8Array, reliable: boolean): void {
    if (this.open && this.id !== 0)
      this.thread.send(this.id, data, reliable);
  }

  /** Close the link: the thread closes the connection after what is already queued for it, and the session is told now. */
  close(reason = "Closed"): void {
    if (!this.open)
      return;

    this.open = false;
    if (this.id !== 0)
      this.thread.close(this.id, reason);
    this.onClosed(this);
    this.receiver?.onClosed(reason);
  }

  /** The thread closed the connection (or failed to make it): tell the session. */
  closedByThread(reason: string): void {
    if (!this.open)
      return;

    this.open = false;
    this.onClosed(this);
    this.receiver?.onClosed(reason);
  }
}

/**
 * Release libdatachannel's threads so the process can exit (call after stopping every transport and client). A process
 * whose libdatachannel ran on a peer thread has nothing to release here: the thread released it when it stopped.
 */
export function shutdownWebRtc(): void {
  if (localDataChannel) {
    localDataChannel.cleanup();
    return;
  }

  // Nothing here loaded it, but a WebRTC client in this process (node-datachannel's polyfill) may have.
  if (!peerThreadStarted)
    (createRequire(import.meta.url)("node-datachannel") as NodeDataChannel).cleanup();
}
