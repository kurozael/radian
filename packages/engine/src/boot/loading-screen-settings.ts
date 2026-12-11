import { property, register } from "../core/type-library.ts";
import { projectSettings } from "../core/project-settings.ts";

/** A CSS colour: hex, rgb() / rgba() or hsl() / hsla(). */
const CSS_COLOR = /^(#[0-9a-f]{3,8}|(rgba?|hsla?)\([^)]*\))$/i;

/**
 * The boot and download screen players see while the web client downloads (the project file's `LoadingScreen` block,
 * read by `@radianengine/build` when it writes index.html). Laid out like the engine's loading overlay; these pick the art, the
 * words and the colours. Text fields take plain text or a `#token` from the project's localization files.
 */
@projectSettings("Loading Screen", {
  file: "$project",
  icon: "hourglass_top",
  category: "Engine",
  order: 25,
  description: "The screen the web client shows from the first paint until the game's first view is ready. Rebuild or reload the dev page to see changes.",
})
@register("Engine.LoadingScreenSettings")
export class LoadingScreenSettings {
  /** The game's name, shown when there is no logo. */
  @property({ serializedName: "LoadingScreen.Title", group: "Identity", title: "Title", placeholder: "The project title", description: "Text or a #token." })
  title = "";

  /** Who makes it. */
  @property({ serializedName: "LoadingScreen.Org", group: "Identity", title: "Organisation", description: "Shown under the title or logo." })
  org = "";

  /** Wordmark image. */
  @property({ serializedName: "LoadingScreen.Logo", kind: "resource", resource: "texture", group: "Identity", title: "Logo", description: "A wordmark shown top left in place of the title (transparent PNG)." })
  logo = "";

  /** Square icon. */
  @property({ serializedName: "LoadingScreen.Icon", kind: "resource", resource: "texture", group: "Identity", title: "Icon", description: "A square icon beside the title." })
  icon = "";

  /** Publisher's name. */
  @property({ serializedName: "LoadingScreen.PublisherName", group: "Publisher", title: "Publisher", description: "Shown as text when there is no logo, and as the logo's alternative text. Text or a #token." })
  publisherName = "";

  /** Publisher's logo. */
  @property({ serializedName: "LoadingScreen.PublisherLogo", kind: "resource", resource: "texture", group: "Publisher", title: "Publisher Logo", description: "A small logo at the bottom centre (top right on narrow screens). Missing files show the name instead." })
  publisherLogo = "";

  /** Publisher's site. */
  @property({ serializedName: "LoadingScreen.PublisherUrl", group: "Publisher", title: "Publisher Link", placeholder: "https://example.com", pattern: /^https:\/\/\S+$/, patternMessage: "must be an https URL", description: "Opens in a new tab." })
  publisherUrl = "";

  /** Background art. */
  @property({ serializedName: "LoadingScreen.Background", kind: "resource", resource: "texture", group: "Art", title: "Background", description: "Full-screen art. Keep it small (a JPEG of 50 KB or so): it is the first thing a new player downloads." })
  background = "";

  /** Small label above the headline. */
  @property({ serializedName: "LoadingScreen.Eyebrow", group: "Copy", title: "Eyebrow", description: "Text or a #token, bottom left above the headline." })
  eyebrow = "";

  /** Headline, bottom left. */
  @property({ serializedName: "LoadingScreen.Headline", group: "Copy", title: "Headline", description: "Text or a #token." })
  headline = "";

  /** Text under the headline. */
  @property({ serializedName: "LoadingScreen.Body", group: "Copy", title: "Body", textArea: true, description: "Text or a #token." })
  body = "";

  /** Font family. */
  @property({ serializedName: "LoadingScreen.Font", group: "Style", title: "Font", placeholder: "System font", description: "A font family from the project's fonts; its regular, semibold and bold files are preloaded." })
  font = "";

  /** Background colour. */
  @property({ serializedName: "LoadingScreen.BackgroundColor", group: "Style", title: "Background Color", pattern: CSS_COLOR, patternMessage: "must be a CSS colour" })
  backgroundColor = "#08090e";

  /** Text colour. */
  @property({ serializedName: "LoadingScreen.TextColor", group: "Style", title: "Text Color", pattern: CSS_COLOR, patternMessage: "must be a CSS colour" })
  textColor = "#eef1f6";

  /** Quieter text colour. */
  @property({ serializedName: "LoadingScreen.SecondaryColor", group: "Style", title: "Secondary Text Color", pattern: CSS_COLOR, patternMessage: "must be a CSS colour" })
  secondaryColor = "#8b93a3";

  /** Progress fill. */
  @property({ serializedName: "LoadingScreen.AccentColor", group: "Style", title: "Accent Color", pattern: CSS_COLOR, patternMessage: "must be a CSS colour" })
  accentColor = "#3fc76a";

  /** Darker end of the progress fill. */
  @property({ serializedName: "LoadingScreen.AccentDeepColor", group: "Style", title: "Accent Deep Color", pattern: CSS_COLOR, patternMessage: "must be a CSS colour" })
  accentDeepColor = "#1d7a3d";

  /** Progress card fill. */
  @property({ serializedName: "LoadingScreen.CardColor", group: "Style", title: "Card Color", pattern: CSS_COLOR, patternMessage: "must be a CSS colour" })
  cardColor = "rgba(26, 29, 37, 0.92)";

  /** Error colour. */
  @property({ serializedName: "LoadingScreen.DangerColor", group: "Style", title: "Error Color", pattern: CSS_COLOR, patternMessage: "must be a CSS colour" })
  dangerColor = "#ff5d6a";
}

/**
 * The dedicated servers the web client's server browser lists (the project file's `ServerList` block), found by
 * asking each one's `GET /status`. `?server=` on the page adds one in front.
 */
@projectSettings("Server List", {
  file: "$project",
  icon: "dns",
  category: "Engine",
  order: 26,
  description: "Servers the web client lists and joins. {host} is the page's host name, so one build works on any domain.",
})
@register("Engine.ServerListSettings")
export class ServerListSettings {
  /** Signaling URLs for the dev client. */
  @property({ serializedName: "ServerList.Servers", kind: "array", of: "string", title: "Dev Servers", pattern: /^https?:\/\/\S+$/, patternMessage: "each entry must be an http(s) URL such as http://{host}:7777", description: "Listed by the dev client (and by published builds when Published Servers is empty). The first is the default the client joins." })
  servers: string[] = [];

  /** Signaling URLs for published builds. */
  @property({ serializedName: "ServerList.PublishedServers", kind: "array", of: "string", title: "Published Servers", pattern: /^https:\/\/\S+$/, patternMessage: "each entry must be an https URL such as https://play.example.com", description: "Listed by published builds. An https page cannot reach http servers, so these are https." })
  publishedServers: string[] = [];
}
