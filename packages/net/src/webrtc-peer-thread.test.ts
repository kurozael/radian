import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { ByteWriter, NetworkContext, registerMessageHandler, type Connection } from "./index.ts";
import { WebRtcServerTransport, shutdownWebRtc } from "./server.ts";
import { PeerThreadTestMessage } from "./transport/peer-thread-client.messages.ts";

// node-datachannel can be used from one thread per process: the host here runs it on its peer thread, so every client is
// a process of its own (transport/peer-thread-client.fixture.ts). This process never loads it on the main thread.
afterAll(() => shutdownWebRtc());

/** What a fixture client reports. */
interface ClientReport {
  sequence: number[];
  echoes: number;
  ended: string | null;
}

/** A fixture client process connected to `url`, polling `host` while it joins. */
async function startClient(host: NetworkContext, url: string): Promise<{ child: ChildProcess; id: string; report(): Promise<ClientReport>; exit(): Promise<void> }> {
  const script = fileURLToPath(new URL("./transport/peer-thread-client.fixture.ts", import.meta.url));
  const child = fork(script, ["--url", url], { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const reports: ClientReport[] = [];
  const poll = setInterval(() => host.poll(), 5);
  const id = await new Promise<string>((resolve, reject) => {
    child.on("message", (message: { kind: string; id?: string } & ClientReport) => {
      if (message.kind === "connected")
        resolve(message.id!);
      else if (message.kind === "report")
        reports.push(message);
    });
    child.once("exit", (code) => reject(new Error(`client exited (${code}) before connecting`)));
  }).finally(() => clearInterval(poll));

  return {
    child,
    id,
    async report() {
      const count = reports.length;
      child.send({ kind: "report" });
      for (let i = 0; i < 500 && reports.length === count; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      return reports[reports.length - 1];
    },
    async exit() {
      if (child.exitCode !== null)
        return;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.send({ kind: "exit" });
      await exited;
    },
  };
}

/** Poll `host` until `condition` holds (or `ms` pass). */
async function pollUntil(host: NetworkContext, condition: () => boolean, ms = 15000): Promise<void> {
  const started = Date.now();
  while (!condition() && Date.now() - started < ms) {
    host.poll();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("WebRTC server on a peer thread", () => {
  it("carries both channels both ways, keeps reliable order through a full ring, and closes after what was queued", async () => {
    // A small ring, so the burst below overflows it and goes through the in-order overflow queue.
    const transport = new WebRtcServerTransport({ port: 0, host: "127.0.0.1", peerThread: true, peerThreadRingBytes: 8192 });
    const host = await NetworkContext.startHost(transport, { makeCurrent: false, hostName: "server" });
    const hellos: number[][] = [];
    let pings = 0;
    registerMessageHandler(PeerThreadTestMessage.Hello, (reader) => hellos.push([...reader.rest()]));
    registerMessageHandler(PeerThreadTestMessage.Ping, (_reader, sender) => {
      pings++;
      sender.send(Uint8Array.of(PeerThreadTestMessage.Echo), false);
    });

    const client = await startClient(host, `http://127.0.0.1:${transport.port}`);
    try {
      await pollUntil(host, () => hellos.length === 1 && pings >= 8);
      expect(hellos).toEqual([[1, 2, 3]]);
      expect(pings).toBeGreaterThanOrEqual(8);
      const connection = host.connections.get(client.id) as Connection;
      expect(connection?.state).toBe("active");

      // 200 reliable messages of 700 bytes in one burst: 140 KB through an 8 KB ring.
      host.run(() => {
        for (let i = 0; i < 200; i++) {
          const bs = new ByteWriter(800).u8(PeerThreadTestMessage.Sequence).u32(i);
          for (let b = 0; b < 695; b++)
            bs.u8(i & 255);
          connection.send(bs.view(), true);
        }
      });

      let report = await client.report();
      for (let i = 0; i < 300 && report.sequence.length < 200; i++) {
        host.poll();
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (i % 10 === 9)
          report = await client.report();
      }

      report = await client.report();
      expect(report.sequence).toEqual(Array.from({ length: 200 }, (_, i) => i));
      expect(report.echoes).toBeGreaterThanOrEqual(8);

      // A kick sends the reason reliably, then closes: the close waits behind the send on the thread.
      host.run(() => host.kick(connection, "Kicked by test"));
      for (let i = 0; i < 300 && (await client.report()).ended === null; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect((await client.report()).ended).toBe("Kicked by test");
      await pollUntil(host, () => transport.peerCount === 0, 5000);
      expect(transport.peerCount).toBe(0);
    } finally {
      await client.exit();
      await host.disconnect();
    }
  }, 60000);
});
