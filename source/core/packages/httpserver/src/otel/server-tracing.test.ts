// biome-ignore-all lint/security/noSecrets: made-up credentials, which the redaction under test must remove
import { context, propagation, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";
import { composePolicies, secretKeys } from "@vipengele/ts-core-redaction";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TracedRequest } from "../builder";
import { HttpServer, RequestRefusedError } from "../index";
import { type ServerTracingOptions, serverTracing } from "./index";
import { registerTracing } from "./tracing.test-support";

const { spans, startSpan } = registerTracing();

const traceId = "0af7651916cd43dd8448eb211c80319c";
const traceparent = `00-${traceId}-b7ad6b7169203331-01`;

const open = (request: Partial<TracedRequest> = {}, options?: ServerTracingOptions) =>
  serverTracing(options).startSpan(ExecutionContext.root().newUnitOfWork("test"), {
    method: "GET",
    path: "/pets/1",
    route: "/pets/{id}",
    headers: new Headers(),
    ...request,
  });

beforeEach(() => {
  spans.length = 0;
});

describe("serverTracing", () => {
  it("opens a SERVER span named by method and template, held by the context and active while answering", () => {
    const span = open();
    const [opened] = spans;

    expect(span.context.span).toBe(opened);
    expect(span.run(() => trace.getActiveSpan())).toBe(opened);
    expect(opened).toMatchObject({ name: "GET /pets/{id}", kind: SpanKind.SERVER, ends: 0 });

    span.end(200);

    expect(opened).toMatchObject({ status: undefined, exceptions: [], ends: 1 });
    expect(opened?.attributes).toEqual({
      "http.request.method": "GET",
      "url.path": "/pets/1",
      "http.route": "/pets/{id}",
      "http.response.status_code": 200,
    });
  });

  it("starts a new trace linked to the caller's span, whatever its sampled flag", () => {
    const unsampled = `00-${traceId}-b7ad6b7169203331-00`;

    open({ headers: new Headers({ traceparent: unsampled }) });

    expect(spans[0]?.parent).toBeUndefined();
    expect(spans[0]?.spanContext()).toMatchObject({ traceId: "f".repeat(32), traceFlags: 1 });
    expect(spans[0]?.links).toMatchObject([{ context: { traceId, spanId: "b7ad6b7169203331", isRemote: true } }]);
  });

  it("continues the caller's trace and sampled flag with continueTrace", () => {
    open({ headers: new Headers({ traceparent: `00-${traceId}-b7ad6b7169203331-00` }) }, { continueTrace: true });

    expect(spans[0]).toMatchObject({ parent: { traceId, traceFlags: 0, isRemote: true }, links: [] });
    expect(spans[0]?.spanContext()).toMatchObject({ traceId, traceFlags: 0 });
  });

  it.each([
    ["no traceparent", new Headers()],
    ["an invalid traceparent", new Headers({ traceparent: `00-${"0".repeat(32)}-b7ad6b7169203331-01` })],
  ])("links the span to nothing with %s", (_, headers) => {
    open({ headers });

    expect(spans[0]).toMatchObject({ parent: undefined, links: [] });
  });

  it.each([false, true])("hides the caller's baggage and keeps the process's own, with continueTrace %s", (continueTrace) => {
    const headers = new Headers({ traceparent, baggage: "tenant=forged" });
    const active = () => propagation.getActiveBaggage();

    expect(open({ headers }, { continueTrace }).run(active)).toBeUndefined();

    const own = propagation.createBaggage({ region: { value: "eu" } });
    context.with(propagation.setBaggage(context.active(), own), () => {
      expect(open({ headers }, { continueTrace }).run(active)).toBe(own);
    });
  });

  it.each([false, true])("ignores headers the propagator throws on, with continueTrace %s", async (continueTrace) => {
    const extract = vi.spyOn(propagation, "extract").mockImplementation(() => {
      throw new URIError("URI malformed");
    });
    const server = HttpServer.builder()
      .documents({
        openapi: "3.1.0",
        info: { title: "t", version: "1" },
        paths: { "/pets": { get: { responses: { "204": { description: "none" } } } } },
      })
      .catchAll(async () => ({ status: 204 }))
      .tracing(serverTracing({ continueTrace }))
      .build();
    const own = propagation.createBaggage({ region: { value: "eu" } });
    const headers = new Headers({ traceparent });

    const response = await server.handle({ method: "GET", target: "/pets", headers });
    const baggage = context.with(propagation.setBaggage(context.active(), own), () =>
      open({ headers }, { continueTrace }).run(() => propagation.getActiveBaggage()),
    );
    extract.mockRestore();

    expect(response.status).toBe(204);
    expect(baggage).toBe(own);
    expect(spans).toMatchObject([
      { parent: undefined, links: [], ends: 1 },
      { parent: undefined, links: [] },
    ]);
  });

  it.each([
    ["GET", "GET"],
    ["PURGE", "HTTP"],
  ])("names the unmatched request %s by %s alone", (method, name) => {
    open({ method, route: undefined }).end(404);

    expect(spans[0]).toMatchObject({ name, parent: undefined, status: undefined, ends: 1 });
    expect(spans[0]?.attributes).toEqual({
      "http.request.method": method === "GET" ? "GET" : "_OTHER",
      ...(method === "GET" ? {} : { "http.request.method_original": method }),
      "url.path": "/pets/1",
      "http.response.status_code": 404,
    });
  });

  it("puts nothing from the Host, User-Agent or X-Forwarded-For headers on the span", () => {
    open({
      headers: new Headers({ Host: "api.example.com:8443", "User-Agent": "probe/1", "X-Forwarded-For": "203.0.113.7" }),
    }).end(200);

    const written = JSON.stringify([spans[0]?.name, spans[0]?.attributes]);
    for (const value of ["api.example.com", "8443", "probe/1", "203.0.113.7"]) {
      expect(written).not.toContain(value);
    }
  });

  it("marks a server error without a thrown value failed", () => {
    open().end(503);

    expect(spans[0]).toMatchObject({ status: { code: SpanStatusCode.ERROR }, exceptions: [] });
  });

  it("records a thrown error with the secrets of its URLs redacted", () => {
    const error = Object.assign(new TypeError("cannot reach https://user:hunter2@example.com/?token=abc"), { code: "E_REACH" });

    open().end(500, error);

    const message = "cannot reach https://[REDACTED]:[REDACTED]@example.com/?token=[REDACTED]";
    expect(spans[0]?.status).toEqual({ code: SpanStatusCode.ERROR, message });
    expect(spans[0]?.exceptions).toMatchObject([{ name: "TypeError", message, code: "E_REACH" }]);
    expect(JSON.stringify(spans[0]?.exceptions)).not.toContain("hunter2");
  });

  const url = "https://example.com/?apikey=k3y&token=abc";
  const composed = composePolicies(secretKeys, { keys: ["apikey"] });

  it.each<[string, ServerTracingOptions, string]>([
    ["a composed policy", { redaction: composed }, "https://example.com/?apikey=[REDACTED]&token=[REDACTED]"],
    ["the default policy", {}, "https://example.com/?apikey=k3y&token=[REDACTED]"],
    ["no policy", { redaction: null }, url],
  ])("redacts the URLs of url.path and of a thrown error with %s", (_, options, redacted) => {
    serverTracing(options)
      .startSpan(ExecutionContext.root().newUnitOfWork("test"), {
        method: "GET",
        path: `/proxy/${url}`,
        route: undefined,
        headers: new Headers(),
      })
      .end(500, new Error(`cannot reach ${url}`));

    expect(spans[0]?.attributes["url.path"]).toBe(`/proxy/${redacted}`);
    expect(spans[0]?.status?.message).toBe(`cannot reach ${redacted}`);
    expect(spans[0]?.exceptions).toMatchObject([{ message: `cannot reach ${redacted}` }]);
  });

  it.each([
    [{ password: "hunter2", at: "https://u:hunter2@example.com" }, "[REDACTED]"],
    ['{"password":"hunter2"', "[REDACTED: unparseable structured value]"],
    ["plain words", "plain words"],
  ])("records the thrown value %j without its secrets", (thrown, contained) => {
    open().end(500, thrown);

    const recorded = spans[0]?.exceptions[0] as { message: string } | undefined;
    expect(recorded?.message).toContain(contained);
    expect(recorded?.message).not.toContain("hunter2");
  });

  it("redacts a URL's password in a thrown object's string that the length limit falls inside", () => {
    // Long enough that its start is still inside the limit once the JSON around the string is counted.
    const password = "swordfish".repeat(20);

    open().end(500, { note: `${"x".repeat(8100)} https://alice:${password}@api.test/` });

    const written = JSON.stringify([spans[0]?.exceptions, spans[0]?.status]);
    expect(spans[0]?.exceptions).toHaveLength(1);
    expect(written).not.toContain("sword");
  });

  it("annotates the active server span, holds it on the context and leaves it open", () => {
    const own = startSpan("middleware", { kind: SpanKind.SERVER });

    context.with(trace.setSpan(context.active(), own), () => {
      const span = open({ headers: new Headers({ traceparent }) });
      expect(span.context.span).toBe(own);
      expect(span.run(() => trace.getActiveSpan())).toBe(own);
      span.end(500);
    });

    expect(spans).toHaveLength(1);
    expect(own).toMatchObject({ name: "GET /pets/{id}", status: { code: SpanStatusCode.ERROR }, ends: 0 });
    expect(own.attributes).toMatchObject({ "http.route": "/pets/{id}", "http.response.status_code": 500 });
  });

  it.each([
    ["an INTERNAL span", { kind: SpanKind.INTERNAL }],
    ["a span with no readable kind", {}],
  ])("opens a child of %s, without reading the headers, and leaves it untouched", (_, options) => {
    for (const continueTrace of [false, true]) {
      spans.length = 0;
      const own = startSpan("job", options);

      context.with(trace.setSpan(context.active(), own), () => {
        const span = open({ headers: new Headers({ traceparent }) }, { continueTrace });
        expect(span.context.span).toBe(spans[1]);
        expect(span.run(() => trace.getActiveSpan())).toBe(spans[1]);
        span.end(500);
      });

      expect(spans[1]).toMatchObject({ kind: SpanKind.SERVER, parent: own.spanContext(), links: [], ends: 1 });
      expect(own).toMatchObject({ name: "job", attributes: {}, status: undefined, exceptions: [], ends: 0 });
    }
  });
});

describe("a server with serverTracing", () => {
  const document = {
    openapi: "3.1.0",
    info: { title: "t", version: "1" },
    components: { securitySchemes: { key: { type: "apiKey", in: "header", name: "K" } } },
    paths: {
      "/pets": { get: { responses: { "204": { description: "none" } } } },
      "/secret": { get: { security: [{ key: [] }], responses: { "204": { description: "none" } } } },
    },
  };
  const sink = createTestSink();
  const logger = Logging.createProvider((b) => b.ignoreEnvironment().addLevels({ "*": "info" }).addSink(sink)).logger("test");

  const serve = (thrown: unknown) =>
    HttpServer.builder()
      .documents(document)
      .catchAll(async () => {
        if (thrown !== undefined) {
          throw thrown;
        }
        return { status: 204 };
      })
      .logger(logger)
      .tracing(serverTracing())
      .build();

  afterEach(() => {
    sink.clear();
    Logging.reset();
  });

  it.each([
    ["HEAD", "/pets?token=abc", undefined, 204, "HEAD /pets", 0],
    ["GET", "/secret", undefined, 401, "GET /secret", 0],
    ["POST", "/pets", undefined, 401, "POST", 0],
    ["GET", "/pets", new RequestRefusedError({ status: 409, code: "c", message: "m" }, { cause: new Error("why") }), 409, "GET /pets", 0],
    ["GET", "/pets", new Error("down"), 500, "GET /pets", 1],
  ])("ends the span of %s %s once and writes its records under it", async (method, target, thrown, status, name, exceptions) => {
    await serve(thrown).handle({ method, target, headers: new Headers({ traceparent }) });

    expect(spans).toMatchObject([{ name, ends: 1, attributes: { "http.response.status_code": status } }]);
    expect(spans[0]?.exceptions).toHaveLength(exceptions);
    expect(spans[0]?.status?.code).toBe(status >= 500 ? SpanStatusCode.ERROR : undefined);
    expect(JSON.stringify(spans[0]?.attributes)).not.toContain("abc");
    const { traceId: opened, spanId } = spans[0]?.spanContext() ?? {};
    const trail = { traceId: opened, spanId };
    expect(sink.records.length).toBeGreaterThan(0);
    for (const record of sink.records) {
      expect(record.trace).toMatchObject(trail);
    }
  });

  it.each(["/livez", "/readyz"])("opens none for %s", async (target) => {
    await serve(undefined).handle({ method: "GET", target, headers: new Headers() });

    expect(spans).toEqual([]);
  });
});
