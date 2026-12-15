import { describe, expect, it } from "vitest";
import { memoryResponseStore } from "./memory-store";
import type { ResponseKey, StoredResponse } from "./store";

const key = (partition: string, url: string, method = "GET"): ResponseKey => ({ partition, method, url });

const response = (body: string): StoredResponse => ({
  status: 200,
  statusText: "OK",
  headers: [["etag", '"1"']],
  body: new TextEncoder().encode(body),
  etag: '"1"',
  vary: [],
  storedAt: 1,
  validatedAt: 1,
});

describe("memoryResponseStore", () => {
  it("returns what was put and undefined for another key", async () => {
    const store = memoryResponseStore();
    await store.put(key("p", "https://a/x"), response("x"));
    expect((await store.get(key("p", "https://a/x")))?.body).toEqual(new TextEncoder().encode("x"));
    expect(await store.get(key("q", "https://a/x"))).toBeUndefined();
    expect(await store.get(key("p", "https://a/x", "HEAD"))).toBeUndefined();
  });

  it("touch updates validation time and headers of an existing entry", async () => {
    const store = memoryResponseStore();
    await store.put(key("p", "https://a/x"), response("x"));
    await store.touch(key("p", "https://a/x"), { validatedAt: 9, headers: [["etag", '"2"']] });
    const got = await store.get(key("p", "https://a/x"));
    expect(got).toMatchObject({ validatedAt: 9, storedAt: 1, headers: [["etag", '"2"']] });
  });

  it("touch of a missing entry creates nothing", async () => {
    const store = memoryResponseStore();
    await store.touch(key("p", "https://a/x"), { validatedAt: 9, headers: [] });
    expect(await store.get(key("p", "https://a/x"))).toBeUndefined();
  });

  it("delete removes one entry", async () => {
    const store = memoryResponseStore();
    await store.put(key("p", "https://a/x"), response("x"));
    await store.put(key("p", "https://a/y"), response("y"));
    await store.delete(key("p", "https://a/x"));
    expect(await store.get(key("p", "https://a/x"))).toBeUndefined();
    expect(await store.get(key("p", "https://a/y"))).toBeDefined();
  });

  it("deletePartition leaves other partitions alone", async () => {
    const store = memoryResponseStore();
    await store.put(key("p", "https://a/x"), response("x"));
    await store.put(key("q", "https://a/x"), response("x"));
    await store.deletePartition("p");
    expect(await store.get(key("p", "https://a/x"))).toBeUndefined();
    expect(await store.get(key("q", "https://a/x"))).toBeDefined();
  });

  it("deleteMatching removes a URL prefix within one partition", async () => {
    const store = memoryResponseStore();
    await store.put(key("p", "https://a/users/1"), response("1"));
    await store.put(key("p", "https://a/orders/1"), response("2"));
    await store.put(key("q", "https://a/users/1"), response("3"));
    await store.deleteMatching("p", "https://a/users");
    expect(await store.get(key("p", "https://a/users/1"))).toBeUndefined();
    expect(await store.get(key("p", "https://a/orders/1"))).toBeDefined();
    expect(await store.get(key("q", "https://a/users/1"))).toBeDefined();
  });

  it("clear removes everything", async () => {
    const store = memoryResponseStore();
    await store.put(key("p", "https://a/x"), response("x"));
    await store.clear();
    expect(await store.get(key("p", "https://a/x"))).toBeUndefined();
  });

  it("a put given the current generation stores, and one given a generation read before a delete or clear stores nothing", async () => {
    const store = memoryResponseStore();
    await store.put(key("p", "https://a/x"), response("x"), await store.generation("p"));
    expect(await store.get(key("p", "https://a/x"))).toBeDefined();

    for (const remove of [() => store.deletePartition("p"), () => store.deleteMatching("q", "https://a/"), () => store.clear()]) {
      const before = await store.generation("p");
      await remove();
      await store.put(key("p", "https://a/y"), response("y"), before);
      expect(await store.get(key("p", "https://a/y"))).toBeUndefined();
    }
    await store.put(key("p", "https://a/y"), response("y"));
    expect(await store.get(key("p", "https://a/y"))).toBeDefined();
  });

  describe("maxEntries", () => {
    const putThree = async (store: ReturnType<typeof memoryResponseStore>): Promise<void> => {
      for (const name of ["a", "b", "c"]) {
        await store.put(key("p", `https://a/${name}`), response(name));
      }
    };

    it("deletes the oldest entry once the bound is passed", async () => {
      const store = memoryResponseStore({ maxEntries: 2 });
      await putThree(store);
      expect(await store.get(key("p", "https://a/a"))).toBeUndefined();
      expect(await store.get(key("p", "https://a/b"))).toBeDefined();
      expect(await store.get(key("p", "https://a/c"))).toBeDefined();
    });

    it("keeps an entry alive that was read or touched", async () => {
      const read = memoryResponseStore({ maxEntries: 2 });
      await read.put(key("p", "https://a/a"), response("a"));
      await read.put(key("p", "https://a/b"), response("b"));
      await read.get(key("p", "https://a/a"));
      await read.put(key("p", "https://a/c"), response("c"));
      expect(await read.get(key("p", "https://a/a"))).toBeDefined();
      expect(await read.get(key("p", "https://a/b"))).toBeUndefined();

      const touched = memoryResponseStore({ maxEntries: 2 });
      await touched.put(key("p", "https://a/a"), response("a"));
      await touched.put(key("p", "https://a/b"), response("b"));
      await touched.touch(key("p", "https://a/a"), { validatedAt: 9, headers: [] });
      await touched.put(key("p", "https://a/c"), response("c"));
      expect(await touched.get(key("p", "https://a/a"))).toBeDefined();
      expect(await touched.get(key("p", "https://a/b"))).toBeUndefined();
    });

    it("does not evict when a put replaces an existing key", async () => {
      const store = memoryResponseStore({ maxEntries: 2 });
      await store.put(key("p", "https://a/a"), response("a"));
      await store.put(key("p", "https://a/b"), response("b"));
      await store.put(key("p", "https://a/a"), response("a2"));
      expect(await store.get(key("p", "https://a/a"))).toBeDefined();
      expect(await store.get(key("p", "https://a/b"))).toBeDefined();
    });

    it("stores nothing below 1", async () => {
      const store = memoryResponseStore({ maxEntries: 0 });
      await store.put(key("p", "https://a/a"), response("a"));
      expect(await store.get(key("p", "https://a/a"))).toBeUndefined();
    });

    it("is unbounded when omitted", async () => {
      const store = memoryResponseStore();
      for (let i = 0; i < 50; i += 1) {
        await store.put(key("p", `https://a/${i}`), response("x"));
      }
      expect(await store.get(key("p", "https://a/0"))).toBeDefined();
    });
  });

  it("exposes events that can be subscribed to", () => {
    const off = memoryResponseStore().events.on(() => {});
    expect(typeof off).toBe("function");
  });
});
