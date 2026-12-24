import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, type ReadableSpan, SimpleSpanProcessor, WebTracerProvider } from "@opentelemetry/sdk-trace-web";
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { createRetry, fixedBackoff } from "@vipengele/ts-core-resilience";
import { beforeEach, describe, expect, test } from "vitest";
import { oauth2Filter } from "../auth/oauth2-filter";
import { HttpClient } from "../client";
import { createRootContext, type HttpFetch } from "../context";
import { Order } from "../filter";
import { retryFilter } from "../resilience/retry-filter";
import { memoryResponseStore } from "../response-cache/memory-store";
import { responseCacheFilter } from "../response-cache/response-cache-filter";
import { clientSpanFilter } from "./client-span-filter";

const URL_A = "https://api.test/things";

const exporter = new InMemorySpanExporter();
// `register` installs a stack context manager and the W3C trace context and baggage propagators.
new WebTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }).register();

const execution = ExecutionContext.root();

beforeEach(() => exporter.reset());

/** A fetch answering each call with the next of `replies`, the last one repeating, recording the headers sent. */
function scriptedFetch(...replies: Array<() => Response>): { fetch: HttpFetch; sent: Headers[] } {
  const sent: Headers[] = [];
  const fetch: HttpFetch = async (_url, init) => {
    sent.push(new Headers(init.headers));
    return (replies[Math.min(sent.length, replies.length) - 1] as () => Response)();
  };
  return { fetch, sent };
}

const ok = () => new Response("ok");
const status = (code: number) => () => new Response("no", { status: code });

function onlySpan(): ReadableSpan {
  const spans = exporter.getFinishedSpans();
  expect(spans).toHaveLength(1);
  return spans[0] as ReadableSpan;
}

const traceparentOf = (span: ReadableSpan): string => `00-${span.spanContext().traceId}-${span.spanContext().spanId}-01`;

function client(fetch: HttpFetch) {
  return HttpClient.builder().fetch(fetch).filter(clientSpanFilter());
}

const held = {
  traceId: "a".repeat(32),
  spanId: "b".repeat(16),
  traceFlags: 1,
};

describe("clientSpanFilter", () => {
  test("sits at Order.TRACING", () => {
    expect(clientSpanFilter()).toMatchObject({ name: "client-span", order: Order.TRACING });
  });

  test("records one client span named by the method, with the URL redacted", async () => {
    const { fetch } = scriptedFetch(ok);

    await client(fetch).build().post(`${URL_A}?token=secret`).send(execution);

    const span = onlySpan();
    expect(span.name).toBe("POST");
    expect(span.kind).toBe(SpanKind.CLIENT);
    expect(span.attributes).toEqual({
      "http.request.method": "POST",
      "url.full": `${URL_A}?token=[REDACTED]`,
      "http.response.status_code": 200,
    });
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
  });

  test("redacts a parameter the given policy matches, alongside the secretKeys ones", async () => {
    const http = HttpClient.builder()
      .fetch(scriptedFetch(ok).fetch)
      .filter(clientSpanFilter({ redaction: { policy: { keys: ["email"] } } }))
      .build();

    await http.get(`${URL_A}?email=ada@example.test&token=secret&page=2`).send(execution);

    expect(onlySpan().attributes["url.full"]).toBe(`${URL_A}?email=[REDACTED]&token=[REDACTED]&page=2`);
  });

  test("redacts the credentials of a URL nested in a query value", async () => {
    const { fetch } = scriptedFetch(ok);

    await client(fetch).build().get(`${URL_A}?target=https://svc:hunter2@internal.test/`).send(execution);

    const url = onlySpan().attributes["url.full"];
    expect(url).toContain("internal.test");
    expect(url).not.toContain("hunter2");
  });

  test("redacts the credentials of a URL given through query(), which percent-encodes it", async () => {
    const { fetch } = scriptedFetch(ok);

    // biome-ignore lint/security/noSecrets: a made-up password, there to be redacted
    await client(fetch).build().get(URL_A).query("target", "https://svc:hunter2@internal.test/").send(execution);

    expect(onlySpan().attributes["url.full"]).toBe(`${URL_A}?target=https%3A%2F%2F%5BREDACTED%5D%3A%5BREDACTED%5D%40internal.test%2F`);
  });

  test("parents the span on the one the ExecutionContext holds", async () => {
    const { fetch, sent } = scriptedFetch(ok);
    const holding = execution.withSpan({ spanContext: () => held });

    await client(fetch).build().get(URL_A).send(holding);

    const span = onlySpan();
    expect(span.spanContext().traceId).toBe(held.traceId);
    expect(span.parentSpanContext?.spanId).toBe(held.spanId);
    expect(sent[0]?.get("traceparent")).toBe(traceparentOf(span));
  });

  test("starts a new trace when the context holds no span, whatever span is ambient", async () => {
    const { fetch } = scriptedFetch(ok);
    const ctx = createRootContext({ url: new URL(URL_A), method: "GET", headers: new Headers() }, fetch, execution);

    await context.with(trace.setSpanContext(ROOT_CONTEXT, held), () => clientSpanFilter().handle(ctx, async () => ok()));

    const span = onlySpan();
    expect(span.parentSpanContext).toBeUndefined();
    expect(span.spanContext().traceId).not.toBe(held.traceId);
  });

  test("replaces caller-set trace headers in any casing and sends no baggage", async () => {
    const headers = new Headers({ TraceParent: "stale", TraceState: "stale=1" });
    const ctx = createRootContext({ url: new URL(URL_A), method: "GET", headers }, scriptedFetch(ok).fetch, execution);
    const ambient = propagation.setBaggage(ROOT_CONTEXT, propagation.createBaggage({ user: { value: "ada" } }));

    await context.with(ambient, () => clientSpanFilter().handle(ctx, async () => ok()));

    expect([...headers]).toEqual([["traceparent", traceparentOf(onlySpan())]]);
  });

  test("sends the held span's tracestate", async () => {
    const { fetch, sent } = scriptedFetch(ok);
    const traceState = { serialize: () => "vendor=1", get: () => "1", set: () => traceState, unset: () => traceState };
    const holding = execution.withSpan({ spanContext: () => ({ ...held, traceState }) });

    await client(fetch).build().get(URL_A).header("tracestate", "stale=1").send(holding);

    expect(sent[0]?.get("tracestate")).toBe("vendor=1");
  });

  test("sends the span's traceparent on every retry attempt", async () => {
    const { fetch, sent } = scriptedFetch(status(503), status(503), ok);
    const retry = retryFilter(createRetry("http", { maxAttempts: 3, backoff: fixedBackoff(0) }));

    await client(fetch).filter(retry).build().get(URL_A).send(execution);

    const traceparent = traceparentOf(onlySpan());
    expect(sent.map((headers) => headers.get("traceparent"))).toEqual([traceparent, traceparent, traceparent]);
  });

  test("sends the span's traceparent on a 401 replay", async () => {
    const { fetch, sent } = scriptedFetch(status(401), ok);
    const oauth2 = oauth2Filter({ source: { getToken: async () => ({ accessToken: "t" }) }, authorize: () => true });

    await client(fetch).filter(oauth2).build().get(URL_A).send(execution);

    const traceparent = traceparentOf(onlySpan());
    expect(sent.map((headers) => headers.get("traceparent"))).toEqual([traceparent, traceparent]);
  });

  test("records a span for a call the response cache answers", async () => {
    const cached = () => new Response("kept", { headers: { etag: '"1"' } });
    const { fetch, sent } = scriptedFetch(cached, () => new Response(null, { status: 304 }));
    const http = client(fetch)
      .filter(responseCacheFilter({ store: memoryResponseStore(), partition: () => "p" }))
      .build();

    await expect(http.get(URL_A).text(execution)).resolves.toBe("kept");
    await expect(http.get(URL_A).text(execution)).resolves.toBe("kept");

    const spans = exporter.getFinishedSpans();
    expect(spans.map((span) => span.attributes["http.response.status_code"])).toEqual([200, 200]);
    expect(sent.map((headers) => headers.get("traceparent"))).toEqual(spans.map(traceparentOf));
  });

  test("marks a failing status as failed", async () => {
    await client(scriptedFetch(status(404)).fetch)
      .build()
      .get(URL_A)
      .send(execution);

    const span = onlySpan();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes["http.response.status_code"]).toBe(404);
  });

  test.each([
    ["an error", new TypeError(`failed to fetch ${URL_A}?token=secret`), "TypeError"],
    ["a value with no name", "boom", "string"],
    ["null", null, "object"],
  ])("ends the span as failed when the call throws %s, without its message", async (_, thrown, type) => {
    const fetch: HttpFetch = () => Promise.reject(thrown);

    await expect(client(fetch).build().get(URL_A).send(execution)).rejects.toBe(thrown);

    const span = onlySpan();
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(span.attributes["error.type"]).toBe(type);
    expect(span.events).toEqual([]);
  });
});
