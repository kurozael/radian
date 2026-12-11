import type { Scene } from "./scene.ts";

/**
 * How players reach a game (engine package meta `LaunchMode`): `Default` lets anyone host, `QuickPlay`
 * goes straight to matchmaking, `DedicatedServerOnly` only runs on dedicated servers.
 */
export type LaunchMode = "Default" | "QuickPlay" | "DedicatedServerOnly" | (string & {});

/** Which project code entry module, relative to the project folder. */
export type CodeEntryKind = "shared" | "client" | "server";

/** `Code` block of a project file: entry modules relative to the project folder. */
export interface ProjectCodeJson {
  /** Gameplay shared by client, server and editor: components, entities, systems. Loaded everywhere. */
  Shared?: string | null;
  /** Browser-only code (views, UI, the connect flow). Loaded by the client and the editor. Default-exports a {@link ClientEntryLike}. */
  Client?: string | null;
  /** Node-only code for the dedicated server. Default-exports a {@link ServerEntry}. */
  Server?: string | null;
}

/** `Metadata` block of a project file (engine `ProjectConfig.Metadata`). Unknown keys are kept. */
export interface ProjectMetadataJson {
  /** Most players a server accepts. */
  MaxPlayers?: number;
  /** Fewest players a session needs. */
  MinPlayers?: number;
  /** Fixed simulation ticks per second. */
  TickRate?: number;
  /** "Multiplayer", "Singleplayer" or "Never". */
  GameNetworkType?: string;
  /** See {@link LaunchMode}. */
  LaunchMode?: LaunchMode;
  /** Scene loaded when the game (or a dedicated server) starts, relative to the assets folder. */
  StartupScene?: string | null;
  /** Further engine metadata (MapSelect, MapList, RankType...). */
  [key: string]: unknown;
}

/**
 * A project file (`<ident>.project.json`) - the analogue of an engine `.sbproj`. PascalCase keys like
 * the original; unknown keys are preserved when the file is re-saved.
 */
export interface ProjectJson {
  /** Human-readable title, e.g. "Vast". */
  Title: string;
  /** Package type; "game" for games. */
  Type?: string;
  /** Owning organisation ident. */
  Org?: string;
  /** Package ident: lower-case letters, digits, dashes and underscores. */
  Ident?: string;
  /** Project file schema version. */
  Schema?: number;
  /** Content folder, relative to the project folder. Defaults to "assets". */
  Assets?: string;
  /** Code entry modules. */
  Code?: ProjectCodeJson;
  /** Paths and wildcards of files always published (engine `Resources`), newline separated. */
  Resources?: string | null;
  /** Publish only referenced assets (engine `PublishUsedAssetsOnly`). */
  PublishUsedAssetsOnly?: boolean;
  /** Packages this project depends on. */
  PackageReferences?: string[];
  /** Game settings. */
  Metadata?: ProjectMetadataJson;
  /** Anything else in the file. */
  [key: string]: unknown;
}

/** Project file schema this build writes. */
const CURRENT_SCHEMA = 1;

/** Valid ident characters, as the engine enforces them. */
const IDENT_PATTERN = /^[a-z0-9_-]+$/;

/**
 * A loaded project file (engine `ProjectConfig`): title, idents, content folder, code entry points and the
 * game settings runtimes need (tick rate, max players, startup scene, launch mode). Isomorphic - the
 * editor backend, the dedicated server and the browser all read the same JSON.
 */
export class ProjectConfig {
  /** The parsed file, kept whole so re-saving loses nothing. */
  readonly json: ProjectJson;

  /** Absolute folder holding the project file, when loaded from disk. */
  readonly directory: string | null;

  private constructor(json: ProjectJson, directory: string | null) {
    this.json = json;
    this.directory = directory;
  }

  /** Validate and wrap project JSON. Throws with a readable message when required fields are wrong. */
  static parse(json: unknown, directory: string | null = null): ProjectConfig {
    if (!json || typeof json !== "object" || Array.isArray(json))
      throw new Error("A project file must be a JSON object");

    const data = json as ProjectJson;
    if (typeof data.Title !== "string" || data.Title.trim().length === 0)
      throw new Error("A project file needs a Title");

    if (data.Ident !== undefined && (typeof data.Ident !== "string" || !IDENT_PATTERN.test(data.Ident)))
      throw new Error(`Project Ident "${String(data.Ident)}" must be lower-case letters, digits, dashes and underscores`);

    if (data.Code !== undefined && (typeof data.Code !== "object" || data.Code === null))
      throw new Error("Project Code must be an object of entry paths");

    if (data.Metadata !== undefined && (typeof data.Metadata !== "object" || data.Metadata === null))
      throw new Error("Project Metadata must be an object");

    return new ProjectConfig(data, directory);
  }

  /** Human-readable title. */
  get title(): string {
    return this.json.Title;
  }

  /** Package type ("game"). */
  get type(): string {
    return this.json.Type ?? "game";
  }

  /** Owning organisation ident, "local" when unset (like the engine). */
  get org(): string {
    return this.json.Org ?? "local";
  }

  /** Package ident, derived from the title when unset. */
  get ident(): string {
    return this.json.Ident ?? (this.json.Title.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "game");
  }

  /** `org.ident`, e.g. "conna.vast". */
  get fullIdent(): string {
    return `${this.org}.${this.ident}`;
  }

  /** Content folder relative to the project folder. */
  get assets(): string {
    return this.json.Assets ?? "assets";
  }

  /** Code entry module paths relative to the project folder (null when the project has none). */
  codeEntry(kind: CodeEntryKind): string | null {
    const code = this.json.Code;
    const value = kind === "shared" ? code?.Shared : kind === "client" ? code?.Client : code?.Server;
    return typeof value === "string" && value.length > 0 ? value : null;
  }

  /** A metadata value, or `fallback` when missing or of the wrong type. */
  meta<T>(key: string, fallback: T): T {
    const value = this.json.Metadata?.[key];
    return value !== undefined && value !== null && typeof value === typeof fallback ? (value as T) : fallback;
  }

  /** Scene loaded on start, relative to the assets folder, or null. */
  get startupScene(): string | null {
    const value = this.json.Metadata?.StartupScene;
    return typeof value === "string" && value.length > 0 ? value : null;
  }

  /** Fixed simulation ticks per second (engine default 50). */
  get tickRate(): number {
    const rate = this.meta("TickRate", 50);
    return rate > 0 ? rate : 50;
  }

  /** Most players a server accepts. */
  get maxPlayers(): number {
    return Math.max(1, this.meta("MaxPlayers", 64));
  }

  /** Fewest players a session needs. */
  get minPlayers(): number {
    return Math.max(1, this.meta("MinPlayers", 1));
  }

  /** How players reach the game. */
  get launchMode(): LaunchMode {
    return this.meta<string>("LaunchMode", "Default");
  }

  /** True when only dedicated servers host this game. */
  get isDedicatedServerOnly(): boolean {
    return this.launchMode.toLowerCase() === "dedicatedserveronly";
  }

  /** "Multiplayer", "Singleplayer" or "Never". */
  get networkType(): string {
    return this.meta("GameNetworkType", "Multiplayer");
  }

  /** The file contents to write back, with the current schema. */
  toJson(): ProjectJson {
    return { ...this.json, Schema: this.json.Schema ?? CURRENT_SCHEMA };
  }

  /** `org.ident`. */
  toString(): string {
    return this.fullIdent;
  }
}

/** The running project (engine `Project.Current`), set by the client, server and editor once loaded. */
export const Project = {
  /** The loaded project, or null before a runtime has loaded one (tests, tools). */
  current: null as ProjectConfig | null,
};

/** What the dedicated server hands a project's server entry when it starts. */
export interface ServerContext<TSession = unknown> {
  /** The authoritative scene, already holding the startup scene when there is one. */
  readonly scene: Scene;
  /** The host network session (`NetworkContext` from @radianengine/net). */
  readonly session: TSession;
  /** The project being served. */
  readonly project: ProjectConfig;
  /** Command line arguments after the node script, including ones the server itself does not know. */
  readonly argv: readonly string[];
  /** Process environment. */
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** Structural slice of an account handed to {@link ServerEntry.profile} (matches `AccountInfo` in `@radianengine/net`). */
export interface ServerProfileAccount {
  /** Stable account id, e.g. `acc_<base32>` in token mode or `dev:<name>` in dev mode. */
  readonly id: string;
  /** Display name. */
  readonly name: string;
  /** Linked sign-in identities. */
  readonly identities: readonly string[];
  /** Whether the account holds an active Frontier Pass entitlement. */
  readonly entitled: boolean;
  /** Unix seconds the entitlement is valid until (0 when unknown). */
  readonly entitledUntil: number;
  /** Unix seconds the token expires (0 in dev mode). */
  readonly expiresAt: number;
  /** True for ephemeral Demo/Guest sessions. */
  readonly guest?: boolean;
}

/**
 * Default export of a project's server entry module (the engine `ISceneStartup` host hooks, for code
 * that only runs on the dedicated server). Every member is optional.
 */
export interface ServerEntry<TSession = unknown, TAccount = ServerProfileAccount> {
  /** Called once the scene is loaded and the network host is listening, before the first tick. */
  start?(context: ServerContext<TSession>): void | Promise<void>;
  /** Extra fields for the server's HTTP status endpoint. */
  status?(): Record<string, unknown>;
  /** Per-account save summary for the HTTP profile endpoint (`POST /profile`). */
  profile?(account: TAccount): Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Called while the server shuts down, before the session disconnects. */
  stop?(): void | Promise<void>;
}

/** Identity helper that types a server entry: `export default defineServer<NetworkContext>({ ... })`. */
export function defineServer<TSession = unknown, TAccount = ServerProfileAccount>(entry: ServerEntry<TSession, TAccount>): ServerEntry<TSession, TAccount> {
  return entry;
}

/** Marker for the client entry shape, which lives in `@radianengine/engine/client` because it needs the renderer. */
export interface ClientEntryLike {
  /** See `ClientEntry.start` in `@radianengine/engine/client`. */
  start?(context: never): unknown;
}
