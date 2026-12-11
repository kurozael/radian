import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RecordWriter } from "./core/record-store.ts";
import { NodeFileStore } from "./node.ts";
import { RECORD_SCHEMA_VERSION, SqliteRecordStore, loadSqlite } from "./sqlite-record-store.ts";

/** Folders made by a test, removed after it. */
const folders: string[] = [];

/** A fresh temporary folder. */
function folder(): string {
  const path = mkdtempSync(join(tmpdir(), "vast-records-"));
  folders.push(path);
  return path;
}

afterEach(() => {
  for (const path of folders.splice(0))
    rmSync(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

describe("SqliteRecordStore", () => {
  it("round-trips records and meta through the file, in WAL mode at the current schema version", () => {
    const path = join(folder(), "w.db");
    const store = new SqliteRecordStore(path);
    store.begin();
    store.put("player", "1", '{"Credits":10}');
    store.put("station", "s", '{"Name":"Haven"}');
    store.put("player", "1", '{"Credits":11}');
    store.setMeta("ImportedFrom", "vast_save.json");
    store.commit();
    store.close();

    const reopened = new SqliteRecordStore(path, { worker: false });
    expect(reopened.readAll()).toEqual([
      { kind: "player", id: "1", json: '{"Credits":11}' },
      { kind: "station", id: "s", json: '{"Name":"Haven"}' },
    ]);
    expect(reopened.getMeta("ImportedFrom")).toBe("vast_save.json");
    const db = new (loadSqlite().DatabaseSync)(path);
    expect((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(RECORD_SCHEMA_VERSION);
    db.close();
    reopened.close();
  });

  it("is what the Node data folder store opens", () => {
    const root = folder();
    const records = new NodeFileStore(root).openRecords("vast_save.db");
    expect(records).toBeInstanceOf(SqliteRecordStore);
    records.put("k", "1", "1");
    records.close();
    expect(existsSync(join(root, "vast_save.db"))).toBe(true);
  });

  it("rolls back a failed transaction, leaving the last commit", () => {
    const store = new SqliteRecordStore(join(folder(), "w.db"), { worker: false });
    const writer = new RecordWriter(store);
    writer.batch(() => writer.write("k", "a", 1));
    expect(() =>
      writer.batch(() => {
        writer.write("k", "a", 2);
        writer.write("k", "b", 3);
        throw new Error("crash");
      }),
    ).toThrow("crash");
    expect(store.readAll()).toEqual([{ kind: "k", id: "a", json: "1" }]);
    store.close();
  });

  it("keeps the database consistent when the process dies in the middle of a save", () => {
    const path = join(folder(), "w.db");
    const store = new SqliteRecordStore(path, { worker: false });
    store.begin();
    for (let i = 0; i < 100; i++)
      store.put("player", String(i), JSON.stringify({ Credits: i }));
    store.commit();
    store.close();

    // A child process opens the same file, writes half of a new save inside one transaction and is killed before it
    // commits (SIGKILL: no handlers, no cleanup), the way a crash or an OOM kill ends a server mid-save.
    const script = `
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
      const db = new DatabaseSync(${JSON.stringify(path)});
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
      db.exec("BEGIN IMMEDIATE");
      const put = db.prepare("INSERT INTO records (kind, id, json) VALUES (?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET json = excluded.json");
      for (let i = 0; i < 50; i++) put.run("player", String(i), JSON.stringify({ Credits: -1 }));
      db.exec("DELETE FROM records WHERE kind = 'player' AND id = '99'");
      process.kill(process.pid, "SIGKILL");
    `;
    const child = spawnSync(process.execPath, ["--no-warnings", "-e", script], { encoding: "utf8" });
    expect(child.signal === "SIGKILL" || child.status !== 0).toBe(true);

    const reopened = new SqliteRecordStore(path, { worker: false });
    const rows = reopened.readAll();
    expect(rows).toHaveLength(100);
    expect(rows.every((row, i) => row.json === JSON.stringify({ Credits: i }))).toBe(true);
    const db = new (loadSqlite().DatabaseSync)(path);
    expect((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check).toBe("ok");
    db.close();
    reopened.close();
  });

  it("backs up a consistent copy on its worker while the game keeps writing", async () => {
    const root = folder();
    const store = new SqliteRecordStore(join(root, "w.db"));
    store.begin();
    for (let i = 0; i < 500; i++)
      store.put("k", String(i), JSON.stringify({ i, pad: "x".repeat(500) }));
    store.commit();
    const backup = store.backupTo("w.boot.db");
    store.begin();
    store.put("k", "after", "1");
    store.commit();
    await backup;
    const copy = new SqliteRecordStore(join(root, "w.boot.db"), { worker: false });
    expect(copy.count()).toBeGreaterThanOrEqual(500);
    expect(copy.readAll().slice(0, 500).every((row, i) => row.id === String(i))).toBe(true);
    copy.close();
    store.close();
  });

  it("refuses a file written by a newer schema", () => {
    const path = join(folder(), "w.db");
    const db = new (loadSqlite().DatabaseSync)(path);
    db.exec(`PRAGMA user_version = ${RECORD_SCHEMA_VERSION + 1}`);
    db.close();
    expect(() => new SqliteRecordStore(path, { worker: false })).toThrow(/newer than this build/);
  });

  it("keeps only the SQLite ExperimentalWarning out of the log", () => {
    const script = `
      process.on("warning", (w) => console.log("WARN " + w.name + ": " + w.message));
      const { loadSqlite } = await import(${JSON.stringify(new URL("./sqlite-record-store.ts", import.meta.url).href)});
      loadSqlite();
      process.emitWarning("something else", "ExperimentalWarning");
      await new Promise((r) => setTimeout(r, 20));
    `;
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { encoding: "utf8" });
    const output = child.stdout + child.stderr;
    expect(output).not.toMatch(/SQLite is an experimental/);
    expect(output).toMatch(/something else/);
  });
});
