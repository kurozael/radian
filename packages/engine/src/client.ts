// Client-only entry (WebGPU renderer, input, UI, audio). Never import from server code.
import { WebAudioEngine } from "./audio/web-audio.ts";

export * from "./index.ts";
export * from "./render/index.ts";
// The browser input binder: Input.attach(element) listens to the DOM.
import "./input/input-dom.ts";
export * from "./ui/index.ts";
// The isomorphic cursor (game code) wins over the UI runtime's own Mouse, which reads the same pointer.
export { Mouse, MouseVisibility } from "./input/mouse.ts";
export { defineClient, type ClientContext, type ClientEntry, type ClientSession } from "./project-client.ts";
export { WebAudioEngine, type WebAudioOptions, type WebAudioStats } from "./audio/web-audio.ts";
// Voice chat in the browser: the microphone (capture, push-to-talk and voice detection) and other players' voices
// (WebCodecs decode, jitter buffer, spatialized into the Voice mixer). The transport is @radianengine/net's VoiceLink.
export { VoiceCapture, type VoiceCaptureState, type VoiceInputDevice } from "./voice/voice-capture.ts";
export { VoicePlayback, type VoicePlaybackOptions } from "./voice/voice-playback.ts";
export { VoiceJitterClock } from "./audio/voice-jitter.ts";

// Browser audio: Sound.play becomes audible (the context starts on the first user gesture, per autoplay rules).
WebAudioEngine.install();

// The browser's asset provider (fetch with download tracking, asset packs, content-hashed URLs).
export { HttpAssetProvider, ASSET_PACK_VERSION, type AssetPackJson, type HttpAssetProviderOptions } from "./resources/http-asset-provider.ts";
// The boot and download screen over the page until the first view is ready.
export { BootScreen, type BootScreenOptions } from "./boot/boot-screen.ts";
// The web counterpart of a lobby query: dedicated servers listed by their `/status`.
export { ServerList, type ServerListEntry } from "./boot/server-list.ts";
// Query parameters a published build ignores unless built with developer overrides.
export { PageParams, DEVELOPER_PARAMS, type FilteredPageParams } from "./boot/page-params.ts";
