import { describe, expect, it, vi } from "vitest";
import { fallbackResponseStore } from "./fallback-store";
import { memoryResponseStore } from "./memory-store";
import type { ResponseKey, ResponseStore, ResponseStoreEvent, StoredResponse } from "./store";

const k: ResponseKey = { partition: "p", method: "GET", url: "https://a/x" };

const response = (body: string): StoredResponse => ({
  status: 200,
  statusText: "OK",
  headers: [],
  body: new TextEncoder().encode(body),
  etag: '"1"',
  vary: [],
  storedAt: 1,
  validatedAt: 1,
});

const throwing = (): ResponseStore => {
  const fail = async (): Promise<never> => {
    throw new Error("down");
  };
  return {
    get: fail,
    generation: fail,
    put: fail,
    touch: fail,
    delete: fail,
    deletePartition: fail,
    deleteMatching: fail,
    clear: fail,
    events: { on: () => () => {} },
  };
};

describe("fallbackResponseStore", () => {
  it("reads the primary first and does not consult the secondary on a hit", async () => {
    const primary = memoryResponseStore();
    const secondary = memoryResponseStore();
    await primary.put(k, response("primary"));
    await secondary.put(k, response("secondary"));
    const store = fallbackResponseStore(primary, secondary);
    expect((await store.get(k))?.body).toEqual(new TextEncoder().encode("primary"));
  });

  it("reads the secondary on a miss without copying back", async () => {
    const primary = memoryResponseStore();
    const secondary = memoryResponseStore();
    await secondary.put(k, response("secondary"));
    const store = fallbackResponseStore(primary, secondary);
    expect((await store.get(k))?.body).toEqual(new TextEncoder().encode("secondary"));
    expect(await primary.get(k)).toBeUndefined();
  });

  it("writes, touches and deletes on both stores", async () => {
    const primary = memoryResponseStore();
    const secondary = memoryResponseStore();
    const store = fallbackResponseStore(primary, secondary);
    await store.put(k, response("x"));
    await store.touch(k, { validatedAt: 5, headers: [] });
    expect((await primary.get(k))?.validatedAt).toBe(5);
    expect((await secondary.get(k))?.validatedAt).toBe(5);
    await store.delete(k);
    expect(await primary.get(k)).toBeUndefined();
    expect(await secondary.get(k)).toBeUndefined();

    await store.put(k, response("x"));
    await store.deleteMatching("p", "https://a/");
    expect(await primary.get(k)).toBeUndefined();
    expect(await secondary.get(k)).toBeUndefined();

    await store.put(k, response("x"));
    await store.deletePartition("p");
    expect(await secondary.get(k)).toBeUndefined();

    await store.put(k, response("x"));
    await store.clear();
    expect(await primary.get(k)).toBeUndefined();
    expect(await secondary.get(k)).toBeUndefined();
  });

  it("pairs both stores' generations, and a put given the pair writes to each store whose half is current", async () => {
    const primary = memoryResponseStore();
    const secondary = memoryResponseStore();
    const store = fallbackResponseStore(primary, secondary);
    const before = await store.generation("p");
    expect(before).toEqual([0, 0]);
    await secondary.deletePartition("p");
    await store.put(k, response("x"), before);
    expect(await primary.get(k)).toBeDefined();
    expect(await secondary.get(k)).toBeUndefined();

    const current = await store.generation("p");
    await store.deletePartition("p");
    await store.put(k, response("x"), current);
    expect(await store.get(k)).toBeUndefined();
  });

  it("writes nothing to a store whose generation could not be read, and has none when neither could", async () => {
    const secondary = memoryResponseStore();
    const put = vi.spyOn(secondary, "put");
    const half = fallbackResponseStore(throwing(), secondary);
    const events: ResponseStoreEvent[] = [];
    half.events.on((e) => events.push(e));
    const generation = await half.generation("p");
    expect(generation).toEqual([undefined, 0]);
    await half.put(k, response("x"), generation);
    expect(await secondary.get(k)).toBeDefined();
    expect(put).toHaveBeenCalledWith(k, expect.anything(), 0);
    expect(events.map((e) => [e.kind, e.operation])).toEqual([["read-failed", "generation"]]);

    expect(await fallbackResponseStore(throwing(), throwing()).generation("p")).toBeUndefined();
  });

  it("absorbs a throwing store on each operation and still serves from the other", async () => {
    const secondary = memoryResponseStore();
    await secondary.put(k, response("s"));
    const store = fallbackResponseStore(throwing(), secondary);
    const events: ResponseStoreEvent[] = [];
    store.events.on((e) => events.push(e));
    expect((await store.get(k))?.body).toEqual(new TextEncoder().encode("s"));
    await store.put(k, response("t"));
    await store.touch(k, { validatedAt: 2, headers: [] });
    await store.deleteMatching("p", "");
    expect(events.map((e) => [e.kind, e.operation])).toEqual([
      ["read-failed", "get"],
      ["write-failed", "put"],
      ["write-failed", "touch"],
      ["write-failed", "deleteMatching"],
    ]);
    expect(events[0]?.error).toBeInstanceOf(Error);
  });

  it("forwards both stores' events and unsubscribes from all", () => {
    const listeners: Array<(e: ResponseStoreEvent) => void> = [];
    const emitting = (): ResponseStore => ({
      ...memoryResponseStore(),
      events: {
        on(l) {
          listeners.push(l);
          return () => {
            listeners.splice(listeners.indexOf(l), 1);
          };
        },
      },
    });
    const store = fallbackResponseStore(emitting(), emitting());
    const seen: ResponseStoreEvent[] = [];
    const off = store.events.on((e) => seen.push(e));
    expect(listeners).toHaveLength(2);
    listeners[0]?.({ kind: "unavailable", operation: "get" });
    listeners[1]?.({ kind: "open-failed", operation: "put" });
    expect(seen.map((e) => e.kind)).toEqual(["unavailable", "open-failed"]);
    off();
    expect(listeners).toHaveLength(0);
  });
});
