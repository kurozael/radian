import "./polyfills.ts";

/**
 * How a `@property` value is edited and serialized. Most kinds are inferred from the default value
 * (numbers, strings, booleans, Vector3, Color, ...); declare the kind explicitly when the default is
 * null or ambiguous (resources, object references, enums, arrays).
 */
export type PropertyKind =
  | "number"
  | "int"
  | "boolean"
  | "string"
  | "vector2"
  | "vector3"
  | "rotation"
  | "angles"
  | "color"
  | "enum"
  | "flags"
  | "resource"
  | "gameobject"
  | "component"
  | "type"
  | "tags"
  | "array"
  | "object"
  | "json"
  | "value";

/**
 * JSON codec for `kind: "value"`: an engine value type that engine writes with its own converter
 * (ParticleFloat, Gradient, Curve...), so it reads and writes its exact engine JSON form.
 */
export interface ValueCodec {
  /** Parse the engine JSON form. `current` is the property's present value. */
  read(json: unknown, current: unknown): unknown;
  /** Write the engine JSON form. */
  write(value: unknown): unknown;
}

/** Options for {@link property}. Every field is optional. */
export interface PropertyOptions {
  kind?: PropertyKind;
  /** Resource kind for `kind: "resource"`: "model", "material", "texture", "sound", "prefab", "scene" or a GameResource extension. */
  resource?: string;
  /** TypeScript enum object for `kind: "enum"` / `"flags"`. */
  enum?: Record<string, string | number>;
  /** Element description for `kind: "array"`. */
  of?: PropertyOptions | PropertyKind;
  /** Base class for `kind: "component"` / `"type"` pickers. */
  baseType?: abstract new (...args: never[]) => unknown;
  /** Name in serialized JSON. Defaults to the property name with its first letter upper-cased. */
  serializedName?: string;
  title?: string;
  group?: string;
  description?: string;
  range?: { min: number; max: number; step?: number };
  /** Serialized but not shown in the inspector. */
  hide?: boolean;
  readOnly?: boolean;
  textArea?: boolean;
  /** Project settings: list the field under the group's collapsed Advanced section (it has a sensible default). */
  advanced?: boolean;
  /** Never written to disk (runtime-only state shown in the inspector). */
  noSerialize?: boolean;
  /** Reads and writes `kind: "value"` properties. */
  codec?: ValueCodec;
  /**
   * Only written when the loaded JSON had the key or the value differs from the default: for properties a newer
   * Engine added, so files saved by older versions re-save byte-for-byte.
   */
  optional?: boolean;
  /**
   * A credential (API key, signing key, password). Never serialized with its object or written into project files;
   * editors show it masked. Project settings keep it in the editor's per-user secret store, outside the project.
   */
  secret?: boolean;
  /** Hint text shown in an empty text field. */
  placeholder?: string;
  /** A non-empty string value (each element, for arrays) must match this, e.g. `/^sk_(test|live)_/`. */
  pattern?: RegExp;
  /** Shown when the value does not match {@link pattern}. */
  patternMessage?: string;
  /** Short labels shown next to a value that matches, such as a Stripe key's Test or Live mode. */
  badges?: readonly ValueBadge[];
  /**
   * Environment variables a project setting is exported as, per export target: `{ backend: "STRIPE_SECRET_KEY" }`.
   * A `target:profile` key replaces the target's variable for that profile only (`"backend:local"`).
   */
  env?: Readonly<Record<string, string | readonly string[]>>;
  /** How the editor's Generate button makes a new value for a secret. */
  generate?: SecretGenerator;
  /** Shown before Generate replaces a value that is already set: what rotating it breaks. */
  rotateWarning?: string;
  /** With `generate: "ed25519"`: the field that receives the replaced key's public key (SPKI PEM) on rotation. */
  keepPublicKeyIn?: string;
}

/** A label shown next to a value matching {@link pattern}. */
export interface ValueBadge {
  /** Values this badge applies to. */
  pattern: RegExp;
  /** Text, e.g. "Live". */
  label: string;
  /** Colour: `ok` green, `warn` amber, `danger` red, `info` neutral. */
  tone: "ok" | "warn" | "danger" | "info";
}

/**
 * A secret generator: `"ed25519"` makes an Ed25519 private key (PKCS8 PEM); `"ssh-ed25519"` an Ed25519 SSH key in
 * OpenSSH's format; `{ bytes, encoding }` makes that many random bytes, base64url or hex encoded.
 */
export type SecretGenerator = "ed25519" | "ssh-ed25519" | { bytes: number; encoding: "base64url" | "hex" };

/** A recorded `@property`. */
export interface PropertyInfo {
  /** The TypeScript member name. */
  readonly name: string;
  /** The JSON key (PascalCase, matching the engine files). */
  readonly serializedName: string;
  readonly options: PropertyOptions;
}

/** Display metadata for a registered type (engine `[Title]`, `[Icon]`, `[Category]`, `[Description]`). */
export interface TypeOptions {
  title?: string;
  icon?: string;
  category?: string;
  description?: string;
  /** Older names this type should still deserialize from. */
  aliases?: string[];
  /** Hide from "Add Component" style pickers. */
  hidden?: boolean;
  /** The class is abstract (C# `abstract`): {@link TypeDescription.isAbstract}, and it cannot be created. */
  abstract?: boolean;
}

/** A registered type. */
export interface TypeInfo {
  readonly name: string;
  readonly ctor: Function;
  readonly identity: number;
  readonly options: TypeOptions;
  /** Short name without namespace, e.g. `AsteroidView` for `Vast.AsteroidView`. */
  readonly className: string;
}

/** Options for {@link button} inspector actions. */
export interface ButtonOptions {
  /** Button label shown in the inspector (defaults to humanized method name). */
  title?: string;
  /** Material Symbols icon name shown beside the button label. */
  icon?: string;
  /** Tooltip text explaining what the action does. */
  description?: string;
  /** Optional property group to place the button under. */
  group?: string;
}

/** A recorded `@button` method on a component. */
export interface ButtonInfo {
  /** The TypeScript method name. */
  readonly name: string;
  readonly options: ButtonOptions;
}

const PROPERTIES = Symbol("vast.properties");
const BUTTONS = Symbol("vast.buttons");

type AnyClass = abstract new (...args: never[]) => unknown;

/**
 * A `@property` of a registered type, with access to its value (engine `PropertyDescription`, for the members the
 * engine records: serialized properties).
 */
export class PropertyDescription {
  /** Describe a recorded property. */
  constructor(readonly info: PropertyInfo, readonly typeDescription: TypeDescription) {}

  /** The TypeScript member name. */
  get name(): string {
    return this.info.name;
  }

  /** The serialized (C#) name. */
  get serializedName(): string {
    return this.info.serializedName;
  }

  /** The inspector title. */
  get title(): string {
    return this.info.options.title ?? this.info.serializedName;
  }

  /** The description shown in tooltips. */
  get description(): string {
    return this.info.options.description ?? "";
  }

  /** The inspector group. */
  get group(): string {
    return this.info.options.group ?? "";
  }

  /**
   * Stable identity of this member on the wire (engine `MemberDescription.Identity`): a hash of the describing
   * type's full name and the member name. {@link TypeLibraryImpl.getMemberByIdent} resolves it back.
   */
  get identity(): number {
    return stableHash(`${this.typeDescription.name}.${this.info.name}`);
  }

  /** Read the value from an instance. */
  getValue(target: object): unknown {
    return (target as Record<string, unknown>)[this.info.name];
  }

  /** Write the value on an instance. */
  setValue(target: object, value: unknown): void {
    (target as Record<string, unknown>)[this.info.name] = value;
  }
}

/**
 * A registered type (engine `TypeDescription`): its name, identity, display metadata and class, plus creating
 * instances and walking its serialized properties. {@link TypeLibrary} hands these out.
 */
export class TypeDescription implements TypeInfo {
  /** Describe a registered class. */
  constructor(
    readonly name: string,
    readonly ctor: Function,
    readonly identity: number,
    readonly options: TypeOptions,
    readonly className: string,
  ) {}

  /** The class (engine `TargetType`, a `System.Type`). */
  get targetType(): Function {
    return this.ctor;
  }

  /** The full registered name, e.g. `Vast.ShipHull`. */
  get fullName(): string {
    return this.name;
  }

  /** The display title (engine `[Title]`), or the class name. */
  get title(): string {
    return this.options.title ?? this.className;
  }

  /** The description (engine `[Description]`). */
  get description(): string {
    return this.options.description ?? "";
  }

  /** The icon (engine `[Icon]`). */
  get icon(): string {
    return this.options.icon ?? "";
  }

  /** The category (engine `[Category]`, `Group`). */
  get group(): string {
    return this.options.category ?? "";
  }

  /** Whether the class is abstract: registered with `abstract: true` (the porting tool marks C# abstract classes). */
  get isAbstract(): boolean {
    return this.options.abstract === true;
  }

  /**
   * Whether the type is an open generic type. TypeScript erases type parameters and the porting tool registers
   * only concrete classes, so a registered type never is.
   */
  get isGenericType(): boolean {
    return false;
  }

  /** The registered base class, or null. */
  get baseType(): TypeDescription | null {
    for (let base = Object.getPrototypeOf(this.ctor) as Function | null; base && base !== Function.prototype; base = Object.getPrototypeOf(base) as Function | null) {
      const info = TypeLibrary.getType(base);
      if (info)
        return info;
    }

    return null;
  }

  /** Whether this type is `type` or derives from it. */
  isAssignableTo(type: Function | TypeDescription): boolean {
    const target = type instanceof TypeDescription ? type.ctor : type;
    return target === this.ctor || (target as { prototype?: object }).prototype?.isPrototypeOf(this.ctor.prototype) === true;
  }

  /** The `@property` members, base class first. */
  get properties(): PropertyDescription[] {
    return TypeLibrary.getProperties(this.ctor).map((p) => new PropertyDescription(p, this));
  }

  /** A property by member or serialized name, or null. */
  getProperty(name: string): PropertyDescription | null {
    const info = TypeLibrary.findProperty(this.ctor, name);
    return info ? new PropertyDescription(info, this) : null;
  }

  /** A new instance (engine `TypeDescription.Create<T>`). Throws for abstract types. */
  create<T = unknown>(...args: unknown[]): T {
    if (this.isAbstract)
      throw new Error(`${this.name} is abstract`);

    return new (this.ctor as new (...a: unknown[]) => T)(...args);
  }

  /** The full name. */
  toString(): string {
    return this.name;
  }
}

/**
 * A type as {@link TypeLibrary.create} takes it: a class, a registered name or a description. A named alias (not
 * the union spelled out) so ported `TypeLibrary.Create<T>( type )` calls keep `T` as a type argument.
 */
export type TypeReference = Function | string | TypeDescription | null | undefined;

/** 32-bit FNV-1a. Used for stable type and method identities on the wire. */
export function stableHash(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }

  return hash >>> 0;
}

function defaultSerializedName(name: string): string {
  return name.length ? name[0].toUpperCase() + name.slice(1) : name;
}

function ownProperties(metadata: DecoratorMetadataObject): PropertyInfo[] {
  if (!Object.hasOwn(metadata, PROPERTIES))
    (metadata as Record<symbol, unknown>)[PROPERTIES] = [];

  return (metadata as Record<symbol, PropertyInfo[]>)[PROPERTIES];
}

function ownButtons(metadata: DecoratorMetadataObject): ButtonInfo[] {
  if (!Object.hasOwn(metadata, BUTTONS))
    (metadata as Record<symbol, unknown>)[BUTTONS] = [];

  return (metadata as Record<symbol, ButtonInfo[]>)[BUTTONS];
}

/** A registered name whose class was replaced by a newer definition of the same name (code hotload). */
export interface TypeReplacement {
  /** The registered full name. */
  readonly name: string;
  /** The class that was registered before. */
  readonly previous: Function;
  /** The class now registered under the name. */
  readonly current: Function;
}

/** Registrations since the last {@link TypeLibraryImpl.takeChanges} call, consumed by `Hotload.apply`. */
export interface TypeChanges {
  /** Names re-registered with a different class. */
  readonly replaced: TypeReplacement[];
  /** Names registered for the first time. */
  readonly added: TypeInfo[];
}

class TypeLibraryImpl {
  private readonly byName = new Map<string, TypeDescription>();
  private readonly byCtor = new Map<Function, TypeDescription>();
  private readonly byIdentity = new Map<number, TypeDescription>();
  private readonly byShortName = new Map<string, TypeDescription[]>();
  private readonly derivedCache = new Map<Function, TypeDescription[]>();
  private readonly propertyCache = new Map<Function, PropertyInfo[]>();
  private readonly buttonCache = new Map<Function, ButtonInfo[]>();
  /**
   * Per class: property by name and serialized name, exact spelling and lower-cased, for {@link findProperty}.
   * Deserializing a component looks up every JSON key; scanning the property list with two `toLowerCase` calls
   * per property made that quadratic (a ParticleEffect has ~60 properties) and allocation-heavy.
   */
  private readonly propertyLookupCache = new Map<Function, Map<string, PropertyInfo>>();
  /** Classes replaced by a re-registration, mapped to the lower-cased name they were registered under. */
  private readonly retired = new Map<Function, string>();
  /** Every registered type's properties by {@link PropertyDescription.identity}, built on the first lookup after a registration. */
  private memberIndex: Map<number, PropertyDescription> | null = null;
  /** Re-registrations waiting for {@link takeChanges}. */
  private replaced: TypeReplacement[] = [];
  /** First registrations waiting for {@link takeChanges}. */
  private added: TypeInfo[] = [];

  /**
   * Register a class under its full (namespaced) name. Re-registering a name with a different class
   * replaces the entry and records the swap so `Hotload.apply` can migrate live instances (engine hotload).
   */
  register(ctor: Function, name: string, options: TypeOptions = {}): TypeDescription {
    const identity = stableHash(name);
    const existing = this.byIdentity.get(identity);
    if (existing && existing.name !== name)
      throw new Error(`Type identity collision between ${existing.name} and ${name}`);

    const className = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : name;
    const info = new TypeDescription(name, ctor, identity, options, className);

    if (existing && existing.ctor !== ctor) {
      this.byCtor.delete(existing.ctor);
      this.retired.set(existing.ctor, name.toLowerCase());
      for (const [key, value] of this.byName)
        if (value === existing) this.byName.delete(key);

      this.replaced.push({ name, previous: existing.ctor, current: ctor });
    } else if (!existing) {
      this.added.push(info);
    }

    this.byName.set(name.toLowerCase(), info);
    for (const alias of options.aliases ?? [])
      this.byName.set(alias.toLowerCase(), info);

    this.byCtor.set(ctor, info);
    this.byIdentity.set(identity, info);

    const short = className.toLowerCase();
    const list = (this.byShortName.get(short) ?? []).filter((t) => t.name !== name);
    list.push(info);
    this.byShortName.set(short, list);

    this.derivedCache.clear();
    this.propertyCache.clear();
    this.buttonCache.clear();
    this.propertyLookupCache.clear();
    this.memberIndex = null;
    return info;
  }

  /** Look up by full name, alias, unique short name, class or identity. */
  get(key: string | Function | number | null | undefined): TypeDescription | undefined {
    if (key == null)
      return undefined;

    if (typeof key === "function") {
      const current = this.byCtor.get(key);
      if (current)
        return current;

      // An instance of a class replaced by hotload still resolves to its registered name.
      const retiredName = this.retired.get(key);
      return retiredName ? this.byName.get(retiredName) : undefined;
    }

    if (typeof key === "number")
      return this.byIdentity.get(key);

    const lower = key.toLowerCase();
    const exact = this.byName.get(lower);
    if (exact)
      return exact;

    const short = this.byShortName.get(lower.includes(".") ? lower.slice(lower.lastIndexOf(".") + 1) : lower);
    return short?.length === 1 ? short[0] : undefined;
  }

  /** The registered name for a class or instance, or undefined when unregistered. */
  nameOf(target: Function | object): string | undefined {
    const ctor = typeof target === "function" ? target : target.constructor;
    return this.get(ctor)?.name;
  }

  /** True when `ctor` was registered once and has since been replaced by a newer class of the same name. */
  isRetired(ctor: Function): boolean {
    return this.retired.has(ctor);
  }

  /** @internal Take (and clear) the registrations recorded since the last call. Used by `Hotload.apply`. */
  takeChanges(): TypeChanges {
    const changes: TypeChanges = { replaced: this.replaced, added: this.added };
    this.replaced = [];
    this.added = [];
    return changes;
  }

  /** @internal Whether registrations are waiting for {@link takeChanges}. */
  get hasChanges(): boolean {
    return this.replaced.length > 0;
  }

  /**
   * A registered type by class, full or unique short name, or identity, or null (engine `TypeLibrary.GetType`; an
   * instance's class is `value.constructor`).
   */
  getType(key: Function | string | number | null | undefined): TypeDescription | null {
    return this.get(key) ?? null;
  }

  /** A registered type by identity (engine `TypeLibrary.GetTypeByIdent`), or null. */
  getTypeByIdent(identity: number): TypeDescription | null {
    return this.byIdentity.get(identity) ?? null;
  }

  /**
   * A member of a registered type by its {@link PropertyDescription.identity} (engine `TypeLibrary.GetMemberByIdent`),
   * or null. The engine describes `@property` members, so this resolves a property as described from any registered
   * type that has it. The index is built on the first lookup after a registration.
   */
  getMemberByIdent(identity: number): PropertyDescription | null {
    let index = this.memberIndex;
    if (!index) {
      index = new Map();
      for (const type of this.byCtor.values())
        for (const property of type.properties)
          index.set(property.identity, property);

      this.memberIndex = index;
    }

    return index.get(identity) ?? null;
  }

  /** Every registered type assignable to `base` (including `base` itself when registered). */
  getTypes(base: AnyClass): TypeDescription[] {
    let cached = this.derivedCache.get(base);
    if (!cached) {
      cached = [];
      for (const info of this.byCtor.values())
        if (info.ctor === base || base.prototype?.isPrototypeOf(info.ctor.prototype))
          cached.push(info);

      this.derivedCache.set(base, cached);
    }

    return cached;
  }

  /**
   * Construct a registered type by name, class or description (engine `TypeLibrary.Create<T>( type )`), or null when
   * it is not registered or is abstract. `T` is only the result type: `TypeLibrary.create<BaseItem>(itemType)`.
   */
  create<T = unknown>(type: TypeReference, ...args: unknown[]): T | null {
    const info = type instanceof TypeDescription ? type : this.get(type);
    if (!info || info.isAbstract)
      return null;

    return new (info.ctor as new (...a: unknown[]) => T)(...args);
  }

  /** Every `@property` on a class, base-class members first. */
  getProperties(ctor: Function): PropertyInfo[] {
    let cached = this.propertyCache.get(ctor);
    if (cached)
      return cached;

    const chain: PropertyInfo[][] = [];
    let meta = (ctor as { [Symbol.metadata]?: DecoratorMetadataObject })[Symbol.metadata] ?? null;
    while (meta) {
      if (Object.hasOwn(meta, PROPERTIES))
        chain.unshift((meta as Record<symbol, PropertyInfo[]>)[PROPERTIES]);

      meta = Object.getPrototypeOf(meta);
    }

    const seen = new Map<string, PropertyInfo>();
    for (const list of chain)
      for (const p of list)
        seen.set(p.name, p);

    cached = [...seen.values()];
    this.propertyCache.set(ctor, cached);
    return cached;
  }

  /** Every `@button` method on a class, base-class members first. */
  getButtons(ctor: Function): ButtonInfo[] {
    let cached = this.buttonCache.get(ctor);
    if (cached)
      return cached;

    const chain: ButtonInfo[][] = [];
    let meta = (ctor as { [Symbol.metadata]?: DecoratorMetadataObject })[Symbol.metadata] ?? null;
    while (meta) {
      if (Object.hasOwn(meta, BUTTONS))
        chain.unshift((meta as Record<symbol, ButtonInfo[]>)[BUTTONS]);

      meta = Object.getPrototypeOf(meta);
    }

    const seen = new Map<string, ButtonInfo>();
    for (const list of chain)
      for (const b of list)
        seen.set(b.name, b);

    cached = [...seen.values()];
    this.buttonCache.set(ctor, cached);
    return cached;
  }

  /** Find a property by TS name or serialized name, case-insensitively. */
  findProperty(ctor: Function, name: string): PropertyInfo | undefined {
    let lookup = this.propertyLookupCache.get(ctor);
    if (!lookup) {
      // Lower-cased keys first, in property order so the first match wins (the old linear scan's rule); then the
      // exact spellings, each pointing at what its lower-cased form resolves to, so they always agree.
      lookup = new Map();
      const properties = this.getProperties(ctor);
      for (const p of properties) {
        for (const key of [p.name.toLowerCase(), p.serializedName.toLowerCase()])
          if (!lookup.has(key))
            lookup.set(key, p);
      }

      for (const p of properties) {
        for (const key of [p.name, p.serializedName])
          if (!lookup.has(key))
            lookup.set(key, lookup.get(key.toLowerCase())!);
      }

      this.propertyLookupCache.set(ctor, lookup);
    }

    return lookup.get(name) ?? lookup.get(name.toLowerCase());
  }

  /** All registered types (for editor pickers). */
  all(): Iterable<TypeDescription> {
    return this.byCtor.values();
  }
}

/** Process-wide type registry (engine `TypeLibrary`). */
export const TypeLibrary = new TypeLibraryImpl();

/**
 * Register a class with the TypeLibrary under its C# full name so prefabs, scenes, saves and network
 * messages can find it: `@register("Vast.AsteroidView")`. Names must be explicit because production
 * builds minify class names.
 */
export function register(name: string, options?: TypeOptions) {
  return function <T extends Function>(value: T, _context: ClassDecoratorContext): void {
    TypeLibrary.register(value, name, options);
  };
}

type PropertyArg = PropertyOptions | PropertyKind | AnyClass | undefined;

/** Classes that map to a property kind when passed as `@property(Vector3)`. */
const classKinds = new Map<Function, PropertyOptions>();

/** Teach `@property(SomeClass)` what kind a class is. Called by engine value/resource types. */
export function registerPropertyClass(ctor: Function, options: PropertyOptions): void {
  classKinds.set(ctor, options);
}

function normalizeArg(arg: PropertyArg): PropertyOptions {
  if (arg === undefined)
    return {};

  if (typeof arg === "string")
    return { kind: arg };

  if (typeof arg === "function") {
    const known = classKinds.get(arg);
    if (known)
      return { ...known };

    return { kind: "type", baseType: arg };
  }

  return arg;
}

function isDecoratorContext(value: unknown): value is DecoratorContext {
  return typeof value === "object" && value !== null && "kind" in value && "metadata" in value;
}

function recordProperty(context: DecoratorContext, options: PropertyOptions): void {
  if (context.kind === "class" || context.kind === "method")
    throw new Error("@property can only decorate fields, accessors, getters or setters");

  const name = String(context.name);
  const list = ownProperties(context.metadata);
  if (list.some((p) => p.name === name))
    return;

  list.push({ name, serializedName: options.serializedName ?? defaultSerializedName(name), options });
}

/**
 * Mark a member as an editable, serialized property (engine `[Property]`). Usable bare (`@property`),
 * with options (`@property({ range: { min: 0, max: 1 } })`), a kind (`@property("int")`) or a value
 * class (`@property(Model)`).
 */
export function property(value: undefined | ClassAccessorDecoratorTarget<unknown, unknown>, context: DecoratorContext): void;
export function property(arg?: PropertyArg): (value: unknown, context: DecoratorContext) => void;
export function property(arg?: unknown, context?: unknown): unknown {
  if (isDecoratorContext(context)) {
    recordProperty(context, {});
    return undefined;
  }

  const options = normalizeArg(arg as PropertyArg);
  return (_value: unknown, ctx: DecoratorContext) => recordProperty(ctx, options);
}

function recordButton(context: DecoratorContext, options: ButtonOptions): void {
  if (context.kind !== "method")
    throw new Error("@button can only decorate methods");

  const name = String(context.name);
  const list = ownButtons(context.metadata);
  if (list.some((b) => b.name === name))
    return;

  list.push({ name, options });
}

/**
 * Mark a parameterless component method as a clickable button in the editor inspector (engine `[Button]`).
 * Usable bare (`@button`), with a label (`@button("Reset Bounds")`) or with {@link ButtonOptions}.
 */
export function button(value: (...args: never[]) => unknown, context: ClassMethodDecoratorContext): void;
export function button(arg?: string | ButtonOptions): (value: (...args: never[]) => unknown, context: ClassMethodDecoratorContext) => void;
export function button(arg?: unknown, context?: unknown): unknown {
  if (isDecoratorContext(context)) {
    recordButton(context, {});
    return undefined;
  }

  const options: ButtonOptions = typeof arg === "string" ? { title: arg } : (arg as ButtonOptions | undefined) ?? {};
  return (_value: unknown, ctx: DecoratorContext) => recordButton(ctx, options);
}
