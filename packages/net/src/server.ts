// Node-only networking (dedicated server). Never import from browser code.
export * from "./index.ts";
export {
  WebRtcServerTransport,
  announceAddress,
  shutdownWebRtc,
  type QueueAccountPurpose,
  type QueueAccountRequest,
  type QueueAccountResolution,
  type WebRtcServerOptions,
  type WebRtcTlsFiles,
} from "./transport/webrtc-server.ts";
export {
  DEFAULT_POLL_AFTER_MS,
  DEFAULT_STALE_TIMEOUT_MS,
  DEFAULT_TICKET_TTL_MS,
  JoinQueue,
  type ConsumeAdmissionOptions,
  type JoinQueueOptions,
} from "./transport/join-queue.ts";
export { AccountAuth, type DevAuthOptions, type OfferAuthRequest, type TokenAuthOptions } from "./auth/account-auth.ts";
export { EntitlementCache, MAX_ENTITLEMENT_CACHE_MS, type EntitlementCacheOptions } from "./auth/entitlements.ts";
export { ACCOUNT_DELETIONS_PAGE_SIZE, AccountDeletionFeed, type AccountDeletion, type AccountDeletionFeedOptions } from "./auth/account-deletions.ts";
export { GAME_TOKEN_AUDIENCE, GameTokenVerifier, normalizeIssuer, type GameTokenVerifierOptions } from "./auth/game-token.ts";
