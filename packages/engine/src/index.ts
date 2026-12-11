// Isomorphic engine core: safe to import on the dedicated server, in the browser and in tools.
// Client-only code (WebGPU renderer, input, UI, audio) lives behind the "@radianengine/engine/client" entry.
import "./core/polyfills.ts";

export * from "./math/index.ts";

export { Guid } from "./core/guid.ts";
export { notPorted } from "./core/not-ported.ts";
export { DeferredImports } from "./core/deferred-imports.ts";
export { Hashing } from "./core/hashing.ts";
export { HashCode } from "./core/hash-code.ts";
export { TupleMap, TupleSet } from "./core/tuple-collections.ts";
export { Http, HttpContent, HttpResponseMessage } from "./core/http.ts";
export { Delegates } from "./core/delegates.ts";
export { StringBuilder } from "./core/string-builder.ts";
export { formatDotNet, formatDateTime, stringFormat } from "./core/dotnet-format.ts";
export { Enums, type EnumObject } from "./core/enums.ts";
export { SteamId } from "./core/steam-id.ts";
export { CookieContainer, MemoryCookieStore, LocalStorageCookieStore, type CookieStore, type CookieItem } from "./core/cookies.ts";
export {
  ConsoleSystem,
  ConVarFlags,
  conVar,
  conCmd,
  splitConsoleLine,
  parseConsoleValue,
  type ConsoleOptions,
  type ConsoleArgKind,
  type ConsoleEntry,
  type ConVarEntry,
  type ConCmdEntry,
  type ConsoleCaller,
} from "./core/console.ts";
export { Log, type LogEntry, type LogLevel } from "./core/log.ts";
export { Json } from "./core/json.ts";
export { Language } from "./core/language.ts";
export { Time, RealTime, TimeSince, TimeUntil } from "./core/time.ts";
export { TagSet } from "./core/tags.ts";
export { Game, Application } from "./core/game.ts";
export {
  TypeLibrary,
  TypeDescription,
  PropertyDescription,
  register,
  property,
  button,
  registerPropertyClass,
  stableHash,
  type PropertyKind,
  type PropertyOptions,
  type ButtonOptions,
  type ButtonInfo,
  type ValueCodec,
  type PropertyInfo,
  type TypeInfo,
  type TypeOptions,
  type TypeReplacement,
  type TypeChanges,
  type ValueBadge,
  type SecretGenerator,
} from "./core/type-library.ts";
export {
  EditorExtensions,
  type EditorDomElementLike,
  type EditorHostElement,
  type EditorDocumentKind,
  type EditorViewportContext,
  type EditorViewportChipPatch,
  type EditorColorPickerOptions,
  type EditorViewportToolControls,
  type EditorViewportFrame,
  type EditorViewportTool,
} from "./core/editor-extensions.ts";
export {
  ProjectSettings,
  projectSettings,
  getSettingsPath,
  type ProjectSettingsOptions,
  type SettingsTest,
  type SettingsTarget,
  type SettingsSchema,
  type SettingsGroupSchema,
  type SettingsFieldSchema,
  type SettingsTargetSchema,
  type SettingsGroupState,
  type SettingsIssue,
  type SettingsValidationContext,
  type SettingsDeclaration,
  type SecretState,
  type PatternJson,
} from "./core/project-settings.ts";
export {
  ProjectInfoSettings,
  PhysicsSettings,
  RenderingSettings,
  DedicatedServerSettings,
  MsaaChoice,
  QualityChoice,
  ORIGIN_PATTERN,
} from "./core/engine-settings.ts";
export { LoadingScreenSettings, ServerListSettings } from "./boot/loading-screen-settings.ts";
export { CloudflareSettings, CloudflareTarget, DeploySettings, MicrosoftStoreSettings, SignalingProxy, SteamSettings } from "./core/deploy-settings.ts";
export { BuildVersion, type StaleBuildAction } from "./core/build-version.ts";
export { Component, ComponentFlags, type ComponentType, type ConcreteComponentType } from "./core/component.ts";
export { GameObject, GameObjectFlags, CloneConfig, isValid, type CloneOptions } from "./core/gameobject.ts";
export { FindMode, implementing, type ComponentList, type ComponentMatch, type ComponentPredicate } from "./core/component-list.ts";
export { GameObjectSystem, Stage } from "./core/system.ts";
export { Scene, type SceneOptions, type SceneScope } from "./core/scene.ts";
export { ISceneEvent } from "./core/scene-event.ts";
export { Hotload, type HotloadResult, type HotloadListener, type HotloadRootProvider } from "./core/hotload.ts";
export {
  ProjectConfig,
  Project,
  defineServer,
  type ProjectJson,
  type ProjectCodeJson,
  type ProjectMetadataJson,
  type LaunchMode,
  type CodeEntryKind,
  type ServerContext,
  type ServerEntry,
  type ServerProfileAccount,
  type ClientEntryLike,
} from "./core/project.ts";

export {
  serializeObject,
  serializeComponent,
  deserializeObject,
  applyComponentJson,
  loadSceneJson,
  saveSceneJson,
  MissingComponent,
  type GameObjectJson,
  type ComponentJson,
  type DeserializeOptions,
} from "./serialization/serializer.ts";
export { readValue, writeValue, inferKind, effectiveOptions } from "./serialization/values.ts";

export { Resource, ResourceLibrary, type AssetProvider, type ManifestEntry } from "./resources/resource-library.ts";
export { AssetDownloads, AssetDownload, AssetFetchError, DOWNLOAD_KINDS, readBody, type DownloadKind, type DownloadBatch, type DownloadKindSummary, type DownloadListener } from "./resources/downloads.ts";
export { AssetPrefetch, type PrefetchOptions } from "./resources/prefetch.ts";
export { ContentInstall, CONTENT_INSTALL_VERSION, InstallFailedError, InstallStorageError, type ContentInstallList, type ContentInstallOptions, type ContentInstallStats, type InstallFile } from "./resources/content-install.ts";
export { LoadingScreen, LoadingDownload, LoadingContext, type LoadingError } from "./boot/loading-screen.ts";
export { BOOT_CONFIG_VERSION, BOOT_CONFIG_ELEMENT, type BootConfig, type BootScreenStyle, type BootFileRef, type BootScriptRef, type BootView, type BootSegment, type BootApi } from "./boot/boot-types.ts";
export { COMPILED_FOLDER, COMPILED_MANIFEST_PATH, COMPILED_MANIFEST_VERSION, parseCompiledManifest, type CompiledAssetManifest, type CompiledTextureEntry, type CompiledMeshEntry, type CompiledImageEntry, type CompiledTextureChannels } from "./resources/compiled-assets.ts";
export {
  Model,
  Material,
  Texture,
  SoundEvent,
  PrefabFile,
  SceneFile,
  getPrefab,
  spawnPrefab,
  type ModelJson,
  type MaterialJson,
  type MaterialValue,
  type ModelAttachment,
} from "./resources/assets.ts";
export { Mesh, ModelBuilder, SimpleVertex, type VertexAttribute, type VertexAttributeType } from "./resources/mesh.ts";

export { RenderAttributes, SceneObject, type AttributeValue } from "./components/render-attributes.ts";
export * from "./components/rendering.ts";
export * from "./components/volumes.ts";
export * from "./components/post-processing.ts";
export { Curve, CurveHandleMode, type CurveFrame, type CurveFrameJson, type CurveJson } from "./math/curve.ts";
export { Gradient, GradientBlendMode, type GradientColorFrame, type GradientAlphaFrame, type GradientJson, type ColorOut } from "./math/gradient.ts";
export { RenderOptions, type RenderOptionsJson } from "./components/render-options.ts";
export { Sprite, SpriteAnimationState, SpriteLoopMode, FilterMode, type SpriteAnimation, type SpriteFrame } from "./components/sprite.ts";
export { TemporaryEffect } from "./components/temporary-effect.ts";
export { SceneRegistry } from "./components/scene-registry.ts";
export { GpuBuffer, GpuBufferUsage, Graphics, SceneCustomObject, Vertex, sceneCustomObjects, type CustomDraw, type VertexVector4 } from "./components/scene-custom-object.ts";
export * from "./components/particles/index.ts";

export { NativeModule, decodeBase64, HeapLinearMemory, WasmLinearMemory, type EmbeddedWasm, type LinearMemory } from "./native/index.ts";

export { Physics, INCHES_TO_METRES, METRES_TO_INCHES, type PhysicsBackendFactory } from "./physics/runtime.ts";
export {
  BodyLock,
  BodyMotion,
  CONTACT_STRIDE,
  MOVE_STRIDE,
  type BackendWorld,
  type BodyDef,
  type PhysicsBackend,
  type QueryFilter,
  type QueryHit,
  type QueryShape,
  type ShapeDef,
  type StepOutput,
  type WorldDef,
} from "./physics/backend.ts";
export { CollisionRules, CollisionRulesResult, type CollisionRulesJson } from "./physics/collision-rules.ts";
export { PhysicsBody, PhysicsBodyType, type PhysicsLock } from "./physics/physics-body.ts";
export { PhysicsShape, PhysicsShapeType, type ShapeGeometry } from "./physics/physics-shape.ts";
export { PhysicsWorld, MAX_COLLISION_CLASSES, type PhysicsWorldOptions, type Collision, type CollisionStop, type CollisionSource, type PhysicsContact } from "./physics/physics-world.ts";
export { PhysicsTraceBuilder, PhysicsTraceResult, TraceBuilderBase, TraceShapeType, type PhysicsTraceRequest, type CapsuleLike } from "./physics/physics-trace.ts";
export { SceneTrace, SceneTraceResult } from "./physics/scene-trace.ts";
export { MeshBvh, MeshCullMode, MeshHit, type MeshBvhBuffers } from "./render/trace/mesh-bvh.ts";
export { MeshTraceCache, MeshTraceStats } from "./render/trace/mesh-trace-cache.ts";
export { MeshTraceRequest, MeshTraceResult, SceneWorld, type MeshTraceInput } from "./render/trace/mesh-trace.ts";
export { ScenePhysicsSystem } from "./physics/scene-physics-system.ts";
export * from "./components/physics/index.ts";

export * from "./audio/index.ts";

export { Input, InputImpl, Keyboard, type InputAction, type InputBinder, type KeyboardInput } from "./input/input.ts";
export { Mouse, MouseVisibility } from "./input/mouse.ts";
export { Gizmo, GizmoModel } from "./render/gizmo.ts";
export { drawSceneGizmos, type SceneGizmoOptions } from "./core/scene-gizmos.ts";
export { FileSystem, BaseFileSystem, MemoryFileSystem, MemoryFileStore, type FileStore } from "./core/file-system.ts";
export { MemoryRecordStore, RecordWriter, type RecordStore, type RecordWriteStats, type StoredRecord } from "./core/record-store.ts";
export { IndexedDbFileStore, type IdbFactoryLike } from "./core/indexed-db-file-store.ts";
