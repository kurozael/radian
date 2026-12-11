import { afterAll, describe, expect, it } from "vitest";
import { FALLBACK_STUN_SERVERS, WebRtcClientTransport, WebRtcConnectionError, countIceCandidates, noCandidatesMessage, type DataChannelLike, type IceServerConfig, type PeerConnectionConstructor, type PeerConnectionLike } from "./index.ts";
import { WebRtcServerTransport, shutdownWebRtc } from "./server.ts";

afterAll(() => shutdownWebRtc());

/** Firefox 161's data channel offer, as it POSTs it, with `candidates` in place of its candidate lines. */
function firefoxOffer(candidates: string[]): string {
  return [
    "v=0",
    "o=mozilla...THIS_IS_SDPARTA-99.0 2676013377771296674 0 IN IP4 0.0.0.0",
    "s=-",
    "t=0 0",
    "a=sendrecv",
    "a=fingerprint:sha-256 D6:BE:4D:59:81:BD:0B:67:B5:87:44:9A:CC:57:83:A0:77:38:57:5A:7C:AC:6B:23:E4:23:EC:26:A7:9C:E2:79",
    "a=group:BUNDLE 0",
    "a=ice-options:trickle",
    "a=msid-semantic:WMS *",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    "a=sendrecv",
    ...candidates,
    "a=end-of-candidates",
    "a=ice-pwd:79a6c376973af51806d0095a93f7f573",
    "a=ice-ufrag:ee5f8e1f",
    "a=mid:0",
    "a=setup:actpass",
    "a=sctp-port:5000",
    "a=max-message-size:1073741823",
    "",
  ].join("\r\n");
}

/** What Firefox offers when it gathers normally without camera or microphone permission: mDNS-obfuscated host candidates. */
const MDNS_CANDIDATES = [
  "a=candidate:0 1 UDP 2122252543 c6500dc1-914b-4bcb-bd0e-ee0245a9df98.local 60842 typ host",
  "a=candidate:1 1 TCP 2105524479 c6500dc1-914b-4bcb-bd0e-ee0245a9df98.local 9 typ host tcptype active",
];

/** A data channel that never opens. */
class StubChannel extends EventTarget implements DataChannelLike {
  readonly readyState = "connecting";
  readonly bufferedAmount = 0;
  binaryType = "blob";
  onmessage = null;
  onclose = null;

  constructor(readonly label: string) {
    super();
  }

  send(): void {}
}

/** A peer connection whose finished offer is `sdp`, recording whether it was closed. */
function stubPeerConnection(sdp: string, state: { closed: boolean }): PeerConnectionConstructor {
  return class extends EventTarget implements PeerConnectionLike {
    readonly iceGatheringState = "complete";
    readonly connectionState = "new";
    localDescription: { sdp: string; type: string } | null = null;
    onconnectionstatechange = null;

    createDataChannel(label: string): DataChannelLike {
      return new StubChannel(label);
    }

    async createOffer(): Promise<{ sdp: string; type: string }> {
      return { sdp, type: "offer" };
    }

    async setLocalDescription(description: { sdp?: string; type: string }): Promise<void> {
      this.localDescription = { sdp: description.sdp ?? "", type: description.type };
    }

    async setRemoteDescription(): Promise<void> {}

    close(): void {
      state.closed = true;
    }
  };
}

describe("Firefox WebRTC offers", () => {
  it("counts the candidates in an offer", () => {
    expect(countIceCandidates(firefoxOffer([]))).toBe(0);
    expect(countIceCandidates(firefoxOffer(MDNS_CANDIDATES))).toBe(2);
    expect(countIceCandidates(firefoxOffer(MDNS_CANDIDATES).replace(/\r\n/g, "\n"))).toBe(2);
  });

  it("explains an offer without candidates, with the IPv6 loopback hint for local pages", () => {
    expect(noCandidatesMessage("localhost")).toContain("[::1]");
    expect(noCandidatesMessage("[::1]")).toContain("127.0.0.1");
    expect(noCandidatesMessage("play.example.com")).not.toContain("[::1]");
    expect(noCandidatesMessage(undefined)).toContain("no local network candidates");
  });

  it("fails at once, without signaling, when the browser gathered no candidates", async () => {
    // Firefox's offer from a page served over [::1] on a machine without IPv6: it never connects, so it must not wait
    // out the channel timeout or create a peer on the server.
    const state = { closed: false };
    let signaled = false;
    const transport = new WebRtcClientTransport({
      url: "http://127.0.0.1:1",
      peerConnection: stubPeerConnection(firefoxOffer([]), state),
      fetch: (async () => {
        signaled = true;
        throw new Error("should not signal");
      }) as typeof fetch,
      timeoutMs: 60000,
    });

    const started = Date.now();
    await expect(transport.connect({ onMessage() {}, onClosed() {} })).rejects.toThrow(/no local network candidates/);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(signaled).toBe(false);
    expect(state.closed).toBe(true);
  });

  it("answers Firefox's mDNS-only offer with a candidate of its own", async () => {
    // libdatachannel cannot resolve the .local names; the connection forms from Firefox's checks (peer reflexive), which
    // needs only that the offer parses and the answer carries the server's address.
    const transport = new WebRtcServerTransport({ port: 0, host: "127.0.0.1", openTimeoutMs: 500 });
    await transport.start({ onLinkOpened: () => ({ onMessage() {}, onClosed() {} }) });
    try {
      const response = await fetch(`http://127.0.0.1:${transport.port}/rtc/offer`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://localhost:5173" },
        body: JSON.stringify({ sdp: firefoxOffer(MDNS_CANDIDATES), type: "offer" }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
      const answer = (await response.json()) as { sdp: string; type: string };
      expect(answer.type).toBe("answer");
      expect(countIceCandidates(answer.sdp)).toBeGreaterThan(0);
      expect(answer.sdp).toContain("a=sctp-port:5000");
      expect(answer.sdp).toMatch(/a=setup:(active|passive)/);
    } finally {
      await transport.stop();
    }
  }, 20000);

  it("retries non-loopback ICE gathering once with fallback STUN when zero-STUN yields zero candidates", async () => {
    const seenIceServers: IceServerConfig[][] = [];
    let signaled = false;
    const FallbackPc: PeerConnectionConstructor = class extends EventTarget implements PeerConnectionLike {
      readonly iceGatheringState = "complete";
      readonly connectionState = "connected";
      localDescription: { sdp: string; type: string } | null = null;
      onconnectionstatechange = null;
      private readonly hasStun: boolean;
      private readonly channels: StubChannel[] = [];

      constructor(config: { iceServers: IceServerConfig[] }) {
        super();
        seenIceServers.push(config.iceServers);
        this.hasStun = config.iceServers.length > 0;
      }

      createDataChannel(label: string): DataChannelLike {
        const ch = new StubChannel(label);
        this.channels.push(ch);
        return ch;
      }

      async createOffer(): Promise<{ sdp?: string; type: string }> {
        return { sdp: this.hasStun ? firefoxOffer(MDNS_CANDIDATES) : firefoxOffer([]), type: "offer" };
      }

      async setLocalDescription(description: { sdp?: string; type: string }): Promise<void> {
        this.localDescription = { sdp: description.sdp ?? "", type: description.type };
      }

      async setRemoteDescription(): Promise<void> {
        for (const ch of this.channels) {
          (ch as unknown as { readyState: string }).readyState = "open";
          ch.dispatchEvent(new Event("open"));
        }
      }

      close(): void {}
    };

    const transport = new WebRtcClientTransport({
      url: "https://game.vastmmo.test",
      peerConnection: FallbackPc,
      fetch: (async () => {
        signaled = true;
        return new Response(JSON.stringify({ sdp: firefoxOffer(MDNS_CANDIDATES), type: "answer" }), { status: 200 });
      }) as typeof fetch,
      timeoutMs: 5000,
    });

    const link = await transport.connect({ onMessage() {}, onClosed() {} });
    expect(signaled).toBe(true);
    expect(seenIceServers).toEqual([[], [...FALLBACK_STUN_SERVERS]]);
    link.close();
  });

  it("fails immediately with WebRtcConnectionError(ice_failed) when ICE enters failed state", async () => {
    const FailingIcePc: PeerConnectionConstructor = class extends EventTarget implements PeerConnectionLike {
      readonly iceGatheringState = "complete";
      iceConnectionState = "checking";
      connectionState = "connecting";
      localDescription: { sdp: string; type: string } | null = null;
      onconnectionstatechange = null;

      createDataChannel(label: string): DataChannelLike {
        return new StubChannel(label);
      }

      async createOffer(): Promise<{ sdp?: string; type: string }> {
        return { sdp: firefoxOffer(MDNS_CANDIDATES), type: "offer" };
      }

      async setLocalDescription(description: { sdp?: string; type: string }): Promise<void> {
        this.localDescription = { sdp: description.sdp ?? "", type: description.type };
      }

      async setRemoteDescription(): Promise<void> {
        queueMicrotask(() => {
          this.iceConnectionState = "failed";
          this.dispatchEvent(new Event("iceconnectionstatechange"));
        });
      }

      close(): void {}
    };

    const transport = new WebRtcClientTransport({
      url: "http://127.0.0.1:7777",
      peerConnection: FailingIcePc,
      fetch: (async () => new Response(JSON.stringify({ sdp: firefoxOffer(MDNS_CANDIDATES), type: "answer" }), { status: 200 })) as typeof fetch,
      timeoutMs: 60000,
    });

    const started = Date.now();
    let caught: unknown;
    try {
      await transport.connect({ onMessage() {}, onClosed() {} });
    } catch (error) {
      caught = error;
    }
    expect(Date.now() - started).toBeLessThan(1000);
    expect(caught).toBeInstanceOf(WebRtcConnectionError);
    expect((caught as WebRtcConnectionError).code).toBe("ice_failed");
  });
});
