// biome-ignore-all lint/security/noSecrets: made-up credentials, which the redaction under test must remove
import { ExecutionContext, requestIdKey } from "@vipengele/ts-core-common/execution-context";
import { HttpClient } from "@vipengele/ts-core-http";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Handler, HttpServer, RequestRefusedError, type ServerRequest } from "./index";

const info = { title: "t", version: "1" };
const responses = { default: { description: "no content" } };
const answering = (mediaType: string) => ({ description: "ok", content: { [mediaType]: {} } });

const document = {
  openapi: "3.1.0",
  info,
  components: { securitySchemes: { key: { type: "apiKey", in: "header", name: "K" } } },
  paths: {
    "/pets": {
      get: {
        operationId: "listPets",
        responses: {
          "200": { description: "ok", content: { "application/json": { example: ["cat"] } } },
          "202": answering("text/plain"),
          "203": answering("application/x+json"),
          ...responses,
        },
      },
      post: { operationId: "", responses },
    },
    "/pets/{__proto__}": {
      get: { parameters: [{ name: "__proto__", in: "path", required: true, schema: {} }], responses },
    },
    "/secret": { get: { security: [{ key: [] }], responses } },
    "/nobody": { get: { security: [{}], responses } },
    "/open": { get: { security: [], responses } },
  },
};

const openDocument = { openapi: "3.1.0", info, paths: { "/pets": { get: { responses }, post: { responses } } } };

const sink = createTestSink();
const logger = Logging.createProvider((b) => b.ignoreEnvironment().addLevels({ "*": "info" }).addSink(sink).redaction(null)).logger("test");

function serverOf(catchAll: Handler) {
  sink.clear();
  return HttpServer.builder().documents(document).catchAll(catchAll).logger(logger).build();
}

const request = (method: string, target: string, headers?: HeadersInit): ServerRequest => ({
  method,
  target,
  headers: new Headers(headers),
});

const ask = (catchAll: Handler, method = "GET", target = "/pets") => serverOf(catchAll).handle(request(method, target));

const warning = "every request to a secured operation is answered 401: the server needs an authenticator and an authorizer";

const errorRecords = () => sink.records.filter((record) => record.level === "error");

const accessRecords = () => sink.records.filter((record) => record.message === "http request");

describe("HttpServer.handle", () => {
  afterEach(() => {
    Logging.reset();
  });

  it("serves an application of one catchAll with the examples of the matched operation", async () => {
    const response = await ask(async (_, { operation }) => ({ body: operation.examples[0]?.value }));

    expect([response.status, response.headers.get("Content-Type")]).toEqual([200, "application/json"]);
    expect(await response.json()).toEqual(["cat"]);
  });

  it("gives the handler the converted request, the operation and a context with a Request ID", async () => {
    const seen: unknown[] = [];
    const server = serverOf(async (ctx, got) => {
      seen.push(got, ctx.get(requestIdKey), ctx.entryPoint);
      return {};
    });
    await server.handle(request("HEAD", "http://example.com/pets/a%2Fb"));

    const [got, requestId, entryPoint] = seen as [{ path: object }, string, string];
    expect(Object.entries(got.path)).toEqual([["__proto__", "a/b"]]);
    expect(got).toMatchObject({
      query: {},
      header: {},
      cookie: {},
      body: undefined,
      operation: { id: undefined, method: "GET", path: "/pets/{__proto__}", security: [] },
    });
    expect(requestId).toMatch(/^[0-9a-f]{32}$/);
    expect(entryPoint).toBe("GET /pets/{__proto__}");
  });

  it.each([
    ["GET", "/pets", "listPets"],
    ["POST", "/pets", "POST /pets"],
  ])("names the entry point of %s %s", async (method, target, expected) => {
    let entryPoint = "";
    await ask(
      async (ctx) => {
        entryPoint = ctx.entryPoint;
        return {};
      },
      method,
      target,
    );

    expect(entryPoint).toBe(expected);
  });

  it.each([
    ["GET", "/livez", "http.health"],
    ["POST", "/readyz?full=1", "http.health"],
    ["GET", "/nowhere", "http.unmatched"],
    ["DELETE", "/pets", "http.unmatched"],
    ["GET", "/secret", "GET /secret"],
  ])("records %s %s under the entry point %s", async (method, target, entryPoint) => {
    await ask(async () => ({}), method, target);

    expect(accessRecords()).toMatchObject([{ execution_context: { entry_point: entryPoint } }]);
  });

  it.each([
    ["GET", "/nowhere", 401, "Unauthorized", "unauthorized", "authentication required", "/nowhere"],
    ["GET", "/livez/", 401, "Unauthorized", "unauthorized", "authentication required", "/livez/"],
    ["OPTIONS", "*", 401, "Unauthorized", "unauthorized", "authentication required", "*"],
    ["GET", "/a%20b?q=1", 401, "Unauthorized", "unauthorized", "authentication required", "/a b"],
    ["DELETE", "/pets", 401, "Unauthorized", "unauthorized", "authentication required", "/pets"],
    ["GET", "/secret", 401, "Unauthorized", "unauthorized", "authentication required", "/secret"],
    ["GET", "/nobody", 401, "Unauthorized", "unauthorized", "authentication required", "/nobody"],
    ["GET", "/pets/%zz", 400, "Bad Request", "bad_request", "bad request", "/pets/%zz"],
    ["GET", "/pets/%2", 400, "Bad Request", "bad_request", "bad request", "/pets/%2"],
  ])("refuses %s %s with %i", async (method, target, status, title, code, detail, instance) => {
    const response = await ask(
      async () => {
        throw new Error("no handler runs");
      },
      method,
      target,
    );

    expect(response.status).toBe(status);
    expect(response.headers.get("Content-Type")).toBe("application/problem+json");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Allow")).toBeNull();
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
    expect(await response.json()).toEqual({
      type: "about:blank",
      title,
      status,
      detail,
      instance,
      code,
      request_id: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    expect(errorRecords()).toEqual([]);
  });

  it.each([
    ["GET", "/nowhere", 404, "Not Found", "not_found", "not found", "/nowhere", null],
    ["GET", "/livez/", 404, "Not Found", "not_found", "not found", "/livez/", null],
    ["OPTIONS", "*", 404, "Not Found", "not_found", "not found", "*", null],
    ["GET", "/a%20b?q=1", 404, "Not Found", "not_found", "not found", "/a b", null],
    ["DELETE", "/pets", 405, "Method Not Allowed", "method_not_allowed", "method not allowed", "/pets", "GET, HEAD, POST"],
  ])("refuses %s %s with %i where no operation is secured", async (method, target, status, title, code, detail, instance, allow) => {
    const server = HttpServer.builder()
      .documents(openDocument)
      .catchAll(async () => ({}))
      .build();

    const response = await server.handle(request(method, target));

    expect([response.status, response.headers.get("Allow")]).toEqual([status, allow]);
    expect(await response.json()).toMatchObject({ title, status, code, detail, instance });
  });

  it("answers an unknown path and an undeclared method exactly as a secured operation", async () => {
    const server = serverOf(async () => ({}));

    const answers = await Promise.all(
      [
        ["GET", "/secret"],
        ["GET", "/nowhere"],
        ["DELETE", "/secret"],
        ["DELETE", "/pets"],
      ].map(async ([method, target]) => {
        const response = await server.handle(request(method as string, target as string));
        const { instance, request_id, ...body } = (await response.json()) as Record<string, unknown>;
        const headers = [...response.headers].filter(([name]) => name !== "x-request-id");
        return { status: response.status, headers, body };
      }),
    );

    expect(answers).toEqual(Array(4).fill(answers[0]));
    expect(accessRecords()).toMatchObject(Array(4).fill({ attributes: { status: 401 } }));
  });

  it.each([
    ["GET", "/livez", 200, "ok\n"],
    ["GET", "/readyz?full=1", 503, "unready\n"],
    ["HEAD", "/readyz", 503, ""],
    ["POST", "/livez", 405, "Method Not Allowed\n"],
  ])("answers the health request %s %s itself, with one access record", async (method, target, status, body) => {
    sink.clear();
    const server = HttpServer.builder()
      .documents(document)
      .catchAll(async () => {
        throw new Error("no handler runs");
      })
      .liveness("up", () => {})
      .readiness("db", () => Promise.reject(new Error("down")))
      .logger(logger)
      .build();

    const response = await server.handle(request(method, target, { "X-Request-Id": "abc" }));

    expect([response.status, await response.text(), response.headers.get("X-Request-Id")]).toEqual([status, body, "abc"]);
    expect(accessRecords()).toMatchObject([{ request_id: "abc", attributes: { method, status } }]);
    expect(errorRecords()).toEqual([]);
  });

  it("shares one run of a check between overlapping health requests, and its outcome for a second", async () => {
    // Fakes the clock and the timers of the server, which has no option for either.
    vi.useFakeTimers();
    try {
      let fail = (_: Error) => {};
      const db = vi
        .fn(() => Promise.resolve())
        .mockImplementationOnce(
          () =>
            new Promise<void>((_, reject) => {
              fail = reject;
            }),
        );
      const server = HttpServer.builder().readiness("db", db).logger(logger).build();
      const probe = async () => (await server.handle(request("GET", "/readyz"))).status;

      const overlapping = [probe(), probe(), probe()];
      fail(new Error("down"));
      await vi.advanceTimersByTimeAsync(50);
      expect(await Promise.all(overlapping)).toEqual([503, 503, 503]);
      expect(await probe()).toBe(503);
      expect(db).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1000);
      expect(await probe()).toBe(200);
      expect(db).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives the run of a check to the waitUntil of the request that started it", async () => {
    const server = HttpServer.builder()
      .readiness("db", () => {})
      .logger(logger)
      .build();
    const waitUntil = vi.fn();

    await server.handle({ ...request("GET", "/readyz"), waitUntil });

    expect(waitUntil.mock.calls).toEqual([[expect.any(Promise)]]);
  });

  it("answers a body that stalls with a 408 at the time limit, and writes its access record", async () => {
    sink.clear();
    const handler = vi.fn(async () => ({}));
    const server = HttpServer.builder().documents(openDocument).catchAll(handler).bodyTimeoutMs(5).logger(logger).build();

    const response = await server.handle({ ...request("POST", "/pets"), body: new ReadableStream<Uint8Array>() });

    expect(response.status).toBe(408);
    expect(await response.json()).toMatchObject({ title: "Request Timeout", status: 408, code: "request_timeout" });
    expect(handler).not.toHaveBeenCalled();
    expect(accessRecords()).toMatchObject([{ attributes: { method: "POST", path: "/pets", status: 408 } }]);
    expect(errorRecords()).toEqual([]);
  });

  it("serves an operation that opts out of security", async () => {
    expect((await ask(async () => ({}), "GET", "/open")).status).toBe(200);
  });

  it("warns once, at the first request, that secured operations are answered 401", async () => {
    const server = serverOf(async () => ({}));
    expect(sink.records).toEqual([]);

    await server.handle(request("GET", "/open"));
    await server.handle(request("GET", "/secret"));

    expect(sink.records.filter((record) => record.level !== "info").map(({ level, message }) => [level, message])).toEqual([
      ["warn", warning],
    ]);
  });

  it("warns through its own category without a logger, and only where an operation is secured", async () => {
    sink.clear();
    Logging.configure((b) => b.ignoreEnvironment().addSink(sink));
    const open = { openapi: "3.1.0", info, paths: { "/a": { get: { responses } } } };

    await HttpServer.builder()
      .documents(open)
      .catchAll(async () => ({}))
      .build()
      .handle(request("GET", "/a"));
    expect(sink.records.filter((record) => record.level === "warn")).toEqual([]);

    await HttpServer.builder()
      .documents(document)
      .catchAll(async () => ({}))
      .build()
      .handle(request("GET", "/a"));
    expect(sink.records.filter((record) => record.level === "warn").map(({ category, message }) => [category, message])).toEqual([
      ["vipengele.httpserver", warning],
    ]);
  });

  it("prefers the handler of an operation to the catchAll", async () => {
    const server = HttpServer.builder()
      .documents(document)
      .handler("GET", "/pets", async () => ({ status: 201 }))
      .catchAll(async () => ({ status: 202 }))
      .logger(logger)
      .build();

    expect((await server.handle(request("HEAD", "/pets"))).status).toBe(201);
    expect((await server.handle(request("POST", "/pets"))).status).toBe(202);
  });

  it("sends the status, headers and body of an HttpResponse", async () => {
    const response = await ask(async () => ({ status: 203, headers: { "Content-Type": "application/x+json", "X-A": "1" }, body: null }));

    expect([response.status, response.headers.get("Content-Type"), response.headers.get("X-A")]).toEqual([203, "application/x+json", "1"]);
    expect(await response.text()).toBe("null");
  });

  it.each([
    [{}, 200],
    [{ status: 204, body: 1 }, 204],
    [{ status: 205, body: 1 }, 205],
    [{ status: 304, body: 1 }, 304],
  ])("sends no body for %j", async (result, status) => {
    const response = await ask(async () => result, "POST");

    expect([response.status, response.body, response.headers.get("Content-Type")]).toEqual([status, null, null]);
  });

  it("sends the status, headers and body of a Response, under the Request ID of the request", async () => {
    const headers = new Headers({ "X-A": "1", "X-Request-Id": "of-the-handler" });
    headers.append("Set-Cookie", "a=1");
    headers.append("Set-Cookie", "b=2");
    const answered = new Response("hello", { status: 202, headers });

    const response = await serverOf(async () => answered).handle(request("GET", "/pets", { "X-Request-Id": "abc" }));

    expect([response.status, response.headers.get("X-A"), response.headers.get("X-Request-Id")]).toEqual([202, "1", "abc"]);
    // A browser keeps no Set-Cookie on a Response, so there both are empty.
    expect(response.headers.getSetCookie()).toEqual(answered.headers.getSetCookie());
    expect(await response.text()).toBe("hello");
  });

  it("adds the Request ID to a Response with immutable headers", async () => {
    const response = await ask(async () => Response.redirect("http://example.com/", 302));

    expect([response.status, response.headers.get("Location")]).toEqual([302, "http://example.com/"]);
    expect(response.headers.get("X-Request-Id")).toMatch(/^[0-9a-f]{32}$/);
  });

  it("answers one Response to two requests under the Request ID of each", async () => {
    const shared = new Response(null, { status: 204 });
    const server = serverOf(async () => shared);

    const answers = await Promise.all(["a", "b"].map((id) => server.handle(request("GET", "/pets", { "X-Request-Id": id }))));

    expect(answers.map((response) => response.headers.get("X-Request-Id"))).toEqual(["a", "b"]);
  });

  it.each([
    ["a status no response is built with", async () => Response.error()],
    [
      "a body already read",
      async () => {
        const read = new Response("hello", { status: 202 });
        await read.text();
        return read;
      },
    ],
  ])("answers 500 and logs once for a Response with %s", async (_, handler) => {
    const response = await ask(handler);

    expect([response.status, response.headers.has("X-Request-Id")]).toEqual([500, true]);
    expect(errorRecords()).toHaveLength(1);
    expect(accessRecords()).toMatchObject([{ attributes: { status: 500 } }]);
  });

  it("answers HEAD with the status and headers alone, and ends the body it drops", async () => {
    let cancelled = false;
    const body = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    const response = await ask(
      async () => new Response(body, { status: 202, headers: { "Content-Type": "text/plain", "X-A": "1" } }),
      "HEAD",
    );

    expect([response.status, response.headers.get("X-A"), response.body, cancelled]).toEqual([202, "1", null, true]);
  });

  it("answers HEAD although the handler holds the body", async () => {
    const answered = new Response("hello", { status: 202 });
    answered.body?.getReader();

    const response = await ask(async () => answered, "HEAD");

    expect([response.status, response.body]).toEqual([202, null]);
  });

  it("answers HEAD refusals without a body", async () => {
    const response = await ask(async () => ({}), "HEAD", "/nowhere");

    expect([response.status, response.body]).toEqual([401, null]);
  });

  it("answers a refusal of a handler with its status, code, headers and errors, and logs nothing", async () => {
    const response = await ask(async () => {
      throw new RequestRefusedError(
        {
          status: 409,
          code: "conflict",
          message: "taken",
          headers: { "Retry-After": "1" },
          errors: [{ in: "body", path: "/a", message: "no" }],
        },
        { cause: new Error("why") },
      );
    });

    expect([response.status, response.headers.get("Retry-After")]).toEqual([409, "1"]);
    expect(await response.json()).toMatchObject({ code: "conflict", detail: "taken", errors: [{ in: "body", path: "/a", message: "no" }] });
    expect(sink.records.filter((record) => record.level === "error")).toEqual([]);
  });

  it.each([503, 99])("logs the cause of a refusal with the status %s", async (status) => {
    await ask(async () => {
      throw new RequestRefusedError({ status, code: "down", message: "later" }, { cause: new Error("why") });
    });

    expect(errorRecords()).toMatchObject([{ message: "http handler error", error: { message: "why" } }]);
  });

  it("logs nothing for a server error refused without a cause", async () => {
    await ask(async () => {
      throw new RequestRefusedError({ status: 503, code: "down", message: "later" });
    });

    expect(errorRecords()).toEqual([]);
  });

  it.each([
    ["an error", new Error("secret detail")],
    ["nothing", undefined],
  ])("answers 500 when a handler throws %s, telling the log and not the client", async (_, thrown) => {
    const response = await ask(async () => {
      throw thrown;
    });

    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain("secret detail");
    expect(JSON.parse(text)).toMatchObject({ code: "internal_error", detail: "internal server error", instance: "/pets" });
    expect(errorRecords()).toMatchObject([{ message: "http handler error", attributes: { method: "GET", path: "/pets" } }]);
  });

  it.each([{ status: 101 }, { status: 600 }, { status: 200.5 }, { body: 1n }, undefined])(
    "answers 500 and logs once for the unusable answer %o",
    async (result) => {
      const response = await ask((async () => result) as Handler);

      expect(response.status).toBe(500);
      expect(errorRecords()).toHaveLength(1);
    },
  );

  it.each([
    ["GET", "/open?token=abc", 400, "/open", 0],
    ["HEAD", "/nowhere", 401, "/nowhere", 0],
    ["GET", "/pets", 500, "/pets", 1],
  ])("writes one access record for %s %s answered %i", async (method, target, status, path, errors) => {
    const response = await ask(
      async () => {
        if (status === 500) {
          throw new Error("down");
        }
        return {};
      },
      method,
      target,
    );

    expect(accessRecords()).toMatchObject([
      { level: "info", request_id: response.headers.get("X-Request-Id"), attributes: { method, path, status } },
    ]);
    const { attributes } = accessRecords()[0] as { attributes: Record<string, unknown> };
    expect(Object.keys(attributes).sort()).toEqual(["duration", "method", "path", "status"]);
    expect(Number.isInteger(attributes.duration) && (attributes.duration as number) >= 0).toBe(true);
    expect(errorRecords()).toHaveLength(errors);
  });

  it("redacts a URL inside the path in the access record and the error record", async () => {
    const server = HttpServer.builder()
      .documents({
        openapi: "3.1.0",
        info,
        paths: { "/to/{url}": { get: { parameters: [{ name: "url", in: "path", required: true, schema: {} }], responses } } },
      })
      .catchAll(async () => {
        throw new Error("down");
      })
      .logger(logger)
      .build();
    sink.clear();

    await server.handle(request("GET", "/to/https%3A%2F%2Fuser%3Ahunter2%40example.com"));

    const path = "/to/https://[REDACTED]:[REDACTED]@example.com";
    expect([errorRecords()[0]?.attributes.path, accessRecords()[0]?.attributes.path]).toEqual([path, path]);
  });

  it("sends the correlation ID that came in with a call of the handler", async () => {
    let sent = new Headers();
    const client = HttpClient.builder()
      .correlationHeaders(true)
      .fetch(async (_, init) => {
        sent = new Headers(init.headers);
        return new Response();
      })
      .build();
    const server = serverOf(async (ctx) => {
      await client.get("https://example.com/").send(ctx);
      return {};
    });

    await server.handle(request("GET", "/pets", { "X-Correlation-Id": "from-the-caller" }));

    expect(sent.get("X-Correlation-Id")).toBe("from-the-caller");
  });

  it("keeps the IDs of overlapping requests apart", async () => {
    let arrived = 0;
    let release = () => {};
    const both = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = serverOf(async (ctx) => {
      arrived += 1;
      if (arrived === 2) {
        release();
      }
      await both;
      return { body: ctx.get(requestIdKey) };
    });
    const ids = ["first", "second"];

    const answers = await Promise.all(
      ids.map((id) => server.handle(request("GET", "/pets", { "X-Request-Id": id, "X-Correlation-Id": `c-${id}` }))),
    );

    expect(await Promise.all(answers.map((response) => response.json()))).toEqual(ids);
    expect(answers.map((response) => response.headers.get("X-Request-Id"))).toEqual(ids);
    expect(accessRecords().map((record) => [record.request_id, record.correlation_id])).toEqual(
      expect.arrayContaining(ids.map((id) => [id, `c-${id}`])),
    );
  });

  it("gives its tracing the redacted path and the thrown error, and answers under the span's context", async () => {
    const thrown = new Error("down");
    const calls: unknown[] = [];
    let held: ExecutionContext | undefined;
    const server = HttpServer.builder()
      .documents(document)
      .catchAll(async (ctx) => {
        expect(ctx).toBe(held);
        throw thrown;
      })
      .logger(logger)
      .tracing({
        startSpan(ctx, { headers, ...traced }) {
          held = ctx.newUnitOfWork("span");
          calls.push(traced);
          return {
            context: held,
            run: (fn) => {
              calls.push("run");
              return fn();
            },
            end: (...outcome) => {
              calls.push(outcome);
            },
          };
        },
      })
      .build();

    await server.handle(request("GET", "/pets"));

    expect(calls).toEqual([{ method: "GET", path: "/pets", route: "/pets" }, "run", [500, thrown]]);
  });

  it("starts a Unit of Work for each request", async () => {
    const seen: ExecutionContext[] = [];
    const server = serverOf(async (ctx) => {
      seen.push(ctx);
      return {};
    });
    await server.handle(request("GET", "/pets"));
    await server.handle(request("GET", "/pets"));

    expect(seen[0]?.correlationId).not.toBe(seen[1]?.correlationId);
    expect(ExecutionContext.root().get(requestIdKey)).toBeUndefined();
  });
});

describe("HttpServer.handle with a request to check", () => {
  const text = { type: "string", maxLength: 100 };
  const integer = { type: "integer" };
  const parameter = (place: string, name: string, schema: object) => ({ name, in: place, required: place === "path", schema });
  const operation = {
    parameters: [
      parameter("path", "tags", { type: "array", maxItems: 100, items: text }),
      parameter("query", "limit", integer),
      parameter("header", "X-Trace", integer),
      parameter("cookie", "seen", { type: "boolean" }),
    ],
    requestBody: { content: { "application/json": { schema: { type: "array", maxItems: 1000, items: integer } } } },
    responses,
  };
  const checked = {
    openapi: "3.1.0",
    info,
    components: { securitySchemes: { key: { type: "apiKey", in: "header", name: "K" } } },
    paths: {
      "/things/{tags}": { post: operation },
      "/secret/{tags}": { post: { ...operation, security: [{ key: [] }] } },
    },
  };

  function serving(handler: Handler) {
    sink.clear();
    return HttpServer.builder().documents(checked).catchAll(handler).logger(logger).build();
  }

  const post = (target: string, body: BodyInit | ReadableStream<Uint8Array>, headers?: Record<string, string>): ServerRequest => ({
    ...request("POST", target, { "Content-Type": "application/json", ...headers }),
    body: body instanceof ReadableStream ? body : (new Response(body).body as ReadableStream<Uint8Array>),
  });

  it("gives the handler the converted values, an escaped comma staying inside its item", async () => {
    let got: unknown;
    const server = serving(async (_, received) => {
      got = received;
      return { status: 204 };
    });

    const response = await server.handle(post("/things/a%2Cb,c?limit=5", "[1]", { "X-Trace": "7", Cookie: "seen=true" }));

    expect(response.status).toBe(204);
    expect(got).toMatchObject({
      path: { tags: ["a,b", "c"] },
      query: { limit: 5 },
      header: { "X-Trace": 7 },
      cookie: { seen: true },
      body: [1],
    });
  });

  it("answers one 400 that lists the failures in order, and writes no value of the request to a record", async () => {
    const server = serving(async () => {
      throw new Error("no handler runs");
    });

    const response = await server.handle(
      post("/things/a?limit=hunter2&extra=hunter2", '["hunter2"]', { "X-Trace": "hunter2", Cookie: "seen=hunter2" }),
    );

    const answer = await response.text();
    expect([response.status, answer.includes("hunter2")]).toEqual([400, false]);
    const { code, errors } = JSON.parse(answer) as { code: string; errors: { in: string; path: string }[] };
    expect([code, errors.map(({ in: place, path }) => [place, path])]).toEqual([
      "bad_request",
      [
        ["query", "limit"],
        ["query", "extra"],
        ["header", "X-Trace"],
        ["cookie", "seen"],
        ["body", "/0"],
      ],
    ]);
    expect(accessRecords()).toMatchObject([{ attributes: { status: 400 } }]);
    expect(errorRecords()).toEqual([]);
    expect(JSON.stringify(sink.records)).not.toContain("hunter2");
  });

  it("lists at most 100 failures", async () => {
    const server = serving(async () => ({}));

    const undeclared = Array.from({ length: 200 }, (_, index) => `u${index}`).join("&");
    const response = await server.handle(post(`/things/a?${undeclared}`, "[]"));

    const { errors } = (await response.json()) as { errors: unknown[] };
    expect([response.status, errors.length]).toEqual([400, 100]);
  });

  it("answers 400 to a body whose stream fails, and writes the access record alone", async () => {
    const body = new ReadableStream<Uint8Array>({ pull: () => Promise.reject(new Error("connection lost")) });

    const response = await serving(async () => ({})).handle(post("/things/a", body));

    const answer = await response.text();
    expect([response.status, answer.includes("connection lost")]).toEqual([400, false]);
    expect(JSON.parse(answer)).toMatchObject({ code: "bad_request" });
    expect(accessRecords()).toMatchObject([{ attributes: { status: 400 } }]);
    expect(errorRecords()).toEqual([]);
  });

  it("does not read the body of a refused caller", async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );

    const response = await serving(async () => ({})).handle(post("/secret/a", body));

    expect([response.status, pulls, body.locked]).toEqual([401, 0, false]);
  });
});

describe("HttpServer.handle with a response to check", () => {
  const pet = { type: "object", properties: { name: { type: "string" } }, additionalProperties: { type: "integer" } };
  const checked = {
    openapi: "3.1.0",
    info,
    paths: {
      "/to/{url}": {
        get: {
          operationId: "getPet",
          parameters: [{ name: "url", in: "path", required: true, schema: {} }],
          responses: { "200": { description: "ok", content: { "application/json": { schema: pet } } } },
        },
      },
    },
  };

  function serving(handler: Handler, tracing?: Parameters<ReturnType<typeof HttpServer.builder>["tracing"]>[0]) {
    sink.clear();
    const builder = HttpServer.builder().documents(checked).catchAll(handler).logger(logger);
    return (tracing === undefined ? builder : builder.tracing(tracing)).build();
  }

  const target = "/to/https%3A%2F%2Fuser%3Ahunter2%40example.com";

  it("answers 500 and writes one record that holds no value of the response", async () => {
    const server = serving(async () => ({ body: { name: "Rex", age: "of-the-response" } }));

    const response = await server.handle(request("GET", target));

    const answer = await response.text();
    expect([response.status, answer.includes("of-the-response"), answer.includes('age"')]).toEqual([500, false, false]);
    expect(JSON.parse(answer)).toMatchObject({ code: "internal_error", detail: "internal server error" });
    expect(errorRecords()).toMatchObject([{ message: "http response refused" }]);
    expect(errorRecords()[0]?.attributes).toEqual({
      method: "GET",
      path: "/to/https://[REDACTED]:[REDACTED]@example.com",
      operation_id: "getPet",
      keyword: "type",
      location: "/*",
    });
    expect(errorRecords()[0]?.error).toBeUndefined();
    expect(JSON.stringify(sink.records)).not.toContain("of-the-response");
  });

  it("gives its tracing a failure that holds no value of the response", async () => {
    const end = vi.fn();
    const server = serving(async () => ({ body: "hunter2" }), {
      startSpan: (context) => ({ context, run: (fn) => fn(), end }),
    });

    await server.handle(request("GET", target));

    const [[status, failure]] = end.mock.calls as [[number, Error]];
    expect([status, failure.message]).toEqual([500, "the response does not match its operation: type"]);
  });

  it("answers 500 as for a thrown error when the stream of a JSON body fails", async () => {
    const body = new ReadableStream({
      pull(controller) {
        controller.error(new Error("broken"));
      },
    });
    const server = serving(async () => new Response(body, { headers: { "Content-Type": "application/json" } }));

    const response = await server.handle(request("GET", target));

    expect(response.status).toBe(500);
    // The message of what reading the body fails with is the runtime's.
    expect(errorRecords()).toMatchObject([{ message: "http handler error" }]);
  });
});
