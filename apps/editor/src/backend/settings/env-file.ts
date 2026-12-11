import type { SettingsGroupSchema, SettingsSchema, SettingsTargetSchema } from "@radianengine/engine";

/** One variable of an exported environment file. */
export interface EnvEntry {
  /** Variable name. */
  name: string;
  /** Value; empty when the setting is not set. */
  value: string;
  /** Comes from a secret field. */
  secret: boolean;
  /** Where it comes from: "Billing > Secret Key", or "Constant". */
  source: string;
  /** Section heading (the group title). */
  section: string;
}

/** Variables for one target and profile, plus problems found while collecting them. */
export interface EnvPlan {
  /** Target. */
  target: SettingsTargetSchema;
  /** Profile id ("production" for the default). */
  profile: string;
  /** Variables in file order. */
  entries: EnvEntry[];
  /** Problems: secrets mapped to a public-only target, two settings for one variable. */
  problems: string[];
}

/** Reads a field's current value: public values from the project, secrets from the secret store. */
export type EnvValueSource = (group: SettingsGroupSchema, field: SettingsGroupSchema["fields"][number]) => unknown;

/** A setting as environment text: booleans `true`/`false`, lists comma-separated, empty for unset. */
export function envText(value: unknown): string {
  if (value === null || value === undefined)
    return "";

  if (typeof value === "boolean")
    return value ? "true" : "false";

  if (Array.isArray(value))
    return value.map((v) => String(v).trim()).filter(Boolean).join(",");

  return String(value);
}

/** Valid variable names. */
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Collect a target's variables for a profile: the target's constants, every field mapped to `target`, then the
 * profile's constants and fields mapped to `target:profile`, which replace same-named variables.
 */
export function planEnv(schema: SettingsSchema, targetId: string, profile: string | undefined, read: EnvValueSource): EnvPlan {
  const target = schema.targets.find((t) => t.id === targetId);
  if (!target)
    throw new Error(`Unknown export target "${targetId}"`);

  const profileId = profile && profile !== "production" ? profile : "production";
  const profileInfo = target.profiles.find((p) => p.id === profileId);
  if (profileId !== "production" && !profileInfo)
    throw new Error(`Target "${targetId}" has no profile "${profileId}"`);

  const problems: string[] = [];
  const byName = new Map<string, EnvEntry>();
  const order: string[] = [];

  const put = (entry: EnvEntry, layer: string) => {
    if (!NAME.test(entry.name)) {
      problems.push(`${entry.source} maps to "${entry.name}", which is not a valid variable name`);
      return;
    }

    const existing = byName.get(entry.name);
    if (existing && existing.source !== "Constant" && existing.source !== entry.source && (existing as EnvEntry & { layer?: string }).layer === layer)
      problems.push(`${entry.name} is set by both ${existing.source} and ${entry.source}; the second wins`);

    if (!existing)
      order.push(entry.name);

    // A profile override keeps the variable where the base file has it, under the same heading.
    byName.set(entry.name, Object.assign(entry, { layer, section: existing?.section ?? entry.section }));
  };

  for (const [name, value] of Object.entries(target.constants))
    put({ name, value, secret: false, source: "Constant", section: "" }, "base");

  const mapFields = (key: string, layer: string) => {
    for (const group of schema.groups) {
      for (const field of group.fields) {
        const names = field.env[key];
        if (!names?.length)
          continue;

        if (field.secret && !target.secrets) {
          problems.push(`${group.title} > ${field.title} is secret and cannot go into ${target.title}`);
          continue;
        }

        const value = envText(read(group, field));
        for (const name of names)
          put({ name, value, secret: field.secret, source: `${group.title} > ${field.title}`, section: group.title }, layer);
      }
    }
  };

  mapFields(target.id, "base");
  if (profileInfo) {
    for (const [name, value] of Object.entries(profileInfo.constants))
      put({ name, value, secret: false, source: "Constant", section: "" }, "profile");

    mapFields(`${target.id}:${profileId}`, "profile");
  }

  const entries = order.map((name) => {
    const { layer: _layer, ...entry } = byName.get(name)! as EnvEntry & { layer?: string };
    return entry;
  });

  return { target, profile: profileId, entries, problems };
}

/** Characters that need no quoting in dotenv, systemd EnvironmentFile, POSIX sh and docker --env-file alike. */
const PLAIN = /^[A-Za-z0-9_@%+=:,./-]*$/;

/**
 * Quote a value so dotenv, systemd's EnvironmentFile and a POSIX shell (start-server.sh sources server.env) all read
 * it back unchanged: plain values as they are, otherwise single quotes, or double quotes with `\n` for newlines (PEM
 * keys; vast-backend accepts the escaped form). docker --env-file keeps quotes, so only plain values suit Docker.
 */
export function quoteEnvValue(value: string): string {
  if (PLAIN.test(value))
    return value;

  if (!/['\n\r\\]/.test(value))
    return `'${value}'`;

  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$").replace(/`/g, "\\`").replace(/\r?\n/g, "\\n")}"`;
}

/**
 * Render an environment file. Unset variables are written as comments so the file shows what is missing; with
 * `placeholders`, every secret is written that way too (an `.example` file).
 */
export function renderEnv(plan: EnvPlan, options: { project: string; generatedAt?: Date; placeholders?: boolean } = { project: "" }): string {
  const { target, entries } = plan;
  const lines: string[] = [];
  if (options.placeholders)
    lines.push(`# EXAMPLE: secrets are left out. Copy it to ${target.fileName}, fill them in and keep that copy private (mode 600).`);

  for (const line of (target.header ?? "").split("\n").filter(Boolean))
    lines.push(`# ${line}`);

  const profile = plan.profile === "production" ? "" : `, profile ${target.profiles.find((p) => p.id === plan.profile)?.title ?? plan.profile}`;
  lines.push(`# ${target.title} for ${options.project}${profile}, generated ${(options.generatedAt ?? new Date()).toISOString()}.`);
  if (entries.some((e) => e.value && !(e.secret && options.placeholders) && !PLAIN.test(e.value)))
    lines.push("# Quoted values: dotenv, systemd and sh remove the quotes; docker --env-file keeps them.");

  let section: string | null = null;
  for (const entry of entries) {
    if (entry.section !== section) {
      lines.push("");
      if (entry.section)
        lines.push(`# ${entry.section}`);

      section = entry.section;
    }

    if (entry.secret && options.placeholders)
      lines.push(`# ${entry.name}= (secret: provide it on the host, from ${entry.source})`);
    else
      lines.push(entry.value === "" ? `# ${entry.name}= (not set: ${entry.source})` : `${entry.name}=${quoteEnvValue(entry.value)}`);
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Variable names and raw values of an existing env file, enough to compare keys: `NAME=value` lines, with `export `
 * prefixes and comments ignored. Double-quoted values may span lines.
 */
export function parseEnvKeys(text: string): Map<string, string> {
  const result = new Map<string, string>();
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(lines[i]);
    if (!match)
      continue;

    let value = match[2];
    if (value.startsWith('"') && !/^"(?:[^"\\]|\\.)*"/.test(value)) {
      while (i + 1 < lines.length && !/(?:^|[^\\])"\s*(?:#.*)?$/.test(value))
        value += `\n${lines[++i]}`;
    }

    const quoted = /^(['"])([\s\S]*)\1\s*(?:#.*)?$/.exec(value.trim());
    result.set(match[1], quoted ? quoted[2] : value.replace(/\s+#.*$/, "").trim());
  }

  return result;
}

/** How an export changes an existing file, by variable name only: values never appear. */
export interface EnvKeyDiff {
  /** Variables the export adds. */
  added: string[];
  /** Variables in the file that the export drops. */
  removed: string[];
  /** Variables whose value changes. */
  changed: string[];
  /** Variables that stay the same. */
  unchanged: string[];
}

/** Compare an existing env file with an export by key. Unset variables in the export count as absent. */
export function diffEnvKeys(existing: string, entries: readonly EnvEntry[]): EnvKeyDiff {
  const before = parseEnvKeys(existing);
  const after = new Map(entries.filter((e) => e.value !== "").map((e) => [e.name, e.value]));
  const diff: EnvKeyDiff = { added: [], removed: [], changed: [], unchanged: [] };
  for (const [name, value] of after) {
    if (!before.has(name))
      diff.added.push(name);
    else if (before.get(name)!.replace(/\\n/g, "\n") !== value)
      diff.changed.push(name);
    else
      diff.unchanged.push(name);
  }

  for (const name of before.keys())
    if (!after.has(name))
      diff.removed.push(name);

  return diff;
}
