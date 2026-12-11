import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, readFileSync, unwatchFile, watchFile } from "node:fs";
import type { SettingsGroupSchema } from "@radianengine/engine";
import type { ProjectPaths } from "../paths.ts";
import { runSettingsAction } from "./actions.ts";
import { runConnectionTest } from "./connection-test.ts";
import { checkSecretDestination } from "./destinations.ts";
import { diffEnvKeys } from "./env-file.ts";
import { settingsStore } from "./publish.ts";
import { SettingsError, SettingsStore, type GroupChanges } from "./store.ts";
import { writeFileAtomic } from "./user-files.ts";

/** Header every settings request must carry: a cross-site page cannot add it without a CORS preflight we never allow. */
export const SETTINGS_HEADER = "x-vast-editor";

/** Host names the editor answers settings requests on: this machine only, never a LAN or rebound DNS name. */
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

/** Read a JSON body. */
async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 4 * 1024 * 1024)
      throw new SettingsError("Request too large", 413);

    chunks.push(chunk as Buffer);
  }

  const text = Buffer.concat(chunks).toString();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

/** Answer JSON, never cached. */
function send(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

/** A string field of a request body. */
function text(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || !value)
    throw new SettingsError(`Missing ${key}`);

  return value;
}

/** Pushes "settings changed" to open settings windows when a group file, the project file or the secret store changes. */
class SettingsWatcher {
  /** Open event streams. */
  private readonly clients = new Set<ServerResponse>();
  /** Watched files. */
  private files = new Set<string>();
  /** Debounce timer. */
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** @param store The project's settings store. */
  constructor(private readonly store: SettingsStore) {}

  /** Stream events to one client. */
  attach(res: ServerResponse): void {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    res.write(": connected\n\n");
    this.clients.add(res);
    res.on("close", () => {
      this.clients.delete(res);
      if (this.clients.size === 0)
        this.watch([]);
    });
    void this.refresh();
  }

  /** Watch the files of the current schema (polling, so files that do not exist yet are noticed when they appear). */
  async refresh(): Promise<void> {
    if (this.clients.size === 0)
      return;

    const schema = await this.store.schema();
    const files = new Set<string>([this.store.secretsFile]);
    for (const group of schema?.groups ?? []) {
      try {
        files.add(this.store.fileFor(group));
      } catch {
        // A group with a bad file path reports it when loaded.
      }
    }

    this.watch([...files]);
  }

  /** Replace the watched set. */
  private watch(files: string[]): void {
    const next = new Set(files);
    for (const file of this.files)
      if (!next.has(file))
        unwatchFile(file);

    for (const file of next)
      if (!this.files.has(file))
        watchFile(file, { interval: 800 }, () => this.changed());

    this.files = next;
  }

  /** Tell every client, once per burst of changes. */
  private changed(): void {
    this.timer ??= setTimeout(() => {
      this.timer = null;
      for (const client of this.clients)
        client.write(`data: ${JSON.stringify({ type: "settings" })}\n\n`);
    }, 150);
  }
}

/** Watchers by store. */
const watchers = new WeakMap<SettingsStore, SettingsWatcher>();

/** Re-read the project file into the open project's info after the Project group saved it. */
function reloadProjectInfo(paths: ProjectPaths): void {
  try {
    const json = JSON.parse(readFileSync(paths.project.file, "utf8")) as Record<string, unknown> & { Title: string };
    if (typeof json.Title === "string" && json.Title.trim()) {
      paths.project.json = json;
      paths.project.title = json.Title;
    }
  } catch {
    // Keep the old info; the next save or restart picks the file up.
  }
}

/**
 * Project Settings routes under `/api/settings/`. Every request must come from this machine (Host header) and carry
 * the `X-Vast-Editor` header, which a cross-site page cannot send without a preflight. Returns false for other paths.
 */
export async function handleSettingsRoute(paths: ProjectPaths, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith("/api/settings"))
    return false;

  const store = settingsStore(paths);
  const route = `${req.method} ${url.pathname}`;
  const reply = (status: number, body: unknown): true => {
    send(res, status, body);
    return true;
  };

  try {
    // EventSource cannot add headers; the event stream only ever says "something changed", never a value.
    const needsHeader = route !== "GET /api/settings/events";
    if (!LOCAL_HOST.test(req.headers.host ?? "") || (needsHeader && req.headers[SETTINGS_HEADER] !== "1"))
      throw new SettingsError("Project settings are only served to the editor on this machine", 403);

    const origin = req.headers.origin;
    if (origin && !LOCAL_HOST.test(origin.replace(/^https?:\/\//, "")))
      throw new SettingsError("Cross-site request refused", 403);

    switch (route) {
      case "GET /api/settings": {
        const schema = await store.schema();
        return reply(200, schema ? { schema: true, ...(await store.state()) } : { schema: false });
      }

      case "PUT /api/settings/schema": {
        await store.setSchema((await readJson(req)).schema);
        void watchers.get(store)?.refresh();
        return reply(200, { schema: true, ...(await store.state()) });
      }

      case "GET /api/settings/events": {
        let watcher = watchers.get(store);
        if (!watcher) {
          watcher = new SettingsWatcher(store);
          watchers.set(store, watcher);
        }

        watcher.attach(res);
        return true;
      }

      case "POST /api/settings/save": {
        const body = await readJson(req);
        const changes = (body.changes ?? {}) as Record<string, GroupChanges>;
        await store.save(changes);
        const schema = await store.requireSchema();
        if (Object.keys(changes).some((type) => schema.groups.find((g) => g.type === type)?.file === "$project"))
          reloadProjectInfo(paths);

        return reply(200, { schema: true, ...(await store.state()) });
      }

      case "POST /api/settings/reveal": {
        const body = await readJson(req);
        return reply(200, { value: await store.reveal(text(body, "type"), text(body, "field")) });
      }

      case "POST /api/settings/generate": {
        const body = await readJson(req);
        const result = await store.generate(text(body, "type"), text(body, "field"));
        return reply(200, { ...result, schema: true, ...(await store.state()) });
      }

      case "POST /api/settings/test": {
        const body = await readJson(req);
        const group = await store.group(text(body, "type"));
        const test = group.tests[Number(body.index)];
        if (!test)
          throw new SettingsError(`${group.title} has no test ${String(body.index)}`);

        if (test.action)
          return reply(200, await runSettingsAction(test.action, paths));

        return reply(200, await runConnectionTest(test, await groupValues(store, group), new Set(group.fields.filter((f) => f.secret).map((f) => f.name))));
      }

      case "POST /api/settings/local": {
        const body = await readJson(req);
        await store.setLocalPath(text(body, "target"), typeof body.path === "string" ? body.path : "");
        return reply(200, { schema: true, ...(await store.state()) });
      }

      case "POST /api/settings/export":
        await exportRoute(store, await readJson(req), res);
        return true;

      default:
        throw new SettingsError(`No route for ${route}`, 404);
    }
  } catch (error) {
    const status = error instanceof SettingsError ? error.status : error instanceof SyntaxError ? 400 : 500;
    send(res, status, { error: error instanceof Error ? error.message : String(error) });
  }

  return true;
}

/** A group's values for a connection test: public values and secrets, as text, by field name. */
async function groupValues(store: SettingsStore, group: SettingsGroupSchema): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  const publicValues = await store.publicValues(group);
  for (const field of group.fields)
    values[field.name] = field.secret ? await store.secretValue(group.type, field) : String(publicValues[field.name] ?? "");

  return values;
}

/**
 * `POST /api/settings/export`: `action` is
 * - `preview`: the variables with secrets masked (safe to show);
 * - `download`: the file itself, as an attachment;
 * - `save`: write it to `path` (absolute, outside the repository, git-ignored inside any other work tree). An existing
 *   file is only replaced with `overwrite: true`; otherwise the answer is 409 with the key diff (names, never values);
 * - `local`: `save` to the target's local development path with its local profile.
 */
async function exportRoute(store: SettingsStore, body: Record<string, unknown>, res: ServerResponse): Promise<void> {
  const schema = await store.requireSchema();
  const target = schema.targets.find((t) => t.id === body.target);
  if (!target)
    throw new SettingsError(`Unknown export target ${String(body.target)}`);

  const action = String(body.action ?? "preview");
  const local = action === "local" ? await store.localPath(target.id) : null;
  if (action === "local" && !local)
    throw new SettingsError(`${target.title} has no local development file`);

  const profile = action === "local" ? target.local?.profile : typeof body.profile === "string" ? body.profile : undefined;
  const { plan, text: content } = await store.renderEnv(target.id, profile);

  if (action === "preview") {
    return send(res, 200, {
      fileName: target.fileName,
      profile: plan.profile,
      problems: plan.problems,
      entries: plan.entries.map((e) => ({ name: e.name, source: e.source, secret: e.secret, set: e.value !== "", value: e.secret ? undefined : e.value })),
    });
  }

  if (action === "download") {
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Disposition", `attachment; filename="${target.fileName.replace(/"/g, "")}"`);
    res.end(content);
    return;
  }

  if (action !== "save" && action !== "local")
    throw new SettingsError(`Unknown export action ${action}`);

  const destination = local?.path ?? (typeof body.path === "string" ? body.path : "");
  let file: string;
  try {
    file = target.secrets ? checkSecretDestination(destination, store.options.protectedRoots) : destination;
  } catch (error) {
    throw new SettingsError(error instanceof Error ? error.message : String(error));
  }

  const existing = await SettingsStore.readExisting(file);
  const diff = diffEnvKeys(existing ?? "", plan.entries);
  if (existing !== null && body.overwrite !== true)
    return send(res, 409, { exists: true, path: file, diff, error: `${file} already exists` });

  if (!existsSync(file) || body.overwrite === true)
    await writeFileAtomic(file, content, target.secrets);

  send(res, 200, { written: file, diff, profile: plan.profile, problems: plan.problems });
}
