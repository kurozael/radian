import type { ClientTransport, LinkReceiver, ServerTransport, TransportLink } from "./types.ts";

/** Knobs for simulating a bad network in tests. */
export interface LoopbackOptions {
  /** Probability (0-1) that an unreliable message is dropped. */
  unreliableLoss?: number;
}

/**
 * In-process transport: a host and any number of clients in one JS heap. Messages are copied and
 * delivered synchronously into the receiving session's queue (sessions only act on them in poll),
 * so tests are deterministic. Also the basis for an editor listen-server.
 */
export class LoopbackTransport implements ServerTransport {
  private handler: { onLinkOpened(link: TransportLink): LinkReceiver } | null = null;
  private readonly links = new Set<LoopbackLink>();

  constructor(private readonly options: LoopbackOptions = {}) {}

  async start(handler: { onLinkOpened(link: TransportLink): LinkReceiver }): Promise<void> {
    this.handler = handler;
  }

  async stop(): Promise<void> {
    for (const link of [...this.links])
      link.close("Server stopped");

    this.handler = null;
  }

  /** A client transport that connects to this loopback host. */
  client(): ClientTransport {
    return {
      connect: async (receiver: LinkReceiver): Promise<TransportLink> => {
        if (!this.handler)
          throw new Error("Loopback host is not started");

        const clientSide = new LoopbackLink("loopback-client", this.options);
        const serverSide = new LoopbackLink("loopback-server", this.options);
        clientSide.remote = serverSide;
        serverSide.remote = clientSide;
        clientSide.receiver = receiver;
        serverSide.receiver = this.handler.onLinkOpened(serverSide);

        this.links.add(clientSide);
        this.links.add(serverSide);
        const forget = () => {
          this.links.delete(clientSide);
          this.links.delete(serverSide);
        };
        clientSide.onClose = forget;
        serverSide.onClose = forget;
        return clientSide;
      },
    };
  }
}

class LoopbackLink implements TransportLink {
  remote: LoopbackLink | null = null;
  receiver: LinkReceiver | null = null;
  onClose: (() => void) | null = null;
  open = true;

  constructor(readonly remoteAddress: string, private readonly options: LoopbackOptions) {}

  send(data: Uint8Array, reliable: boolean): void {
    if (!this.open || !this.remote?.open)
      return;

    if (!reliable && this.options.unreliableLoss && Math.random() < this.options.unreliableLoss)
      return;

    this.remote.receiver?.onMessage(data.slice(), reliable);
  }

  close(reason = "Closed"): void {
    if (!this.open)
      return;

    this.open = false;
    this.receiver?.onClosed(reason);
    this.onClose?.();
    this.remote?.close(reason);
  }
}
