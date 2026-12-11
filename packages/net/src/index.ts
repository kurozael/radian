// Isomorphic networking: safe in the browser, the dedicated server and tests. The node-only server
// transport lives behind "@radianengine/net/server".
export { ByteStream, ByteReader, ByteWriter, ByteStreamError } from "./bytestream.ts";
export {
  Codecs,
  arrayCodec,
  enumCodec,
  inferCodec,
  isNetData,
  netDataCodec,
  readArgs,
  readTagged,
  resolveCodec,
  valuesEqual,
  writeArgs,
  writeTagged,
  type Codec,
  type CodecName,
  type INetData,
} from "./codecs.ts";
export { MessageType, PROTOCOL_VERSION, UNRELIABLE_BUDGET } from "./protocol.ts";
export {
  Connection,
  NetworkContext,
  Networking,
  registerMessageHandler,
  type AuthResult,
  type ConnectOptions,
  type ConnectionState,
  type HelloInfo,
  type HostOptions,
  type INetworkListener,
  type MessageHandler,
  type NetworkRole,
  type SessionOptions,
  sanitizeDisplayName,
} from "./session.ts";
export {
  AuthError,
  authErrorCodeOf,
  entitlementFromClaims,
  isAccountInfo,
  isEntitledAt,
  type AccountInfo,
  type AccountService,
  type AuthErrorCode,
  type Entitlement,
  type EntitlementCheck,
  type QueueAccountPurpose,
  type QueueAccountRequest,
  type QueueAccountResolution,
} from "./auth/account.ts";
export { Rpc, type RpcOptions } from "./rpc.ts";
export {
  RateLimiter,
  RateLimits,
  WindowRateLimiter,
  type RateBudget,
  type RateLimitStats,
  type WindowRateLimiterOptions,
} from "./rate-limit.ts";
export { ConsoleNetwork, ConsoleMessage } from "./console-network.ts";
export { NetworkClient, NetworkHost, type NetworkClientOptions } from "./client.ts";
export { LoopbackTransport, type LoopbackOptions } from "./transport/loopback.ts";
export {
  FALLBACK_STUN_SERVERS,
  SignalingError,
  WebRtcClientTransport,
  WebRtcConnectionError,
  countIceCandidates,
  isServerFullError,
  noCandidatesMessage,
  type DataChannelLike,
  type IceServerConfig,
  type PeerConnectionConstructor,
  type PeerConnectionLike,
  type WebRtcClientOptions,
  type WebRtcClientStage,
  type WebRtcConnectionErrorCode,
} from "./transport/webrtc-client.ts";
export type {
  QueueAdmittedResult,
  QueueCounts,
  QueueJoinResult,
  QueueQueuedResult,
  QueueTier,
  ServerProfile,
  ServerProfileCharacter,
} from "./transport/join-queue.ts";
export type { AudioUplink, ClientTransport, LinkReceiver, ServerTransport, TransportLink } from "./transport/types.ts";
export {
  MAX_VOICE_PAYLOAD,
  VOICE_CLOCK_RATE,
  VOICE_LEVEL_UNKNOWN,
  VoiceControl,
  VoiceMessage,
  VoiceStatus,
  rtpToAudioFrame,
  writeAudioFrame,
} from "./voice/voice-protocol.ts";
export {
  VoiceRelay,
  type VoiceRelayOptions,
  type VoiceRelayStats,
  type VoiceRouteSink,
  type VoiceRouter,
  type VoiceSpeakerDescription,
} from "./voice/voice-relay.ts";
export { VoiceLink, VoiceSpeaker, type VoiceFrame } from "./voice/voice-link.ts";
