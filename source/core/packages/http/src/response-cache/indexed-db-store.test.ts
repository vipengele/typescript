import { afterEach, describe, expect, it, vi } from "vitest";
import {
  freshIndexedDb,
  type IndexedDbScript,
  type PendingOpen,
  pendingOpen,
  quotaError,
  scriptedIndexedDb,
  settled,
  uniqueName,
} from "./fake-indexed-db.test-support";
import { indexedDbResponseStore, OPEN_DEADLINE_MS } from "./indexed-db-store";
import type { ResponseKey, ResponseStore, ResponseStoreEvent, StoredResponse } from "./store";

// Runs against fake-indexeddb under Node and the real `indexedDB` in Chromium; every failure is
// scripted by wrapping the factory.

const HEADERS: StoredResponse["headers"] = [["etag", '"1"']];

const key = (partition: string, url: string, method = "GET"): ResponseKey => ({ partition, method, url });

const response = (body: string, headers = HEADERS): StoredResponse => ({
  status: 200,
  statusText: "OK",
  headers,
  body: new TextEncoder().encode(body),
  etag: '"1"',
  vary: [["accept", null]],
  storedAt: 1,
  validatedAt: 1,
});

const sizeOf = ({ partition, method, url }: ResponseKey, stored: StoredResponse): number =>
  stored.body.byteLength + new TextEncoder().encode(partition + method + url).byteLength + JSON.stringify(stored.headers).length;

const bodyOf = (stored: StoredResponse | undefined): string | undefined =>
  stored === undefined ? undefined : new TextDecoder().decode(stored.body);

const A = key("p", "https://a/a");
const B = key("p", "https://a/b");
const C = key("p", "https://a/c");
const D = key("p", "https://a/d");
const E = key("p", "https://a/e");
/** Three entries of this size each: `A`, `B` and `C` with a ten-byte body. */
const ENTRY = sizeOf(A, response("0123456789"));

const opened: { factory: IDBFactory; name: string }[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const { factory, name } of opened.splice(0)) {
    await settled(factory.deleteDatabase(name));
  }
});

/**
 * Resolves once the uses recorded so far have committed: a read of any entry is a readonly transaction
 * over `responses`, which waits for every earlier readwrite one over it.
 */
async function recorded(store: ResponseStore): Promise<void> {
  await store.get(key("recorded", "https://recorded"));
}

/** Opens `name` on `factory` directly, at whatever version it holds, bypassing every store. */
function rawOpen(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve) => {
    const request = factory.open(name);
    request.onsuccess = () => resolve(request.result);
  });
}

/** Resolves what `request` read. */
function read<T>(request: IDBRequest): Promise<T> {
  return new Promise((resolve) => {
    request.onsuccess = () => resolve(request.result as T);
  });
}

/**
 * Expects every metadata row to have a body and every body a row, the running total to equal the
 * rows' sizes, and resolves the URLs held, read through a connection of the test's own.
 */
async function consistent(factory: IDBFactory, name: string): Promise<string[]> {
  const raw = await rawOpen(factory, name);
  const transaction = raw.transaction(["responses", "bodies", "meta"], "readonly");
  const [rows, bodies, total] = await Promise.all([
    read<{ url: string; size: number }[]>(transaction.objectStore("responses").getAll()),
    read<{ url: string }[]>(transaction.objectStore("bodies").getAll()),
    read<{ bytes: number } | undefined>(transaction.objectStore("meta").get("total")),
  ]);
  raw.close();
  expect(bodies.map(({ url }) => url)).toEqual(rows.map(({ url }) => url));
  expect(total?.bytes ?? 0).toBe(rows.reduce((sum, { size }) => sum + size, 0));
  return rows.map(({ url }) => url);
}

function open(options: { maxBytes?: number; script?: IndexedDbScript; name?: string; factory?: IDBFactory } = {}): {
  store: ResponseStore;
  events: ResponseStoreEvent[];
  factory: IDBFactory;
  name: string;
} {
  const factory = options.factory ?? freshIndexedDb();
  const name = options.name ?? uniqueName();
  opened.push({ factory, name });
  const indexedDB = options.script === undefined ? factory : scriptedIndexedDb(factory, options.script);
  const store = indexedDbResponseStore({ name, maxBytes: options.maxBytes ?? 1_000_000, indexedDB });
  const events: ResponseStoreEvent[] = [];
  store.events.on((event) => events.push(event));
  return { store, events, factory, name };
}

describe("indexedDbResponseStore", () => {
  it("returns what was put, and undefined for another partition or method", async () => {
    const { store, events } = open();
    const stored = response("x");
    await store.put(A, stored);
    expect(await store.get(A)).toEqual(stored);
    expect(await store.get(key("q", A.url))).toBeUndefined();
    expect(await store.get(key("p", A.url, "HEAD"))).toBeUndefined();
    expect(events).toEqual([]);
  });

  it("opens globalThis.indexedDB when given no factory", async () => {
    const factory = freshIndexedDb();
    vi.stubGlobal("indexedDB", factory);
    const name = uniqueName();
    opened.push({ factory, name });
    const store = indexedDbResponseStore({ name, maxBytes: 1000 });
    await store.put(A, response("x"));
    expect(bodyOf(await store.get(A))).toBe("x");
  });

  it("a put replaces the entry under the same key", async () => {
    const { store } = open();
    await store.put(A, response("first"));
    await store.put(A, response("second"));
    expect(bodyOf(await store.get(A))).toBe("second");
  });

  it("evicts the least recently used entry to stay within maxBytes", async () => {
    const { store } = open({ maxBytes: 2 * ENTRY });
    await store.put(A, response("0123456789"));
    await store.put(B, response("0123456789"));
    await store.get(A);
    await recorded(store);
    await store.put(C, response("0123456789"));
    expect(bodyOf(await store.get(A))).toBe("0123456789");
    expect(await store.get(B)).toBeUndefined();
    expect(bodyOf(await store.get(C))).toBe("0123456789");
  });

  it("evicts as many entries as the new one needs", async () => {
    const { store } = open({ maxBytes: 2 * ENTRY });
    await store.put(A, response("0123456789"));
    await store.put(B, response("0123456789"));
    await store.put(C, response("0123456789".repeat(2)));
    expect(await store.get(A)).toBeUndefined();
    expect(await store.get(B)).toBeUndefined();
    expect(bodyOf(await store.get(C))).toBe("0123456789".repeat(2));
  });

  it("replacing an entry does not count its old size against the bound", async () => {
    const { store } = open({ maxBytes: 2 * ENTRY });
    await store.put(A, response("0123456789"));
    await store.put(B, response("0123456789"));
    await store.put(A, response("abcdefghij"));
    expect(bodyOf(await store.get(A))).toBe("abcdefghij");
    expect(bodyOf(await store.get(B))).toBe("0123456789");
  });

  it("never stores an entry larger than maxBytes, and keeps the others", async () => {
    const { store, events } = open({ maxBytes: ENTRY });
    await store.put(A, response("0123456789"));
    await store.put(B, response("0123456789x"));
    expect(await store.get(B)).toBeUndefined();
    expect(bodyOf(await store.get(A))).toBe("0123456789");
    expect(events).toEqual([]);
  });

  it("two stores writing one database together stay within maxBytes", async () => {
    const factory = freshIndexedDb();
    const name = uniqueName();
    const maxBytes = 3 * ENTRY;
    const first = open({ factory, name, maxBytes }).store;
    const second = open({ factory, name, maxBytes }).store;
    const keys = Array.from({ length: 10 }, (_, index) => key("p", `https://a/${index}`));
    await Promise.all(keys.map((k, index) => (index % 2 === 0 ? first : second).put(k, response("0123456789"))));
    const held = (await Promise.all(keys.map((k) => first.get(k)))).filter((stored) => stored !== undefined);
    expect(held.length * ENTRY).toBeLessThanOrEqual(maxBytes);
    expect(held).toHaveLength(3);
    expect(await consistent(factory, name)).toHaveLength(3);
  });

  describe("bodies", () => {
    it("a recorded use and a touch rewrite the metadata alone, never the body", async () => {
      const written: string[] = [];
      const { store } = open({
        script: {
          put: (target, value) => {
            written.push(target.name);
            return target.put(value);
          },
        },
      });
      await store.put(A, response("a"));
      expect(written).toEqual(["responses", "bodies", "meta"]);
      written.length = 0;
      await store.get(A);
      await recorded(store);
      await store.touch(A, { validatedAt: 9, headers: [["etag", '"2"']] });
      expect(written).toEqual(["responses", "responses", "meta"]);
      expect(bodyOf(await store.get(A))).toBe("a");
    });

    it("leaves no body without its entry, nor an entry without its body", async () => {
      const { store, factory, name } = open({ maxBytes: 3 * ENTRY });
      await store.put(A, response("0123456789"));
      await store.put(A, response("abcdefghij"));
      expect(await consistent(factory, name)).toEqual([A.url]);
      await store.put(B, response("0123456789"));
      await store.put(C, response("0123456789"));
      await store.put(D, response("0123456789"));
      expect((await consistent(factory, name)).sort()).toEqual([B.url, C.url, D.url]);
      await store.delete(B);
      expect((await consistent(factory, name)).sort()).toEqual([C.url, D.url]);
      await store.touch(C, { validatedAt: 9, headers: [["etag", `"${"x".repeat(3 * ENTRY)}"`]] });
      expect(await consistent(factory, name)).toEqual([D.url]);
      await store.put(key("q", A.url), response("q"));
      await store.deleteMatching("p", D.url);
      expect(await consistent(factory, name)).toEqual([A.url]);
      await store.put(E, response("e"));
      await store.deletePartition("q");
      expect(await consistent(factory, name)).toEqual([E.url]);
      await store.clear();
      expect(await consistent(factory, name)).toEqual([]);
    });

    it("an abort after the metadata is written rolls back the body, the metadata and the total", async () => {
      let refuse = false;
      const { store, events, factory, name } = open({
        script: {
          put: (target, value) => {
            if (refuse && target.name === "bodies") {
              throw new Error("disk");
            }
            return target.put(value);
          },
        },
      });
      await store.put(A, response("first"));
      refuse = true;
      await store.put(A, response("second"));
      await store.put(B, response("b"));
      refuse = false;
      expect(await consistent(factory, name)).toEqual([A.url]);
      expect(bodyOf(await store.get(A))).toBe("first");
      expect(events).toEqual([
        { kind: "write-failed", operation: "put", error: new Error("disk") },
        { kind: "write-failed", operation: "put", error: new Error("disk") },
      ]);
    });
  });

  describe("the running total", () => {
    /** Counts each step a key cursor takes over the `use` index while `during` runs. */
    async function stepsOverUse(steps: { count: number }, during: () => Promise<void>): Promise<number> {
      steps.count = 0;
      await during();
      return steps.count;
    }

    /** Twenty keys, each of whose entries with a ten-byte body is {@link PADDED} bytes. */
    const keys = Array.from({ length: 20 }, (_, index) => key("p", `https://a/${String(index).padStart(2, "0")}`));
    const PADDED = sizeOf(key("p", "https://a/00"), response("0123456789"));

    function counted(maxBytes: number) {
      const steps = { count: 0 };
      const context = open({
        maxBytes,
        script: {
          continued: (index) => {
            if (index === "use") {
              steps.count += 1;
            }
          },
        },
      });
      return { ...context, steps };
    }

    it("a put under the bound deletes nothing and steps over no other entry", async () => {
      const { store, steps } = counted(30 * PADDED);
      for (const k of keys) {
        await store.put(k, response("0123456789"));
      }
      expect(await stepsOverUse(steps, () => store.put(key("p", "https://a/xx"), response("0123456789")))).toBe(0);
      expect(await stepsOverUse(steps, () => store.touch(keys[0] as ResponseKey, { validatedAt: 2, headers: HEADERS }))).toBe(0);
      const held = await Promise.all(keys.map((k) => store.get(k)));
      expect(held.every((stored) => stored !== undefined)).toBe(true);
    });

    it("a put past the bound steps over only the entries it deletes", async () => {
      const { store, steps } = counted(20 * PADDED);
      for (const k of keys) {
        await store.put(k, response("0123456789"));
      }
      expect(await stepsOverUse(steps, () => store.put(key("p", "https://a/xx"), response("0123456789")))).toBe(1);
      expect(await store.get(keys[0] as ResponseKey)).toBeUndefined();
      expect(bodyOf(await store.get(keys[1] as ResponseKey))).toBe("0123456789");
    });

    /** Puts `keys` into a store bounded at three entries, and expects every one of them still held. */
    async function fillsToTheBound(store: ResponseStore, keys: ResponseKey[], held: ResponseKey[]): Promise<void> {
      for (const k of keys) {
        await store.put(k, response("0123456789"));
      }
      const found = await Promise.all(held.map((k) => store.get(k)));
      expect(found.map(bodyOf)).toEqual(held.map(() => "0123456789"));
    }

    it("counts a replaced entry once", async () => {
      const { store } = open({ maxBytes: 3 * ENTRY });
      await fillsToTheBound(store, [A, B, A], [A, B]);
      await fillsToTheBound(store, [C], [A, B, C]);
    });

    it("drops a deleted entry, and nothing for one never stored", async () => {
      const { store } = open({ maxBytes: 3 * ENTRY });
      await fillsToTheBound(store, [A, B, C], [A, B, C]);
      await store.delete(B);
      await store.delete(D);
      await fillsToTheBound(store, [D], [A, C, D]);
    });

    it("drops the entries deletePartition removes", async () => {
      const { store } = open({ maxBytes: 3 * ENTRY });
      const other = key("q", A.url);
      await fillsToTheBound(store, [A, B, other], [A, B, other]);
      await store.deletePartition("p");
      await fillsToTheBound(store, [C, D], [other, C, D]);
    });

    it("drops the entries deleteMatching removes", async () => {
      const { store } = open({ maxBytes: 3 * ENTRY });
      await fillsToTheBound(store, [A, B, C], [A, B, C]);
      await store.deleteMatching("p", B.url);
      await fillsToTheBound(store, [D], [A, C, D]);
    });

    it("starts from nothing after clear", async () => {
      const { store } = open({ maxBytes: 3 * ENTRY });
      await fillsToTheBound(store, [A, B, C], [A, B, C]);
      await store.clear();
      await fillsToTheBound(store, [C, D, E], [C, D, E]);
    });

    it("drops the entries an eviction deletes", async () => {
      const { store } = open({ maxBytes: 3 * ENTRY });
      await fillsToTheBound(store, [A, B, C, D], [B, C, D]);
      expect(await store.get(A)).toBeUndefined();
      await store.delete(B);
      await fillsToTheBound(store, [E], [C, D, E]);
    });

    it("counts a touched entry at its new size, and drops one a touch deletes", async () => {
      const { store } = open({ maxBytes: 3 * ENTRY });
      await fillsToTheBound(store, [A, B, C], [A, B, C]);
      await store.touch(B, { validatedAt: 9, headers: HEADERS });
      await store.touch(C, { validatedAt: 9, headers: [["etag", `"${"x".repeat(3 * ENTRY)}"`]] });
      expect(await store.get(C)).toBeUndefined();
      await fillsToTheBound(store, [D], [A, B, D]);
    });
  });

  describe("recording a read's use", () => {
    it("reads the metadata and body in a readonly transaction and records the use over the metadata alone after it", async () => {
      const transactions: [IDBTransactionMode | undefined, string | string[]][] = [];
      const { store } = open({
        script: {
          transaction: (database, names, mode) => {
            transactions.push([mode, names]);
            return database.transaction(names, mode);
          },
        },
      });
      await store.put(A, response("a"));
      transactions.length = 0;
      await store.get(A);
      await store.get(B);
      await recorded(store);
      const hit: [IDBTransactionMode, string[]] = ["readonly", ["responses", "bodies"]];
      expect(transactions).toEqual([hit, ["readwrite", ["responses"]], hit, hit]);
    });

    it("returns a hit while a readwrite transaction on the meta store is still pending", async () => {
      const { store, factory, name } = open();
      await store.put(A, response("a"));
      const raw = await new Promise<IDBDatabase>((resolve) => {
        const request = factory.open(name);
        request.onsuccess = () => resolve(request.result);
      });
      let holding = true;
      const transaction = raw.transaction(["meta"], "readwrite");
      const hold = (): void => {
        const request = transaction.objectStore("meta").get("total");
        request.onsuccess = () => {
          if (holding) {
            hold();
          }
        };
      };
      hold();
      const finished = new Promise<void>((resolve) => {
        transaction.oncomplete = () => resolve();
      });
      expect(bodyOf(await store.get(A))).toBe("a");
      holding = false;
      await finished;
      await recorded(store);
      raw.close();
    });

    it("returns the entry, and reports nothing, when recording its use fails", async () => {
      let refuse = false;
      const { store, events } = open({
        script: {
          put: (target, value) => {
            if (refuse) {
              throw quotaError();
            }
            return target.put(value);
          },
        },
      });
      const stored = response("a");
      await store.put(A, stored);
      refuse = true;
      expect(await store.get(A)).toEqual(stored);
      await recorded(store);
      expect(events).toEqual([]);
    });

    it("writes nothing for an entry deleted between the read and the use", async () => {
      let deleting: Promise<void> | undefined;
      const context = open({
        script: {
          transaction: (database, names, mode) => {
            const transaction = database.transaction(names, mode);
            // Created after the read's transaction and before the use's, so it runs between them.
            if (mode === "readonly" && deleting === undefined) {
              deleting = context.store.deletePartition("p");
            }
            return transaction;
          },
        },
      });
      const stored = response("a");
      const other = key("q", A.url);
      await context.store.put(A, stored);
      await context.store.put(other, response("q"));
      expect(await context.store.get(A)).toEqual(stored);
      await deleting;
      expect(await context.store.get(A)).toBeUndefined();
      expect(bodyOf(await context.store.get(other))).toBe("q");
      expect(context.events).toEqual([]);
    });
  });

  describe("touch", () => {
    it("updates the validation time and headers of an existing entry", async () => {
      const { store } = open();
      await store.put(A, response("x"));
      await store.touch(A, { validatedAt: 9, headers: [["etag", '"2"']] });
      expect(await store.get(A)).toMatchObject({ validatedAt: 9, storedAt: 1, headers: [["etag", '"2"']] });
    });

    it("does nothing when the entry is gone", async () => {
      const { store, events } = open();
      await store.touch(A, { validatedAt: 9, headers: [] });
      expect(await store.get(A)).toBeUndefined();
      expect(events).toEqual([]);
    });

    it("deletes an entry its new headers take past maxBytes", async () => {
      const { store } = open({ maxBytes: ENTRY });
      await store.put(A, response("0123456789"));
      await store.touch(A, { validatedAt: 9, headers: [["etag", '"22"']] });
      expect(await store.get(A)).toBeUndefined();
    });

    it("evicts another entry to make room for grown headers", async () => {
      const { store } = open({ maxBytes: 2 * ENTRY });
      await store.put(A, response("0123456789"));
      await store.put(B, response("0123456789"));
      await store.touch(B, { validatedAt: 9, headers: [["etag", '"22"']] });
      expect(await store.get(A)).toBeUndefined();
      expect(await store.get(B)).toMatchObject({ validatedAt: 9 });
    });
  });

  describe("deletes", () => {
    it("delete removes one entry", async () => {
      const { store } = open();
      await store.put(A, response("a"));
      await store.put(B, response("b"));
      await store.delete(A);
      expect(await store.get(A)).toBeUndefined();
      expect(bodyOf(await store.get(B))).toBe("b");
    });

    it("deletePartition removes every method and URL of one partition and nothing of another", async () => {
      const { store } = open();
      await store.put(key("o", A.url), response("o"));
      await store.put(A, response("a"));
      await store.put(key("p", A.url, "HEAD"), response("h"));
      await store.put(key("p2", A.url), response("p2"));
      await store.deletePartition("p");
      expect(await store.get(A)).toBeUndefined();
      expect(await store.get(key("p", A.url, "HEAD"))).toBeUndefined();
      expect(bodyOf(await store.get(key("o", A.url)))).toBe("o");
      expect(bodyOf(await store.get(key("p2", A.url)))).toBe("p2");
    });

    it("deleteMatching removes the URLs of one partition under a prefix", async () => {
      const { store } = open();
      await store.put(key("p", "https://a/repos"), response("before"));
      await store.put(key("p", "https://a/users/1"), response("1"));
      await store.put(key("p", "https://a/users/2", "HEAD"), response("2"));
      await store.put(key("p", "https://a/zebra"), response("after"));
      await store.put(key("q", "https://a/users/1"), response("q"));
      await store.deleteMatching("p", "https://a/users/");
      expect(await store.get(key("p", "https://a/users/1"))).toBeUndefined();
      expect(await store.get(key("p", "https://a/users/2", "HEAD"))).toBeUndefined();
      expect(bodyOf(await store.get(key("p", "https://a/repos")))).toBe("before");
      expect(bodyOf(await store.get(key("p", "https://a/zebra")))).toBe("after");
      expect(bodyOf(await store.get(key("q", "https://a/users/1")))).toBe("q");
    });

    it("deleteMatching on an empty store resolves", async () => {
      const { store, events } = open();
      await store.deleteMatching("p", "https://a/");
      expect(events).toEqual([]);
    });

    it("clear removes every entry", async () => {
      const { store } = open();
      await store.put(A, response("a"));
      await store.put(key("q", B.url), response("b"));
      await store.clear();
      expect(await store.get(A)).toBeUndefined();
      expect(await store.get(key("q", B.url))).toBeUndefined();
    });
  });

  describe("generation", () => {
    it("a put given the current generation stores, and one given a generation read before a delete or clear stores nothing", async () => {
      const { store, events } = open();
      await store.put(A, response("a"), await store.generation("p"));
      expect(bodyOf(await store.get(A))).toBe("a");

      for (const remove of [() => store.deletePartition("p"), () => store.deleteMatching("q", "https://a/"), () => store.clear()]) {
        const before = await store.generation("p");
        await remove();
        await store.put(B, response("b"), before);
        expect(await store.get(B)).toBeUndefined();
      }
      await store.put(B, response("b"));
      expect(bodyOf(await store.get(B))).toBe("b");
      expect(events).toEqual([]);
    });

    it("a delete on one connection drops a put on another whose generation was read before it", async () => {
      const factory = freshIndexedDb();
      const name = uniqueName();
      const first = open({ factory, name }).store;
      const second = open({ factory, name }).store;
      const before = await second.generation("p");
      await first.deletePartition("p");
      await second.put(A, response("a"), before);
      expect(await first.get(A)).toBeUndefined();
      expect(await second.get(A)).toBeUndefined();
      await second.put(A, response("a"), await second.generation("p"));
      expect(bodyOf(await first.get(A))).toBe("a");
    });
  });

  describe("connection", () => {
    it("reopens after another connection deletes the database", async () => {
      const { store, factory, name } = open();
      await store.put(A, response("a"));
      await settled(factory.deleteDatabase(name));
      expect(await store.get(A)).toBeUndefined();
      await store.put(A, response("again"));
      expect(bodyOf(await store.get(A))).toBe("again");
    });

    it("reports open-failed once when a newer version holds the database, and bypasses", async () => {
      const factory = freshIndexedDb();
      const name = uniqueName();
      const upgrade = factory.open(name, 2);
      await settled(upgrade);
      upgrade.result.close();
      const { store, events } = open({ factory, name });
      await store.put(A, response("a"));
      expect(await store.get(A)).toBeUndefined();
      await store.clear();
      expect(events).toEqual([{ kind: "open-failed", operation: "put", error: expect.objectContaining({ name: "VersionError" }) }]);
    });

    it("an upgrade from another connection closes the store, whose reopen then fails", async () => {
      const { store, events, factory, name } = open();
      await store.put(A, response("a"));
      const upgrade = factory.open(name, 2);
      await settled(upgrade);
      upgrade.result.close();
      expect(await store.get(A)).toBeUndefined();
      expect(events).toEqual([{ kind: "open-failed", operation: "get", error: expect.objectContaining({ name: "VersionError" }) }]);
    });

    describe("an open that does not settle", () => {
      /** A store whose first open is `first`, and whose later opens reach the real factory. */
      function stalled(first: PendingOpen) {
        let opens = 0;
        const context = open({
          script: {
            open: (factory, name, version) => {
              opens += 1;
              return opens === 1 ? (first as unknown as IDBOpenDBRequest) : factory.open(name, version);
            },
          },
        });
        return { ...context, opens: () => opens };
      }

      afterEach(() => {
        vi.useRealTimers();
      });

      it("bypasses every call waiting on it once the deadline passes, and reports open-failed", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { store, events } = stalled(pendingOpen());
        const read = store.get(A);
        const write = store.put(B, response("b"));
        await vi.advanceTimersByTimeAsync(OPEN_DEADLINE_MS - 1);
        expect(events).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(await read).toBeUndefined();
        await write;
        expect(events).toEqual([{ kind: "open-failed", operation: "get" }]);
        expect(vi.getTimerCount()).toBe(0);
      });

      it("bypasses and reports open-failed when the open is blocked", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const request = pendingOpen();
        const { store, events } = stalled(request);
        const read = store.get(A);
        await vi.advanceTimersByTimeAsync(0);
        request.onblocked?.();
        expect(await read).toBeUndefined();
        expect(events).toEqual([{ kind: "open-failed", operation: "get" }]);
        expect(vi.getTimerCount()).toBe(0);
      });

      it("opens again on the next call", async () => {
        const request = pendingOpen();
        const { store, events, opens } = stalled(request);
        const read = store.get(A);
        await Promise.resolve();
        request.onblocked?.();
        expect(await read).toBeUndefined();
        await store.put(A, response("a"));
        expect(bodyOf(await store.get(A))).toBe("a");
        expect(opens()).toBe(2);
        expect(events).toEqual([{ kind: "open-failed", operation: "get" }]);
      });

      it("closes a database delivered after the deadline, and reports nothing more for it", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const request = pendingOpen();
        const { store, events } = stalled(request);
        const read = store.get(A);
        await vi.advanceTimersByTimeAsync(OPEN_DEADLINE_MS);
        expect(await read).toBeUndefined();
        const close = vi.fn();
        request.result = { close };
        request.onsuccess?.();
        request.onblocked?.();
        request.error = new DOMException("late", "AbortError");
        request.onerror?.();
        expect(close).toHaveBeenCalledOnce();
        expect(events).toEqual([{ kind: "open-failed", operation: "get" }]);
      });
    });
  });

  describe("failures never reject", () => {
    it("reports unavailable once when there is no indexedDB, and bypasses every call", async () => {
      vi.stubGlobal("indexedDB", undefined);
      const store = indexedDbResponseStore({ name: uniqueName(), maxBytes: 1000 });
      const events: ResponseStoreEvent[] = [];
      store.events.on((event) => events.push(event));
      expect(await store.get(A)).toBeUndefined();
      await store.put(A, response("a"));
      await store.touch(A, { validatedAt: 2, headers: [] });
      await store.delete(A);
      await store.deletePartition("p");
      await store.deleteMatching("p", "https://a/");
      await store.clear();
      expect(await store.generation("p")).toBeUndefined();
      expect(await store.get(A)).toBeUndefined();
      expect(events).toEqual([{ kind: "unavailable", operation: "get" }]);
    });

    it("reports open-failed once when open throws", async () => {
      const denied = new DOMException("denied", "SecurityError");
      const { store, events } = open({
        script: {
          open: () => {
            throw denied;
          },
        },
      });
      await store.put(A, response("a"));
      expect(await store.get(A)).toBeUndefined();
      expect(events).toEqual([{ kind: "open-failed", operation: "put", error: denied }]);
    });

    it("reports a transaction the connection refuses as read-failed or write-failed", async () => {
      let refuse = false;
      const refused = new DOMException("closing", "InvalidStateError");
      const { store, events } = open({
        script: {
          transaction: (database, names, mode) => {
            if (refuse) {
              throw refused;
            }
            return database.transaction(names, mode);
          },
        },
      });
      await store.put(A, response("a"));
      refuse = true;
      expect(await store.get(A)).toBeUndefined();
      expect(await store.generation("p")).toBeUndefined();
      await store.delete(A);
      refuse = false;
      expect(bodyOf(await store.get(A))).toBe("a");
      expect(events).toEqual([
        { kind: "read-failed", operation: "get", error: refused },
        { kind: "read-failed", operation: "generation", error: refused },
        { kind: "write-failed", operation: "delete", error: refused },
      ]);
    });

    it("reports a read that throws as read-failed", async () => {
      const broken = new Error("broken");
      const { store, events } = open({
        script: {
          get: () => {
            throw broken;
          },
        },
      });
      expect(await store.get(A)).toBeUndefined();
      expect(events).toEqual([{ kind: "read-failed", operation: "get", error: broken }]);
    });

    it("reports a write the database refuses as write-failed, without retrying it", async () => {
      let puts = 0;
      const { store, events } = open({
        script: {
          put: (target, value) => {
            if (target.name !== "responses") {
              return target.put(value);
            }
            puts += 1;
            return puts === 2 ? target.add(value) : target.put(value);
          },
        },
      });
      await store.put(A, response("first"));
      await store.put(A, response("second"));
      expect(puts).toBe(2);
      expect(bodyOf(await store.get(A))).toBe("first");
      expect(events).toEqual([{ kind: "write-failed", operation: "put", error: expect.objectContaining({ name: "ConstraintError" }) }]);
    });

    it("retries a write the quota refuses after evicting enough for it not to grow the store", async () => {
      let refusals = 0;
      const { store, events, factory, name } = open({
        maxBytes: 10 * ENTRY,
        script: {
          put: (target, value) => {
            if (refusals > 0) {
              refusals -= 1;
              throw quotaError();
            }
            return target.put(value);
          },
        },
      });
      await store.put(A, response("0123456789"));
      await store.put(B, response("0123456789"));
      refusals = 1;
      await store.put(C, response("0123456789"));
      expect(await store.get(A)).toBeUndefined();
      expect(bodyOf(await store.get(B))).toBe("0123456789");
      expect(bodyOf(await store.get(C))).toBe("0123456789");
      expect((await consistent(factory, name)).sort()).toEqual([B.url, C.url]);
      expect(events).toEqual([]);
    });

    it("skips a write the quota refuses twice, keeping what was stored", async () => {
      let refusals = 0;
      const { store, events } = open({
        script: {
          put: (target, value) => {
            if (refusals > 0) {
              refusals -= 1;
              throw quotaError();
            }
            return target.put(value);
          },
        },
      });
      await store.put(A, response("a"));
      refusals = 2;
      await store.touch(A, { validatedAt: 5, headers: HEADERS });
      refusals = 2;
      await store.put(B, response("b"));
      expect(await store.get(B)).toBeUndefined();
      expect(await store.get(A)).toMatchObject({ validatedAt: 1 });
      expect(events).toEqual([
        { kind: "quota-exceeded", operation: "touch", error: expect.objectContaining({ name: "QuotaExceededError" }) },
        { kind: "quota-exceeded", operation: "put", error: expect.objectContaining({ name: "QuotaExceededError" }) },
      ]);
    });

    it("skips the quota retry when a later write was issued, so a delete in the gap is not overwritten", async () => {
      let refusals = 0;
      const { store, events, factory, name } = open({
        script: {
          put: (target, value) => {
            if (refusals > 0) {
              refusals -= 1;
              throw quotaError();
            }
            return target.put(value);
          },
        },
      });
      await store.put(A, response("v0"));
      refusals = 1;
      const put = store.put(A, response("v1"));
      const erase = store.delete(A);
      await Promise.all([put, erase]);
      expect(await store.get(A)).toBeUndefined();
      expect(await consistent(factory, name)).toEqual([]);
      expect(events).toEqual([
        { kind: "quota-exceeded", operation: "put", error: expect.objectContaining({ name: "QuotaExceededError" }) },
      ]);
    });

    it("still retries a write the quota refuses when only reads were issued after it", async () => {
      let refusals = 0;
      const { store, events } = open({
        script: {
          put: (target, value) => {
            if (refusals > 0) {
              refusals -= 1;
              throw quotaError();
            }
            return target.put(value);
          },
        },
      });
      await store.put(A, response("v0"));
      refusals = 1;
      const put = store.put(A, response("v1"));
      const reads = Promise.all([store.get(A), store.generation("p")]);
      await Promise.all([put, reads]);
      expect(bodyOf(await store.get(A))).toBe("v1");
      expect(events).toEqual([]);
    });

    describe("writes issued in the gap before a retry", () => {
      /** A store whose next `refusals.count` object-store puts the quota refuses. */
      function refusing(maxBytes?: number) {
        const refusals = { count: 0 };
        const handle = open({
          maxBytes,
          script: {
            put: (target, value) => {
              if (refusals.count > 0) {
                refusals.count -= 1;
                throw quotaError();
              }
              return target.put(value);
            },
          },
        });
        return { ...handle, refusals };
      }

      const quotaExceeded = { kind: "quota-exceeded", operation: "put", error: expect.objectContaining({ name: "QuotaExceededError" }) };

      it("retries every refused put of a different entry, so a burst of fills is stored", async () => {
        const { store, events, factory, name, refusals } = refusing();
        for (const held of [C, D, E]) {
          await store.put(held, response("0123456789"));
        }
        refusals.count = 2;
        await Promise.all([store.put(A, response("0123456789")), store.put(B, response("0123456789"))]);
        expect(bodyOf(await store.get(A))).toBe("0123456789");
        expect(bodyOf(await store.get(B))).toBe("0123456789");
        expect((await consistent(factory, name)).sort()).toEqual([A.url, B.url, E.url]);
        expect(events).toEqual([]);
      });

      it("skips the retry when a later put of the same entry was issued, keeping the later value", async () => {
        const { store, events, refusals } = refusing();
        refusals.count = 1;
        await Promise.all([store.put(A, response("v1")), store.put(A, response("v2"))]);
        expect(bodyOf(await store.get(A))).toBe("v2");
        expect(events).toEqual([quotaExceeded]);
      });

      it("skips the retry when a deletePartition was issued, so the delete is not overwritten", async () => {
        const { store, events, factory, name, refusals } = refusing();
        refusals.count = 1;
        await Promise.all([store.put(A, response("a")), store.deletePartition("p")]);
        expect(await store.get(A)).toBeUndefined();
        expect(await consistent(factory, name)).toEqual([]);
        expect(events).toEqual([quotaExceeded]);
      });

      it("still retries when only an oversize put of another entry was issued", async () => {
        const { store, events, refusals } = refusing(10 * ENTRY);
        refusals.count = 1;
        await Promise.all([store.put(A, response("a")), store.put(B, response("x".repeat(20 * ENTRY)))]);
        expect(bodyOf(await store.get(A))).toBe("a");
        expect(await store.get(B)).toBeUndefined();
        expect(events).toEqual([]);
      });

      it("forgets every entry's latest write once its writes have settled", async () => {
        const set = vi.spyOn(Map.prototype, "set");
        try {
          const { store, refusals } = refusing();
          await store.put(A, response("v0"));
          refusals.count = 1;
          await Promise.all([
            store.put(A, response("v1")),
            store.touch(A, { validatedAt: 5, headers: HEADERS }),
            store.put(A, response("v2")),
            store.delete(A),
          ]);
          const maps = new Set(
            set.mock.calls.flatMap(([id, value], i) =>
              typeof value === "number" && id === JSON.stringify([A.partition, A.method, A.url]) ? [set.mock.contexts[i]] : [],
            ),
          );
          expect(maps.size).toBe(1);
          for (const map of maps) {
            expect((map as Map<unknown, unknown>).size).toBe(0);
          }
        } finally {
          set.mockRestore();
        }
      });
    });

    it("reports a retry that fails another way as write-failed", async () => {
      const failures: unknown[] = [quotaError(), "disk"];
      const { store, events } = open({
        script: {
          put: (target, value) => {
            const failure = failures.shift();
            if (failure !== undefined) {
              throw failure;
            }
            return target.put(value);
          },
        },
      });
      await store.put(A, response("a"));
      expect(await store.get(A)).toBeUndefined();
      expect(events).toEqual([{ kind: "write-failed", operation: "put", error: "disk" }]);
    });
  });
});
