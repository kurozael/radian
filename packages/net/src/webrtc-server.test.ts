import { afterAll, describe, expect, it } from "vitest";
import { RTCPeerConnection } from "node-datachannel/polyfill";
import { AuthError, NetworkClient, NetworkContext, SignalingError, isServerFullError, type AccountInfo, type PeerConnectionConstructor } from "./index.ts";
import { JoinQueue, WebRtcServerTransport, announceAddress, shutdownWebRtc } from "./server.ts";

afterAll(() => shutdownWebRtc());

/** A complete SDP offer from node-datachannel's RTCPeerConnection, ICE gathered, as a browser would POST it. */
async function makeOffer(): Promise<{ pc: RTCPeerConnection; sdp: string }> {
  const pc = new RTCPeerConnection();
  pc.createDataChannel("reliable", { ordered: true });
  await pc.setLocalDescription(await pc.createOffer());
  const started = Date.now();
  while (pc.iceGatheringState !== "complete" && Date.now() - started < 3000)
    await new Promise((resolve) => setTimeout(resolve, 10));

  return { pc, sdp: pc.localDescription!.sdp };
}

/** POST an offer to a transport's signaling endpoint. */
function signal(port: number, sdp: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/rtc/offer`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sdp, type: "offer" }) });
}

/** Host candidate addresses in an SDP. */
function hostAddresses(sdp: string): string[] {
  return sdp
    .split(/\r?\n/)
    .filter((line) => line.startsWith("a=candidate:") && line.includes(" typ host"))
    .map((line) => line.split(" ")[4]);
}

describe("announceAddress", () => {
  const sdp = [
    "v=0",
    "o=rtc 1 0 IN IP4 127.0.0.1",
    "m=application 50001 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 10.0.0.5",
    "a=candidate:1 1 UDP 2122317823 10.0.0.5 50001 typ host",
    "a=candidate:2 1 UDP 2122317567 172.17.0.1 50001 typ host",
    "a=candidate:3 1 UDP 2122187007 fd00::5 50001 typ host",
    "a=candidate:4 1 UDP 1686052607 198.51.100.4 50001 typ srflx raddr 10.0.0.5 rport 50001",
    "a=end-of-candidates",
    "",
  ].join("\r\n");

  it("advertises the public IPv4 address on IPv4 host candidates, once per port", () => {
    const out = announceAddress(sdp, "203.0.113.10");
    expect(hostAddresses(out)).toEqual(["203.0.113.10", "fd00::5"]);
    expect(out).toContain("c=IN IP4 203.0.113.10");
    expect(out).toContain("a=candidate:1 1 UDP 2122317823 203.0.113.10 50001 typ host");
    expect(out).toContain("typ srflx raddr 10.0.0.5");
    expect(out).toContain("\r\n");
    expect(out.endsWith("\r\n")).toBe(true);
  });

  it("only touches candidates of the same address family", () => {
    expect(hostAddresses(announceAddress(sdp, "2001:db8::1"))).toEqual(["10.0.0.5", "172.17.0.1", "2001:db8::1"]);
    expect(() => announceAddress(sdp, "game.example.com")).toThrow(/not an IP/);
  });
});

describe("WebRTC server options", () => {
  it("answers with only the announced address and still connects through it", async () => {
    const transport = new WebRtcServerTransport({ port: 0, host: "127.0.0.1", publicIp: "127.0.0.1" });
    const host = await NetworkContext.startHost(transport, { makeCurrent: false, hostName: "server" });

    const { pc, sdp } = await makeOffer();
    const response = await signal(transport.port, sdp);
    const answer = (await response.json()) as { sdp: string };
    pc.close();
    expect(response.status).toBe(200);
    expect(hostAddresses(answer.sdp).length).toBeGreaterThan(0);
    expect(new Set(hostAddresses(answer.sdp).filter((a) => !a.includes(":")))).toEqual(new Set(["127.0.0.1"]));

    let client: NetworkContext | null = null;
    const connecting = NetworkClient.connect(`http://127.0.0.1:${transport.port}`, {
      makeCurrent: false,
      displayName: "announced",
      timeoutMs: 15000,
      peerConnection: RTCPeerConnection as unknown as PeerConnectionConstructor,
    }).then((c) => (client = c));

    const started = Date.now();
    while (!client && Date.now() - started < 16000) {
      host.poll();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    await connecting;
    expect(client!.isActive).toBe(true);
    await client!.disconnect("done");
    await host.disconnect();
  }, 20000);

  it("turns offers away past the peer limit and after it stops accepting", async () => {
    const transport = new WebRtcServerTransport({ port: 0, host: "127.0.0.1", maxPeers: 0 });
    const host = await NetworkContext.startHost(transport, { makeCurrent: false });
    const { pc, sdp } = await makeOffer();
    pc.close();

    const full = await signal(transport.port, sdp);
    expect(full.status).toBe(503);
    expect(((await full.json()) as { error: string }).error).toBe("Server full");
    expect(transport.peerCount).toBe(0);

    const port = transport.port;
    await transport.stopAccepting();
    await expect(fetch(`http://127.0.0.1:${port}/status`)).rejects.toThrow();
    await host.disconnect();
  }, 20000);

  it("allows CORS requests from the desktop app origin even when allowedOrigins restricts web origins", async () => {
    const transport = new WebRtcServerTransport({ port: 0, host: "127.0.0.1", allowedOrigins: ["https://play.example.com"] });
    const host = await NetworkContext.startHost(transport, { makeCurrent: false });

    const desktopStatus = await fetch(`http://127.0.0.1:${transport.port}/status`, { headers: { Origin: "vast-app://app" } });
    expect(desktopStatus.status).toBe(200);
    expect(desktopStatus.headers.get("access-control-allow-origin")).toBe("vast-app://app");

    const webStatus = await fetch(`http://127.0.0.1:${transport.port}/status`, { headers: { Origin: "https://play.example.com" } });
    expect(webStatus.headers.get("access-control-allow-origin")).toBe("https://play.example.com");

    const blockedStatus = await fetch(`http://127.0.0.1:${transport.port}/status`, { headers: { Origin: "https://evil.example.com" } });
    expect(blockedStatus.headers.get("access-control-allow-origin")).toBeNull();

    await host.disconnect();
  }, 20000);

  it("handles priority join queue, queue tickets on /rtc/offer, /queue/leave, /profile, and CORS preflight", async () => {
    const accounts: Record<string, AccountInfo> = {
      "tok-pro": { id: "acc_pro", name: "ProPilot", identities: [], entitled: true, entitledUntil: 0, expiresAt: 0 },
      "tok-std": { id: "acc_std", name: "StdPilot", identities: [], entitled: false, entitledUntil: 0, expiresAt: 0 },
      "tok-occ": { id: "acc_occ", name: "OccupiedPilot", identities: [], entitled: false, entitledUntil: 0, expiresAt: 0 },
    };

    let activeCount = 1;
    const activeAccounts = new Set<string>(["acc_occ"]);
    const joinQueue = new JoinQueue({
      activeCount: () => activeCount,
      maxPlayers: 1,
      hasActiveAccount: (id) => activeAccounts.has(id),
    });

    const authorizeOffer = async ({ token }: { token: string }) => {
      if (token === "tok-expired")
        throw new AuthError("subscription_required", "Active 30-day trial or subscription required to play");
      const account = accounts[token];
      if (!account)
        throw new AuthError("invalid", "Unknown token");
      return account;
    };

    const transport = new WebRtcServerTransport({
      port: 0,
      host: "127.0.0.1",
      allowedOrigins: ["https://play.example.com"],
      maxPeers: 4,
      authorizeOffer,
      joinQueue,
      profile: (account) => ({
        hasSave: account.id === "acc_pro",
        characterCount: account.id === "acc_pro" ? 1 : 0,
        characters: account.id === "acc_pro" ? [{ name: "Vega", portrait: "p1" }] : [],
      }),
    });

    const host = await NetworkContext.startHost(transport, {
      makeCurrent: false,
      maxConnections: 1,
      authenticate: (hello) => {
        const account = hello.linkAuth as AccountInfo | undefined;
        if (!account)
          return { reject: "Missing auth" };
        return { displayName: account.name, accountId: account.id, account };
      },
    });
    const base = `http://127.0.0.1:${transport.port}`;

    // CORS preflight allows queue, leave, and profile routes.
    for (const path of ["/queue/join", "/queue/leave", "/profile", "/rtc/offer"]) {
      const preflight = await fetch(`${base}${path}`, { method: "OPTIONS", headers: { Origin: "https://play.example.com" } });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("https://play.example.com");
      expect(preflight.headers.get("access-control-allow-methods")).toContain("POST");
    }

    // Invalid token on /queue/join and /profile returns 401 with code.
    const badQueue = await fetch(`${base}/queue/join`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "nope" }) });
    expect(badQueue.status).toBe(401);
    expect(await badQueue.json()).toMatchObject({ code: "invalid" });

    const badProfile = await fetch(`${base}/profile`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "nope" }) });
    expect(badProfile.status).toBe(401);

    // /profile returns saved characters for authenticated accounts, and subscription_required maps to HTTP 403.
    const proProfile = await fetch(`${base}/profile`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "tok-pro" }) });
    expect(proProfile.status).toBe(200);
    expect(await proProfile.json()).toEqual({ hasSave: true, characterCount: 1, characters: [{ name: "Vega", portrait: "p1" }] });

    const expiredQueue = await fetch(`${base}/queue/join`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "tok-expired" }) });
    expect(expiredQueue.status).toBe(403);
    expect(await expiredQueue.json()).toMatchObject({ code: "subscription_required" });

    // Server is full (activeCount = 1 / maxPlayers = 1): std queues first, pro queues second and takes #1.
    const stdQueued = await fetch(`${base}/queue/join`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "tok-std" }) });
    expect(stdQueued.status).toBe(200);
    expect(await stdQueued.json()).toMatchObject({ status: "queued", tier: "standard", position: 1, total: 1 });

    const proQueued = await fetch(`${base}/queue/join`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "tok-pro" }) });
    expect(proQueued.status).toBe(200);
    expect(await proQueued.json()).toMatchObject({ status: "queued", tier: "priority", position: 1, total: 2, priorityQueued: 1, standardQueued: 1 });

    // GET /status includes live queue counts.
    const statusRes = await fetch(`${base}/status`);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ queue: { total: 2, priority: 1, standard: 1 } });

    // Direct WebRtcClient connect without a ticket fails with SignalingError code "server_full".
    let fullError: unknown = null;
    try {
      await NetworkClient.connect(base, {
        makeCurrent: false,
        displayName: "StdPilot",
        token: "tok-std",
        timeoutMs: 10000,
        peerConnection: RTCPeerConnection as unknown as PeerConnectionConstructor,
      });
    } catch (error) {
      fullError = error;
    }
    expect(fullError).toBeInstanceOf(SignalingError);
    expect((fullError as SignalingError).status).toBe(503);
    expect((fullError as SignalingError).code).toBe("server_full");
    expect((fullError as SignalingError).queue).toEqual({ total: 2, priority: 1, standard: 1 });
    expect((fullError as SignalingError).maxPlayers).toBe(1);
    expect(isServerFullError(fullError)).toBe(true);

    // /queue/leave removes std from queue immediately.
    const leaveRes = await fetch(`${base}/queue/leave`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "tok-std" }) });
    expect(leaveRes.status).toBe(200);
    expect(await leaveRes.json()).toEqual({ ok: true });
    expect(joinQueue.counts()).toEqual({ total: 1, priority: 1, standard: 0 });

    // Open the slot: pro polls /queue/join, receives a ticket, and connects through NetworkClient with queueTicket.
    activeCount = 0;
    activeAccounts.clear();
    const proAdmittedRes = await fetch(`${base}/queue/join`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "tok-pro" }) });
    const proAdmitted = (await proAdmittedRes.json()) as { status: string; ticket: string; tier: string };
    expect(proAdmitted).toMatchObject({ status: "admitted", tier: "priority" });
    expect(typeof proAdmitted.ticket).toBe("string");

    let client: NetworkContext | null = null;
    const connecting = NetworkClient.connect(base, {
      makeCurrent: false,
      displayName: "ProPilot",
      token: "tok-pro",
      queueTicket: proAdmitted.ticket,
      timeoutMs: 15000,
      peerConnection: RTCPeerConnection as unknown as PeerConnectionConstructor,
    }).then((c) => (client = c));

    const started = Date.now();
    while (!client && Date.now() - started < 16000) {
      host.poll();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    await connecting;
    expect(client!.isActive).toBe(true);
    expect(joinQueue.reservedCount).toBe(0);

    // Already-connected account can reconnect even while server is at 1/1 capacity.
    activeCount = 1;
    activeAccounts.add("acc_pro");
    let reconnected: NetworkContext | null = null;
    const reconnecting = NetworkClient.connect(base, {
      makeCurrent: false,
      displayName: "ProPilot",
      token: "tok-pro",
      timeoutMs: 15000,
      peerConnection: RTCPeerConnection as unknown as PeerConnectionConstructor,
    }).then((c) => (reconnected = c));

    const reconnectStarted = Date.now();
    while (!reconnected && Date.now() - reconnectStarted < 16000) {
      host.poll();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    await reconnecting;
    expect(reconnected!.isActive).toBe(true);

    await reconnected!.disconnect("done");
    await client!.disconnect("done");
    await host.disconnect();
  }, 30000);

  it("allows POST /queue/join even when maxPeers is exhausted", async () => {
    const joinQueue = new JoinQueue({
      activeCount: () => 1,
      maxPlayers: 1,
      hasActiveAccount: () => false,
    });
    const transport = new WebRtcServerTransport({
      port: 0,
      host: "127.0.0.1",
      maxPeers: 0,
      joinQueue,
    });
    const host = await NetworkContext.startHost(transport, { makeCurrent: false });

    const queued = await fetch(`http://127.0.0.1:${transport.port}/queue/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "pilot-1" }),
    });
    expect(queued.status).toBe(200);
    expect(await queued.json()).toMatchObject({ status: "queued", position: 1, total: 1 });
    expect(transport.peerCount).toBe(0);

    await host.disconnect();
  }, 20000);
});
