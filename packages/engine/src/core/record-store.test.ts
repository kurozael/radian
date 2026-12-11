import { describe, expect, it } from "vitest";
import { MemoryFileStore } from "./file-system.ts";
import { MemoryRecordStore, RecordWriter } from "./record-store.ts";
import { BaseFileSystem } from "./file-system.ts";

describe("MemoryRecordStore", () => {
  it("keeps records by kind in first-written order and rolls a transaction back", () => {
    const store = new MemoryRecordStore("test.db");
    store.put("a", "1", '{"x":1}');
    store.put("b", "1", "2");
    store.put("a", "2", "3");
    store.put("a", "1", '{"x":4}');
    expect(store.readAll()).toEqual([
      { kind: "a", id: "1", json: '{"x":4}' },
      { kind: "a", id: "2", json: "3" },
      { kind: "b", id: "1", json: "2" },
    ]);

    store.begin();
    store.put("a", "3", "5");
    store.delete("b", "1");
    store.setMeta("m", "v");
    store.rollback();
    expect(store.count()).toBe(3);
    expect(store.getMeta("m")).toBeNull();
  });

  it("persists itself as one JSON file in a backing store and reads it back", () => {
    const files = new MemoryFileStore();
    const store = new MemoryRecordStore("world.db", files);
    store.begin();
    store.put("player", "7", '{"Credits":5}');
    store.setMeta("Version", "1");
    expect(files.exists("world.db.json")).toBe(false);
    store.commit();
    const reopened = new MemoryRecordStore("world.db", files);
    expect(reopened.readAll()).toEqual([{ kind: "player", id: "7", json: '{"Credits":5}' }]);
    expect(reopened.getMeta("Version")).toBe("1");
  });

  it("is opened once per backing store through FileSystem.openRecords", () => {
    const files = new MemoryFileStore();
    const fs = new BaseFileSystem(files);
    const first = fs.openRecords("w.db");
    first.put("k", "1", "1");
    expect(fs.openRecords("w.db")).toBe(first);
    fs.setStore(new MemoryFileStore());
    expect(fs.openRecords("w.db").count()).toBe(0);
    fs.setStore(files);
    expect(fs.openRecords("w.db").count()).toBe(1);
  });
});

describe("RecordWriter", () => {
  it("writes only records whose JSON changed, and sweeps the ones that left a section", () => {
    const store = new MemoryRecordStore("w.db");
    const puts: string[] = [];
    const put = store.put.bind(store);
    store.put = (kind, id, json) => {
      puts.push(`${kind}/${id}`);
      put(kind, id, json);
    };
    const writer = new RecordWriter(store);
    writer.batch(() => {
      writer.write("order", "a", { Price: 1 });
      writer.write("order", "b", { Price: 2 });
    });
    expect(puts).toEqual(["order/a", "order/b"]);
    writer.takeStats();

    puts.length = 0;
    writer.batch(() => {
      writer.write("order", "a", { Price: 1 });
      writer.write("order", "b", { Price: 3 });
      writer.sweep("order", new Set(["b"]));
    });
    expect(puts).toEqual(["order/b"]);
    expect(store.readAll().map((r) => r.id)).toEqual(["b"]);
    const stats = writer.takeStats();
    expect(stats).toMatchObject({ rows: 1, unchanged: 1, deleted: 1 });
  });

  it("re-reads the store after a failed batch, so a later sweep still sees every stored record", () => {
    const store = new MemoryRecordStore("w.db");
    const writer = new RecordWriter(store);
    writer.batch(() => writer.write("k", "kept", 1));
    expect(() =>
      writer.batch(() => {
        writer.write("k", "lost", 2);
        throw new Error("disk full");
      }),
    ).toThrow("disk full");
    expect(store.readAll().map((r) => r.id)).toEqual(["kept"]);
    expect(writer.has("k", "lost")).toBe(false);
    writer.batch(() => writer.sweep("k", new Set()));
    expect(store.count()).toBe(0);
  });
});
