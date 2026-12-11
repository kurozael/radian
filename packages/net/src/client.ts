import { NetworkContext, type ConnectOptions, type HostOptions } from "./session.ts";
import { WebRtcClientTransport, type IceServerConfig, type PeerConnectionConstructor } from "./transport/webrtc-client.ts";
import type { ClientTransport, ServerTransport } from "./transport/types.ts";

/** Options for {@link NetworkClient.connect}. */
export interface NetworkClientOptions extends ConnectOptions {
  /** STUN/TURN servers for the browser side. */
  iceServers?: IceServerConfig[];
  /** RTCPeerConnection implementation (node tests pass node-datachannel's polyfill). */
  peerConnection?: PeerConnectionConstructor;
  /** One-time admission ticket obtained from `POST /queue/join`, sent with `POST /rtc/offer`. */
  queueTicket?: string;
}

/**
 * Client entry point. `await NetworkClient.connect("http://localhost:7777", { displayName })` signals
 * over HTTP, opens the WebRTC channels, completes the handshake and installs the session as current.
 * Call `session.poll()` once per frame before `scene.tick()`.
 */
export const NetworkClient = {
  async connect(target: string | ClientTransport, options: NetworkClientOptions = {}): Promise<NetworkContext> {
    const transport = typeof target === "string"
      ? new WebRtcClientTransport({ url: target, iceServers: options.iceServers, peerConnection: options.peerConnection, timeoutMs: options.timeoutMs, token: options.token, queueTicket: options.queueTicket })
      : target;

    return NetworkContext.connect(transport, options);
  },
};

/** Host entry point: `await NetworkHost.start(new WebRtcServerTransport({ port: 7777 }))`. */
export const NetworkHost = {
  start(transport: ServerTransport, options: HostOptions = {}): Promise<NetworkContext> {
    return NetworkContext.startHost(transport, options);
  },
};
