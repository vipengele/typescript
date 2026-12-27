import { ExecutionContext, requestIdKey } from "@vipengele/ts-core-common/execution-context";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";
import { afterEach, describe, expect, it } from "vitest";
import { type Handler, HttpServer, RequestRefusedError, type ServerRequest } from "./index";

const info = { title: "t", version: "1" };
const responses = { "204": { description: "none" } };

const document = {
  openapi: "3.1.0",
  info,
  components: { securitySchemes: { key: { type: "apiKey", in: "header", name: "K" } } },
  paths: {
    "/pets": {
      get: {
        operationId: "listPets",
        responses: { "200": { description: "ok", content: { "application/json": { example: ["cat"] } } } },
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

const sink = createTestSink();
const logger = Logging.createProvider((b) => b.ignoreEnvironment().addSink(sink).redaction(null)).logger("test");

function serverOf(catchAll: Handler) {
  sink.clear();
  return HttpServer.builder().documents(document).catchAll(catchAll).logger(logger).build();
}

const request = (method: string, target: string): ServerRequest => ({ method, target, headers: new Headers() });

const ask = (catchAll: Handler, method = "GET", target = "/pets") => serverOf(catchAll).handle(request(method, target));

const warning = "every request to a secured operation is answered 401: the server needs an authenticator and an authorizer";

const errorRecords = () => sink.records.filter((record) => record.level === "error");

describe("HttpServer.handle", () => {
  afterEach(() => {
    Logging.reset();
  });

  it("serves an application of one catchAll with the examples of the matched operation", async () => {
    const response = await ask(async (_, { operation }) => ({ body: operation.examples[0]?.value }));

    expect([response.status, response.headers.get("Content-Type")]).toEqual([200, "application/json"]);
    expect(await response.json()).toEqual(["cat"]);
  });

  it("gives the handler the decoded path, the operation and a context with a Request ID", async () => {
    const seen: unknown[] = [];
    const server = serverOf(async (ctx, got) => {
      seen.push(got, ctx.get(requestIdKey), ctx.entryPoint);
      return {};
    });
    await server.handle(request("HEAD", "http://example.com/pets/a%2Fb?x=%zz"));

    const [got, requestId, entryPoint] = seen as [{ path: object }, string, string];
    expect(Object.entries(got.path)).toEqual([["__proto__", "a/b"]]);
    expect(got).toMatchObject({
      query: undefined,
      header: undefined,
      cookie: undefined,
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
    ["GET", "/nowhere", 404, "Not Found", "not_found", "not found", "/nowhere"],
    ["GET", "/livez", 404, "Not Found", "not_found", "not found", "/livez"],
    ["OPTIONS", "*", 404, "Not Found", "not_found", "not found", "*"],
    ["GET", "/a%20b?q=1", 404, "Not Found", "not_found", "not found", "/a b"],
    ["DELETE", "/pets", 405, "Method Not Allowed", "method_not_allowed", "method not allowed", "/pets"],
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
    expect(response.headers.get("Allow")).toBe(status === 405 ? "GET, HEAD, POST" : null);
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

  it("serves an operation that opts out of security", async () => {
    expect((await ask(async () => ({}), "GET", "/open")).status).toBe(200);
  });

  it("warns once, at the first request, that secured operations are answered 401", async () => {
    const server = serverOf(async () => ({}));
    expect(sink.records).toEqual([]);

    await server.handle(request("GET", "/pets"));
    await server.handle(request("GET", "/secret"));

    expect(sink.records.map(({ level, message }) => [level, message])).toEqual([["warn", warning]]);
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
    expect(sink.records).toEqual([]);

    await HttpServer.builder()
      .documents(document)
      .catchAll(async () => ({}))
      .build()
      .handle(request("GET", "/a"));
    expect(sink.records.map(({ category, message }) => [category, message])).toEqual([["vipengele.httpserver", warning]]);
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
    const response = await ask(async () => ({ status: 201, headers: { "Content-Type": "application/x+json", "X-A": "1" }, body: null }));

    expect([response.status, response.headers.get("Content-Type"), response.headers.get("X-A")]).toEqual([201, "application/x+json", "1"]);
    expect(await response.text()).toBe("null");
  });

  it.each([
    [{}, 200],
    [{ status: 204, body: 1 }, 204],
    [{ status: 205, body: 1 }, 205],
    [{ status: 304, body: 1 }, 304],
  ])("sends no body for %j", async (result, status) => {
    const response = await ask(async () => result);

    expect([response.status, response.body, response.headers.get("Content-Type")]).toEqual([status, null, null]);
  });

  it("passes on a Response", async () => {
    const answered = new Response("hello", { status: 202 });

    expect(await ask(async () => answered)).toBe(answered);
  });

  it("answers HEAD with the status and headers alone, and ends the body it drops", async () => {
    let cancelled = false;
    const body = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    const response = await ask(async () => new Response(body, { status: 202, headers: { "X-A": "1" } }), "HEAD");

    expect([response.status, response.headers.get("X-A"), response.body, cancelled]).toEqual([202, "1", null, true]);
  });

  it("answers HEAD although the handler holds the body", async () => {
    const answered = new Response("hello");
    answered.body?.getReader();

    expect((await ask(async () => answered, "HEAD")).body).toBeNull();
  });

  it("answers HEAD refusals without a body", async () => {
    const response = await ask(async () => ({}), "HEAD", "/nowhere");

    expect([response.status, response.body]).toEqual([404, null]);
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
