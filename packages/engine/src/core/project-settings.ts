import { Log } from "./log.ts";
import { TypeLibrary, type PropertyInfo, type PropertyKind, type SecretGenerator, type ValueBadge } from "./type-library.ts";
import { ResourceLibrary } from "../resources/resource-library.ts";

/**
 * A "Test Connection" action on a settings group: one HTTPS request the editor backend makes when the user clicks it.
 * `{field}` in the url, headers and form is replaced with that field's value (secrets are filled in by the backend and
 * may only appear in headers and form fields, never in the url).
 */
export interface SettingsTest {
  /** Button label, e.g. "Test Stripe Price". */
  label: string;
  /** Request URL (https only). */
  url: string;
  /** HTTP method, default GET. */
  method?: "GET" | "POST";
  /** Request headers. */
  headers?: Readonly<Record<string, string>>;
  /** Fields that must be set before the test can run. */
  requires?: readonly string[];
  /** Success message; `{path}` is read from the JSON response, e.g. `{recurring.interval}`. */
  summary?: string;
  /** What the test checks, shown as the button's tooltip. */
  description?: string;
  /**
   * An editor backend action to run instead of the request (`url` is then unused): a named check the editor registers,
   * such as `deploy.check-setup`, that may make several read-only requests and report one line per check.
   */
  action?: string;
}

/** Options for {@link projectSettings}. */
export interface ProjectSettingsOptions {
  /**
   * Where the group's public values are stored, relative to the project folder. Default `ProjectSettings/<name>.json`
   * (the engine's ProjectSettings folder; editor and deploy tooling only). `$assets/<path>` stores them in the project's
   * assets folder, which ships with builds and is readable at runtime ({@link ProjectSettings.load}). `$project` stores
   * them in the project file itself, with dotted keys (`Metadata.TickRate`) reaching into nested objects.
   */
  file?: string;
  /** Material Symbols icon in the settings window. */
  icon?: string;
  /** Heading the group is listed under, e.g. "Engine". Default "Game". */
  category?: string;
  /** Sort order within the category, lowest first. Default 100. */
  order?: number;
  /** One line shown under the group's title. */
  description?: string;
  /** "Test Connection" actions. */
  tests?: readonly SettingsTest[];
}

/** A regular expression in JSON form. */
export interface PatternJson {
  /** `RegExp.source`. */
  source: string;
  /** `RegExp.flags`. */
  flags: string;
}

/** One field of a settings group, as sent to the editor backend. */
export interface SettingsFieldSchema {
  /** TypeScript member name; API payloads are keyed by it. */
  name: string;
  /** Key in the stored JSON; dots reach into nested objects. */
  key: string;
  /** Label. */
  title: string;
  /** Help text. */
  description?: string;
  /** Sub-heading within the group. */
  group?: string;
  /** Value kind. */
  kind: PropertyKind;
  /** Element kind of an array. */
  of?: PropertyKind;
  /** Choices of an enum. */
  choices?: Array<{ label: string; value: string | number }>;
  /** Resource kind of a resource path. */
  resource?: string;
  /** Default value (JSON). */
  default: unknown;
  /** Stored in the per-user secret store, never in the project. */
  secret: boolean;
  /** Shown but not editable. */
  readOnly: boolean;
  /** Shown but never stored (display-only values). */
  transient: boolean;
  /** Multi-line text box. */
  textArea: boolean;
  /** Listed under the group's collapsed Advanced section (it has a sensible default). */
  advanced?: boolean;
  /** Empty-field hint. */
  placeholder?: string;
  /** Numeric range. */
  range?: { min: number; max: number; step?: number };
  /** Environment variable names per export target (`target` or `target:profile`). */
  env: Record<string, string[]>;
  /** Format a non-empty value must match. */
  pattern?: PatternJson;
  /** Shown when {@link pattern} fails. */
  patternMessage?: string;
  /** Labels for matching values. */
  badges: Array<{ pattern: PatternJson; label: string; tone: ValueBadge["tone"] }>;
  /** Generator for the Generate button. */
  generate?: SecretGenerator;
  /** Consequences of rotating the value. */
  rotateWarning?: string;
  /** Field that receives the old public key when an Ed25519 key is rotated. */
  keepPublicKeyIn?: string;
}

/** A settings group, as sent to the editor backend. */
export interface SettingsGroupSchema {
  /** Registered type name, e.g. `Vast.BillingSettings`. Secrets are keyed by it. */
  type: string;
  /** Title in the window. */
  title: string;
  /** Material Symbols icon. */
  icon: string;
  /** List heading. */
  category: string;
  /** Sort order within the category. */
  order: number;
  /** One-line description. */
  description?: string;
  /** Storage, see {@link ProjectSettingsOptions.file}. */
  file: string;
  /** Fields in declaration order. */
  fields: SettingsFieldSchema[];
  /** Test Connection actions. */
  tests: SettingsTest[];
}

/** An environment file the editor can export. */
export interface SettingsTarget {
  /** Id used in `env` mappings, e.g. `backend`. */
  id: string;
  /** Title, e.g. "Backend .env"; the export button reads "Export <title>". */
  title: string;
  /** Default file name of an export, e.g. `.env`. */
  fileName: string;
  /** What reads the file and where it goes. */
  description?: string;
  /** Whether the file may hold secrets (default true). A public-only target refuses secret fields. */
  secrets?: boolean;
  /** Variables written for every profile, e.g. `NODE_ENV=production`. */
  constants?: Readonly<Record<string, string>>;
  /** Profiles besides the default `production` one: `target:profile` env mappings and constants override. */
  profiles?: Readonly<Record<string, { title: string; constants?: Readonly<Record<string, string>> }>>;
  /** A local file "Write To" updates for development, relative to the project folder (the user can change it). */
  local?: { label: string; path: string; profile?: string };
  /** Comment lines at the top of the file. */
  header?: string;
}

/** A target as sent to the editor backend. */
export interface SettingsTargetSchema {
  /** Target id. */
  id: string;
  /** Title. */
  title: string;
  /** Default file name. */
  fileName: string;
  /** Description. */
  description?: string;
  /** May hold secrets. */
  secrets: boolean;
  /** Constants for the default profile. */
  constants: Record<string, string>;
  /** Extra profiles. */
  profiles: Array<{ id: string; title: string; constants: Record<string, string> }>;
  /** Local development file. */
  local?: { label: string; path: string; profile: string };
  /** Header comment. */
  header?: string;
}

/** Every settings group and export target the loaded code declares: the editor backend's view of the project. */
export interface SettingsSchema {
  /** Format version. */
  version: 1;
  /** Groups, sorted by category and order. */
  groups: SettingsGroupSchema[];
  /** Export targets. */
  targets: SettingsTargetSchema[];
}

/** The editor's view of one secret: whether it is set and a masked form, never the value itself. */
export interface SecretState {
  /** A value is stored. */
  set: boolean;
  /** Masked form, e.g. `sk_test_••••1234`. */
  masked: string;
  /** Label of the first matching badge, e.g. "Live". */
  badge?: string;
  /** Tone of that badge. */
  badgeTone?: ValueBadge["tone"];
  /** False when the stored value does not match the field's pattern. */
  valid?: boolean;
  /** Public facts derived from it, e.g. an Ed25519 key's id. */
  info?: string;
}

/** A group's values as the settings window holds them. */
export interface SettingsGroupState {
  /** Public values by field name. */
  values: Record<string, unknown>;
  /** Secret states by field name. */
  secrets: Record<string, SecretState>;
}

/** A problem or note shown at the top of a group. */
export interface SettingsIssue {
  /** Severity. */
  level: "error" | "warning" | "info";
  /** What is wrong and what to do. */
  message: string;
  /** Field it concerns. */
  field?: string;
}

/** What a group's static `validate` method receives. */
export interface SettingsValidationContext extends SettingsGroupState {
  /** Another group's state, by registered name or class. */
  group(type: string | Function): SettingsGroupState | null;
}

/** A class decorated with {@link projectSettings}, optionally with a static `validate`. */
type SettingsClass = Function & { validate?: (context: SettingsValidationContext) => SettingsIssue[] };

/** One declared group. */
export interface SettingsDeclaration {
  /** The class. */
  readonly ctor: SettingsClass;
  /** Title. */
  readonly title: string;
  /** Options. */
  readonly options: ProjectSettingsOptions;
}

/** Declared groups, by class. Hotload adds the new class; {@link ProjectSettings.declarations} drops retired ones. */
const declarations = new Map<Function, SettingsDeclaration>();

/** Declared export targets, by id. */
const targets = new Map<string, SettingsTarget>();

/** Loaded instances, by registered name. */
const instances = new Map<string, object>();

/** `BillingSettings` -> `billing`. */
function defaultFileName(className: string): string {
  return className.replace(/Settings$/, "").replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase() || "settings";
}

/** RegExp to JSON. */
function patternJson(pattern: RegExp): PatternJson {
  return { source: pattern.source, flags: pattern.flags.replace(/[gy]/g, "") };
}

/** "fieldOfView" -> "Field Of View". */
function titleCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
}

/** Read a dotted key from nested JSON. */
export function getSettingsPath(json: unknown, key: string): unknown {
  let node = json;
  for (const part of key.split(".")) {
    if (!node || typeof node !== "object" || Array.isArray(node))
      return undefined;

    node = (node as Record<string, unknown>)[part];
  }

  return node;
}

/** The field kind from its options and default. */
function fieldKind(property: PropertyInfo, value: unknown): PropertyKind {
  const options = property.options;
  if (options.kind)
    return options.kind;

  if (options.enum)
    return "enum";

  if (Array.isArray(value))
    return "array";

  switch (typeof value) {
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "string":
      return "string";
    default:
      return "json";
  }
}

/** A default value in JSON form. */
function jsonDefault(value: unknown): unknown {
  if (value === undefined)
    return null;

  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

/** Describe one field. */
function describeField(property: PropertyInfo, instance: Record<string, unknown>): SettingsFieldSchema {
  const options = property.options;
  const value = instance[property.name];
  const kind = fieldKind(property, value);
  const env: Record<string, string[]> = {};
  for (const [target, names] of Object.entries(options.env ?? {}))
    env[target] = typeof names === "string" ? [names] : [...names];

  const of = typeof options.of === "string" ? options.of : options.of?.kind;
  const choices = options.enum
    ? Object.entries(options.enum).filter(([key]) => Number.isNaN(Number(key))).map(([label, v]) => ({ label, value: v }))
    : undefined;

  return {
    name: property.name,
    key: property.serializedName,
    title: options.title ?? titleCase(property.name),
    description: options.description,
    group: options.group,
    kind,
    of: kind === "array" ? of ?? "string" : undefined,
    choices,
    resource: options.resource,
    default: options.secret ? "" : jsonDefault(value),
    secret: !!options.secret,
    readOnly: !!options.readOnly,
    transient: !!options.noSerialize,
    textArea: !!options.textArea,
    advanced: !!options.advanced,
    placeholder: options.placeholder,
    range: options.range ? { ...options.range } : undefined,
    env,
    pattern: options.pattern ? patternJson(options.pattern) : undefined,
    patternMessage: options.patternMessage,
    badges: (options.badges ?? []).map((b) => ({ pattern: patternJson(b.pattern), label: b.label, tone: b.tone })),
    generate: options.generate,
    rotateWarning: options.rotateWarning,
    keepPublicKeyIn: options.keepPublicKeyIn,
  };
}

/** Describe one target. */
function describeTarget(target: SettingsTarget): SettingsTargetSchema {
  return {
    id: target.id,
    title: target.title,
    fileName: target.fileName,
    description: target.description,
    secrets: target.secrets ?? true,
    constants: { ...(target.constants ?? {}) },
    profiles: Object.entries(target.profiles ?? {}).map(([id, p]) => ({ id, title: p.title, constants: { ...(p.constants ?? {}) } })),
    local: target.local ? { label: target.local.label, path: target.local.path, profile: target.local.profile ?? "production" } : undefined,
    header: target.header,
  };
}

/** Whether a non-empty value matches a pattern; values of other types pass. */
function matches(pattern: PatternJson | RegExp, value: unknown): boolean {
  if (typeof value !== "string" || value === "")
    return true;

  const regex = pattern instanceof RegExp ? pattern : new RegExp(pattern.source, pattern.flags);
  return regex.test(value);
}

/**
 * Project settings (engine `ProjectSettings`): typed groups of project-wide configuration declared in code with
 * {@link projectSettings}, edited in the editor's Project Settings window. Public values are stored in the project
 * (see {@link ProjectSettingsOptions.file}); fields marked `secret` live only in the editor's per-user secret store
 * and reach services through exported environment files, so at runtime a secret field always holds its default.
 */
export class ProjectSettings {
  /** Record a group. Called by {@link projectSettings}. */
  static declare(ctor: Function, title: string, options: ProjectSettingsOptions): void {
    declarations.set(ctor, { ctor: ctor as SettingsClass, title, options });
  }

  /** Declare an environment file the editor can export (`env` mappings name its id). Re-declaring replaces it. */
  static defineTarget(target: SettingsTarget): void {
    targets.set(target.id, target);
  }

  /** Every live group: classes replaced by hotload are skipped, and each registered name appears once. */
  static declarations(): SettingsDeclaration[] {
    const byName = new Map<string, SettingsDeclaration>();
    for (const declaration of declarations.values()) {
      const info = TypeLibrary.get(declaration.ctor);
      if (!info || TypeLibrary.isRetired(declaration.ctor) || info.ctor !== declaration.ctor)
        continue;

      byName.set(info.name, declaration);
    }

    return [...byName.values()];
  }

  /** The declaration for a registered name or class. */
  static declaration(type: string | Function): SettingsDeclaration | undefined {
    const name = typeof type === "string" ? TypeLibrary.get(type)?.name : TypeLibrary.nameOf(type);
    return ProjectSettings.declarations().find((d) => TypeLibrary.nameOf(d.ctor) === name);
  }

  /** The schema of one group. Throws when its class is not registered. */
  static describeGroup(declaration: SettingsDeclaration): SettingsGroupSchema {
    const info = TypeLibrary.get(declaration.ctor);
    if (!info)
      throw new Error(`@projectSettings("${declaration.title}") class ${declaration.ctor.name} needs @register("Namespace.Name")`);

    const instance = new (declaration.ctor as new () => Record<string, unknown>)();
    const { options } = declaration;
    return {
      type: info.name,
      title: declaration.title,
      icon: options.icon ?? "tune",
      category: options.category ?? "Game",
      order: options.order ?? 100,
      description: options.description,
      file: options.file ?? `ProjectSettings/${defaultFileName(info.className)}.json`,
      fields: TypeLibrary.getProperties(declaration.ctor).filter((p) => !p.options.hide).map((p) => describeField(p, instance)),
      tests: (options.tests ?? []).map((t) => ({ ...t, headers: t.headers ? { ...t.headers } : undefined, requires: t.requires ? [...t.requires] : undefined })),
    };
  }

  /** Every group and target, as JSON the editor backend stores and exports from. */
  static describe(): SettingsSchema {
    const groups: SettingsGroupSchema[] = [];
    for (const declaration of ProjectSettings.declarations()) {
      try {
        groups.push(ProjectSettings.describeGroup(declaration));
      } catch (error) {
        Log.error(`Project settings group ${declaration.title} could not be described`, error);
      }
    }

    groups.sort((a, b) => (a.category === b.category ? a.order - b.order || a.title.localeCompare(b.title) : a.category === "Engine" ? -1 : b.category === "Engine" ? 1 : a.category.localeCompare(b.category)));
    return { version: 1, groups, targets: [...targets.values()].map(describeTarget) };
  }

  /** An instance with the defaults and `json`'s stored values (secret and transient fields keep their defaults). */
  static fromJson<T extends object>(ctor: new () => T, json: unknown): T {
    const instance = new ctor();
    for (const property of TypeLibrary.getProperties(ctor)) {
      if (property.options.secret || property.options.noSerialize)
        continue;

      const value = getSettingsPath(json, property.serializedName);
      const current = (instance as Record<string, unknown>)[property.name];
      if (value === undefined || value === null)
        continue;

      if (typeof current === "number" && typeof value === "number")
        (instance as Record<string, unknown>)[property.name] = value;
      else if (typeof current === "boolean" && typeof value === "boolean")
        (instance as Record<string, unknown>)[property.name] = value;
      else if (typeof current === "string" && typeof value === "string")
        (instance as Record<string, unknown>)[property.name] = value;
      else if (Array.isArray(current) && Array.isArray(value))
        (instance as Record<string, unknown>)[property.name] = [...value];
      else if (current === null || current === undefined || typeof current === typeof value)
        (instance as Record<string, unknown>)[property.name] = value;
    }

    return instance;
  }

  /** The loaded values of a group: defaults until {@link apply} or {@link load} ran for it. */
  static get<T extends object>(ctor: new () => T): T {
    const name = TypeLibrary.nameOf(ctor) ?? ctor.name;
    let instance = instances.get(name) as T | undefined;
    if (!instance || !(instance instanceof ctor)) {
      instance = new ctor();
      instances.set(name, instance);
    }

    return instance;
  }

  /** Make `json` the group's loaded values. */
  static apply<T extends object>(ctor: new () => T, json: unknown): T {
    const instance = ProjectSettings.fromJson(ctor, json);
    instances.set(TypeLibrary.nameOf(ctor) ?? ctor.name, instance);
    return instance;
  }

  /** The asset path of a group stored under `$assets/`, or null for other storage. */
  static assetPath(ctor: Function): string | null {
    const file = declarations.get(ctor)?.options.file;
    return file?.startsWith("$assets/") ? file.slice("$assets/".length) : null;
  }

  /**
   * Load a group stored in the assets folder (`file: "$assets/config/physics.json"`) through the asset provider -
   * synchronously where the provider can (dedicated server) - and make it current. Missing files keep the defaults.
   */
  static async load<T extends object>(ctor: new () => T): Promise<T> {
    const path = ProjectSettings.assetPath(ctor);
    const provider = ResourceLibrary.provider;
    if (!path || !provider)
      return ProjectSettings.get(ctor);

    // A published build lists every file it ships: a group never saved has no file there, and asking would only 404.
    if (!provider.readTextSync)
      await ResourceLibrary.ensureManifest();
    if (ResourceLibrary.isUnlisted(path))
      return ProjectSettings.get(ctor);

    try {
      const text = provider.readTextSync ? provider.readTextSync(path) : await provider.readText(path);
      if (text)
        return ProjectSettings.apply(ctor, JSON.parse(text));
    } catch {
      // No file yet: the declared defaults apply.
    }

    return ProjectSettings.get(ctor);
  }

  /**
   * Problems with a group's values: non-empty values that miss their field's pattern, secrets the backend reported
   * as malformed, then whatever the class's static `validate(context)` adds (cross-field and cross-group rules).
   */
  static validate(schema: SettingsGroupSchema, context: SettingsValidationContext): SettingsIssue[] {
    const issues: SettingsIssue[] = [];
    for (const field of schema.fields) {
      if (field.secret) {
        if (context.secrets[field.name]?.valid === false)
          issues.push({ level: "error", field: field.name, message: `${field.title}: ${field.patternMessage ?? "unexpected format"}` });

        continue;
      }

      if (!field.pattern)
        continue;

      const value = context.values[field.name];
      const items = Array.isArray(value) ? value : [value];
      const bad = items.find((item) => !matches(field.pattern!, item));
      if (bad !== undefined)
        issues.push({ level: "error", field: field.name, message: `${field.title}: ${field.patternMessage ?? `"${String(bad)}" has an unexpected format`}` });
    }

    const declaration = ProjectSettings.declaration(schema.type);
    try {
      issues.push(...(declaration?.ctor.validate?.(context) ?? []));
    } catch (error) {
      Log.warning(`${schema.title} validation failed`, error);
    }

    return issues;
  }

  /** The first badge a value matches, if any. */
  static badgeFor(field: SettingsFieldSchema, value: unknown): SettingsFieldSchema["badges"][number] | undefined {
    if (typeof value !== "string" || !value)
      return undefined;

    return field.badges.find((b) => new RegExp(b.pattern.source, b.pattern.flags).test(value));
  }
}

/**
 * Declare a project settings group (engine `ProjectSettings` config data): `@property` fields are its settings,
 * `@property({ secret: true })` keeps a field out of the project in the editor's per-user secret store, and
 * `@property({ env: { backend: "NAME" } })` exports it as an environment variable. The class also needs
 * `@register("Namespace.Name")`; a static `validate(context)` method adds cross-field warnings.
 *
 * ```ts
 * @projectSettings("Billing", { icon: "credit_card" })
 * @register("Vast.BillingSettings")
 * export class BillingSettings {
 *   @property({ title: "Secret Key", secret: true, env: { backend: "STRIPE_SECRET_KEY" } })
 *   secretKey = "";
 * }
 * ```
 */
export function projectSettings(title: string, options: ProjectSettingsOptions = {}) {
  return function <T extends Function>(value: T, _context: ClassDecoratorContext): void {
    ProjectSettings.declare(value, title, options);
  };
}
