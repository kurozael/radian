import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { SecretState, SettingsFieldSchema, SettingsGroupSchema, SettingsSchema } from "@radianengine/engine";
import { planEnv, renderEnv, type EnvPlan } from "./env-file.ts";
import { ed25519PublicInfo, generateSecret, looksLikeCredential, secretState } from "./secrets.ts";
import { ensurePrivateDir, projectUserDir, readJsonFile, writeFileAtomic } from "./user-files.ts";

/** What a {@link SettingsStore} works on. */
export interface SettingsStoreOptions {
  /** Absolute project folder. */
  projectDir: string;
  /** Absolute project file (`$project`). */
  projectFile: string;
  /** Absolute assets folder (`$assets/`). */
  assetsDir: string;
  /** `org.ident`; per-user files are keyed by it. */
  fullIdent: string;
  /** Folders secrets must never be written into: the repository and the project. */
  protectedRoots: readonly string[];
  /** Per-user folder for this project (default `<editor config>/projects/<org.ident>`). */
  userDir?: string;
}

/** The secret store file: values by group type and field key. */
interface SecretFile {
  /** Marks the file's purpose for anyone who finds it. */
  format: "vast-editor-secrets";
  /** Format version. */
  version: 1;
  /** `org.ident`. */
  project: string;
  /** Values: group type -> field key -> value. */
  groups: Record<string, Record<string, string>>;
}

/** Per-user, non-secret preferences. */
interface LocalFile {
  /** Export targets' local file paths. */
  targets: Record<string, { path?: string }>;
}

/** One group as the settings window sees it. */
export interface GroupStateJson {
  /** Public values by field name (stored, or the default). */
  values: Record<string, unknown>;
  /** Secret states by field name: never the values. */
  secrets: Record<string, SecretState>;
  /** Where the public values live, relative to the project folder. */
  file: string;
  /** Whether that file exists. */
  exists: boolean;
  /** Secret fields whose value was found in the public file (removed on the next save). */
  leaked: string[];
}

/** Everything the settings window loads. */
export interface SettingsStateJson {
  /** Groups by type. */
  groups: Record<string, GroupStateJson>;
  /** Absolute secret store file. */
  secretsFile: string;
  /** Absolute per-user folder. */
  userDir: string;
  /** Local export paths by target id: the user's choice, else the declared default, resolved. */
  localPaths: Record<string, { path: string; exists: boolean; custom: boolean }>;
}

/** Changes to one group: public values and secrets (a string sets, null clears) by field name. */
export interface GroupChanges {
  /** Public values. */
  values?: Record<string, unknown>;
  /** Secrets. */
  secrets?: Record<string, string | null>;
}

/** A request the store refuses; the API answers 400 with its message. */
export class SettingsError extends Error {
  /** HTTP status to answer with. */
  readonly status: number;

  /** @param message What is wrong. @param status HTTP status. */
  constructor(message: string, status = 400) {
    super(message);
    this.name = "SettingsError";
    this.status = status;
  }
}

/** Read a dotted key. */
function getPath(json: unknown, key: string): unknown {
  let node = json;
  for (const part of key.split(".")) {
    if (!node || typeof node !== "object" || Array.isArray(node))
      return undefined;

    node = (node as Record<string, unknown>)[part];
  }

  return node;
}

/** Write a dotted key, creating objects on the way. */
function setPath(json: Record<string, unknown>, key: string, value: unknown): void {
  const parts = key.split(".");
  let node = json;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    if (!next || typeof next !== "object" || Array.isArray(next))
      node[part] = {};

    node = node[part] as Record<string, unknown>;
  }

  node[parts[parts.length - 1]] = value;
}

/** Remove a dotted key. */
function deletePath(json: Record<string, unknown>, key: string): boolean {
  const parts = key.split(".");
  const parent = parts.length > 1 ? getPath(json, parts.slice(0, -1).join(".")) : json;
  if (!parent || typeof parent !== "object" || !(parts[parts.length - 1] in (parent as object)))
    return false;

  delete (parent as Record<string, unknown>)[parts[parts.length - 1]];
  return true;
}

/** True when `file` is `folder` or inside it (case-insensitive on Windows). */
export function isInside(folder: string, file: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  const rel = relative(norm(folder), norm(file));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Check and coerce one public value against its field; throws {@link SettingsError}. */
function coerce(group: SettingsGroupSchema, field: SettingsFieldSchema, value: unknown): unknown {
  const fail = (what: string) => new SettingsError(`${group.title} > ${field.title} must be ${what}`);
  if (value === null || value === undefined)
    return field.default;

  switch (field.kind) {
    case "int":
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value))
        throw fail("a number");

      return field.kind === "int" ? Math.trunc(value) : value;
    }

    case "boolean":
      if (typeof value !== "boolean")
        throw fail("true or false");

      return value;

    case "enum":
      if (!field.choices?.some((c) => c.value === value))
        throw fail(`one of ${field.choices?.map((c) => c.label).join(", ")}`);

      return value;

    case "array":
      if (!Array.isArray(value) || !value.every((v) => typeof v === "string" || typeof v === "number"))
        throw fail("a list of text values");

      return value.map((v) => (typeof v === "string" ? v.trim() : v));

    case "string":
    case "resource":
      if (typeof value !== "string")
        throw fail("text");

      return field.textArea ? value.replace(/\r\n/g, "\n") : value.trim();

    default:
      return JSON.parse(JSON.stringify(value));
  }
}

/** Check the shape of a schema the browser sent, so a malformed one fails loudly instead of corrupting files. */
export function checkSchema(value: unknown): SettingsSchema {
  const schema = value as SettingsSchema;
  if (!schema || typeof schema !== "object" || schema.version !== 1 || !Array.isArray(schema.groups) || !Array.isArray(schema.targets))
    throw new SettingsError("Not a project settings schema");

  const types = new Set<string>();
  for (const group of schema.groups) {
    if (typeof group.type !== "string" || !group.type || typeof group.title !== "string" || typeof group.file !== "string" || !Array.isArray(group.fields))
      throw new SettingsError("A settings group is missing its type, title, file or fields");

    if (types.has(group.type))
      throw new SettingsError(`Settings group ${group.type} is declared twice`);

    types.add(group.type);
    const names = new Set<string>();
    for (const field of group.fields) {
      if (typeof field.name !== "string" || typeof field.key !== "string" || !field.key || typeof field.kind !== "string" || typeof field.secret !== "boolean" || !field.env || typeof field.env !== "object" || !Array.isArray(field.badges))
        throw new SettingsError(`A field of ${group.type} is malformed`);

      if (names.has(field.name))
        throw new SettingsError(`${group.type}.${field.name} is declared twice`);

      names.add(field.name);
    }
  }

  for (const target of schema.targets) {
    if (typeof target.id !== "string" || !/^[a-z0-9-]+$/.test(target.id) || typeof target.fileName !== "string" || basename(target.fileName) !== target.fileName)
      throw new SettingsError("An export target is malformed");
  }

  return schema;
}

/**
 * Project settings storage for the editor backend. Public values go to the files each group declares, inside the
 * project; secrets go to `<editor config>/projects/<org.ident>/secrets.json`, outside every repository, mode 600 where
 * the OS supports it. The browser only ever receives masked secrets (see {@link state}) unless it asks to reveal one.
 */
export class SettingsStore {
  /** The schema the editor's loaded code declares. */
  private current: SettingsSchema | null = null;

  /** Per-user folder. */
  readonly userDir: string;

  /** @param options Folders and ident. */
  constructor(readonly options: SettingsStoreOptions) {
    this.userDir = options.userDir ?? projectUserDir(options.fullIdent);
  }

  /** The secret store file. */
  get secretsFile(): string {
    return join(this.userDir, "secrets.json");
  }

  /** Per-user preferences file. */
  private get localFile(): string {
    return join(this.userDir, "local.json");
  }

  /** Cached schema, for publishing without an editor tab open. */
  private get schemaFile(): string {
    return join(this.userDir, "schema.json");
  }

  /** The schema: the latest the editor sent, else the cached copy, else null. */
  async schema(): Promise<SettingsSchema | null> {
    if (!this.current) {
      const cached = await readJsonFile<unknown>(this.schemaFile, null);
      try {
        this.current = cached ? checkSchema(cached) : null;
      } catch {
        this.current = null;
      }
    }

    return this.current;
  }

  /** The schema, or a 409 telling the editor to send it. */
  async requireSchema(): Promise<SettingsSchema> {
    const schema = await this.schema();
    if (!schema)
      throw new SettingsError("The editor has not sent the project's settings schema yet", 409);

    return schema;
  }

  /** Accept the schema from the editor's loaded code and cache it per user. */
  async setSchema(value: unknown): Promise<SettingsSchema> {
    const schema = checkSchema(value);
    for (const group of schema.groups)
      this.fileFor(group);

    this.current = schema;
    await ensurePrivateDir(this.userDir);
    await writeFileAtomic(this.schemaFile, `${JSON.stringify(schema, null, 2)}\n`);
    return schema;
  }

  /** A group by type. */
  async group(type: string): Promise<SettingsGroupSchema> {
    const group = (await this.requireSchema()).groups.find((g) => g.type === type);
    if (!group)
      throw new SettingsError(`Unknown settings group ${type}`, 404);

    return group;
  }

  /**
   * Absolute file of a group's public values. Always inside the project folder (or its assets folder), always JSON,
   * never inside the per-user folder.
   */
  fileFor(group: SettingsGroupSchema): string {
    const { projectDir, projectFile, assetsDir } = this.options;
    if (group.file === "$project")
      return projectFile;

    const file = group.file.startsWith("$assets/") ? resolve(assetsDir, group.file.slice("$assets/".length)) : resolve(projectDir, group.file);
    if (!file.toLowerCase().endsWith(".json") || !(isInside(projectDir, file) || isInside(assetsDir, file)) || isInside(this.userDir, file))
      throw new SettingsError(`${group.title} stores its settings at ${group.file}, outside the project or not a .json file`);

    return file;
  }

  /** A group's file, relative to the project folder, for display. */
  displayFile(group: SettingsGroupSchema): string {
    return relative(this.options.projectDir, this.fileFor(group)).split("\\").join("/");
  }

  /** The parsed public file of a group, or an empty object. */
  private async readPublicJson(group: SettingsGroupSchema): Promise<Record<string, unknown>> {
    const json = await readJsonFile<unknown>(this.fileFor(group), {});
    return json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
  }

  /** Public values by field name: stored values, else defaults. Secret fields are absent. */
  async publicValues(group: SettingsGroupSchema): Promise<Record<string, unknown>> {
    const json = await this.readPublicJson(group);
    const values: Record<string, unknown> = {};
    for (const field of group.fields) {
      if (field.secret)
        continue;

      const stored = field.transient ? undefined : getPath(json, field.key);
      values[field.name] = stored === undefined || stored === null ? field.default : stored;
    }

    return values;
  }

  /** The secret store. */
  private async readSecretFile(): Promise<SecretFile> {
    const file = await readJsonFile<Partial<SecretFile>>(this.secretsFile, {});
    return { format: "vast-editor-secrets", version: 1, project: this.options.fullIdent, groups: file.groups && typeof file.groups === "object" ? file.groups : {} };
  }

  /** Write the secret store, mode 600 in a mode 700 folder. */
  private async writeSecretFile(file: SecretFile): Promise<void> {
    for (const [type, values] of Object.entries(file.groups))
      if (Object.keys(values).length === 0)
        delete file.groups[type];

    await ensurePrivateDir(this.userDir);
    await writeFileAtomic(this.secretsFile, `${JSON.stringify(file, null, 2)}\n`, true);
  }

  /** One stored secret, or "". */
  async secretValue(type: string, field: SettingsFieldSchema): Promise<string> {
    return (await this.readSecretFile()).groups[type]?.[field.key] ?? "";
  }

  /** Every stored secret value of this project (publish scans builds for them). */
  async allSecretValues(): Promise<string[]> {
    const file = await this.readSecretFile();
    return Object.values(file.groups).flatMap((values) => Object.values(values)).filter((v) => typeof v === "string" && v.length > 0);
  }

  /** Per-user preferences. */
  private async readLocal(): Promise<LocalFile> {
    const local = await readJsonFile<Partial<LocalFile>>(this.localFile, {});
    return { targets: local.targets && typeof local.targets === "object" ? local.targets : {} };
  }

  /** The local file of a target: the user's choice, else the declared default resolved against the project folder. */
  async localPath(targetId: string): Promise<{ path: string; custom: boolean } | null> {
    const target = (await this.requireSchema()).targets.find((t) => t.id === targetId);
    const chosen = (await this.readLocal()).targets[targetId]?.path;
    if (chosen)
      return { path: chosen, custom: true };

    return target?.local ? { path: resolve(this.options.projectDir, target.local.path), custom: false } : null;
  }

  /** Remember the local file of a target for this user (empty restores the default). */
  async setLocalPath(targetId: string, path: string): Promise<void> {
    const local = await this.readLocal();
    if (path.trim())
      local.targets[targetId] = { path: resolve(path.trim()) };
    else
      delete local.targets[targetId];

    await ensurePrivateDir(this.userDir);
    await writeFileAtomic(this.localFile, `${JSON.stringify(local, null, 2)}\n`);
  }

  /** Everything the settings window shows: public values, masked secrets, storage paths. */
  async state(): Promise<SettingsStateJson> {
    const schema = await this.requireSchema();
    const secrets = await this.readSecretFile();
    const groups: Record<string, GroupStateJson> = {};
    for (const group of schema.groups) {
      const json = await this.readPublicJson(group);
      const values = await this.publicValues(group);
      const secretStates: Record<string, SecretState> = {};
      const leaked: string[] = [];
      for (const field of group.fields) {
        if (!field.secret)
          continue;

        secretStates[field.name] = secretState(field, secrets.groups[group.type]?.[field.key]);
        if (getPath(json, field.key))
          leaked.push(field.name);
      }

      groups[group.type] = { values, secrets: secretStates, file: this.displayFile(group), exists: existsSync(this.fileFor(group)), leaked };
    }

    const localPaths: SettingsStateJson["localPaths"] = {};
    for (const target of schema.targets) {
      const local = await this.localPath(target.id);
      if (local)
        localPaths[target.id] = { path: local.path, exists: existsSync(local.path), custom: local.custom };
    }

    return { groups, secretsFile: this.secretsFile, userDir: this.userDir, localPaths };
  }

  /**
   * Apply changes from the settings window. Public values are type-checked and merged into each group's file
   * (unknown keys kept); secret fields go only to the secret store, and any copy of them found in a public file is
   * removed. A public value equal to a stored secret, or shaped like a credential, is refused.
   */
  async save(changes: Record<string, GroupChanges>): Promise<void> {
    const schema = await this.requireSchema();
    const secrets = await this.readSecretFile();
    const writes = new Map<SettingsGroupSchema, Record<string, unknown>>();
    let secretsChanged = false;

    for (const [type, change] of Object.entries(changes ?? {})) {
      const group = schema.groups.find((g) => g.type === type);
      if (!group)
        throw new SettingsError(`Unknown settings group ${type}`);

      for (const [name, value] of Object.entries(change.secrets ?? {})) {
        const field = group.fields.find((f) => f.name === name);
        if (!field?.secret)
          throw new SettingsError(`${group.title} > ${name} is not a secret field`);

        if (value !== null && typeof value !== "string")
          throw new SettingsError(`${group.title} > ${field.title} must be text`);

        const text = value === null ? "" : field.generate === "ed25519" || field.generate === "ssh-ed25519" ? value.replace(/\\n/g, "\n").trim() : value.trim();
        secrets.groups[type] ??= {};
        if (text)
          secrets.groups[type][field.key] = text;
        else
          delete secrets.groups[type][field.key];

        secretsChanged = true;
      }

      // A secret someone typed into the committed file moves to the secret store (unless one is stored) and leaves it.
      const json = await this.readPublicJson(group);
      for (const field of group.fields.filter((f) => f.secret)) {
        const leaked = getPath(json, field.key);
        if (leaked === undefined)
          continue;

        if (typeof leaked === "string" && leaked && !secrets.groups[type]?.[field.key]) {
          secrets.groups[type] ??= {};
          secrets.groups[type][field.key] = leaked.trim();
          secretsChanged = true;
        }

        if (!writes.has(group))
          writes.set(group, {});
      }

      if (change.values && Object.keys(change.values).length) {
        const values: Record<string, unknown> = {};
        for (const [name, value] of Object.entries(change.values)) {
          const field = group.fields.find((f) => f.name === name);
          if (!field)
            throw new SettingsError(`${group.title} has no field ${name}`);

          if (field.secret)
            throw new SettingsError(`${group.title} > ${field.title} is secret: send it as a secret, never as a public value`);

          if (field.readOnly || field.transient)
            throw new SettingsError(`${group.title} > ${field.title} is read-only`);

          values[name] = coerce(group, field, value);
        }

        writes.set(group, { ...(writes.get(group) ?? {}), ...values });
      }
    }

    const secretValues = new Set(Object.values(secrets.groups).flatMap((v) => Object.values(v)).filter((v) => v.length >= 8));
    for (const [group, values] of writes) {
      for (const [name, value] of Object.entries(values)) {
        const field = group.fields.find((f) => f.name === name)!;
        for (const item of Array.isArray(value) ? value : [value]) {
          if (typeof item !== "string" || !item)
            continue;

          if (secretValues.has(item))
            throw new SettingsError(`${group.title} > ${field.title} holds the value of a stored secret; secrets never go into project files`);

          if (looksLikeCredential(item))
            throw new SettingsError(`${group.title} > ${field.title} looks like a credential; put it in a secret field instead`);
        }
      }
    }

    if (secretsChanged)
      await this.writeSecretFile(secrets);

    for (const [group, values] of writes)
      await this.writePublic(group, values);
  }

  /** Merge values into a group's public file, dropping any secret keys found there. */
  private async writePublic(group: SettingsGroupSchema, values: Record<string, unknown>): Promise<void> {
    const file = this.fileFor(group);
    const existing = existsSync(file);
    const json = existing ? await this.readPublicJson(group) : group.file === "$project" ? {} : { __type: group.type, __version: 1 };
    const current = await this.publicValues(group);
    for (const field of group.fields) {
      if (field.secret) {
        deletePath(json, field.key);
        continue;
      }

      if (field.transient || field.readOnly)
        continue;

      // Every field is written once a group is saved, so the committed file shows the whole configuration.
      if (field.name in values || group.file !== "$project")
        setPath(json, field.key, field.name in values ? values[field.name] : current[field.name]);
    }

    await writeFileAtomic(file, `${JSON.stringify(json, null, 2)}\n`);
  }

  /** The plain value of one secret, for Reveal and Copy. */
  async reveal(type: string, name: string): Promise<string> {
    const group = await this.group(type);
    const field = group.fields.find((f) => f.name === name && f.secret);
    if (!field)
      throw new SettingsError(`${group.title} has no secret ${name}`);

    return this.secretValue(type, field);
  }

  /**
   * Generate a new value for a secret field with its declared generator and store it. When an Ed25519 key with
   * `keepPublicKeyIn` is replaced, the old key's public half goes into that public field.
   */
  async generate(type: string, name: string): Promise<{ rotated: boolean; publicKeyField?: string }> {
    const group = await this.group(type);
    const field = group.fields.find((f) => f.name === name && f.secret);
    if (!field?.generate)
      throw new SettingsError(`${group.title} > ${name} has no generator`);

    const previous = await this.secretValue(type, field);
    const value = generateSecret(field.generate);
    await this.save({ [type]: { secrets: { [name]: value } } });

    if (previous && field.generate === "ed25519" && field.keepPublicKeyIn) {
      const info = ed25519PublicInfo(previous);
      const target = group.fields.find((f) => f.name === field.keepPublicKeyIn && !f.secret);
      if (info && target) {
        await this.save({ [type]: { values: { [target.name]: info.publicKey } } });
        return { rotated: true, publicKeyField: target.name };
      }
    }

    return { rotated: !!previous };
  }

  /** The variables a target would export for a profile, with secrets filled in from the store. */
  async plan(targetId: string, profile?: string): Promise<EnvPlan> {
    const schema = await this.requireSchema();
    const secrets = await this.readSecretFile();
    const publicByGroup = new Map<string, Record<string, unknown>>();
    for (const group of schema.groups)
      publicByGroup.set(group.type, await this.publicValues(group));

    return planEnv(schema, targetId, profile, (group, field) => (field.secret ? secrets.groups[group.type]?.[field.key] ?? "" : publicByGroup.get(group.type)?.[field.name]));
  }

  /** The text of an env file for a target and profile. Contains secrets for secret targets. */
  async renderEnv(targetId: string, profile?: string): Promise<{ plan: EnvPlan; text: string }> {
    const plan = await this.plan(targetId, profile);
    return { plan, text: renderEnv(plan, { project: this.options.fullIdent }) };
  }

  /** The same file with every secret replaced by a placeholder: safe to show, ship or commit. */
  async renderEnvExample(targetId: string, profile?: string): Promise<{ plan: EnvPlan; text: string }> {
    const plan = await this.plan(targetId, profile);
    const placeholders: EnvPlan = { ...plan, entries: plan.entries.map((e) => (e.secret ? { ...e, value: "" } : e)) };
    return { plan: placeholders, text: renderEnv(placeholders, { project: this.options.fullIdent, placeholders: true }) };
  }

  /** Read a file the editor previously exported to, for the key diff. */
  static async readExisting(path: string): Promise<string | null> {
    return existsSync(path) ? readFile(path, "utf8") : null;
  }
}
