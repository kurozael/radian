import { describe, expect, it } from "vitest";
import { ConVarFlags, ConsoleSystem, conCmd, conVar } from "@radianengine/engine";
import { ConsoleNetwork, LoopbackTransport, NetworkContext, type Connection } from "./index.ts";

/** What the test commands saw, in order. */
const seen: string[] = [];

class TestConsole {
  /** A replicated variable. */
  @conVar("test.net.replicated", ConVarFlags.Replicated)
  static accessor replicated = 1;

  /** A server command: runs on the host as its caller. */
  @conCmd("test.net.server", { flags: ConVarFlags.Server, args: ["string"] })
  static server(text: string): void {
    const caller = ConsoleSystem.callerConnection as Connection | null;
    seen.push(`${NetworkContext.current.role}:${text}:${caller?.displayName ?? "local"}`);
  }

  /** A client-only command: never runs on the host when forwarded. */
  @conCmd("test.net.client", { args: ["string"] })
  static client(text: string): void {
    seen.push(`${NetworkContext.current.role}:client:${text}`);
  }
}

/** Await `promise` while pumping `pump`. */
async function pumpUntil<T>(promise: Promise<T>, pump: () => void): Promise<T> {
  let done = false;
  const result = promise.finally(() => (done = true));
  for (let i = 0; i < 2000 && !done; i++) {
    pump();
    await new Promise((resolve) => setTimeout(resolve, 1));
  }

  return result;
}

/** A host and one client over loopback. */
async function session() {
  const transport = new LoopbackTransport();
  const host = await NetworkContext.startHost(transport, { makeCurrent: false, hostName: "host" });
  const client = await pumpUntil(NetworkContext.connect(transport.client(), { makeCurrent: false, displayName: "pilot" }), () => host.poll());
  const pump = () => {
    for (let i = 0; i < 4; i++) {
      host.poll();
      client.poll();
    }
  };

  pump();
  return { host, client, pump };
}

describe("Console networking", () => {
  it("forwards server commands to the host, which runs them as the caller", async () => {
    void TestConsole;
    const { host, client, pump } = await session();
    seen.length = 0;

    client.run(() => ConsoleSystem.run("test.net.server hello"));
    expect(seen).toEqual([]);
    pump();
    expect(seen).toEqual(["host:hello:pilot"]);

    // A forwarded line can only reach server commands.
    seen.length = 0;
    client.run(() => ConsoleSystem.forwardToServer!("test.net.client sneaky"));
    pump();
    expect(seen).toEqual([]);

    await host.disconnect();
  });

  it("sends replicated variables to joining clients and on change, and locks them on clients", async () => {
    const { host, client, pump } = await session();
    const entry = ConsoleSystem.find("test.net.replicated");
    expect(entry?.kind).toBe("var");

    host.run(() => ConsoleSystem.setValue("test.net.replicated", "5"));
    expect(TestConsole.replicated).toBe(5);

    // Host and client share this process's statics: diverge the value outside any session, then let the host's
    // broadcast bring the client back.
    if (entry?.kind === "var")
      entry.set(2);

    pump();
    expect(TestConsole.replicated).toBe(5);

    // Clients may not change a replicated variable; non-admin callers may not change it on the host either.
    expect(client.run(() => ConsoleSystem.setValue("test.net.replicated", "9"))).toBe(false);
    const caller = host.connections.get(client.local.id)!;
    host.run(() => ConsoleNetwork.runForwarded("test.net.replicated 9", caller));
    expect(TestConsole.replicated).toBe(5);

    // An admin may.
    const isAdmin = ConsoleNetwork.isAdmin;
    ConsoleNetwork.isAdmin = () => true;
    try {
      host.run(() => ConsoleNetwork.runForwarded("test.net.replicated 9", caller));
      expect(TestConsole.replicated).toBe(9);
    } finally {
      ConsoleNetwork.isAdmin = isAdmin;
    }

    await host.disconnect();
  });
});
