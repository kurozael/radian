/** Message types the peer thread test and its client fixture share (game range, nothing else registers them). */
export const PeerThreadTestMessage = { Hello: 121, Ping: 122, Sequence: 123, Echo: 124 } as const;
