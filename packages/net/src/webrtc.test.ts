import { afterAll, describe, expect, it } from "vitest";
import { RTCPeerConnection } from "node-datachannel/polyfill";
import { ByteWriter, NetworkClient, NetworkContext, registerMessageHandler, type PeerConnectionConstructor } from "./index.ts";
import { WebRtcServerTransport, shutdownWebRtc } from "./server.ts";

const TEST_UNRELIABLE = 120;
const TEST_RELIABLE = 121;
const log: string[] = [];

registerMessageHandler(TEST_UNRELIABLE, (reader, sender, reliable) => {
  log.push(`${NetworkContext.current.role}:unreliable=${!reliable}:${reader.string()}:from=${sender.displayName}`);
});

registerMessageHandler(TEST_RELIABLE, (reader, sender, reliable) => {
  const text = reader.string();
  log.push(`${NetworkContext.current.role}:reliable=${reliable}:len=${text.length}:from=${sender.displayName}`);

  // Echo back to the client on the reliable channel.
  if (NetworkContext.current.isHost)
    sender.send(new ByteWriter().u8(TEST_RELIABLE).string(`echo:${text.length}`).toBytes(), true);
});

async function until(condition: () => boolean, pump: () => void, timeoutMs = 8000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs)
      throw new Error("Timed out");

    pump();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterAll(() => shutdownWebRtc());

describe("WebRTC transport (node-datachannel)", () => {
  it("signals over HTTP, handshakes and carries reliable + unreliable traffic", async () => {
    const transport = new WebRtcServerTransport({ port: 0, host: "127.0.0.1" });
    const host = await NetworkContext.startHost(transport, { makeCurrent: false, hostName: "server" });

    let client: NetworkContext | null = null;
    const connecting = NetworkClient.connect(`http://127.0.0.1:${transport.port}`, {
      makeCurrent: false,
      displayName: "rtc-client",
      peerConnection: RTCPeerConnection as unknown as PeerConnectionConstructor,
    }).then((c) => (client = c));

    await until(() => client !== null, () => host.poll());
    await connecting;
    const session = client!;
    const pumpBoth = () => {
      host.poll();
      session.poll();
    };

    await until(() => [...host.connections.values()].some((c) => c.displayName === "rtc-client" && c.isActive), pumpBoth);
    expect(session.isActive).toBe(true);
    expect(session.host?.displayName).toBe("server");

    log.length = 0;
    session.sendToHost(new ByteWriter().u8(TEST_UNRELIABLE).string("fast").toBytes(), false);
    const big = "z".repeat(100_000);
    session.sendToHost(new ByteWriter().u8(TEST_RELIABLE).string(big).toBytes(), true);

    await until(() => log.some((l) => l.startsWith("client:")), pumpBoth);
    expect(log).toContain("host:unreliable=true:fast:from=rtc-client");
    expect(log).toContain("host:reliable=true:len=100000:from=rtc-client");
    expect(log).toContain("client:reliable=true:len=11:from=server");

    // Heartbeats measure a round trip within a couple of seconds.
    await until(() => session.local.ping > 0, pumpBoth, 4000);

    await session.disconnect("done");
    await until(() => host.connections.size === 1, () => host.poll());
    await host.disconnect();
  }, 20000);
});
