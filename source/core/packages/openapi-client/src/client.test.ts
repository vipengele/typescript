import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { type Filter, filter, HttpClient, type HttpClientBuilder, isHttpConfigError, Order, retryFilter } from "@vipengele/ts-core-http";
import { memoryResponseStore, responseCacheFilter } from "@vipengele/ts-core-http/response-cache";
import { describe, expect, test } from "vitest";
import type { paths } from "./fixtures/api.test-support";
import {
  createOpenApiClient,
  type FromOpenApiTypescript,
  isOpenApiRequestError,
  type OpenApiClientOptions,
  type OperationShape,
} from "./index";

type Api = FromOpenApiTypescript<paths>;

/** Bodies declared under media type ranges, which the generated document does not hold. */
type RangeApi = {
  "/image": { post: Upload<{ "image/*": string }> };
  "/model": { post: Upload<{ "model/*": string }> };
  "/json": { post: Upload<{ "application/*+json": { rename: string } }> };
  "/any": { post: Upload<{ "*/*": { rename: string } }> };
};
type Upload<Body extends OperationShape["body"]> = {
  path: Record<never, never>;
  query: Record<never, never>;
  header: Record<never, never>;
  body: Body;
  bodyRequired: true;
  answers: { 200: { "application/json": unknown } };
};

const ctx = ExecutionContext.root();
const thing = { id: "a", name: "b" };
const BASE = "https://api.test/v1";

type Sent = { readonly url: string; readonly method: string; readonly headers: Headers; readonly body: unknown };

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** A client whose requests `respond` answers, with what it was asked. */
function serve(
  respond: () => Response = () => json(thing),
  configure: (builder: HttpClientBuilder) => HttpClientBuilder = (builder) => builder,
  options?: OpenApiClientOptions<Api>,
) {
  const sent: Sent[] = [];
  const builder = HttpClient.builder()
    .baseUrl(BASE)
    .fetch(async (url, init) => {
      sent.push({ url: String(url), method: init?.method ?? "", headers: new Headers(init?.headers), body: init?.body });
      return respond();
    });
  const http = configure(builder).build();
  return { api: createOpenApiClient<Api>(http, options), http, sent };
}

const DEFAULT_ACCEPT = "application/json, application/problem+json, */*;q=0.1";

describe("a request", () => {
  test("goes to the filled path under the base URL, with its query and headers", async () => {
    const { api, sent } = serve(() => json([thing]));
    const answer = await api
      .get("/things")
      .query({ owner: "a b", tag: ["x", "y"] })
      .header({ "X-Tenant": "t" })
      .send(ctx);
    expect(answer).toMatchObject({ status: 200, body: [thing] });
    expect(answer.headers.get("content-type")).toBe("application/json");
    expect(sent[0]?.url).toBe(`${BASE}/things?owner=a%20b&tag=x&tag=y`);
    expect(sent[0]?.method).toBe("GET");
    expect(sent[0]?.headers.get("x-tenant")).toBe("t");
    expect(sent[0]?.headers.get("accept")).toBe(DEFAULT_ACCEPT);
    expect(sent[0]?.headers.has("content-type")).toBe(false);
  });

  test("is written in the styles stated for its own Operation", async () => {
    const { api, sent } = serve(() => json([]), undefined, {
      styles: { "GET /things": { query: { tag: { style: "pipeDelimited", explode: false } } } },
    });
    await api
      .get("/things")
      .query({ owner: "a", tag: ["x", "y"] })
      .header({ "X-Tenant": "t" })
      .send(ctx);
    expect(sent[0]?.url).toBe(`${BASE}/things?owner=a&tag=x|y`);
  });

  test("has its Accept and Content-Type written by the client, whatever the header parameters say", async () => {
    const { api, sent } = serve(() => json(thing));
    const header = { "X-Tenant": "t", ACCEPT: "text/html", "content-type": "text/html" };
    await api
      .get("/things")
      .query({ owner: "a" })
      .header(header as { "X-Tenant": string })
      .send(ctx);
    await api
      .put("/things/{thingId}")
      .path({ thingId: "a" })
      .header(header as never)
      .body({ name: "b" })
      .send(ctx);
    expect(sent[0]?.headers.get("accept")).toBe(DEFAULT_ACCEPT);
    expect(sent[1]?.headers.get("content-type")).toBe("application/json");
  });

  test("names the accepted type first, then JSON", async () => {
    const { api, sent } = serve(() => new Response("a,b", { headers: { "content-type": "text/csv" } }));
    await api.get("/export").accept("application/pdf").accept("text/csv").send(ctx);
    expect(sent[0]?.headers.get("accept")).toBe("text/csv, application/json;q=0.9, application/problem+json;q=0.9");
  });

  test("sends a JSON body under its media type, over a content-type the client sets", async () => {
    const { api, sent } = serve(
      () => json(thing, 201),
      (builder) => builder.header("content-type", "text/plain"),
    );
    await api.post("/things").body({ name: "b" }).send(ctx);
    expect(sent[0]?.headers.get("content-type")).toBe("application/json");
    expect(sent[0]?.body).toBe('{"name":"b"}');
  });

  test("sends a +json body as JSON under its own media type", async () => {
    const { api, sent } = serve(() => json(thing, 201));
    await api.post("/things").body({ vendor: "v" }, "application/vnd.thing+json").send(ctx);
    expect(sent[0]?.headers.get("content-type")).toBe("application/vnd.thing+json");
    expect(sent[0]?.body).toBe('{"vendor":"v"}');
  });

  test("sends any other body as it is under its media type", async () => {
    const { api, sent } = serve(() => new Response(null, { status: 204 }));
    const blob = new Blob(["abc"]);
    await api.patch("/things/{thingId}").path({ thingId: "a" }).body(blob, "application/octet-stream").send(ctx);
    expect(sent[0]?.headers.get("content-type")).toBe("application/octet-stream");
    expect(sent[0]?.body).toBe(blob);
  });

  test("leaves the Content-Type of a FormData body to the runtime", async () => {
    const { api, sent } = serve(() => json(thing, 201));
    const form = new FormData();
    await api.post("/things").body(form, "multipart/form-data").send(ctx);
    expect(sent[0]?.headers.has("content-type")).toBe(false);
    expect(sent[0]?.body).toBe(form);
  });

  test.each(["image/png", "image/svg+xml; charset=utf-8"] as const)(
    "sends a body under a range as %s, the type given",
    async (mediaType) => {
      const { http, sent } = serve(undefined, (builder) => builder.header("content-type", "text/plain"));
      const blob = new Blob(["abc"], { type: "image/gif" });
      await createOpenApiClient<RangeApi>(http).post("/image").body(blob, mediaType).send(ctx);
      expect(sent[0]?.headers.get("content-type")).toBe(mediaType);
      expect(sent[0]?.body).toBe(blob);
    },
  );

  test("sends a Blob as it is under a media type known only at run time, JSON or not", async () => {
    const { http, sent } = serve(undefined, (builder) => builder.header("content-type", "text/plain"));
    const client = createOpenApiClient<RangeApi>(http);
    const model = new Blob(["{}"], { type: "model/gltf+json" });
    const data = new Blob(["{}"], { type: "application/json" });
    await client
      .post("/model")
      .body(model, model.type as `model/${string}`)
      .send(ctx);
    await client
      .post("/image")
      .body(data, data.type as `image/${string}`)
      .send(ctx);
    expect(sent.map(({ headers }) => headers.get("content-type"))).toEqual(["model/gltf+json", "application/json"]);
    expect(sent[0]?.body).toBe(model);
    expect(sent[1]?.body).toBe(data);
  });

  test.each(["/json", "/any"] as const)("sends a JSON body under a range of %s as JSON under the type given", async (path) => {
    const { http, sent } = serve(undefined, (builder) => builder.header("content-type", "text/plain"));
    const client = createOpenApiClient<RangeApi>(http);
    const request =
      path === "/json"
        ? client.post(path).body({ rename: "a" }, "application/merge-patch+json")
        : client.post(path).body({ rename: "a" }, "application/merge-patch+json");
    await request.send(ctx);
    expect(sent[0]?.headers.get("content-type")).toBe("application/merge-patch+json");
    expect(sent[0]?.body).toBe('{"rename":"a"}');
  });

  test("has no body for undefined, also after a value", async () => {
    const { api, sent } = serve(() => json(thing, 201));
    await api.post("/things").body(undefined).send(ctx);
    await api.post("/things").body({ name: "b" }).body(undefined).send(ctx);
    for (const request of sent) {
      expect(request.body).toBeUndefined();
      expect(request.headers.has("content-type")).toBe(false);
    }
    expect(sent).toHaveLength(2);
  });

  test("passes its signal and attributes to the HTTP client", async () => {
    const seen: unknown[] = [];
    const spy: Filter = filter({
      name: "spy",
      order: Order.OBSERVABILITY,
      handle(context, next) {
        seen.push(context.request.signal, context.attributes.get("a"), context.attributes.get("b"));
        return next(context);
      },
    });
    const { api } = serve(undefined, (builder) => builder.filter(spy));
    const { signal } = new AbortController();
    await api.get("/health").signal(signal).attribute("a", 1).attribute("b", 2).attribute("a", 3).send(ctx);
    expect(seen).toEqual([signal, 3, 2]);
  });
});

describe("a step", () => {
  test("leaves the request it was taken from unchanged, and replaces what was given before", async () => {
    const { api, sent } = serve(() => json([]));
    const base = api.get("/things").query({ owner: "a" }).header({ "X-Tenant": "t" });
    const other = base.query({ owner: "b" }).header({ "X-Tenant": "u" });
    await base.send(ctx);
    await other.send(ctx);
    await base.send(ctx);
    expect(sent.map((request) => [request.url, request.headers.get("x-tenant")])).toEqual([
      [`${BASE}/things?owner=a`, "t"],
      [`${BASE}/things?owner=b`, "u"],
      [`${BASE}/things?owner=a`, "t"],
    ]);
  });

  test("replaces the statuses handled before", async () => {
    const { api } = serve(() => json({ code: "thing_missing" }, 404));
    const handled = api.get("/things/{thingId}").path({ thingId: "a" }).handle(404);
    await expect(handled.handle(304).send(ctx)).rejects.toMatchObject({ status: 404 });
    await expect(handled.handle().send(ctx)).rejects.toMatchObject({ status: 404 });
    await expect(handled.send(ctx)).resolves.toMatchObject({ status: 404 });
  });
});

describe("send", () => {
  test("rejects, sending nothing, for a parameter that cannot be written", async () => {
    const { api, sent } = serve();
    const result = api.get("/things/{thingId}").path({ thingId: ".." }).send(ctx);
    await expect(result).rejects.toSatisfy(isOpenApiRequestError);
    expect(sent).toHaveLength(0);
  });

  test("rejects with what the HTTP client throws for a missing base URL", async () => {
    const api = createOpenApiClient<Api>(HttpClient.builder().build());
    const results = [
      api.get("/things").query({ owner: "jane@example.com" }).header({ "X-Tenant": "t" }).send(ctx),
      api.get("/things/{thingId}").path({ thingId: "secret-id" }).send(ctx),
    ];
    for (const result of results) {
      const error: unknown = await result.catch((thrown: unknown) => thrown);
      expect(error).toSatisfy(isHttpConfigError);
      expect((error as Error).message).not.toMatch(/jane|secret-id/);
    }
  });

  test("rejects with what the HTTP client throws for a body that does not serialize", async () => {
    const { api, sent } = serve();
    const result = api
      .put("/things/{thingId}")
      .path({ thingId: "a" })
      .body({ name: 1n as unknown as string })
      .send(ctx);
    await expect(result).rejects.toSatisfy(isHttpConfigError);
    expect(sent).toHaveLength(0);
  });

  test("keeps a path value out of the error for a one-shot body sent twice", async () => {
    const { api, sent } = serve();
    const request = api
      .patch("/things/{thingId}")
      .path({ thingId: "jane@example.com" })
      .body(new ReadableStream() as unknown as Blob, "application/octet-stream");
    await request.send(ctx);
    const error = (await request.send(ctx).catch((e: unknown) => e)) as Error;
    expect(error).toSatisfy(isHttpConfigError);
    expect(`${error.message} ${String(error.cause)}`).not.toContain("jane");
    expect(sent).toHaveLength(1);
  });

  test("rejects with what a filter throws", async () => {
    const thrown = new Error("from a filter");
    const failing = filter({
      name: "failing",
      order: Order.OBSERVABILITY,
      handle() {
        throw thrown;
      },
    });
    const { api } = serve(undefined, (builder) => builder.filter(failing));
    await expect(api.get("/health").send(ctx)).rejects.toBe(thrown);
  });
});

describe("the HTTP client's filters", () => {
  test("a 503 followed by a 200 is retried by retryFilter and returned once", async () => {
    // A two-attempt policy that asks the filter's own predicate whether to make the second.
    const policy = {
      async execute<T>(
        op: (attempt: { attempt: number }) => Promise<T>,
        options: { shouldRetry: (outcome: { ok: true; value: T }, attempt: number) => boolean },
      ) {
        const value = await op({ attempt: 1 });
        return options.shouldRetry({ ok: true, value }, 1) ? op({ attempt: 2 }) : value;
      },
    } as unknown as Parameters<typeof retryFilter>[0];
    const answers = [json({ title: "busy" }, 503), json({ state: "up" })];
    const { api, sent } = serve(
      () => answers.shift() as Response,
      (builder) => builder.filter(retryFilter(policy)),
    );
    await expect(api.get("/health").send(ctx)).resolves.toMatchObject({ status: 200, body: { state: "up" } });
    expect(sent).toHaveLength(2);
  });

  test("responseCacheFilter serves a revalidated read", async () => {
    const store = memoryResponseStore();
    const answers = [json({ state: "up" }, 200, { etag: '"1"' }), new Response(null, { status: 304 })];
    const { api, sent } = serve(
      () => answers.shift() as Response,
      (builder) => builder.filter(responseCacheFilter({ store, partition: () => "user" })),
    );
    await api.get("/health").send(ctx);
    const key = { partition: "user", method: "GET", url: `${BASE}/health` };
    await expect.poll(() => store.get(key)).toBeDefined();
    await expect(api.get("/health").send(ctx)).resolves.toMatchObject({ status: 200, body: { state: "up" } });
    expect(sent[1]?.headers.get("if-none-match")).toBe('"1"');
  });

  test("the correlation headers of the context are sent", async () => {
    const { api, sent } = serve(
      () => json({ state: "up" }),
      (builder) => builder.correlationHeaders(true),
    );
    const work = ctx.newUnitOfWork("test");
    await api.get("/health").send(work);
    expect(sent[0]?.headers.get("x-correlation-id")).toBe(work.correlationId);
    expect(sent[0]?.headers.get("x-upstream-id")).toBe(work.id);
  });
});
