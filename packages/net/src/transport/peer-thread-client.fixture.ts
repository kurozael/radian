// A WebRTC client in a process of its own, for the peer thread tests: node-datachannel can be used from one thread per
// process, and the host under test runs it on its peer thread. Driven over IPC by `webrtc-peer-thread.test.ts`:
// it connects to `--url`, sends the host one reliable `HELLO` and ten unreliable `PING`s, records what the host sends
// back, and answers `report` with what it saw.
import { parseArgs } from "node:util";
import { RTCPeerConnection } from "node-datachannel/polyfill";
import { NetworkClient, registerMessageHandler, type PeerConnectionConstructor } from "../index.ts";
import { shutdownWebRtc } from "../server.ts";
import { PeerThreadTestMessage } from "./peer-thread-client.messages.ts";

const { values } = parseArgs({ options: { url: { type: "string" } } });
const sequence: number[] = [];
let echoes = 0;
let ended: string | null = null;

registerMessageHandler(PeerThreadTestMessage.Sequence, (reader) => {
  sequence.push(reader.u32());
  // The payload's tail is a fill pattern; check it arrived whole.
  while (reader.remaining > 0) {
    if (reader.u8() !== (sequence[sequence.length - 1] & 255))
      sequence.push(-1);
  }
});
registerMessageHandler(PeerThreadTestMessage.Echo, () => echoes++);

const session = await NetworkClient.connect(values.url!, { makeCurrent: false, displayName: "peer-thread-client", timeoutMs: 20000, peerConnection: RTCPeerConnection as unknown as PeerConnectionConstructor });
session.onEnded((reason) => (ended = reason));
const poll = setInterval(() => session.poll(), 2);

session.sendToHost(Uint8Array.of(PeerThreadTestMessage.Hello, 1, 2, 3), true);
for (let i = 0; i < 10; i++)
  session.sendToHost(Uint8Array.of(PeerThreadTestMessage.Ping, i), false);

process.send!({ kind: "connected", id: session.local.id });
process.on("message", (message: { kind: string }) => {
  if (message.kind === "report") {
    process.send!({ kind: "report", sequence, echoes, ended });
  } else if (message.kind === "exit") {
    clearInterval(poll);
    void session.disconnect("done").finally(() => {
      shutdownWebRtc();
      process.exit(0);
    });
  }
});
