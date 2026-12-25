import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { detectRuntime, type Runtime } from "@vipengele/ts-core-common/runtime";
import { Scope } from "@vipengele/ts-core-common/scope";
import { createRegistry, fixedBackoff } from "@vipengele/ts-core-resilience";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpClient, type HttpClientBuilder } from "./client";
import type { HttpFetch } from "./context";
import { CORRELATION_HEADERS } from "./correlation-filter";
import { HttpConfigError } from "./errors/http-errors";
import { filter, Order } from "./filter";

vi.mock("@vipengele/ts-core-common/runtime", async (importOriginal) => {
  const original = await importOriginal<typeof import("@vipengele/ts-core-common/runtime")>();
  return { ...original, detectRuntime: vi.fn(original.detectRuntime) };
});

const OWNED = ["x-correlation-id", "x-upstream-id", "x-upstream-service", "x-service-name"];
const RESOURCE = Symbol.for("vipengele:scope:resource");

beforeEach(() => {
  vi.mocked(detectRuntime).mockReset().mockReturnValue("node");
  delete (globalThis as unknown as Record<symbol, unknown>)[RESOURCE];
});

/** A client over a fetch that records each call's headers and answers `statuses` in turn, then 200. */
function recording(
  configure: (builder: HttpClientBuilder) => HttpClientBuilder = (builder) => builder,
  statuses: number[] = [],
): { client: HttpClient; sent: Headers[] } {
  const sent: Headers[] = [];
  const fetch: HttpFetch = async (_url, init) => {
    sent.push(new Headers(init.headers));
    return new Response("ok", { status: statuses[sent.length - 1] ?? 200 });
  };
  return { client: configure(HttpClient.builder().fetch(fetch)).build(), sent };
}

const owned = (headers: Headers | undefined): Record<string, string> =>
  Object.fromEntries([...(headers ?? [])].filter(([name]) => OWNED.includes(name)));

const unit = (serviceName?: string): ExecutionContext => ExecutionContext.root().newUnitOfWork("test", { serviceName });

describe("correlation headers", () => {
  it("sends the correlation ID, the Execution ID and the service name of the context", async () => {
    const { client, sent } = recording();
    const execution = unit("orders");

    await client.get("https://h/").send(execution);

    expect(owned(sent[0])).toEqual({
      "x-correlation-id": execution.correlationId,
      "x-upstream-id": execution.id,
      "x-upstream-service": "orders",
    });
    expect(sent[0]?.has("x-request-id")).toBe(false);
  });

  it("replaces what the client and the request set, in any casing", async () => {
    const { client, sent } = recording((builder) =>
      builder.header("X-CORRELATION-ID", "stale").header("x-service-NAME", "stale").header("x-other", "kept"),
    );
    const execution = unit("orders");

    await client.get("https://h/").header("X-Upstream-ID", "stale").header("x-UPSTREAM-service", "stale").send(execution);

    expect(owned(sent[0])).toEqual({
      "x-correlation-id": execution.correlationId,
      "x-upstream-id": execution.id,
      "x-upstream-service": "orders",
    });
    expect(sent[0]?.get("x-other")).toBe("kept");
  });

  it("removes a caller's value for a header it has nothing to send under", async () => {
    const { client, sent } = recording();
    let request = client.get("https://h/");
    for (const name of OWNED) {
      request = request.header(name, "stale");
    }
    const root = ExecutionContext.root();

    await request.send(root);

    expect(owned(sent[0])).toEqual({ "x-upstream-id": root.id });
  });

  it("records each owned header with the value it sent, or null, in the call's attributes", async () => {
    const recorded: unknown[] = [];
    const spy = filter({
      name: "spy",
      order: Order.AUTH,
      handle: (ctx, next) => {
        recorded.push(ctx.attributes.get(CORRELATION_HEADERS));
        return next(ctx);
      },
    });
    const { client } = recording((builder) => builder.filter(spy));
    const root = ExecutionContext.root();

    await client.get("https://h/").header("X-Service-Name", "stale").send(root);

    expect(recorded).toEqual([
      [
        ["x-correlation-id", null],
        ["x-upstream-id", root.id],
        ["x-upstream-service", null],
        ["x-service-name", null],
      ],
    ]);
  });

  it("falls back to the Resource's service name", async () => {
    Scope.setResource({ "service.name": "billing" });
    const { client, sent } = recording();

    await client.get("https://h/").send(unit());
    await client.get("https://h/").send(unit("orders"));

    expect(sent.map((headers) => headers.get("x-upstream-service"))).toEqual(["billing", "orders"]);
  });

  it("omits a Resource service name that is not a valid service name", async () => {
    Scope.setResource({ "service.name": "not a service" });
    const { client, sent } = recording();

    await client.get("https://h/").send(unit());

    expect(sent[0]?.has("x-upstream-service")).toBe(false);
  });

  it("sends the same values on every retry and on the replay after a 401", async () => {
    const registry = createRegistry((b) => b.configure("retry", "api", { maxAttempts: 2, backoff: fixedBackoff(0) }));
    let token = 0;
    const { client, sent } = recording(
      (builder) =>
        builder
          .resilience(registry, "api")
          .oauth2({ source: { getToken: async () => ({ accessToken: `t${++token}` }) }, authorize: () => true }),
      [503, 401, 200],
    );
    const execution = unit("orders");

    await client.get("https://h/").send(execution);

    expect(sent).toHaveLength(3);
    expect(sent.map((headers) => headers.get("authorization"))).toEqual(["Bearer t1", "Bearer t1", "Bearer t2"]);
    expect(sent.map(owned)).toEqual(
      new Array(3).fill({
        "x-correlation-id": execution.correlationId,
        "x-upstream-id": execution.id,
        "x-upstream-service": "orders",
      }),
    );
  });

  it.each<Runtime>(["node", "deno", "bun", "edge"])("is on by default under %s", async (runtime) => {
    vi.mocked(detectRuntime).mockReturnValue(runtime);
    const { client, sent } = recording();
    const execution = unit();

    await client.get("https://h/").send(execution);

    expect(sent[0]?.get("x-upstream-id")).toBe(execution.id);
  });

  it.each<Runtime>(["browser", "worker", "unknown"])("is off by default under %s, leaving the caller's headers", async (runtime) => {
    vi.mocked(detectRuntime).mockReturnValue(runtime);
    const { client, sent } = recording();

    await client.get("https://h/").send(unit("orders"));
    await client.get("https://h/").header("X-Correlation-Id", "mine").send(unit("orders"));

    expect(sent.map(owned)).toEqual([{}, { "x-correlation-id": "mine" }]);
  });

  it("is turned on by correlationHeaders(true) in a browser", async () => {
    vi.mocked(detectRuntime).mockReturnValue("browser");
    const { client, sent } = recording((builder) => builder.correlationHeaders(true));
    const execution = unit();

    await client.get("https://h/").send(execution);

    expect(sent[0]?.get("x-upstream-id")).toBe(execution.id);
  });

  it("is turned off by correlationHeaders(false) on a server", async () => {
    const { client, sent } = recording((builder) => builder.correlationHeaders(false));

    await client.get("https://h/").send(unit("orders"));

    expect(owned(sent[0])).toEqual({});
  });

  it("keeps the setting of the client it extends", async () => {
    const { client, sent } = recording((builder) => builder.correlationHeaders(false));

    await client.extend().build().get("https://h/").send(unit());
    await client.extend().correlationHeaders(true).build().get("https://h/").send(unit());

    expect(sent.map((headers) => headers.has("x-upstream-id"))).toEqual([false, true]);
  });

  it("runs inside observability and outside authentication", () => {
    expect(Order.CORRELATION).toBeGreaterThan(Order.OBSERVABILITY);
    expect(Order.CORRELATION).toBeLessThan(Order.AUTH);
    const tied = filter({ name: "tied", order: Order.CORRELATION, handle: (ctx, next) => next(ctx) });
    expect(() => recording((builder) => builder.filter(tied))).toThrow(HttpConfigError);
  });
});
