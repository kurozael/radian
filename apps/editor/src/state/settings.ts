import { computed, effect, signal } from "@preact/signals";
import {
  Log,
  ProjectSettings,
  TypeLibrary,
  type SecretState,
  type SettingsFieldSchema,
  type SettingsGroupSchema,
  type SettingsGroupState,
  type SettingsIssue,
  type SettingsSchema,
  type SettingsTargetSchema,
} from "@radianengine/engine";
import { editor } from "./editor.ts";
import { IS_WEB_SANDBOX } from "./sandbox-api.ts";
import {
  buildLocalExportPreview,
  generateLocalDiskSecret,
  loadLocalDiskSettings,
  renderLocalEnvDownload,
  revealLocalDiskSecret,
  saveLocalDiskSettings,
} from "./local-settings.ts";

/** One group as the backend reports it. */
export interface GroupServerState extends SettingsGroupState {
  /** Where its public values live, relative to the project folder. */
  file: string;
  /** Whether that file exists yet. */
  exists: boolean;
  /** Secret fields found in the public file (the next save removes them). */
  leaked: string[];
}

/** What `GET /api/settings` answers once the backend has the schema. */
export interface SettingsServerState {
  /** Groups by type. */
  groups: Record<string, GroupServerState>;
  /** The per-user secret store file. */
  secretsFile: string;
  /** The per-user folder. */
  userDir: string;
  /** Local export paths by target. */
  localPaths: Record<string, { path: string; exists: boolean; custom: boolean }>;
}

/** Unsaved edits to one group: public values, and secrets (text sets, null clears). */
export interface StagedGroup {
  /** Public values by field name. */
  values: Record<string, unknown>;
  /** Secrets by field name. */
  secrets: Record<string, string | null>;
}

/** One variable of an export preview. */
export interface ExportPreviewEntry {
  /** Variable name. */
  name: string;
  /** "Group > Field" or "Constant". */
  source: string;
  /** From a secret field. */
  secret: boolean;
  /** Has a value. */
  set: boolean;
  /** The value, for public variables only. */
  value?: string;
}

/** What an export preview shows. */
export interface ExportPreview {
  /** Default file name. */
  fileName: string;
  /** Profile id. */
  profile: string;
  /** Mapping problems. */
  problems: string[];
  /** Variables. */
  entries: ExportPreviewEntry[];
}

/** Key-only comparison of an export with an existing file. */
export interface EnvKeyDiff {
  /** New variables. */
  added: string[];
  /** Dropped variables. */
  removed: string[];
  /** Variables whose value changes. */
  changed: string[];
  /** Unchanged variables. */
  unchanged: string[];
}

/** What a save or local write answers. */
export interface ExportWriteResult {
  /** The file written (absent when it exists and was not overwritten). */
  written?: string;
  /** The existing file, when it was not overwritten. */
  path?: string;
  /** True when the file exists and needs `overwrite`. */
  exists?: boolean;
  /** Key diff against the existing file. */
  diff: EnvKeyDiff;
}

/** A Test Connection outcome. */
export interface TestResult {
  /** The provider accepted. */
  ok: boolean;
  /** HTTP status. */
  status: number;
  /** What happened. */
  message: string;
  /** One line per check (Check Setup): passed, failed with the fix, or a note (null). */
  checks?: Array<{ ok: boolean | null; label: string; detail: string }>;
}

/** Call the settings API: JSON both ways, with the header the backend requires. Throws the backend's message. */
async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/settings${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Vast-Editor": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok && response.status !== 409)
    throw new Error(json.error ?? `${response.status} ${response.statusText}`);

  return json;
}

/** A field of a group by name. */
function fieldOf(group: SettingsGroupSchema, name: string): SettingsFieldSchema | undefined {
  return group.fields.find((f) => f.name === name);
}

/**
 * The Project Settings window's state: the schema from the loaded code (sent to the backend on load and after every
 * hotload), the saved values with masked secrets, staged edits with Save and Revert, and reloads when the files
 * change on disk. Secrets reach this tab only when the user reveals or copies one.
 */
class ProjectSettingsModel {
  /** The window is open. */
  readonly open = signal(false);
  /** Schema from the loaded code. */
  readonly schema = signal<SettingsSchema | null>(null);
  /** Saved values. */
  readonly state = signal<SettingsServerState | null>(null);
  /** Unsaved edits, by group type. */
  readonly staged = signal<Record<string, StagedGroup>>({});
  /** Selected group type, or `export:<target>`. */
  readonly selected = signal<string | null>(null);
  /** Search text. */
  readonly query = signal("");
  /** Last error. */
  readonly error = signal<string | null>(null);
  /** A request is running. */
  readonly busy = signal(false);
  /** The files changed on disk while edits were staged. */
  readonly changedOnDisk = signal(false);
  /** Revealed secrets, `type.field` -> value. Cleared when the window closes. */
  readonly revealed = signal<Record<string, string>>({});
  /** Test results, `type#index`. */
  readonly tests = signal<Record<string, TestResult | "running">>({});

  /** Event stream while the window is open. */
  private events: EventSource | null = null;
  /** Debounces schema pushes after hotloads. */
  private pushTimer: ReturnType<typeof setTimeout> | null = null;

  /** Number of staged changes, plus groups whose committed file holds a secret that Save moves out. */
  readonly dirtyCount = computed(
    () =>
      Object.values(this.staged.value).reduce((n, g) => n + Object.keys(g.values).length + Object.keys(g.secrets).length, 0) +
      Object.values(this.state.value?.groups ?? {}).filter((g) => g.leaked.length > 0).length,
  );

  /** Send the schema whenever the project's code (re)loads, so publishing knows it even before the window opens. */
  init(): void {
    if (IS_WEB_SANDBOX) {
      this.schema.value = ProjectSettings.describe();
      return;
    }

    effect(() => {
      const project = editor.project.value;
      void editor.codeLoaded.value;
      void editor.codeRevision.value;
      if (!project)
        return;

      if (this.pushTimer)
        clearTimeout(this.pushTimer);

      this.pushTimer = setTimeout(() => void this.pushSchema(), 250);
    });
  }

  /** Describe the loaded code's groups and hand them to the backend (or local disk in web mode). */
  async pushSchema(): Promise<void> {
    const schema = ProjectSettings.describe();
    this.schema.value = schema;
    if (IS_WEB_SANDBOX) {
      try {
        this.state.value = await loadLocalDiskSettings(schema);
        this.error.value = null;
      } catch (error) {
        this.state.value = null;
        this.error.value = error instanceof Error ? error.message : String(error);
      }
      return;
    }

    try {
      this.state.value = await call<SettingsServerState>("PUT", "/schema", { schema });
      this.error.value = null;
    } catch (error) {
      this.error.value = error instanceof Error ? error.message : String(error);
      Log.warning("Project settings: the editor backend refused the settings schema", error);
    }
  }

  /** Re-read saved values. */
  async reload(): Promise<void> {
    if (IS_WEB_SANDBOX) {
      const schema = ProjectSettings.describe();
      this.schema.value = schema;
      this.state.value = await loadLocalDiskSettings(schema);
      this.error.value = null;
      this.changedOnDisk.value = false;
      return;
    }

    const answer = await call<SettingsServerState & { schema: boolean }>("GET", "");
    if (!answer.schema) {
      await this.pushSchema();
      return;
    }

    this.state.value = answer;
    this.changedOnDisk.value = false;
  }

  /** Open the window, optionally on one group or export target. */
  show(selected?: string): void {
    this.open.value = true;
    const schema = ProjectSettings.describe();
    this.schema.value = schema;
    if (selected)
      this.selected.value = selected;
    else if (!this.selected.value)
      this.selected.value = schema.groups[0]?.type ?? null;

    this.error.value = null;
    void this.reload().catch((error) => {
      this.state.value = null;
      this.error.value = String(error instanceof Error ? error.message : error);
    });
    if (!IS_WEB_SANDBOX && !this.events) {
      this.events = new EventSource("/api/settings/events");
      this.events.onmessage = () => {
        if (this.dirtyCount.value > 0)
          this.changedOnDisk.value = true;
        void this.reload().catch(() => {});
      };
    }
  }

  /** Close the window, forgetting revealed secrets. */
  close(): void {
    this.open.value = false;
    this.revealed.value = {};
    this.events?.close();
    this.events = null;
  }

  /** A group's schema. */
  group(type: string): SettingsGroupSchema | undefined {
    return this.schema.value?.groups.find((g) => g.type === type);
  }

  /** An export target. */
  target(id: string): SettingsTargetSchema | undefined {
    return this.schema.value?.targets.find((t) => t.id === id);
  }

  /** A public value: staged, else saved, else the default. */
  value(type: string, name: string): unknown {
    const staged = this.staged.value[type];
    if (staged && name in staged.values)
      return staged.values[name];

    const saved = this.state.value?.groups[type]?.values;
    return saved && name in saved ? saved[name] : this.group(type) && fieldOf(this.group(type)!, name)?.default;
  }

  /** A secret's state, with a staged edit shown masked. */
  secret(type: string, name: string): SecretState & { staged?: boolean } {
    const staged = this.staged.value[type]?.secrets;
    const group = this.group(type);
    if (staged && name in staged) {
      const value = staged[name];
      if (!value)
        return { set: false, masked: "", staged: true };

      const field = group && fieldOf(group, name);
      const badge = field ? ProjectSettings.badgeFor(field, value) : undefined;
      const valid = field?.pattern ? new RegExp(field.pattern.source, field.pattern.flags).test(value) : undefined;
      const prefix = badge ? /^[a-z]{2,6}_(?:(?:test|live)_)?/i.exec(value)?.[0] ?? "" : "";
      return { set: true, masked: `${prefix}••••`, badge: badge?.label, badgeTone: badge?.tone, valid, staged: true };
    }

    return this.state.value?.groups[type]?.secrets[name] ?? { set: false, masked: "" };
  }

  /** Whether a field has a staged edit. */
  isStaged(type: string, name: string): boolean {
    const staged = this.staged.value[type];
    return !!staged && (name in staged.values || name in staged.secrets);
  }

  /** Stage a public value; staging the saved value again drops the edit. */
  setValue(type: string, name: string, value: unknown): void {
    const next = { ...this.staged.value };
    const group = { values: { ...(next[type]?.values ?? {}) }, secrets: { ...(next[type]?.secrets ?? {}) } };
    const saved = this.state.value?.groups[type]?.values[name];
    if (JSON.stringify(saved) === JSON.stringify(value))
      delete group.values[name];
    else
      group.values[name] = value;

    next[type] = group;
    this.staged.value = next;
  }

  /** Stage a secret (null clears it). */
  setSecret(type: string, name: string, value: string | null): void {
    const next = { ...this.staged.value };
    next[type] = { values: { ...(next[type]?.values ?? {}) }, secrets: { ...(next[type]?.secrets ?? {}), [name]: value } };
    this.staged.value = next;
  }

  /** Drop a staged secret edit. */
  unstageSecret(type: string, name: string): void {
    const group = this.staged.value[type];
    if (!group || !(name in group.secrets))
      return;

    const secrets = { ...group.secrets };
    delete secrets[name];
    this.staged.value = { ...this.staged.value, [type]: { values: group.values, secrets } };
  }

  /** Groups with staged edits or a leaked secret to move out of their committed file. */
  dirtyGroups(): string[] {
    const staged = Object.entries(this.staged.value).filter(([, g]) => Object.keys(g.values).length + Object.keys(g.secrets).length > 0).map(([type]) => type);
    const leaked = Object.entries(this.state.value?.groups ?? {}).filter(([, g]) => g.leaked.length > 0).map(([type]) => type);
    return [...new Set([...staged, ...leaked])];
  }

  /** Save every staged edit. */
  async save(): Promise<boolean> {
    const changes: Record<string, { values?: Record<string, unknown>; secrets?: Record<string, string | null> }> = {};
    for (const type of this.dirtyGroups()) {
      const { values, secrets } = this.staged.value[type] ?? { values: {}, secrets: {} };
      changes[type] = { values: Object.keys(values).length ? values : undefined, secrets: Object.keys(secrets).length ? secrets : undefined };
    }

    if (Object.keys(changes).length === 0)
      return true;

    this.busy.value = true;
    try {
      this.state.value = IS_WEB_SANDBOX
        ? await saveLocalDiskSettings(this.schema.value ?? ProjectSettings.describe(), changes)
        : await call<SettingsServerState>("POST", "/save", { changes });
      this.staged.value = {};
      this.error.value = null;
      this.changedOnDisk.value = false;
      return true;
    } catch (error) {
      this.error.value = error instanceof Error ? error.message : String(error);
      return false;
    } finally {
      this.busy.value = false;
    }
  }

  /** Discard staged edits. */
  revert(): void {
    this.staged.value = {};
    this.error.value = null;
    void this.reload();
  }

  /** Fetch a secret's value to show it. */
  async reveal(type: string, name: string): Promise<string> {
    const value = IS_WEB_SANDBOX
      ? await revealLocalDiskSecret(this.schema.value ?? ProjectSettings.describe(), type, name)
      : (await call<{ value: string }>("POST", "/reveal", { type, field: name })).value;
    this.revealed.value = { ...this.revealed.value, [`${type}.${name}`]: value };
    return value;
  }

  /** Hide a revealed secret. */
  hide(type: string, name: string): void {
    const next = { ...this.revealed.value };
    delete next[`${type}.${name}`];
    this.revealed.value = next;
  }

  /** Copy a secret to the clipboard without showing it. */
  async copy(type: string, name: string): Promise<void> {
    const value = IS_WEB_SANDBOX
      ? await revealLocalDiskSecret(this.schema.value ?? ProjectSettings.describe(), type, name)
      : (await call<{ value: string }>("POST", "/reveal", { type, field: name })).value;
    await navigator.clipboard.writeText(value);
  }

  /** Generate and store a new value for a secret. */
  async generate(type: string, name: string): Promise<{ rotated: boolean; publicKeyField?: string }> {
    this.busy.value = true;
    try {
      if (IS_WEB_SANDBOX) {
        this.state.value = await generateLocalDiskSecret(this.schema.value ?? ProjectSettings.describe(), type, name);
        this.unstageSecret(type, name);
        this.hide(type, name);
        return { rotated: true };
      }

      const answer = await call<SettingsServerState & { rotated: boolean; publicKeyField?: string }>("POST", "/generate", { type, field: name });
      this.state.value = answer;
      this.unstageSecret(type, name);
      this.hide(type, name);
      return { rotated: answer.rotated, publicKeyField: answer.publicKeyField };
    } finally {
      this.busy.value = false;
    }
  }

  /** Run a group's Test Connection action. */
  async test(type: string, index: number): Promise<void> {
    const key = `${type}#${index}`;
    this.tests.value = { ...this.tests.value, [key]: "running" };
    if (IS_WEB_SANDBOX) {
      this.tests.value = { ...this.tests.value, [key]: { ok: false, status: 0, message: "Connection tests require the local CLI backend (npm run dev:editor)." } };
      return;
    }
    try {
      const result = await call<TestResult>("POST", "/test", { type, index });
      this.tests.value = { ...this.tests.value, [key]: result };
    } catch (error) {
      this.tests.value = { ...this.tests.value, [key]: { ok: false, status: 0, message: error instanceof Error ? error.message : String(error) } };
    }
  }

  /** The variables an export would write, secrets masked. */
  exportPreview(target: string, profile?: string): Promise<ExportPreview> {
    if (IS_WEB_SANDBOX)
      return buildLocalExportPreview(this.schema.value ?? ProjectSettings.describe(), target, profile);
    return call<ExportPreview>("POST", "/export", { target, profile, action: "preview" });
  }

  /** Download an export through the browser. */
  async download(target: string, profile?: string): Promise<void> {
    if (IS_WEB_SANDBOX) {
      const { fileName, text } = await renderLocalEnvDownload(this.schema.value ?? ProjectSettings.describe(), target, profile);
      const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = fileName;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return;
    }

    const response = await fetch("/api/settings/export", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Vast-Editor": "1" },
      body: JSON.stringify({ target, profile, action: "download" }),
    });
    if (!response.ok)
      throw new Error(((await response.json().catch(() => ({}))) as { error?: string }).error ?? response.statusText);

    const name = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") ?? "")?.[1] ?? "settings.env";
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /** Save an export to a path on this machine; answers `exists` with the key diff unless `overwrite`. */
  async exportTo(target: string, path: string, profile: string | undefined, overwrite: boolean): Promise<ExportWriteResult> {
    if (IS_WEB_SANDBOX) {
      await this.download(target, profile);
      return { written: path || `${target}.env`, diff: { added: [], removed: [], changed: [], unchanged: [] } };
    }
    return call<ExportWriteResult>("POST", "/export", { target, profile, action: "save", path, overwrite });
  }

  /** Write a target's local development file; answers `exists` with the key diff unless `overwrite`. */
  async writeLocal(target: string, overwrite: boolean): Promise<ExportWriteResult> {
    if (IS_WEB_SANDBOX) {
      await this.download(target);
      return { written: `${target}.env`, diff: { added: [], removed: [], changed: [], unchanged: [] } };
    }
    return call<ExportWriteResult>("POST", "/export", { target, action: "local", overwrite });
  }

  /** Remember a target's local file for this user. */
  async setLocalPath(target: string, path: string): Promise<void> {
    if (IS_WEB_SANDBOX)
      return;
    this.state.value = await call<SettingsServerState>("POST", "/local", { target, path });
  }

  /** A group's current values and secrets, staged edits included, for validation. */
  groupState(type: string): SettingsGroupState | null {
    const group = this.group(type);
    if (!group)
      return null;

    const values: Record<string, unknown> = {};
    const secrets: Record<string, SecretState> = {};
    for (const field of group.fields) {
      if (field.secret)
        secrets[field.name] = this.secret(type, field.name);
      else
        values[field.name] = this.value(type, field.name);
    }

    return { values, secrets };
  }

  /** Problems with a group's current values. */
  issues(type: string): SettingsIssue[] {
    const group = this.group(type);
    const state = this.groupState(type);
    if (!group || !state)
      return [];

    const issues = ProjectSettings.validate(group, { ...state, group: (other) => this.groupState(typeof other === "string" ? other : TypeLibrary.nameOf(other) ?? "") });
    for (const name of this.state.value?.groups[type]?.leaked ?? [])
      issues.unshift({ level: "error", field: name, message: `${fieldOf(group, name)?.title ?? name} was found in the committed file ${this.state.value?.groups[type]?.file}. Save moves it to your secret store; then rotate it, since it may be in git history.` });

    return issues;
  }
}

/** The Project Settings window's state. */
export const settingsModel = new ProjectSettingsModel();
