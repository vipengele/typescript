import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { createManualTime } from "@vipengele/ts-core-common/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compose } from "../chain";
import { HttpClient } from "../client";
import { createRootContext, type HttpContext, type HttpFetch, type HttpRequest } from "../context";
import { dispatch } from "../dispatch";
import { type Filter, filter, Order } from "../filter";
import { freshIndexedDb, scriptedIndexedDb, settled, uniqueName } from "./fake-indexed-db.test-support";
import * as barrel from "./index";
import { indexedDbResponseStore } from "./indexed-db-store";
import { memoryResponseStore } from "./memory-store";
import { ResponseCacheMode, responseCacheFilter } from "./response-cache-filter";
import type { ResponseKey, ResponseStore, ResponseStoreEvent } from "./store";

const execution = ExecutionContext.root();

const URL_A = "https://api.test/things";
const START = Date.parse("2040-01-01T00:00:00Z");
const ETAG = '"v1"';
const LAST_MODIFIED = "Sat, 31 Dec 2039 00:00:00 GMT";

type Answer = Response | Error | Promise<Response>;

const ok = (body = "stored-body", headers: Record<string, string> = { etag: ETAG }): Response =>
  new Response(body, { status: 200, statusText: "OK", headers });

const status = (code: number, headers: Record<string, string> = {}): Response => new Response(null, { status: code, headers });

const keyOf = (partition: string, url = URL_A, method = "GET"): ResponseKey => ({ partition, method, url });

/** Resolves once `store` holds an entry under `key`. */
async function storedUnder(store: ResponseStore, key: ResponseKey) {
  return vi.waitFor(async () => {
    const entry = await store.get(key);
    expect(entry).toBeDefined();
    return entry;
  });
}

/** Lets a background write that was going to happen finish. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

/** A `200` whose clone streams `chunks` and never ends, with a probe for whether that clone was cancelled. */
function withCancellableClone(chunks: Uint8Array[]) {
  let cancelled = false;
  const copy = new Response(
    new ReadableStream<Uint8Array>({
      start(stream) {
        for (const chunk of chunks) {
          stream.enqueue(chunk);
        }
      },
      cancel: () => {
        cancelled = true;
      },
    }),
  );
  const response = ok("original", { etag: '"v2"' });
  vi.spyOn(response, "clone").mockReturnValue(copy);
  return { response, cancelled: () => cancelled };
}

/** A storable `200` whose body stays open until `finish` is called. */
function held(text: string, etag: string) {
  let finish = (): void => {};
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(new TextEncoder().encode(text));
      finish = () => stream.close();
    },
  });
  return { response: new Response(body, { headers: { etag } }), finish: () => finish() };
}

type Setup = {
  store?: ResponseStore;
  partition?: (ctx: HttpContext) => string | undefined;
  filters?: Filter[];
  maxBodyBytes?: number;
};

function setup(options: Setup = {}) {
  const store = options.store ?? memoryResponseStore();
  const time = createManualTime(START);
  const answers: Answer[] = [];
  const sent: { method: string; headers: Headers }[] = [];
  const fetch: HttpFetch = async (_url, init) => {
    sent.push({ method: init.method as string, headers: new Headers(init.headers) });
    const answer = answers.shift() ?? status(500);
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  };
  const cache = responseCacheFilter({
    store,
    partition: options.partition ?? (() => "alice"),
    clock: time.clock,
    maxBodyBytes: options.maxBodyBytes,
  });
  const run = compose(
    [cache, ...(options.filters ?? [])].sort((a, b) => a.order - b.order),
    dispatch,
  );
  const call = (init: Partial<HttpRequest> = {}, attributes?: Map<string | symbol, unknown>): Promise<Response> =>
    run(createRootContext({ url: new URL(URL_A), method: "GET", headers: new Headers(), ...init }, fetch, execution, attributes));
  const staleOk = (init: Partial<HttpRequest> = {}) => call(init, new Map([[ResponseCacheMode, "stale-ok"]]));
  /** Queues `answers` for the next calls to reach the origin. */
  const answer = (...queued: Answer[]) => {
    answers.push(...queued);
  };
  /** The validators the last request to reach the origin carried. */
  const lastConditions = () => {
    const headers = sent.at(-1)?.headers;
    return { ifNoneMatch: headers?.get("if-none-match") ?? null, ifModifiedSince: headers?.get("if-modified-since") ?? null };
  };
  return { store, time, sent, call, staleOk, answer, lastConditions };
}

/** A `setup` whose store already holds `response` for `URL_A` under `"alice"`. */
async function primed(response: Response = ok(), options: Setup = {}) {
  const context = setup(options);
  context.answer(response);
  await (await context.call()).text();
  await storedUnder(context.store, keyOf("alice"));
  return context;
}

describe("responseCacheFilter", () => {
  it("sits at Order.RESPONSE_CACHE under the name response-cache", () => {
    const cache = responseCacheFilter({ store: memoryResponseStore(), partition: () => "p" });
    expect(cache.name).toBe("response-cache");
    expect(cache.order).toBe(Order.RESPONSE_CACHE);
  });

  it("names its mode attribute with Symbol.for and is exported from the sub-path", () => {
    expect(ResponseCacheMode).toBe(Symbol.for("vipengele:http:response-cache-mode"));
    expect(barrel.responseCacheFilter).toBe(responseCacheFilter);
    expect(barrel.ResponseCacheMode).toBe(ResponseCacheMode);
  });

  it("hands the caller the original response while the body is stored from a clone", async () => {
    const { store, call, answer } = setup();
    answer(ok("first", { etag: ETAG, age: "99", "x-kept": "1" }));
    const response = await call();
    expect(await response.text()).toBe("first");
    const entry = await storedUnder(store, keyOf("alice"));
    expect(new TextDecoder().decode(entry?.body)).toBe("first");
    expect(entry).toMatchObject({ status: 200, statusText: "OK", etag: ETAG, vary: [], storedAt: START, validatedAt: START });
    expect(entry?.lastModified).toBeUndefined();
    expect(Object.fromEntries(entry?.headers ?? [])).toMatchObject({ etag: ETAG, "x-kept": "1" });
    expect(entry?.headers.some(([name]) => name === "age")).toBe(false);
  });

  it("revalidates with both validators and answers a 304 with the stored body, Age 0 and the request URL", async () => {
    const { call, answer, lastConditions, time, store } = await primed(ok("cached", { etag: ETAG, "last-modified": LAST_MODIFIED }));
    await time.advance(7_000);
    answer(status(304, { etag: ETAG }));
    const response = await call();
    expect(lastConditions()).toEqual({ ifNoneMatch: ETAG, ifModifiedSince: LAST_MODIFIED });
    expect(response.status).toBe(200);
    expect(response.headers.get("age")).toBe("0");
    expect(response.url).toBe(URL_A);
    expect(await response.text()).toBe("cached");
    expect((await store.get(keyOf("alice")))?.validatedAt).toBe(START + 7_000);
  });

  it.each([
    ["the 304's X-Request-Id", { "x-request-id": "r-2" }, "r-2"],
    ["no X-Request-Id when the 304 has none", {}, null],
  ])("answers a 304 with %s, not the stored one", async (_, headers: Record<string, string>, expected) => {
    const { call, staleOk, answer } = await primed(ok("cached", { etag: ETAG, "x-request-id": "r-1" }));
    answer(status(304, headers), status(304));
    expect((await call()).headers.get("x-request-id")).toBe(expected);
    expect((await call()).headers.get("x-request-id")).toBeNull();
    expect((await staleOk()).headers.get("x-request-id")).toBeNull();
  });

  it("sends only If-Modified-Since when only Last-Modified was stored", async () => {
    const { call, answer, lastConditions } = await primed(ok("cached", { "last-modified": LAST_MODIFIED }));
    answer(status(304));
    expect(await (await call()).text()).toBe("cached");
    expect(lastConditions()).toEqual({ ifNoneMatch: null, ifModifiedSince: LAST_MODIFIED });
  });

  it("merges a 304's ETag, Last-Modified, Date and Cache-Control into the stored headers", async () => {
    const { call, answer, store } = await primed(ok("cached", { etag: ETAG, "x-kept": "1", "cache-control": "max-age=1", date: "old" }));
    answer(status(304, { etag: '"v1"', "last-modified": LAST_MODIFIED, date: "new", "cache-control": "private", "x-dropped": "1" }));
    const response = await call();
    expect(response.headers.get("cache-control")).toBe("private");
    expect(response.headers.get("x-dropped")).toBeNull();
    const headers = Object.fromEntries((await store.get(keyOf("alice")))?.headers ?? []);
    expect(headers).toEqual({
      etag: ETAG,
      "x-kept": "1",
      "cache-control": "private",
      date: "new",
      "last-modified": LAST_MODIFIED,
      "content-type": expect.any(String),
    });
  });

  it("sends the ETag a 304 refreshed on the next revalidation", async () => {
    const { call, answer, lastConditions } = await primed(ok("cached", { etag: ETAG }));
    answer(status(304, { etag: '"v1-gzip"' }));
    await (await call()).text();
    answer(status(304));
    await (await call()).text();
    expect(lastConditions()).toEqual({ ifNoneMatch: '"v1-gzip"', ifModifiedSince: null });
  });

  it("sends a Last-Modified a 304 added on the next revalidation", async () => {
    const { call, answer, lastConditions } = await primed(ok("cached", { etag: ETAG }));
    answer(status(304, { "last-modified": LAST_MODIFIED }));
    await (await call()).text();
    answer(status(304));
    await (await call()).text();
    expect(lastConditions()).toEqual({ ifNoneMatch: ETAG, ifModifiedSince: LAST_MODIFIED });
  });

  it("answers from the store without a request under stale-ok, with Age counting from the last validation", async () => {
    const { staleOk, sent, time } = await primed(ok("cached"));
    await time.advance(5_900);
    const response = await staleOk();
    expect(sent).toHaveLength(1);
    expect(response.headers.get("age")).toBe("5");
    expect(response.url).toBe(URL_A);
    expect(await response.text()).toBe("cached");
  });

  it("revalidates and stores what comes back when stale-ok finds no entry", async () => {
    const { staleOk, answer, store, lastConditions } = setup();
    answer(ok("fresh"));
    expect(await (await staleOk()).text()).toBe("fresh");
    expect(lastConditions()).toEqual({ ifNoneMatch: null, ifModifiedSince: null });
    await storedUnder(store, keyOf("alice"));
  });

  it("treats a stale-ok Vary mismatch as a miss and replaces the entry", async () => {
    const { staleOk, answer, store, sent, lastConditions } = await primed(ok("json", { etag: ETAG, vary: "Accept" }));
    answer(ok("html", { etag: '"v2"', vary: "Accept" }));
    const response = await staleOk({ headers: new Headers({ accept: "text/html" }) });
    expect(sent).toHaveLength(2);
    expect(lastConditions()).toEqual({ ifNoneMatch: null, ifModifiedSince: null });
    expect(await response.text()).toBe("html");
    await vi.waitFor(async () => expect((await store.get(keyOf("alice")))?.etag).toBe('"v2"'));
    expect((await store.get(keyOf("alice")))?.vary).toEqual([["accept", "text/html"]]);
  });

  it("revalidates a request whose Vary values match and misses one whose values differ", async () => {
    const { call, answer, lastConditions } = await primed(ok("json", { etag: ETAG, vary: "Accept" }));
    answer(status(304));
    await call();
    expect(lastConditions().ifNoneMatch).toBe(ETAG);
    answer(status(500));
    await call({ headers: new Headers({ accept: "application/json" }) });
    expect(lastConditions().ifNoneMatch).toBeNull();
  });

  it("neither reads nor writes the store for a request with no Partition", async () => {
    const store = memoryResponseStore();
    const get = vi.spyOn(store, "get");
    const put = vi.spyOn(store, "put");
    const generation = vi.spyOn(store, "generation");
    const { call, answer } = setup({ store, partition: () => undefined });
    answer(ok());
    await (await call()).text();
    await settle();
    expect(get).not.toHaveBeenCalled();
    expect(generation).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("never answers one Partition from another's entry", async () => {
    let who = "alice";
    const { call, staleOk, answer, store, lastConditions } = await primed(ok("alice-data"), { partition: () => who });
    who = "bob";
    answer(ok("bob-data", { etag: '"bob"' }));
    expect(await (await staleOk()).text()).toBe("bob-data");
    expect(lastConditions().ifNoneMatch).toBeNull();
    await storedUnder(store, keyOf("bob"));
    who = "alice";
    expect(await (await staleOk()).text()).toBe("alice-data");
    who = "bob";
    answer(status(304));
    expect(await (await call()).text()).toBe("bob-data");
    expect(lastConditions().ifNoneMatch).toBe('"bob"');
  });

  it("still hits after the Authorization or Cookie header changes, even when the response varies on them", async () => {
    const { call, answer, lastConditions } = await primed(ok("x", { etag: ETAG, vary: "Authorization, Cookie" }));
    answer(status(304));
    const response = await call({ headers: new Headers({ authorization: "Bearer rotated", cookie: "s=2" }) });
    expect(lastConditions().ifNoneMatch).toBe(ETAG);
    expect(await response.text()).toBe("x");
  });

  it.each([
    ["Cache-Control: no-store", ok("x", { etag: ETAG, "cache-control": "private, No-Store" })],
    ["Vary: *", ok("x", { etag: ETAG, vary: "*" })],
    ["no validator", ok("x", {})],
    ["a status other than 200", new Response("x", { status: 203, headers: { etag: ETAG } })],
  ])("never stores a response with %s", async (_, response) => {
    const { call, answer, store } = setup();
    answer(response);
    await (await call()).text();
    await settle();
    expect(await store.get(keyOf("alice"))).toBeUndefined();
  });

  it("stores a private response", async () => {
    const { call, answer, store } = setup();
    answer(ok("x", { etag: ETAG, "cache-control": "private, max-age=0" }));
    await call();
    await storedUnder(store, keyOf("alice"));
  });

  it.each(["If-None-Match", "If-Modified-Since", "If-Match", "If-Unmodified-Since", "If-Range", "Range"])(
    "leaves a request carrying its own %s to the origin and the store alone",
    async (name) => {
      const { call, answer, store, sent } = await primed();
      answer(ok("new", { etag: '"v2"' }));
      const response = await call({ headers: new Headers({ [name]: "caller" }) });
      expect(await response.text()).toBe("new");
      expect([...(sent.at(-1)?.headers ?? [])]).toEqual([[name.toLowerCase(), "caller"]]);
      await settle();
      expect((await store.get(keyOf("alice")))?.etag).toBe(ETAG);
    },
  );

  it.each([
    ["a 5xx", status(503)],
    ["a 429", status(429)],
    ["a 403", status(403)],
  ])("returns %s from a revalidation as it is and keeps the entry", async (_, failure) => {
    const { call, answer, store } = await primed();
    answer(failure);
    expect(await call()).toBe(failure);
    expect(await store.get(keyOf("alice"))).toBeDefined();
  });

  it("rejects with the network error of a failed revalidation, keeps the entry and puts the request back", async () => {
    const { call, answer, store, sent, lastConditions } = await primed();
    const failure = new TypeError("network down");
    const headers = new Headers();
    answer(failure);
    await expect(call({ headers })).rejects.toBe(failure);
    expect(sent.at(-1)?.headers.get("if-none-match")).toBe(ETAG);
    expect([...headers]).toEqual([]);
    expect(await store.get(keyOf("alice"))).toBeDefined();
    answer(status(304));
    await call();
    expect(lastConditions().ifNoneMatch).toBe(ETAG);
  });

  it("deletes the entry on a 404 and passes it through", async () => {
    const { call, answer, store } = await primed();
    const notFound = status(404);
    answer(notFound);
    expect(await call()).toBe(notFound);
    await vi.waitFor(async () => expect(await store.get(keyOf("alice"))).toBeUndefined());
  });

  it.each([
    ["Cache-Control: no-store", { etag: '"v2"', "cache-control": "no-store" }],
    ["Vary: *", { etag: '"v2"', vary: "*" }],
    ["no validator", {}],
  ])("deletes the entry when a 200 with %s cannot be stored, so stale-ok no longer serves it", async (_, headers) => {
    const { call, staleOk, answer, store, sent } = await primed();
    answer(ok("refused", headers));
    expect(await (await call()).text()).toBe("refused");
    await vi.waitFor(async () => expect(await store.get(keyOf("alice"))).toBeUndefined());
    answer(ok("fresh"));
    const before = sent.length;
    expect(await (await staleOk()).text()).toBe("fresh");
    expect(sent.length).toBe(before + 1);
  });

  it("keeps the entry on a 401", async () => {
    const { call, answer, store } = await primed();
    answer(status(401));
    expect((await call()).status).toBe(401);
    await settle();
    expect(await store.get(keyOf("alice"))).toBeDefined();
  });

  it("leaves a method other than GET and HEAD to the origin and the store alone", async () => {
    const { call, answer, store, lastConditions } = await primed();
    answer(ok("posted", { etag: '"v2"' }));
    expect(await (await call({ method: "POST" })).text()).toBe("posted");
    expect(lastConditions().ifNoneMatch).toBeNull();
    await settle();
    expect(await store.get(keyOf("alice", URL_A, "POST"))).toBeUndefined();
  });

  it("leaves a request with Cache-Control: no-store to the origin and the store alone", async () => {
    const { call, staleOk, answer, store, sent } = await primed();
    const put = vi.spyOn(store, "put");
    const headers = () => new Headers({ "cache-control": "No-Store" });
    answer(ok("fresh", { etag: '"v2"' }));
    expect(await (await staleOk({ headers: headers() })).text()).toBe("fresh");
    answer(ok("again", { etag: '"v3"' }));
    await (await call({ headers: headers() })).text();
    expect(sent.at(-1)?.headers.has("if-none-match")).toBe(false);
    await settle();
    expect(put).not.toHaveBeenCalled();
    expect((await store.get(keyOf("alice")))?.etag).toBe(ETAG);
  });

  it("leaves a request with a one-shot body to the origin and the store alone", async () => {
    const { call, answer, store, lastConditions } = await primed();
    answer(ok("streamed", { etag: '"v2"' }));
    await call({ body: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }) });
    expect(lastConditions().ifNoneMatch).toBeNull();
    await settle();
    expect((await store.get(keyOf("alice")))?.etag).toBe(ETAG);
  });

  it("stores and serves a HEAD response under its own key, with no body", async () => {
    const { call, answer, store, lastConditions } = setup();
    answer(new Response(null, { status: 200, headers: { etag: ETAG, "content-length": "42" } }));
    await call({ method: "HEAD" });
    const entry = await storedUnder(store, keyOf("alice", URL_A, "HEAD"));
    expect(entry?.body.byteLength).toBe(0);
    expect(await store.get(keyOf("alice"))).toBeUndefined();
    answer(status(304));
    const response = await call({ method: "HEAD" });
    expect(lastConditions().ifNoneMatch).toBe(ETAG);
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(response.headers.get("content-length")).toBe("42");
  });

  it("stores nothing when the request is aborted before the body is read", async () => {
    const controller = new AbortController();
    let close = (): void => {};
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new TextEncoder().encode("partial"));
        close = () => stream.close();
      },
    });
    const { call, answer, store } = setup();
    answer(new Response(body, { headers: { etag: ETAG } }));
    await call({ signal: controller.signal });
    controller.abort();
    close();
    await settle();
    expect(await store.get(keyOf("alice"))).toBeUndefined();
  });

  it("does not clone or read a 200 whose Content-Length is over maxBodyBytes, and deletes the entry", async () => {
    const { call, answer, store } = await primed(ok("old"), { maxBodyBytes: 10 });
    const big = ok("x".repeat(11), { etag: '"v2"', "content-length": "11" });
    const clone = vi.spyOn(big, "clone");
    answer(big);
    expect(await (await call()).text()).toBe("x".repeat(11));
    expect(clone).not.toHaveBeenCalled();
    await vi.waitFor(async () => expect(await store.get(keyOf("alice"))).toBeUndefined());
  });

  it("cancels a body that grows past maxBodyBytes without a length, stores nothing and deletes the entry", async () => {
    const { call, answer, store } = await primed(ok("old"), { maxBodyBytes: 10 });
    const { response, cancelled } = withCancellableClone([new Uint8Array(6), new Uint8Array(6)]);
    answer(response);
    await call();
    await vi.waitFor(async () => expect(await store.get(keyOf("alice"))).toBeUndefined());
    expect(cancelled()).toBe(true);
  });

  it("stores a body of exactly maxBodyBytes, in several chunks", async () => {
    const { call, answer, store } = setup({ maxBodyBytes: 10 });
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new Uint8Array(4).fill(1));
        stream.enqueue(new Uint8Array(6).fill(2));
        stream.close();
      },
    });
    answer(new Response(body, { headers: { etag: ETAG, "content-length": "10" } }));
    await call();
    const entry = await storedUnder(store, keyOf("alice"));
    expect([...(entry?.body ?? [])]).toEqual([1, 1, 1, 1, 2, 2, 2, 2, 2, 2]);
  });

  it("cancels the clone and stores nothing when the request aborts mid-read", async () => {
    const controller = new AbortController();
    const { response, cancelled } = withCancellableClone([new Uint8Array(2)]);
    const { call, answer, store } = setup();
    answer(response);
    await call({ signal: controller.signal });
    await settle();
    controller.abort();
    await vi.waitFor(() => expect(cancelled()).toBe(true));
    await settle();
    expect(await store.get(keyOf("alice"))).toBeUndefined();
  });

  it("stores nothing when the store cannot read its generation", async () => {
    const memory = memoryResponseStore();
    const put = vi.spyOn(memory, "put");
    const { call, answer, store } = setup({ store: { ...memory, generation: async () => undefined } });
    answer(ok("fresh"));
    expect(await (await call()).text()).toBe("fresh");
    await settle();
    expect(put).not.toHaveBeenCalled();
    expect(await store.get(keyOf("alice"))).toBeUndefined();
  });

  it("stores nothing when the body errors", async () => {
    const body = new ReadableStream<Uint8Array>({ pull: (stream) => stream.error(new Error("broken")) });
    const { call, answer, store } = setup();
    answer(new Response(body, { headers: { etag: ETAG } }));
    const response = await call();
    await expect(response.text()).rejects.toThrow();
    await settle();
    expect(await store.get(keyOf("alice"))).toBeUndefined();
  });

  it("revalidates again when a filter further out runs the chain twice", async () => {
    const twice = filter({
      name: "twice",
      order: Order.OBSERVABILITY,
      async handle(ctx, next) {
        await next(ctx);
        return next(ctx);
      },
    });
    const { call, answer, sent } = await primed(ok(), { filters: [twice] });
    answer(status(304), status(304));
    expect(await (await call()).text()).toBe("stored-body");
    expect(sent.slice(-2).map(({ headers }) => headers.get("if-none-match"))).toEqual([ETAG, ETAG]);
  });

  it("answers from the store before a filter at Order.AUTH is reached", async () => {
    const auth = vi.fn(async (ctx: HttpContext, next: (ctx?: HttpContext) => Promise<Response>) => next(ctx));
    const { staleOk } = await primed(ok(), { filters: [filter({ name: "auth", order: Order.AUTH, handle: auth })] });
    auth.mockClear();
    await staleOk();
    expect(auth).not.toHaveBeenCalled();
  });

  it("serves through HttpClient with the mode set by RequestBuilder.attribute, the URL and Age surviving exchange", async () => {
    const store = memoryResponseStore();
    const fetch = vi.fn<HttpFetch>(async () => ok("from-origin"));
    const client = HttpClient.builder()
      .fetch(fetch)
      .filter(responseCacheFilter({ store, partition: () => "alice" }))
      .build();
    expect(await client.get(URL_A).text(execution)).toBe("from-origin");
    await storedUnder(store, keyOf("alice"));
    const exchanged = await client.get(URL_A).attribute(ResponseCacheMode, "stale-ok").exchange(execution);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(exchanged.url).toBe(URL_A);
    expect(exchanged.headers.get("age")).toBe("0");
    expect(await exchanged.text()).toBe("from-origin");
  });

  it.each([
    ["a 200 that cannot be stored", () => ok("refused", { etag: '"v2"', "cache-control": "no-store" })],
    ["a 404", () => status(404)],
  ])("does not restore an entry %s deleted while an earlier body was still being read", async (_, later) => {
    const { call, staleOk, answer, store, sent } = await primed();
    const first = held("earlier", '"v1b"');
    answer(first.response);
    const earlier = await call();
    answer(later());
    await (await call()).text();
    await vi.waitFor(async () => expect(await store.get(keyOf("alice"))).toBeUndefined());
    first.finish();
    expect(await earlier.text()).toBe("earlier");
    await settle();
    expect(await store.get(keyOf("alice"))).toBeUndefined();
    answer(ok("fresh"));
    const before = sent.length;
    expect(await (await staleOk()).text()).toBe("fresh");
    expect(sent.length).toBe(before + 1);
  });

  it("keeps the later of two storable 200s when the earlier body finishes last", async () => {
    const { call, answer, store } = setup();
    const first = held("earlier", '"v1"');
    answer(first.response, ok("later", { etag: '"v2"' }));
    const earlier = await call();
    await (await call()).text();
    await vi.waitFor(async () => expect((await store.get(keyOf("alice")))?.etag).toBe('"v2"'));
    first.finish();
    await earlier.text();
    await settle();
    const entry = await store.get(keyOf("alice"));
    expect(new TextDecoder().decode(entry?.body)).toBe("later");
  });

  it("keeps the later of two storable 200s when the earlier body finishes first", async () => {
    const { call, answer, store } = setup();
    const first = held("earlier", '"v1"');
    const second = held("later", '"v2"');
    answer(first.response, second.response);
    const earlier = await call();
    const later = await call();
    first.finish();
    await earlier.text();
    await settle();
    expect(await store.get(keyOf("alice"))).toBeUndefined();
    second.finish();
    await later.text();
    const entry = await storedUnder(store, keyOf("alice"));
    expect(new TextDecoder().decode(entry?.body)).toBe("later");
  });

  it("forgets every claim on a key once its writes have settled", async () => {
    const set = vi.spyOn(Map.prototype, "set");
    try {
      const { call, answer } = setup();
      const first = held("earlier", '"v1"');
      answer(first.response, ok("later", { etag: '"v2"' }), status(404), ok("refused", {}));
      const earlier = await call();
      for (let i = 0; i < 3; i++) {
        await (await call()).text();
      }
      first.finish();
      await earlier.text();
      await settle();
      const claims = new Set(
        set.mock.calls.flatMap(([id, value], i) =>
          typeof value === "number" && id === JSON.stringify(["alice", "GET", URL_A]) ? [set.mock.contexts[i]] : [],
        ),
      );
      expect(claims.size).toBe(1);
      for (const map of claims) {
        expect((map as Map<unknown, unknown>).size).toBe(0);
      }
    } finally {
      set.mockRestore();
    }
  });

  it("serves and answers requests when every store call throws or rejects", async () => {
    const memory = memoryResponseStore();
    const broken: ResponseStore = {
      ...memory,
      put: () => {
        throw new Error("put");
      },
      touch: () => Promise.reject(new Error("touch")),
      delete: () => {
        throw new Error("delete");
      },
    };
    await memory.put(keyOf("alice"), {
      status: 200,
      statusText: "OK",
      headers: [["etag", ETAG]],
      body: new TextEncoder().encode("kept"),
      etag: ETAG,
      vary: [],
      storedAt: START,
      validatedAt: START,
    });
    const { call, answer } = setup({ store: broken });
    answer(status(304), status(404), ok("fresh"));
    expect(await (await call()).text()).toBe("kept");
    expect((await call()).status).toBe(404);
    expect(await (await call()).text()).toBe("fresh");

    const unreadable = setup({ store: { ...memory, get: () => Promise.reject(new Error("get")) } });
    unreadable.answer(ok("origin"));
    expect(await (await unreadable.call()).text()).toBe("origin");
    expect(unreadable.lastConditions().ifNoneMatch).toBeNull();
    await settle();
  });
});

const databases: { factory: IDBFactory; name: string }[] = [];

afterEach(async () => {
  for (const { factory, name } of databases.splice(0)) {
    await settled(factory.deleteDatabase(name));
  }
});

function indexedDbStore(maxBytes = 1_000_000, indexedDB?: IDBFactory): ResponseStore {
  const factory = freshIndexedDb();
  const name = uniqueName();
  databases.push({ factory, name });
  return indexedDbResponseStore({ name, maxBytes, indexedDB: indexedDB ?? factory });
}

describe.each([
  ["memoryResponseStore", () => memoryResponseStore()],
  ["indexedDbResponseStore", () => indexedDbStore()],
])("responseCacheFilter over %s", (_, createStore) => {
  it("answers a 304 with the stored body", async () => {
    const { call, answer } = await primed(ok("cached"), { store: createStore() });
    answer(status(304));
    const response = await call();
    expect(response.headers.get("age")).toBe("0");
    expect(await response.text()).toBe("cached");
  });

  it("keeps two Partitions apart", async () => {
    let who = "alice";
    const { staleOk, answer, store } = await primed(ok("alice-data"), { store: createStore(), partition: () => who });
    who = "bob";
    answer(ok("bob-data", { etag: '"bob"' }));
    expect(await (await staleOk()).text()).toBe("bob-data");
    await storedUnder(store, keyOf("bob"));
    who = "alice";
    expect(await (await staleOk()).text()).toBe("alice-data");
  });

  it("leaves nothing behind when a 304 arrives after its Partition was deleted", async () => {
    const { call, answer, store, sent } = await primed(ok("cached"), { store: createStore() });
    let release = (_: Response): void => {};
    answer(
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
    );
    const pending = call();
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    await store.deletePartition("alice");
    release(status(304));
    expect(await (await pending).text()).toBe("cached");
    await settle();
    expect(await store.get(keyOf("alice"))).toBeUndefined();
  });

  it("leaves nothing behind when a 200's body finishes after its Partition was deleted", async () => {
    const { call, answer, store } = setup({ store: createStore() });
    let close = (): void => {};
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new TextEncoder().encode("signed-out"));
        close = () => stream.close();
      },
    });
    answer(new Response(body, { headers: { etag: ETAG } }));
    const response = await call();
    await store.deletePartition("alice");
    close();
    expect(await response.text()).toBe("signed-out");
    await settle();
    expect(await store.get(keyOf("alice"))).toBeUndefined();
  });
});

describe("responseCacheFilter over indexedDbResponseStore", () => {
  it("does not keep a response larger than the store's bound", async () => {
    const store = indexedDbStore(64);
    const { call, answer, lastConditions } = setup({ store });
    answer(ok("x".repeat(200)));
    await (await call()).text();
    await settle();
    expect(await store.get(keyOf("alice"))).toBeUndefined();
    answer(status(500));
    await call();
    expect(lastConditions().ifNoneMatch).toBeNull();
  });

  it("answers from the origin when the database cannot be opened", async () => {
    const failing = scriptedIndexedDb(freshIndexedDb(), {
      open: () => {
        throw new Error("blocked");
      },
    });
    const store = indexedDbStore(1_000_000, failing);
    const events: ResponseStoreEvent[] = [];
    store.events.on((event) => events.push(event));
    const { call, answer } = setup({ store });
    answer(ok("one"), ok("two"));
    expect(await (await call()).text()).toBe("one");
    expect(await (await call()).text()).toBe("two");
    expect(events.length).toBeGreaterThan(0);
  });
});
