import { afterEach, describe, expect, it } from "vitest";
import {
  ByteReader,
  ByteWriter,
  LoopbackTransport,
  MessageType,
  NetworkContext,
  VoiceLink,
  VoiceRelay,
  VoiceStatus,
  rtpToAudioFrame,
  writeAudioFrame,
  type Connection,
  type VoiceFrame,
  type VoiceRouteSink,
  type VoiceRouter,
} from "../index.ts";
import { audioLevelExtensionId, shapeAudioAnswer } from "../transport/webrtc-server.ts";

/** One test client: its session, voice link and what it heard. */
interface Client {
  name: string;
  session: NetworkContext;
  link: VoiceLink;
  heard: Array<{ from: string; channel: number; proximity: number; bytes: number[] }>;
  statuses: number[];
}

/** Proximity on a line and group channels, like a game router would decide them. */
class LineRouter implements VoiceRouter {
  /** Position on the line by connection id. */
  readonly x = new Map<string, number>();
  /** Group by connection id. */
  readonly group = new Map<string, string>();

  constructor(private readonly host: NetworkContext, private readonly range = 100) {}

  route(speaker: Connection, channel: number, sink: VoiceRouteSink): number {
    const listeners = this.host.activeRemoteConnections();
    if (channel === 1) {
      const sx = this.x.get(speaker.id) ?? 0;
      for (const listener of listeners) {
        const d = Math.abs((this.x.get(listener.id) ?? 0) - sx);
        if (d <= this.range)
          sink.add(listener, d, 1 - d / this.range);
      }

      return VoiceStatus.Ok;
    }

    if (channel === 2) {
      const group = this.group.get(speaker.id);
      if (!group)
        return VoiceStatus.NotAllowed;

      for (const listener of listeners)
        if (this.group.get(listener.id) === group)
          sink.add(listener, -1, 1);

      return VoiceStatus.Ok;
    }

    return VoiceStatus.NotAllowed;
  }

  describe(speaker: Connection): { name: string; tag: number } {
    return { name: speaker.displayName, tag: 7 };
  }
}

let time = 0;
let host: NetworkContext;
let clients: Client[] = [];
let relay: VoiceRelay;
let router: LineRouter;

/** Host plus `names` clients, all connected and active, with a relay using the line router. */
async function setup(names: string[], options: { maxHeard?: number; maxSpeakers?: number; flushSeconds?: number } = {}): Promise<void> {
  const transport = new LoopbackTransport();
  host = await NetworkContext.startHost(transport, { makeCurrent: false });
  router = new LineRouter(host);
  relay = VoiceRelay.install(host, { router, clock: () => time, maxHeard: options.maxHeard, maxSpeakers: options.maxSpeakers, flushSeconds: options.flushSeconds });
  clients = [];
  for (const name of names) {
    let joined: NetworkContext | null = null;
    void NetworkContext.connect(transport.client(), { makeCurrent: false, displayName: name }).then((s) => (joined = s));
    for (let i = 0; i < 200 && !joined; i++) {
      host.poll();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    if (!joined)
      throw new Error(`${name} could not connect`);

    const session: NetworkContext = joined;
    const client: Client = { name, session, link: VoiceLink.for(session), heard: [], statuses: [] };
    client.link.onFrame = (frame: VoiceFrame) => client.heard.push({ from: frame.speaker.name, channel: frame.channel, proximity: frame.proximity, bytes: [...frame.payload] });
    client.link.onStatus = (status) => client.statuses.push(status);
    clients.push(client);
  }

  pump();
}

/** The client called `name`. */
function c(name: string): Client {
  return clients.find((client) => client.name === name)!;
}

/** The host's connection of a client. */
function hostSide(client: Client): Connection {
  return host.connections.get(client.session.local.id)!;
}

/** Poll everyone a few times (messages hop client -> host -> client within two rounds). */
function pump(rounds = 3): void {
  for (let i = 0; i < rounds; i++) {
    for (const client of clients)
      client.session.poll();
    host.poll();
  }

  for (const client of clients)
    client.session.poll();
}

/** Move the clock past the routing refresh and run it. */
function refresh(): void {
  time += 1;
  pump();
}

/** `client` says one frame (payload `[n]`). */
function say(client: Client, n: number): void {
  client.link.sendFrame(n * 960, new Uint8Array([n, n, n]));
}

/** The names `client` heard frames from (deduplicated, sorted). */
function heardFrom(client: Client): string[] {
  return [...new Set(client.heard.map((h) => h.from))].sort();
}

afterEach(async () => {
  for (const client of clients)
    await client.session.disconnect("done");

  relay?.uninstall();
  await host?.disconnect("done");
});

describe("voice relay routing", () => {
  it("relays proximity voice only to listeners in range, louder when closer, and never back to the speaker", async () => {
    await setup(["Ada", "Ben", "Cyd"]);
    router.x.set(hostSide(c("Ada")).id, 0);
    router.x.set(hostSide(c("Ben")).id, 25);
    router.x.set(hostSide(c("Cyd")).id, 300);

    c("Ada").link.talk(1);
    pump();
    say(c("Ada"), 1);
    pump();

    expect(heardFrom(c("Ben"))).toEqual(["Ada"]);
    expect(c("Ben").heard[0]).toMatchObject({ channel: 1, bytes: [1, 1, 1] });
    expect(c("Ben").heard[0].proximity).toBeCloseTo(0.75, 1);
    expect(c("Cyd").heard).toEqual([]);
    expect(c("Ada").heard).toEqual([]);
    expect(c("Ada").statuses).toEqual([VoiceStatus.Ok]);

    // Cyd flies into range: the next refresh routes the voice to them too.
    router.x.set(hostSide(c("Cyd")).id, 90);
    refresh();
    say(c("Ada"), 2);
    pump();
    expect(heardFrom(c("Cyd"))).toEqual(["Ada"]);

    // Stopping ends relaying at once.
    c("Ada").link.talk(0);
    pump();
    const before = c("Ben").heard.length;
    say(c("Ada"), 3);
    pump();
    expect(c("Ben").heard.length).toBe(before);
  });

  it("reaches every member of a channel wherever they are, and nobody else", async () => {
    await setup(["Ada", "Ben", "Cyd", "Dee"]);
    router.x.set(hostSide(c("Ada")).id, 0);
    router.x.set(hostSide(c("Ben")).id, 10_000);
    router.x.set(hostSide(c("Cyd")).id, 5);
    router.x.set(hostSide(c("Dee")).id, 20_000);
    router.group.set(hostSide(c("Ada")).id, "squad");
    router.group.set(hostSide(c("Ben")).id, "squad");
    router.group.set(hostSide(c("Dee")).id, "squad");

    c("Ada").link.talk(2);
    pump();
    say(c("Ada"), 1);
    pump();

    expect(heardFrom(c("Ben"))).toEqual(["Ada"]);
    expect(heardFrom(c("Dee"))).toEqual(["Ada"]);
    expect(c("Ben").heard[0]).toMatchObject({ channel: 2, proximity: 1 });
    // Cyd is right beside Ada but not in the squad.
    expect(c("Cyd").heard).toEqual([]);
  });

  it("refuses a channel the game does not allow", async () => {
    await setup(["Ada", "Ben"]);
    c("Ada").link.talk(2);
    pump();
    say(c("Ada"), 1);
    pump();
    expect(c("Ada").statuses).toEqual([VoiceStatus.NotAllowed]);
    expect(c("Ben").heard).toEqual([]);
    expect(relay.stats.framesDropped).toBe(1);
  });

  it("caps each listener at the nearest speakers", async () => {
    await setup(["Lis", "Near", "Mid", "Far"], { maxHeard: 2 });
    router.x.set(hostSide(c("Lis")).id, 0);
    router.x.set(hostSide(c("Near")).id, 10);
    router.x.set(hostSide(c("Mid")).id, -20);
    router.x.set(hostSide(c("Far")).id, 30);

    for (const name of ["Far", "Mid", "Near"])
      c(name).link.talk(1);
    pump();
    refresh();
    for (const name of ["Far", "Mid", "Near"])
      say(c(name), 1);
    pump();

    expect(heardFrom(c("Lis"))).toEqual(["Mid", "Near"]);
  });

  it("caps speakers relayed at once and admits the next one when a slot frees", async () => {
    await setup(["Ada", "Ben", "Lis"], { maxSpeakers: 1 });
    c("Ada").link.talk(1);
    pump();
    c("Ben").link.talk(1);
    pump();
    expect(c("Ben").statuses).toEqual([VoiceStatus.Busy]);

    say(c("Ada"), 1);
    say(c("Ben"), 2);
    pump();
    expect(heardFrom(c("Lis"))).toEqual(["Ada"]);

    c("Ada").link.talk(0);
    pump();
    expect(c("Ben").statuses).toEqual([VoiceStatus.Busy, VoiceStatus.Ok]);
    say(c("Ben"), 3);
    pump();
    expect(heardFrom(c("Lis"))).toEqual(["Ada", "Ben"]);
  });

  it("never forwards a muted speaker to the listener who muted them", async () => {
    await setup(["Ada", "Ben", "Cyd"]);
    c("Ben").link.setMutes([hostSide(c("Ada")).id]);
    c("Ada").link.talk(1);
    pump();
    say(c("Ada"), 1);
    pump();
    expect(c("Ben").heard).toEqual([]);
    expect(heardFrom(c("Cyd"))).toEqual(["Ada"]);

    // Unmuting takes effect without waiting for a refresh.
    c("Ben").link.setMutes([]);
    pump();
    say(c("Ada"), 2);
    pump();
    expect(heardFrom(c("Ben"))).toEqual(["Ada"]);
  });

  it("blocks both ways", async () => {
    await setup(["Ada", "Ben", "Cyd"]);
    c("Ben").link.setBlocks([hostSide(c("Ada")).id]);
    c("Ada").link.talk(1);
    c("Ben").link.talk(1);
    pump();
    say(c("Ada"), 1);
    say(c("Ben"), 2);
    pump();
    expect(heardFrom(c("Ben"))).toEqual([]);
    expect(heardFrom(c("Ada"))).toEqual([]);
    expect(heardFrom(c("Cyd"))).toEqual(["Ada", "Ben"]);
  });

  it("sends nothing to a client that turned voice off", async () => {
    await setup(["Ada", "Ben"]);
    c("Ben").link.listen(false);
    c("Ada").link.talk(1);
    pump();
    say(c("Ada"), 1);
    pump();
    expect(c("Ben").heard).toEqual([]);
    expect(relay.stats.messagesOut).toBe(0);
  });

  it("drops frames over the rate and size limits", async () => {
    await setup(["Ada", "Ben"]);
    c("Ada").link.talk(1);
    pump();
    for (let i = 0; i < 100; i++)
      say(c("Ada"), i);
    c("Ada").link.sendFrame(0, new Uint8Array(1000));
    pump();

    // The burst allowance (25) gets through; the flood and the oversized frame do not.
    expect(c("Ben").heard.length).toBe(25);
    expect(relay.stats.framesDropped).toBe(76);
    expect(c("Ada").statuses).toContain(VoiceStatus.RateLimited);

    // The bucket refills at the sustained rate.
    time += 0.5;
    for (let i = 0; i < 10; i++)
      say(c("Ada"), i);
    pump();
    expect(c("Ben").heard.length).toBe(35);
  });

  it("batches a listener's frames from one poll into one datagram", async () => {
    await setup(["Ada", "Ben", "Cyd", "Lis"]);
    for (const name of ["Ada", "Ben", "Cyd"])
      c(name).link.talk(1);
    pump();
    relay.resetStats();
    for (const name of ["Ada", "Ben", "Cyd"])
      say(c(name), 1);
    pump();

    expect(heardFrom(c("Lis"))).toEqual(["Ada", "Ben", "Cyd"]);
    // Each of four listeners hears the other speakers; one datagram each.
    expect(relay.stats.framesOut).toBe(9);
    expect(relay.stats.messagesOut).toBe(4);
  });

  it("holds frames for the flush interval and then sends them in one datagram", async () => {
    await setup(["Ada", "Ben"], { flushSeconds: 0.06 });
    c("Ada").link.talk(1);
    time += 1;
    pump();
    relay.resetStats();
    say(c("Ada"), 1);
    pump();
    say(c("Ada"), 2);
    pump();
    expect(c("Ben").heard).toEqual([]);

    time += 0.06;
    pump();
    expect(c("Ben").heard.map((h) => h.bytes[0])).toEqual([1, 2]);
    expect(relay.stats.messagesOut).toBe(1);
  });

  it("forgets a speaker who leaves", async () => {
    await setup(["Ada", "Ben"]);
    c("Ada").link.talk(1);
    pump();
    expect(relay.talkingCount).toBe(1);
    await c("Ada").session.disconnect("bye");
    clients = clients.filter((client) => client.name !== "Ada");
    pump();
    expect(relay.talkingCount).toBe(0);
  });
});

describe("voice uplink parsing", () => {
  /** An RTP packet with an optional one-byte audio level extension (id 1) and padding. */
  function rtp(payload: number[], options: { level?: number; padding?: number; csrc?: number } = {}): Uint8Array {
    const csrc = options.csrc ?? 0;
    const header = [0x80 | (options.level !== undefined ? 0x10 : 0) | (options.padding ? 0x20 : 0) | csrc, 111, 0, 7, 0x00, 0x01, 0x02, 0x03, 0, 0, 0, 1];
    for (let i = 0; i < csrc * 4; i++)
      header.push(9);
    if (options.level !== undefined)
      header.push(0xbe, 0xde, 0, 1, 0x10, 0x80 | options.level, 0, 0);
    const pad = options.padding ? [...new Array(options.padding - 1).fill(0), options.padding] : [];
    return new Uint8Array([...header, ...payload, ...pad]);
  }

  it("turns RTP into an AudioFrame with the timestamp, level and payload, skipping RTCP", () => {
    const frame = rtpToAudioFrame(rtp([5, 6, 7], { level: 30, padding: 3, csrc: 1 }), 1)!;
    const reader = new ByteReader(frame);
    expect(reader.u8()).toBe(MessageType.AudioFrame);
    expect(reader.u32()).toBe(0x00010203);
    expect(reader.u8()).toBe(30);
    expect([...reader.rest()]).toEqual([5, 6, 7]);

    expect(new ByteReader(rtpToAudioFrame(rtp([1]), 1)!).rawView(6)[5]).toBe(127);
    const rtcp = new Uint8Array([0x80, 200, 0, 6, 0, 0, 0, 1, 0, 0, 0, 0]);
    expect(rtpToAudioFrame(rtcp, 1)).toBeNull();
    expect(rtpToAudioFrame(new Uint8Array(4), 1)).toBeNull();
  });

  it("writes in-band frames in the same layout", () => {
    const fromRtp = rtpToAudioFrame(rtp([5, 6, 7], { level: 30 }), 1)!;
    const inBand = writeAudioFrame(new ByteWriter(), 0x00010203, 30, new Uint8Array([5, 6, 7]));
    expect([...inBand]).toEqual([...fromRtp]);
  });

  it("shapes the answer's audio section to Opus with the uplink parameters and the level extension", () => {
    const offer = ["v=0", "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9", "a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level", "a=rtpmap:111 opus/48000/2", ""].join("\r\n");
    const answer = [
      "v=0",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9",
      "c=IN IP4 0.0.0.0",
      "a=mid:0",
      "a=recvonly",
      "a=rtpmap:111 opus/48000/2",
      "a=fmtp:111 minptime=10;useinbandfec=1",
      "a=rtcp-fb:111 transport-cc",
      "a=rtpmap:63 red/48000/2",
      "a=fmtp:63 111/111",
      "a=rtpmap:9 G722/8000",
      "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
      "a=mid:1",
      "",
    ].join("\r\n");
    expect(audioLevelExtensionId(offer)).toBe(1);
    const shaped = shapeAudioAnswer(answer, offer).split("\r\n");
    expect(shaped).toEqual([
      "v=0",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "c=IN IP4 0.0.0.0",
      "a=mid:0",
      "a=recvonly",
      "a=rtpmap:111 opus/48000/2",
      "a=fmtp:111 minptime=10;useinbandfec=1;stereo=0;sprop-stereo=0;maxaveragebitrate=24000;maxplaybackrate=48000",
      "a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level",
      "a=rtcp-fb:111 transport-cc",
      "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
      "a=mid:1",
      "",
    ]);
    expect(shapeAudioAnswer("v=0\r\nm=application 9\r\n", offer)).toBe("v=0\r\nm=application 9\r\n");
  });
});
