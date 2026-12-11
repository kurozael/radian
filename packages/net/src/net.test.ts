import { describe, expect, it } from "vitest";
import { Angles, Color, Guid, Rotation, Scene, Vector2, Vector3, register } from "@radianengine/engine";
import {
  ByteReader,
  ByteWriter,
  Codecs,
  Connection,
  LoopbackTransport,
  NetworkContext,
  Networking,
  RateLimits,
  Rpc,
  readArgs,
  writeArgs,
  type INetData,
} from "./index.ts";

@register("Test.NetBlock")
class NetBlock implements INetData {
  a = 0;
  b = "";

  write(bs: ByteWriter): void {
    bs.i32(this.a).string(this.b);
  }

  read(bs: ByteReader): void {
    this.a = bs.i32();
    this.b = bs.string();
  }

  equals(other: unknown): boolean {
    return other instanceof NetBlock && other.a === this.a && other.b === this.b;
  }
}

describe("ByteStream", () => {
  it("round-trips every primitive", () => {
    const id = Guid.newGuid();
    const w = new ByteWriter(4);
    w.u8(255).i8(-5).u16(65535).i16(-300).u32(4000000000).i32(-123456).f32(1.5).f64(Math.PI).bool(true);
    w.varUint(0).varUint(300).varUint(2 ** 52).varInt(-1).varInt(-(2 ** 50)).varInt(2 ** 52);
    w.string("").string("hello").string("ünïcødé 🚀".repeat(20)).guid(id).guid(null);
    w.vector2(new Vector2(1, 2)).vector3(new Vector3(-1, 2.5, 1e6)).angles(new Angles(10, 20, 30)).color(new Color(0.1, 0.2, 0.3, 0.4));
    w.bytes(new Uint8Array([1, 2, 3]));

    const r = new ByteReader(w.toBytes());
    expect([r.u8(), r.i8(), r.u16(), r.i16(), r.u32(), r.i32(), r.f32(), r.f64(), r.bool()]).toEqual([255, -5, 65535, -300, 4000000000, -123456, 1.5, Math.PI, true]);
    expect([r.varUint(), r.varUint(), r.varUint(), r.varInt(), r.varInt(), r.varInt()]).toEqual([0, 300, 2 ** 52, -1, -(2 ** 50), 2 ** 52]);
    expect(r.string()).toBe("");
    expect(r.string()).toBe("hello");
    expect(r.string()).toBe("ünïcødé 🚀".repeat(20));
    expect(r.guid()).toBe(id);
    expect(r.guid()).toBe(Guid.empty);
    expect(r.vector2().equals(new Vector2(1, 2))).toBe(true);
    expect(r.vector3().equals(new Vector3(-1, 2.5, 1e6))).toBe(true);
    expect(r.angles().equals(new Angles(10, 20, 30))).toBe(true);
    const color = r.color();
    expect([color.r, color.g, color.b, color.a].map((v) => Math.round(v * 1000) / 1000)).toEqual([0.1, 0.2, 0.3, 0.4]);
    expect([...r.bytes()]).toEqual([1, 2, 3]);
    expect(r.remaining).toBe(0);
  });

  it("compresses rotations to 7 bytes within a hundredth of a degree", () => {
    for (const rot of [Rotation.identity, Rotation.from(10, 200, -45), Rotation.from(-89, 0, 179), new Rotation(0, 0, 0, -1), Rotation.fromAxis(new Vector3(1, 2, 3), 123)]) {
      const w = new ByteWriter();
      w.rotation(rot);
      expect(w.length).toBe(7);
      const back = new ByteReader(w.toBytes()).rotation();
      expect(back.distance(rot)).toBeLessThan(0.01);
    }
  });

  it("throws when reading past the end", () => {
    expect(() => new ByteReader(new Uint8Array(2)).u32()).toThrow();
  });
});

describe("Codecs", () => {
  it("the default number codec never loses precision", () => {
    for (const value of [0, -1, 2 ** 40, 0.5, 0.1, Math.PI, -1e300, Number.MAX_SAFE_INTEGER]) {
      const w = new ByteWriter();
      Codecs.number.write(w, value as never);
      expect(Codecs.number.read(new ByteReader(w.toBytes()))).toBe(value);
    }
  });

  it("tagged args round-trip structured values", () => {
    const block = new NetBlock();
    block.a = 7;
    block.b = "x";
    const id = Guid.newGuid();
    const args = [null, true, false, 42, -3.25, 0.1, "text", id, new Vector3(1, 2, 3), Rotation.from(1, 2, 3), new Angles(4, 5, 6), Color.red, new Vector2(7, 8), [1, "a", [2]], { k: 1, nested: { v: "w" } }, new Uint8Array([9]), block];
    const w = new ByteWriter();
    writeArgs(w, args);
    const back = readArgs(new ByteReader(w.toBytes()));

    expect(back.slice(0, 8)).toEqual([null, true, false, 42, -3.25, 0.1, "text", id]);
    expect((back[8] as Vector3).equals(new Vector3(1, 2, 3))).toBe(true);
    expect((back[9] as Rotation).almostEqual(Rotation.from(1, 2, 3))).toBe(true);
    expect(back[13]).toEqual([1, "a", [2]]);
    expect(back[14]).toEqual({ k: 1, nested: { v: "w" } });
    expect(block.equals(back[16])).toBe(true);
  });
});

/** Every peer in a test: its session plus the calls it observed. */
interface TestPeer {
  context: NetworkContext;
  name: string;
}

const received: string[] = [];

@register("Test.RpcTarget")
class RpcTarget {
  @Rpc.broadcast({ clientCallable: true })
  static announce(text: string, position: Vector3): void {
    received.push(`${NetworkContext.current.local.displayName}:announce:${text}:${position.x}:from=${Rpc.caller?.displayName}`);
  }

  /** A host -> clients push: the default, which the host must refuse to relay for a client. */
  @Rpc.broadcast
  static notice(text: string): void {
    received.push(`${NetworkContext.current.local.displayName}:notice:${text}:from=${Rpc.caller?.displayName}`);
  }

  @Rpc.host
  static request(amount: number): void {
    received.push(`${NetworkContext.current.local.displayName}:request:${amount}:from=${Rpc.caller?.displayName}`);
  }

  /** A host request under a tight budget (defined by the test that uses it). */
  @Rpc.host({ budget: "test.tight" })
  static limited(amount: number): void {
    received.push(`${NetworkContext.current.local.displayName}:limited:${amount}:from=${Rpc.caller?.displayName}`);
  }
}

/** Await `promise` while repeatedly running `pump` (the host must poll for a handshake to complete). */
async function pumpUntil<T>(promise: Promise<T>, pump: () => void, timeoutMs = 4000): Promise<T> {
  let done = false;
  const result = promise.finally(() => (done = true));
  const started = Date.now();
  while (!done && Date.now() - started < timeoutMs) {
    pump();
    await new Promise((resolve) => setTimeout(resolve, 1));
  }

  return result;
}

async function loopbackSession(clientCount: number): Promise<{ host: TestPeer; clients: TestPeer[]; pump: () => void }> {
  const transport = new LoopbackTransport();
  const host = await NetworkContext.startHost(transport, { makeCurrent: false, hostName: "host" });
  const clients: TestPeer[] = [];

  const pump = () => {
    for (let i = 0; i < 4; i++) {
      host.poll();
      for (const c of clients)
        c.context.poll();
    }
  };

  for (let i = 0; i < clientCount; i++) {
    const context = await pumpUntil(NetworkContext.connect(transport.client(), { makeCurrent: false, displayName: `c${i}` }), () => host.poll());
    clients.push({ context, name: `c${i}` });
    pump();
  }

  return { host: { context: host, name: "host" }, clients, pump };
}

describe("Session + Rpc over loopback", () => {
  it("handshakes, tracks connections and dispatches static RPCs with caller and filters", async () => {
    const { host, clients, pump } = await loopbackSession(2);
    const [a, b] = clients;

    expect(host.context.connections.size).toBe(3);
    expect(a.context.connections.size).toBe(3);
    expect(b.context.isActive).toBe(true);
    expect(a.context.local.id).not.toBe(b.context.local.id);
    expect([...host.context.connections.values()].filter((c) => c.isActive).length).toBe(3);

    received.length = 0;
    host.context.run(() => RpcTarget.announce("hi", new Vector3(5, 0, 0)));
    pump();
    expect(received.sort()).toEqual(["c0:announce:hi:5:from=host", "c1:announce:hi:5:from=host", "host:announce:hi:5:from=host"]);

    received.length = 0;
    a.context.run(() => RpcTarget.request(3));
    pump();
    expect(received).toEqual(["host:request:3:from=c0"]);

    received.length = 0;
    const onlyB = host.context.connections.get(b.context.local.id)!;
    host.context.run(() => Rpc.filterInclude(onlyB, () => RpcTarget.announce("private", Vector3.zero)));
    pump();
    expect(received).toEqual(["c1:announce:private:0:from=host"]);

    received.length = 0;
    b.context.run(() => RpcTarget.announce("relay", Vector3.one));
    pump();
    expect(received.sort()).toEqual(["c0:announce:relay:1:from=c1", "c1:announce:relay:1:from=c1", "host:announce:relay:1:from=c1"]);

    // A broadcast that did not opt in to client callers runs on the caller only: the host neither runs nor relays
    // it, so a client cannot put a host notice in front of everyone else.
    received.length = 0;
    b.context.run(() => RpcTarget.notice("spoofed"));
    pump();
    expect(received).toEqual(["c1:notice:spoofed:from=c1"]);
    received.length = 0;
    host.context.run(() => RpcTarget.notice("real"));
    pump();
    expect(received.sort()).toEqual(["c0:notice:real:from=host", "c1:notice:real:from=host", "host:notice:real:from=host"]);

    // Disconnect: the host and the other client both forget the leaver.
    await a.context.disconnect("bye");
    pump();
    expect(host.context.connections.size).toBe(2);
    expect(b.context.connections.has(a.context.local.id)).toBe(false);
    expect(a.context.disconnectReason).toBe("bye");

    await host.context.disconnect();
  });

  it("fragments and reassembles large reliable messages", async () => {
    const { host, clients, pump } = await loopbackSession(1);
    const big = "x".repeat(200_000);
    received.length = 0;
    host.context.run(() => RpcTarget.announce(big, Vector3.zero));
    pump();
    expect(received.find((r) => r.startsWith("c0:"))?.length).toBeGreaterThan(200_000);
    await host.context.disconnect();
    void clients;
  });

  it("joins a busy host whose welcome is fragmented", async () => {
    // Long account ids make each listed connection ~4 KB, so the fifth joiner's welcome crosses the fragment threshold.
    const transport = new LoopbackTransport();
    let joined = 0;
    const host = await NetworkContext.startHost(transport, { makeCurrent: false, authenticate: () => ({ accountId: `${joined++}`.padEnd(4000, "a") }) });
    const clients: NetworkContext[] = [];
    for (let i = 0; i < 6; i++)
      clients.push(await pumpUntil(NetworkContext.connect(transport.client(), { makeCurrent: false, displayName: `c${i}`, timeoutMs: 2000 }), () => host.poll()));

    expect(clients[5].connections.size).toBe(7);
    expect([...clients[5].connections.values()].filter((c) => c.accountId.length === 4000).length).toBe(5);
    await host.disconnect();
  });

  it("drops a client whose fragmented message announces more than the inbound cap", async () => {
    const { host, clients, pump } = await loopbackSession(1);
    const client = clients[0].context;
    expect(host.context.connections.size).toBe(2);

    // The first fragment of a 2 MB message: the host must refuse it (and the peer) rather than hold a buffer for it.
    const first = new ByteWriter(32).u8(127).u8(1).u32(2 * 1024 * 1024).raw(new Uint8Array(8));
    client.sendToHost(first.view(), true);
    pump();
    expect(host.context.connections.size).toBe(1);
    expect(client.disconnectReason).toBe("Message too large");
    await host.context.disconnect();
  });

  it("never lets a decoded object carry a __proto__ key", () => {
    const writer = new ByteWriter(64);
    // An own "__proto__" property (JSON.parse makes one) encodes like any other key.
    writeArgs(writer, [JSON.parse('{"__proto__":{"isAdmin":true},"name":"x"}')]);
    const [decoded] = readArgs(new ByteReader(writer.toBytes())) as [Record<string, unknown>];
    expect(decoded.name).toBe("x");
    expect(decoded.isAdmin).toBeUndefined();
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
  });

  it("drops a remote caller's calls over their budget and disconnects one that keeps sending", async () => {
    RateLimits.define("test.tight", { burst: 3, perMinute: 0, kickAfter: 2, kickReason: "Flooding" });
    const { host, clients, pump } = await loopbackSession(2);
    const [spammer, bystander] = clients;

    received.length = 0;
    for (let i = 1; i <= 6; i++)
      spammer.context.run(() => RpcTarget.limited(i));
    pump();
    // Three fit the burst; the fourth and fifth are refused, and the fifth refusal in a row drops the connection.
    expect(received).toEqual(["host:limited:1:from=c0", "host:limited:2:from=c0", "host:limited:3:from=c0"]);
    expect(spammer.context.disconnectReason).toBe("Flooding");
    expect(host.context.connections.size).toBe(2);
    expect(RateLimits.stats.kicked).toBe(1);

    // Budgets are per connection: the other client still has its own.
    received.length = 0;
    bystander.context.run(() => RpcTarget.limited(9));
    pump();
    expect(received).toEqual(["host:limited:9:from=c1"]);

    // The host's own local calls are never limited.
    received.length = 0;
    for (let i = 0; i < 10; i++)
      host.context.run(() => RpcTarget.limited(i));
    pump();
    expect(received.length).toBe(10);

    await host.context.disconnect();
  });

  it("lets a budget refill at its sustained rate", () => {
    const limiter = RateLimits;
    let now = 1000;
    const clock = limiter.clock;
    limiter.clock = () => now;
    try {
      limiter.define("test.refill", { burst: 2, perMinute: 60, kickAfter: 0 });
      const connection = new Connection(new NetworkContext("host", { makeCurrent: false }), Guid.newGuid(), "c", "", false, "active");
      expect(limiter.allow(connection, "test.refill")).toBe(true);
      expect(limiter.allow(connection, "test.refill")).toBe(true);
      expect(limiter.allow(connection, "test.refill")).toBe(false);
      now += 1000;
      expect(limiter.allow(connection, "test.refill")).toBe(true);
      expect(limiter.allow(connection, "test.refill")).toBe(false);
      now += 120_000;
      expect(limiter.allow(connection, "test.refill")).toBe(true);
      expect(limiter.allow(connection, "test.refill")).toBe(true);
      expect(limiter.allow(connection, "test.refill")).toBe(false);
      // An undefined budget never limits (and is logged once).
      expect(limiter.allow(connection, "test.undefined")).toBe(true);
    } finally {
      limiter.clock = clock;
    }
  });

  it("keeps one connection per signed-in account: a new sign-in replaces the earlier connection", async () => {
    const transport = new LoopbackTransport();
    const host = await NetworkContext.startHost(transport, { makeCurrent: false, maxConnections: 2, authenticate: (hello) => ({ accountId: hello.token || `acc_${hello.displayName}` }) });
    host.duplicateAccountReason = "#test.elsewhere";
    const pump = () => {
      for (let i = 0; i < 4; i++)
        host.poll();
    };
    const first = await pumpUntil(NetworkContext.connect(transport.client(), { makeCurrent: false, displayName: "a", token: "acc_same" }), pump);
    const other = await pumpUntil(NetworkContext.connect(transport.client(), { makeCurrent: false, displayName: "b", token: "acc_other" }), pump);
    pump();
    expect(host.connections.size).toBe(3);
    expect(host.accountConnections.size).toBe(2);

    // The server is at maxConnections, but the same account signing in again is let through and replaces itself.
    const second = await pumpUntil(NetworkContext.connect(transport.client(), { makeCurrent: false, displayName: "a2", token: "acc_same" }), pump);
    pump();
    first.poll();
    expect(first.disconnectReason).toBe("#test.elsewhere");
    expect(second.isActive).toBe(true);
    expect(host.connections.size).toBe(3);
    expect(host.accountConnections.get("acc_same")?.id).toBe(second.local.id);

    // A third account is still refused: the account rule never widens the cap.
    const refused: Error[] = [];
    await pumpUntil(NetworkContext.connect(transport.client(), { makeCurrent: false, displayName: "c", token: "acc_third", timeoutMs: 2000 }).catch((error: Error) => void refused.push(error)), pump);
    expect(refused[0]?.message).toMatch(/Server is full/);

    await second.disconnect("bye");
    pump();
    expect(host.accountConnections.has("acc_same")).toBe(false);
    await host.disconnect();
    void other;
  });

  it("syncs host scene time to late-joining clients via Welcome so host-clock countdowns match", async () => {
    const hostScene = new Scene({ isEditor: true });
    const clientScene = new Scene({ isEditor: true });
    // Simulate a dedicated server running for ~3.85 hours (13,855 s) and a freshly booted client (2 s).
    hostScene.time = 13_855;
    clientScene.time = 2;

    const transport = new LoopbackTransport();
    const host = await NetworkContext.startHost(transport, { makeCurrent: false, hostName: "Host", scene: hostScene });
    const clientPromise = NetworkContext.connect(transport.client(), { makeCurrent: false, displayName: "LateClient", timeoutMs: 2000, scene: clientScene });

    const pump = () => {
      host.poll();
    };
    const client = await pumpUntil(clientPromise, pump);
    host.poll();
    client.poll();

    expect(client.run(() => Networking.hostTime)).toBeCloseTo(13_855, 2);

    // As both scenes advance 1.5 s, client hostTime stays in lockstep with host uptime.
    hostScene.time += 1.5;
    clientScene.time += 1.5;
    expect(client.run(() => Networking.hostTime)).toBeCloseTo(13_856.5, 2);

    await client.disconnect("bye");
    host.poll();
    await host.disconnect();
    hostScene.destroyImmediate();
    clientScene.destroyImmediate();
  });

  it("offline sessions run RPCs locally", () => {
    received.length = 0;
    RpcTarget.request(1);
    expect(received).toEqual([`${Connection.local.displayName}:request:1:from=${Connection.local.displayName}`]);
  });
});
