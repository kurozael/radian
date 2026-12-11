import { ProjectSettings, type SecretState, type SettingsFieldSchema, type SettingsGroupSchema, type SettingsSchema } from "@radianengine/engine";
import { getMountedProjectMeta, readLocalSecrets, readProjectRootText, writeLocalSecrets, writeProjectRootText } from "./sandbox-api.ts";
import type { ExportPreview, GroupServerState, SettingsServerState } from "./settings.ts";

function getPath(json: unknown, key: string): unknown {
  let node = json;
  for (const part of key.split(".")) {
    if (!node || typeof node !== "object" || Array.isArray(node))
      return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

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

function deletePath(json: Record<string, unknown>, key: string): void {
  const parts = key.split(".");
  let node: Record<string, unknown> = json;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    if (!next || typeof next !== "object" || Array.isArray(next))
      return;
    node = next as Record<string, unknown>;
  }
  delete node[parts[parts.length - 1]];
}

function maskBrowserSecret(value: string, field: SettingsFieldSchema): SecretState {
  if (!value)
    return { set: false, masked: "" };

  const badge = ProjectSettings.badgeFor(field, value);
  const valid = field.pattern ? new RegExp(field.pattern.source, field.pattern.flags).test(value) : undefined;
  const tail = value.length > 6 ? value.slice(-4) : "";
  const prefix = /^[a-z]{2,6}_(?:(?:test|live)_)?/i.exec(value)?.[0] ?? "";
  return {
    set: true,
    masked: `${prefix}••••${tail}`,
    badge: badge?.label,
    badgeTone: badge?.tone,
    valid,
  };
}

function resolveGroupFile(group: SettingsGroupSchema, meta: NonNullable<ReturnType<typeof getMountedProjectMeta>>): string {
  if (group.file === "$project")
    return meta.projectFile;
  if (group.file.startsWith("$assets/"))
    return meta.assetsDir ? `${meta.assetsDir}/${group.file.slice("$assets/".length)}` : group.file.slice("$assets/".length);
  return group.file;
}

function fieldKey(field: SettingsFieldSchema): string {
  return field.key || field.name;
}

/** Load ProjectSettings state directly from the mounted local disk folder + browser IndexedDB secrets. */
export async function loadLocalDiskSettings(schema: SettingsSchema): Promise<SettingsServerState> {
  const meta = getMountedProjectMeta();
  if (!meta)
    throw new Error("Open or create a local project folder first to configure Project Settings.");

  const allSecrets = await readLocalSecrets(meta.fullIdent);
  const fileCache = new Map<string, { exists: boolean; json: Record<string, unknown> }>();

  const readFileJson = async (rel: string) => {
    const cached = fileCache.get(rel);
    if (cached)
      return cached;

    const raw = await readProjectRootText(rel);
    if (raw === null) {
      const entry = { exists: false, json: {} };
      fileCache.set(rel, entry);
      return entry;
    }

    try {
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as Record<string, unknown>;
      const entry = { exists: true, json: parsed && typeof parsed === "object" ? parsed : {} };
      fileCache.set(rel, entry);
      return entry;
    } catch {
      const entry = { exists: true, json: {} };
      fileCache.set(rel, entry);
      return entry;
    }
  };

  const groups: Record<string, GroupServerState> = {};

  for (const group of schema.groups) {
    const relFile = resolveGroupFile(group, meta);
    const { exists, json } = await readFileJson(relFile);
    const groupSecrets = allSecrets[group.type] ?? {};

    const values: Record<string, unknown> = {};
    const secrets: Record<string, SecretState> = {};
    const leaked: string[] = [];

    for (const field of group.fields) {
      const key = fieldKey(field);
      const rawInFile = getPath(json, key);

      if (field.secret) {
        if (typeof rawInFile === "string" && rawInFile.trim().length > 0)
          leaked.push(field.name);
        secrets[field.name] = maskBrowserSecret(groupSecrets[key] ?? "", field);
      } else {
        values[field.name] = rawInFile !== undefined ? rawInFile : field.default;
      }
    }

    groups[group.type] = {
      file: relFile,
      exists,
      values,
      secrets,
      leaked,
    };
  }

  const localPaths: Record<string, { path: string; exists: boolean; custom: boolean }> = {};
  for (const target of schema.targets)
    localPaths[target.id] = { path: target.fileName, exists: false, custom: false };

  return {
    groups,
    secretsFile: "Browser IndexedDB (local to this device)",
    userDir: `${meta.rootName}/`,
    localPaths,
  };
}

/** Save staged ProjectSettings edits directly to the local project folder + browser IndexedDB secrets. */
export async function saveLocalDiskSettings(
  schema: SettingsSchema,
  changes: Record<string, { values?: Record<string, unknown>; secrets?: Record<string, string | null> }>,
): Promise<SettingsServerState> {
  const meta = getMountedProjectMeta();
  if (!meta)
    throw new Error("Open or create a local project folder first to save Project Settings.");

  const allSecrets = await readLocalSecrets(meta.fullIdent);
  const dirtyFiles = new Map<string, Record<string, unknown>>();

  const loadForEdit = async (rel: string): Promise<Record<string, unknown>> => {
    const existing = dirtyFiles.get(rel);
    if (existing)
      return existing;

    const raw = await readProjectRootText(rel);
    let parsed: Record<string, unknown> = {};
    if (raw) {
      try {
        const obj = JSON.parse(raw.replace(/^\uFEFF/, "")) as Record<string, unknown>;
        if (obj && typeof obj === "object" && !Array.isArray(obj))
          parsed = obj;
      } catch {
        parsed = {};
      }
    }
    dirtyFiles.set(rel, parsed);
    return parsed;
  };

  let secretsDirty = false;

  for (const [type, patch] of Object.entries(changes)) {
    const group = schema.groups.find((g) => g.type === type);
    if (!group)
      continue;

    const relFile = resolveGroupFile(group, meta);
    const json = await loadForEdit(relFile);

    if (patch.values) {
      for (const [name, val] of Object.entries(patch.values)) {
        const field = group.fields.find((f) => f.name === name);
        if (!field || field.secret)
          continue;
        setPath(json, fieldKey(field), val);
      }
    }

    // Scrub any leaked secrets from public JSON and update IndexedDB secret store
    for (const field of group.fields) {
      if (!field.secret)
        continue;
      const key = fieldKey(field);
      if (getPath(json, key) !== undefined)
        deletePath(json, key);
    }

    if (patch.secrets) {
      allSecrets[type] ??= {};
      for (const [name, val] of Object.entries(patch.secrets)) {
        const field = group.fields.find((f) => f.name === name);
        if (!field || !field.secret)
          continue;
        const key = fieldKey(field);
        if (val === null || val === "")
          delete allSecrets[type][key];
        else
          allSecrets[type][key] = val;
        secretsDirty = true;
      }
    }
  }

  for (const [rel, json] of dirtyFiles)
    await writeProjectRootText(rel, `${JSON.stringify(json, null, 2)}\n`);

  if (secretsDirty)
    await writeLocalSecrets(meta.fullIdent, allSecrets);

  return loadLocalDiskSettings(schema);
}

/** Reveal a locally stored secret from IndexedDB. */
export async function revealLocalDiskSecret(schema: SettingsSchema, type: string, fieldName: string): Promise<string> {
  const meta = getMountedProjectMeta();
  if (!meta)
    return "";

  const group = schema.groups.find((g) => g.type === type);
  const field = group?.fields.find((f) => f.name === fieldName);
  if (!field)
    return "";

  const allSecrets = await readLocalSecrets(meta.fullIdent);
  return allSecrets[type]?.[fieldKey(field)] ?? "";
}

/** Generate a cryptographically strong random token in browser IndexedDB for a secret field. */
export async function generateLocalDiskSecret(schema: SettingsSchema, type: string, fieldName: string): Promise<SettingsServerState> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const token = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return saveLocalDiskSettings(schema, { [type]: { secrets: { [fieldName]: token } } });
}

/** Build an .env export preview locally in the browser. */
export async function buildLocalExportPreview(schema: SettingsSchema, targetId: string, profile?: string): Promise<ExportPreview> {
  const target = schema.targets.find((t) => t.id === targetId);
  if (!target)
    throw new Error(`Unknown export target "${targetId}"`);

  const state = await loadLocalDiskSettings(schema);
  const profileId = profile || "production";
  const entries: ExportPreview["entries"] = [];

  for (const group of schema.groups) {
    const gs = state.groups[group.type];
    if (!gs) continue;
    for (const field of group.fields) {
      const envNames = field.env?.[`${targetId}:${profileId}`] ?? field.env?.[targetId];
      if (!envNames?.length) continue;
      for (const envName of envNames) {
        if (field.secret) {
          entries.push({ name: envName, source: `${group.title} > ${field.title}`, secret: true, set: !!gs.secrets[field.name]?.set });
        } else {
          const val = gs.values[field.name];
          const str = val === undefined || val === null ? "" : Array.isArray(val) ? val.join(",") : String(val);
          entries.push({ name: envName, source: `${group.title} > ${field.title}`, secret: false, set: str.length > 0, value: str });
        }
      }
    }
  }

  return { fileName: target.fileName, profile: profileId, problems: [], entries };
}

/** Render an .env text file locally in the browser for direct download. */
export async function renderLocalEnvDownload(schema: SettingsSchema, targetId: string, profile?: string): Promise<{ fileName: string; text: string }> {
  const preview = await buildLocalExportPreview(schema, targetId, profile);
  const meta = getMountedProjectMeta();
  const allSecrets = meta ? await readLocalSecrets(meta.fullIdent) : {};

  const lines: string[] = [`# Generated by Radian Editor (${targetId} / ${preview.profile})`, ""];
  for (const group of schema.groups) {
    for (const field of group.fields) {
      const envNames = field.env?.[`${targetId}:${preview.profile}`] ?? field.env?.[targetId];
      if (!envNames?.length) continue;
      for (const envName of envNames) {
        if (field.secret) {
          const raw = allSecrets[group.type]?.[fieldKey(field)] ?? "";
          if (raw)
            lines.push(`${envName}=${JSON.stringify(raw)}`);
        } else {
          const match = preview.entries.find((e) => e.name === envName);
          if (match?.set)
            lines.push(`${envName}=${JSON.stringify(match.value ?? "")}`);
        }
      }
    }
  }

  return { fileName: preview.fileName, text: `${lines.join("\n")}\n` };
}
