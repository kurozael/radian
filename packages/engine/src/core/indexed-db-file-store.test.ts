import { afterEach, describe, expect, it } from "vitest";
import { FileSystem, MemoryFileStore } from "./file-system.ts";
import { IndexedDbFileStore, type IdbFactoryLike } from "./indexed-db-file-store.ts";

/** A request the fake completes on a later task, like the browser. */
class FakeRequest<T> {
  /** The value once it succeeded. */
  result!: T;
  /** Why it failed. */
  error: unknown = null;
  /** Success callback. */
  onsuccess: ((event: unknown) => void) | null = null;
  /** Failure callback. */
  onerror: ((event: unknown) => void) | null = null;
  /** Upgrade callback (open requests). */
  onupgradeneeded: ((event: unknown) => void) | null = null;
}

/**
 * The subset of IndexedDB the store uses, over plain maps: databases outlive their connections, so reopening one
 * models a page reload. Counts committed read-write transactions.
 */
function fakeIndexedDb() {
  const databases = new Map<string, Map<string, string>>();
  const counts = { writes: 0 };
  const factory: IdbFactoryLike = {
    open(name) {
      const request = new FakeRequest<never>();
      setTimeout(() => {
        const created = !databases.has(name);
        if (created)
          databases.set(name, new Map());

        const records = databases.get(name)!;
        const database = {
          onversionchange: null as ((event: unknown) => void) | null,
          createObjectStore() {},
          close() {},
          transaction(_store: string, mode: "readonly" | "readwrite") {
            const operations: (() => void)[] = [];
            const sorted = () => [...records.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
            const read = <T>(compute: () => T) => {
              const query = new FakeRequest<T>();
              operations.push(() => {
                query.result = compute();
                query.onsuccess?.({});
              });
              return query;
            };
            const transaction = {
              oncomplete: null as ((event: unknown) => void) | null,
              onerror: null as ((event: unknown) => void) | null,
              onabort: null as ((event: unknown) => void) | null,
              objectStore: () => ({
                put: (value: string, key: string) => operations.push(() => records.set(key, value)),
                delete: (key: string) => operations.push(() => records.delete(key)),
                getAllKeys: () => read(() => sorted().map(([key]) => key as unknown)),
                getAll: () => read(() => sorted().map(([, value]) => value as unknown)),
              }),
            };
            setTimeout(() => {
              for (const operation of operations)
                operation();

              if (mode === "readwrite")
                counts.writes++;

              transaction.oncomplete?.({});
            });
            return transaction;
          },
        };
        (request as { result: unknown }).result = database;
        if (created)
          request.onupgradeneeded?.({});

        request.onsuccess?.({});
      });
      return request as never;
    },
  };

  return { factory, databases, counts };
}

describe("IndexedDbFileStore", () => {
  const original = FileSystem.data.backing;
  afterEach(() => FileSystem.data.setStore(original));

  it("keeps files across reopening, with synchronous reads after loading", async () => {
    const { factory } = fakeIndexedDb();
    const store = (await IndexedDbFileStore.open("vast.data.test", factory))!;
    expect(store.exists("notice_ack")).toBe(false);
    store.writeText("notice_ack", "1");
    store.writeText("saves/slot1.json", "{\"a\":1}");
    expect(store.readText("notice_ack")).toBe("1");
    await store.flush();

    const reopened = (await IndexedDbFileStore.open("vast.data.test", factory))!;
    expect(reopened.readText("notice_ack")).toBe("1");
    expect(reopened.readText("saves/slot1.json")).toBe("{\"a\":1}");
    expect(reopened.list("saves", false)).toEqual(["slot1.json"]);
    expect(reopened.directoryExists("saves")).toBe(true);
  });

  it("writes a burst of changes in one transaction and persists deletes", async () => {
    const { factory, databases, counts } = fakeIndexedDb();
    const store = (await IndexedDbFileStore.open("vast.data.test", factory))!;
    store.writeText("a", "1");
    store.writeText("a", "2");
    store.writeText("b", "3");
    store.delete("b");
    await store.flush();
    expect(counts.writes).toBe(1);
    expect([...databases.get("vast.data.test")!]).toEqual([["a", "2"]]);

    store.delete("a");
    await store.flush();
    expect(counts.writes).toBe(2);
    expect(databases.get("vast.data.test")!.size).toBe(0);
    expect((await IndexedDbFileStore.open("vast.data.test", factory))!.exists("a")).toBe(false);
  });

  it("keeps changes made while a write is in flight", async () => {
    const { factory, databases } = fakeIndexedDb();
    const store = (await IndexedDbFileStore.open("vast.data.test", factory))!;
    store.writeText("a", "1");
    await Promise.resolve();
    await Promise.resolve();
    store.writeText("a", "2");
    store.writeText("c", "3");
    await store.flush();
    expect(Object.fromEntries(databases.get("vast.data.test")!)).toEqual({ a: "2", c: "3" });
  });

  it("opens nothing without IndexedDB", async () => {
    expect(await IndexedDbFileStore.open("vast.data.test", undefined)).toBeNull();
  });
});

describe("FileSystem.preloadData", () => {
  const original = FileSystem.data.backing;
  afterEach(() => FileSystem.data.setStore(original));

  it("makes FileSystem.data durable and carries over earlier writes", async () => {
    const { factory } = fakeIndexedDb();
    FileSystem.data.setStore(new MemoryFileStore());
    FileSystem.data.writeAllText("early.txt", "before preload");
    await FileSystem.preloadData("vast.data.test", factory);
    expect(FileSystem.data.backing).toBeInstanceOf(IndexedDbFileStore);
    FileSystem.data.writeJson("settings.json", { volume: 0.5 });
    await (FileSystem.data.backing as IndexedDbFileStore).flush();

    // A new session: memory starts empty, then the same database loads.
    FileSystem.data.setStore(new MemoryFileStore());
    expect(FileSystem.data.fileExists("early.txt")).toBe(false);
    await FileSystem.preloadData("vast.data.test", factory);
    expect(FileSystem.data.readAllText("early.txt")).toBe("before preload");
    expect(FileSystem.data.readJson<{ volume: number }>("settings.json")).toEqual({ volume: 0.5 });
    expect(FileSystem.data.findFile("", "*.json")).toEqual(["settings.json"]);
  });

  it("stays in memory when IndexedDB is unavailable", async () => {
    const memory = new MemoryFileStore();
    FileSystem.data.setStore(memory);
    await FileSystem.preloadData("vast.data.test");
    expect(FileSystem.data.backing).toBe(memory);
  });
});
