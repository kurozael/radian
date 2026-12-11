/**
 * The boot screen's contract between the build (`@radianengine/build` writes {@link BootConfig} into index.html), the inline
 * boot script (draws the screen from the first paint and downloads the bundle) and the engine's `BootScreen`, which
 * takes the screen over once the bundle runs. Data only, plus the one storage key both sides read.
 */

/**
 * The `localStorage` key under which a project keeps the language the player chose in its settings (a BCP 47 code
 * such as "de"). The boot script reads it before the engine runs, so the first paint is already in that language;
 * `Language.preference` reads and writes it once the engine is up.
 */
export function languagePreferenceKey(projectFullIdent: string): string {
  return `vast.language.${projectFullIdent}`;
}

/** A file the boot loader fetches before the engine runs, or a pack the engine loads. */
export interface BootFileRef {
  /** URL, absolute or relative to the page. */
  url: string;
  /** Bytes, for progress (0 when unknown). */
  bytes: number;
}

/** A script or stylesheet of the published bundle, fetched by the boot loader with progress. */
export interface BootScriptRef extends BootFileRef {
  /** `entry`: the module the page starts; `chunk`: a module it imports; `style`: a stylesheet. */
  kind: "entry" | "chunk" | "style";
}

/** How the screen looks: the project's `LoadingScreen` settings, resolved to URLs and colours. */
export interface BootScreenStyle {
  /** The game's name (a `#token` or text). Shown when there is no logo, and as the logo's alternative text. */
  title: string;
  /** Who makes it, under the title (a `#token` or text), or empty. */
  org: string;
  /** Wordmark image URL shown in place of the title, or null. */
  logo: string | null;
  /** Square icon URL beside the title, or null. */
  icon: string | null;
  /** Full-screen background image URL, or null for the background colour alone. */
  background: string | null;
  /**
   * The publisher's credit, apart from the game's name: a small logo (or its name when there is none) linking to its
   * site. Null for none.
   */
  publisher: { name: string; logo: string | null; url: string } | null;
  /** Small label above the headline, bottom left (a `#token` or text), or empty. */
  eyebrow: string;
  /** Headline, bottom left (a `#token` or text), or empty. */
  headline: string;
  /** Text under the headline (a `#token` or text), or empty. */
  body: string;
  /** CSS font family for the screen's text, or empty for the system font. */
  font: string;
  /** Colours, as CSS colour strings. */
  colors: {
    /** Behind everything (and while the background image loads). */
    background: string;
    /** Text. */
    text: string;
    /** Quieter text. */
    secondary: string;
    /** Progress fill and highlights. */
    accent: string;
    /** Darker end of the progress fill. */
    accentDeep: string;
    /** The progress card's fill. */
    card: string;
    /** Errors. */
    danger: string;
  };
}

/** Everything the boot script needs, written into index.html as JSON by the build. */
export interface BootConfig {
  /** {@link BOOT_CONFIG_VERSION}. */
  version: number;
  /** `dev` for the dev server, else the published version stamp. */
  build: string;
  /** The project. */
  project: { title: string; ident: string; fullIdent: string };
  /** The look. */
  screen: BootScreenStyle;
  /** The screen's phrases per language code (`boot.*` tokens plus any token the style uses). */
  phrases: Record<string, Record<string, string>>;
  /** Languages the project is localized into. */
  languages: string[];
  /** Language used when the player's is not among {@link languages}. */
  defaultLanguage: string;
  /** Base URL of the project's assets. */
  assets: string;
  /** Asset packs the engine loads at boot (published builds), or null to fetch files one by one. */
  packs: {
    /** Prefabs, data files, model, material and sound descriptors, scenes, the asset and compiled manifests, the default language's phrases. */
    boot: BootFileRef | null;
    /** Phrase tables of the other languages, by code. */
    languages: Record<string, BootFileRef>;
  } | null;
  /** The bundle's scripts and stylesheets for the boot loader to fetch with progress, or null when the page loads them itself (dev). */
  scripts: BootScriptRef[] | null;
  /** Service worker URL to register (published builds), or null. */
  serviceWorker: string | null;
  /**
   * The content install (published builds with a service worker): the list of every file the client can fetch,
   * downloaded into Cache Storage before play. Absent or null to stream files as they are needed (dev).
   */
  install?: {
    /** The list (`ContentInstallList` JSON), relative to the page. */
    url: string;
    /** Bytes of the list itself. */
    bytes: number;
    /** Files it names. */
    files: number;
    /** Bytes of the files it names. */
    totalBytes: number;
    /** The Cache Storage cache they go into. */
    cache: string;
  } | null;
}

/** Version of {@link BootConfig}. */
export const BOOT_CONFIG_VERSION = 1;

/** Element id of the JSON script holding the {@link BootConfig}. */
export const BOOT_CONFIG_ELEMENT = "vast-boot-config";

/** One segment of the progress bar. */
export interface BootSegment {
  /** Share of the bar's width (any positive scale). */
  share: number;
  /** How full, 0 to 1. */
  fraction: number;
  /** Finished. */
  done: boolean;
}

/** What the screen shows right now. Strings are already in the player's language. */
export interface BootView {
  /** What is happening. */
  status: string;
  /** Small print under it (the file or step), or empty. */
  detail: string;
  /** Progress 0 to 1 for the percentage and a single-segment bar, or null when unknown. */
  fraction: number | null;
  /** Download segments; empty to draw {@link fraction} as one segment, or an idle bar when that is null too. */
  segments: BootSegment[];
  /** Bytes received this load. */
  bytes: number;
  /** Bytes this load will fetch, 0 when unknown (then no byte counts are shown). */
  totalBytes: number;
  /** Transfer rate in megabits a second, 0 to hide it. */
  mbps: number;
  /** Seconds left, or null to hide the estimate. */
  etaSeconds: number | null;
  /** An error shown instead of progress, or null. */
  error: { kind: string; title: string; message: string; detail: string; retry: boolean } | null;
  /** The load finished: the bar flashes complete before the screen fades. */
  complete: boolean;
}

/** What the boot script exposes on `window.__vastBoot` for the engine to take the screen over. */
export interface BootApi {
  /** The page's boot config. */
  readonly config: BootConfig;
  /** The player's language, chosen from `?lang=`, the browser's languages and the project's. */
  readonly language: string;
  /** A boot phrase in {@link language} (falling back to the default language, then the token), with `{Name}` arguments. */
  phrase(token: string, args?: Record<string, string | number>): string;
  /** Draw a view. */
  render(view: BootView): void;
  /** Called when the Retry button is pressed. */
  onRetry: (() => void) | null;
  /** Fade the screen out and remove it; resolves once it is gone. */
  hide(): Promise<void>;
  /** Whether the screen is still on the page. */
  readonly visible: boolean;
  /** What the boot loader fetched before the engine ran (bytes and files, scripts and styles), or null in dev. */
  readonly loaded: { bytes: number; files: number; ms: number } | null;
  /** `performance.now()` when the boot script started. */
  readonly startedAt: number;
  /** Whether the browser exposes WebGPU at all (`navigator.gpu`). */
  readonly webgpu: boolean;
}
