import { property, register } from "./type-library.ts";
import { ProjectSettings, projectSettings, type SettingsIssue, type SettingsValidationContext } from "./project-settings.ts";

/** MSAA sample counts the renderer supports. */
export enum MsaaChoice {
  /** No multisampling. */
  Off = 1,
  /** 4x MSAA, the engine's default. */
  X4 = 4,
}

/** Engine `EffectQuality` levels, for settings that pick one. */
export enum QualityChoice {
  /** The effect doesn't run. */
  Off = -1,
  /** Cheapest. */
  Low = 0,
  /** Middle. */
  Medium = 1,
  /** Default. */
  High = 2,
}

/** Plain IPv4 or IPv6 address. */
const IP_ADDRESS = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}|[0-9a-f:]*:[0-9a-f:.]+)$/i;

/** An http(s) origin: scheme, host and optional port, no path. */
export const ORIGIN_PATTERN = /^https?:\/\/(?:localhost|\[[0-9a-f:]+\]|[a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::\d{1,5})?$/i;

/** The project file's title, idents and the game settings runtimes read (engine project settings). */
@projectSettings("Project", { file: "$project", icon: "deployed_code", category: "Engine", order: 0, description: "The project file: what runtimes read to start the game." })
@register("Engine.ProjectInfoSettings")
export class ProjectInfoSettings {
  /** Human-readable title. */
  @property({ serializedName: "Title", description: "Shown in the editor, the browser tab and published builds." })
  title = "";

  /** Owning organisation. */
  @property({ serializedName: "Org", readOnly: true, description: "Change it in the project file. Secrets are stored per org and ident, so renaming moves them." })
  org = "";

  /** Package ident. */
  @property({ serializedName: "Ident", readOnly: true, description: "Change it in the project file. Builds and per-user secrets are keyed by it." })
  ident = "";

  /** Scene the game and dedicated servers start with. */
  @property({ serializedName: "Metadata.StartupScene", kind: "resource", resource: "scene", title: "Startup Scene" })
  startupScene = "";

  /** Fixed simulation rate. */
  @property({ serializedName: "Metadata.TickRate", kind: "int", title: "Tick Rate", range: { min: 1, max: 240, step: 1 }, description: "Fixed simulation ticks per second. VAST_TICK_RATE overrides it on a server." })
  tickRate = 50;

  /** Player limit. */
  @property({ serializedName: "Metadata.MaxPlayers", kind: "int", title: "Max Players", description: "Most players a server accepts. VAST_MAX_PLAYERS overrides it on a server." })
  maxPlayers = 64;
}

/** Physics simulation settings. Read by `Physics.init` from the assets folder. */
@projectSettings("Physics", { file: "$assets/config/physics.json", icon: "sports_volleyball", category: "Engine", order: 10, description: "Read at startup by the client, the server and the editor. Physics runs on Box3D (WebAssembly)." })
@register("Engine.PhysicsSettings")
export class PhysicsSettings {
  /** Collision steps per tick multiplier (engine `SubSteps`). */
  @property({ serializedName: "SubSteps", kind: "int", title: "Sub Steps", range: { min: 1, max: 8, step: 1 }, description: "Multiplier on collision steps per tick. Higher is more stable and slower." })
  subSteps = 1;
}

/** Renderer quality defaults for the browser client and the editor viewport. */
@projectSettings("Rendering", { file: "$assets/config/rendering.json", icon: "photo_camera", category: "Engine", order: 20, description: "Quality defaults for the browser client and the editor viewport. Defaults use the High preset." })
@register("Engine.RenderingSettings")
export class RenderingSettings {
  /** Multisample anti-aliasing. */
  @property({ serializedName: "Msaa", enum: MsaaChoice, title: "MSAA", description: "Takes effect when the renderer is created (reload the page)." })
  msaa: number = MsaaChoice.X4;

  /** Screen-space reflections. */
  @property({ serializedName: "ScreenSpaceReflectionQuality", enum: QualityChoice, title: "SSR Quality", description: "Screen-space reflections. SSR has no Medium level: Medium reads as Low." })
  screenSpaceReflectionQuality: number = QualityChoice.High;

  /** Ambient occlusion, for cameras with an AmbientOcclusion component. */
  @property({ serializedName: "AmbientOcclusionQuality", enum: QualityChoice, title: "Ambient Occlusion Quality" })
  ambientOcclusionQuality: number = QualityChoice.High;

  /** Screen-space contact shadows. */
  @property({ serializedName: "ContactShadows", title: "Contact Shadows" })
  contactShadows = true;

  /** Copy these defaults into a renderer's settings (`renderer.settings`). */
  applyTo(settings: { screenSpaceReflectionQuality: number; ambientOcclusionQuality: number; contactShadows: boolean }): void {
    settings.screenSpaceReflectionQuality = this.screenSpaceReflectionQuality;
    settings.ambientOcclusionQuality = this.ambientOcclusionQuality;
    settings.contactShadows = this.contactShadows;
  }

  /** The renderer's MSAA sample count. */
  get msaaSamples(): 1 | 4 {
    return this.msaa === 1 ? 1 : 4;
  }
}

/** The dedicated server's network options (apps/server `--help`), exported as its environment file. */
@projectSettings("Dedicated Server", { file: "ProjectSettings/dedicated-server.json", icon: "dns", category: "Engine", order: 30, description: "Exported as the server's environment (server.env, the systemd EnvironmentFile or docker --env-file). Empty values keep the server's defaults." })
@register("Engine.DedicatedServerSettings")
export class DedicatedServerSettings {
  /** Signaling and status port. */
  @property({ serializedName: "Port", kind: "int", group: "Network", title: "Signaling Port", env: { server: "VAST_PORT" }, description: "TCP port for POST /rtc/offer and GET /status." })
  port = 7777;

  /** Address the signaling listener binds. */
  @property({ serializedName: "Host", group: "Network", title: "Listen Address", placeholder: "All interfaces", pattern: IP_ADDRESS, patternMessage: "must be an IP address", env: { server: "VAST_HOST" }, description: "127.0.0.1 behind a reverse proxy." })
  host = "";

  /** Pages allowed to connect. */
  @property({ serializedName: "AllowedOrigins", kind: "array", of: "string", group: "Network", title: "Allowed Origins", pattern: ORIGIN_PATTERN, patternMessage: "each entry must be an origin such as https://play.example.com", env: { server: "VAST_ALLOWED_ORIGINS" }, description: "Origins of the pages that serve the game client. Empty allows localhost only." })
  allowedOrigins: string[] = [];

  /** UDP ports for WebRTC. */
  @property({ serializedName: "UdpPortRange", group: "WebRTC", title: "UDP Port Range", placeholder: "Ephemeral ports", pattern: /^\d{4,5}(?:-\d{4,5})?$/, patternMessage: "must look like 40000-42999", env: { server: "VAST_ICE_PORT_RANGE" }, description: "One UDP port per player; open the range in the firewall." })
  udpPortRange = "40000-42999";

  /** Share one UDP port. */
  @property({ serializedName: "IceUdpMux", group: "WebRTC", title: "Share One UDP Port", env: { server: "VAST_ICE_UDP_MUX" }, description: "Every player shares the first port of the range (experimental)." })
  iceUdpMux = false;

  /** Address advertised in ICE candidates. */
  @property({ serializedName: "PublicIp", group: "WebRTC", title: "Public IP", placeholder: "Not behind NAT", pattern: IP_ADDRESS, patternMessage: "must be an IP address, not a host name", env: { server: "VAST_PUBLIC_IP" }, description: "The public address of a 1:1 NAT (cloud VMs)." })
  publicIp = "";

  /** Local address the UDP sockets bind. */
  @property({ serializedName: "BindAddress", group: "WebRTC", title: "Bind Address", placeholder: "All addresses", pattern: IP_ADDRESS, patternMessage: "must be an IP address", env: { server: "VAST_BIND" } })
  bindAddress = "";

  /** STUN/TURN servers. */
  @property({ serializedName: "StunServers", kind: "array", of: "string", group: "WebRTC", title: "STUN Servers", pattern: /^(?:stun|turns?):\S+$/, patternMessage: "each entry must look like stun:host:port", env: { server: "VAST_STUN" } })
  stunServers: string[] = [];

  /** PEM certificate for HTTPS signaling. */
  @property({ serializedName: "TlsCertificate", group: "TLS", title: "Certificate File", placeholder: "/etc/vast-server/tls/fullchain.pem", env: { server: "VAST_TLS_CERT" }, description: "Path on the server. Needed when the client page is https." })
  tlsCertificate = "";

  /** PEM key for HTTPS signaling. */
  @property({ serializedName: "TlsKey", group: "TLS", title: "Key File", placeholder: "/etc/vast-server/tls/privkey.pem", env: { server: "VAST_TLS_KEY" } })
  tlsKey = "";

  /** Take client addresses from X-Forwarded-For. */
  @property({ serializedName: "TrustProxy", group: "TLS", title: "Behind A Reverse Proxy", env: { server: "VAST_TRUST_PROXY" } })
  trustProxy = false;

  /** Graceful shutdown limit. */
  @property({ serializedName: "ShutdownTimeout", kind: "int", group: "Process", title: "Shutdown Timeout (s)", range: { min: 1, max: 600, step: 1 }, env: { server: "VAST_SHUTDOWN_TIMEOUT" } })
  shutdownTimeout = 15;

  /** V8 heap limit. */
  @property({ serializedName: "HeapMb", kind: "int", group: "Process", title: "Heap Limit (MB)", range: { min: 256, max: 65536, step: 256 }, env: { server: "VAST_HEAP_MB" }, description: "Read by start-server.sh." })
  heapMb = 4096;

  /** Cross-field checks. */
  static validate(context: SettingsValidationContext): SettingsIssue[] {
    const issues: SettingsIssue[] = [];
    const { values } = context;
    if (values.iceUdpMux && !values.udpPortRange)
      issues.push({ level: "error", field: "iceUdpMux", message: "Share One UDP Port needs a UDP Port Range to pick its port." });

    if (!!values.tlsCertificate !== !!values.tlsKey)
      issues.push({ level: "error", field: "tlsKey", message: "The TLS certificate and key files go together." });

    const range = /^(\d+)(?:-(\d+))?$/.exec(String(values.udpPortRange ?? ""));
    if (range && (Number(range[1]) <= 1024 || Number(range[2] ?? range[1]) < Number(range[1])))
      issues.push({ level: "error", field: "udpPortRange", message: "The UDP range must start above 1024 and end at or after its start." });

    if (Array.isArray(values.allowedOrigins) && values.allowedOrigins.length === 0)
      issues.push({ level: "info", field: "allowedOrigins", message: "With no Allowed Origins the server only accepts pages served from localhost." });

    return issues;
  }
}

ProjectSettings.defineTarget({
  id: "server",
  title: "Server Environment",
  fileName: "server.env",
  description: "The dedicated server's environment: server.env next to start-server.sh, the systemd EnvironmentFile (/etc/<ident>-server/<ident>-server.env, mode 600) or docker run --env-file.",
  secrets: true,
  header: "Dedicated server environment generated by the editor's Project Settings.\nIt contains secrets: keep it mode 600, outside any repository and out of builds.",
  // The editor's Start Dedicated Server uses this profile: deployment-only values are cleared so the local server
  // keeps its defaults (localhost signaling, any origin, no TLS) while sign-in and game settings still apply.
  profiles: {
    local: {
      title: "Editor Local Server",
      constants: {
        VAST_PORT: "",
        VAST_HOST: "",
        VAST_ALLOWED_ORIGINS: "",
        VAST_ICE_PORT_RANGE: "",
        VAST_ICE_UDP_MUX: "",
        VAST_PUBLIC_IP: "",
        VAST_BIND: "",
        VAST_STUN: "",
        VAST_TLS_CERT: "",
        VAST_TLS_KEY: "",
        VAST_TRUST_PROXY: "",
        VAST_HEAP_MB: "",
      },
    },
  },
});

ProjectSettings.defineTarget({
  id: "client",
  title: "Client Build",
  fileName: "client.env",
  description: "Public values compiled into the browser client at publish (VITE_* variables). Never holds secrets.",
  secrets: false,
});
