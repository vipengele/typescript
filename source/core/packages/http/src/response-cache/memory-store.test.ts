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

  it("exposes events that can be subscribed to", () => {
    const off = memoryResponseStore().events.on(() => {});
    expect(typeof off).toBe("function");
  });
});
