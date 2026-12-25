import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { createManualTime, type ManualTime } from "@vipengele/ts-core-common/testing";
import { createTestSink, Logging, type LogRecord, type TestSink } from "@vipengele/ts-core-observability/logger";
import {
  createBulkhead,
  createCircuitBreaker,
  createRateLimiter,
  createRetry,
  createTimeout,
  fixedBackoff,
  isBulkheadFullError,
  isCircuitOpenError,
  isOperationTimeoutError,
  isRateLimitExceededError,
} from "@vipengele/ts-core-resilience";
import { afterEach, describe, expect, test } from "vitest";
import { clientCredentials } from "../auth/client-credentials";
import { createTokenCoordinator } from "../auth/coordinator";
import { oauth2Filter } from "../auth/oauth2-filter";
import { compose } from "../chain";
import { createRootContext, type HttpFetch, type HttpRequest } from "../context";
import { dispatch } from "../dispatch";
import { HttpConfigError, isOAuth2SignedOutError, isOAuth2TokenError, isOAuth2TokenRefusedError } from "../errors/http-errors";
import { type Filter, filter, Order } from "../filter";
import { bulkheadFilter } from "../resilience/bulkhead-filter";
import { circuitBreakerFilter } from "../resilience/circuit-breaker-filter";
import { rateLimiterFilter } from "../resilience/rate-limiter-filter";
import { retryFilter } from "../resilience/retry-filter";
import { timeoutFilter } from "../resilience/timeout-filter";
import * as barrel from "./index";
import { type LoggingFilterOptions, loggingFilter } from "./logging-filter";

const execution = ExecutionContext.root();

const API_URL = "https://api.test/things?page=2";
// biome-ignore lint/security/noSecrets: a fake credential the tests assert never reaches a record
const SECRET_URL = "https://alice:hunter2@api.test/things?token=s3cr3t&page=2";
// biome-ignore lint/security/noSecrets: the redacted form of SECRET_URL, flagged only for its shape
const REDACTED_SECRET_URL = "https://[REDACTED]:[REDACTED]@api.test/things?token=[REDACTED]&page=2";
const START = Date.parse("2040-01-01T00:00:00Z");
const CIRCUIT_CONFIG = {
  failureRateThreshold: 50,
  slidingWindow: { type: "count", size: 2 },
  minimumCalls: 2,
  waitDurationInOpenMs: 10_000,
  permittedCallsInHalfOpen: 1,
} as const;
const SECRETS = ["alice", "hunter2", "s3cr3t", "Bearer abc", "session=xyz", "body-secret"];

/** A provider of the test's own, `vipengele.http` at `info`, writing to a test sink. */
function setup(options: Partial<LoggingFilterOptions> = {}, levels: Record<string, "info" | "warn"> = { "vipengele.http": "info" }) {
  const sink = createTestSink();
  const time = createManualTime(START);
  const provider = Logging.createProvider((b) => b.ignoreEnvironment().addLevels(levels).addSink(sink));
  const logging = loggingFilter({ logger: provider.logger("vipengele.http"), clock: time.clock, ...options });
  return { sink, time, logging };
}

function chainOf(fetch: HttpFetch, ...filters: Filter[]) {
  const run = compose(
    [...filters].sort((a, b) => a.order - b.order),
    dispatch,
  );
  return (init: Partial<HttpRequest> = {}, attributes?: Map<string | symbol, unknown>): Promise<Response> =>
    run(createRootContext({ url: new URL(API_URL), method: "GET", headers: new Headers(), ...init }, fetch, execution, attributes));
}

const answering =
  (...statuses: number[]): HttpFetch =>
  async () =>
    new Response("body-secret", { status: statuses.shift() ?? 200, headers: { "set-cookie": "session=xyz" } });

async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

/** A retry filter on a clock of its own; `run` advances it past each of `waits` backoffs and resolves with `pending`. */
function retrying(maxAttempts: number) {
  const time: ManualTime = createManualTime(START);
  const retry = retryFilter(createRetry("http", { maxAttempts, backoff: fixedBackoff(100) }, time));
  const run = async <T>(pending: Promise<T>, waits: number): Promise<T> => {
    for (let wait = 0; wait < waits; wait++) {
      await until(() => time.pendingSleeps === 1);
      await time.advance(100);
    }
    return pending;
  };
  return { retry, run };
}

function only(sink: TestSink): LogRecord {
  expect(sink.records).toHaveLength(1);
  return sink.records[0] as LogRecord;
}

function expectNoSecrets(sink: TestSink): void {
  const text = JSON.stringify(sink.records);
  for (const secret of SECRETS) {
    expect(text).not.toContain(secret);
  }
}

/** Hops real macrotasks until `condition` holds. */
async function until(condition: () => boolean): Promise<void> {
  for (let hops = 0; !condition(); hops++) {
    if (hops > 100) {
      throw new Error("the condition never held");
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("loggingFilter", () => {
  test("is named logging at Order.OBSERVABILITY and exported from ./logging", () => {
    const { logging } = setup();

    expect(logging.name).toBe("logging");
    expect(logging.order).toBe(Order.OBSERVABILITY);
    expect(barrel.loggingFilter).toBe(loggingFilter);
  });

  test("writes each record under the execution of its own send, however the sends interleave", async () => {
    const { sink, logging } = setup();
    const releases: (() => void)[] = [];
    const fetch: HttpFetch = async () => {
      await new Promise<void>((resolve) => releases.push(resolve));
      return new Response("ok");
    };
    const send = (context: ExecutionContext, path: string) =>
      compose(
        [logging],
        dispatch,
      )(createRootContext({ url: new URL(path, API_URL), method: "GET", headers: new Headers() }, fetch, context));
    const [one, two] = [execution.newUnitOfWork("one"), execution.newUnitOfWork("two")];

    const sends = [send(one, "/one"), send(two, "/two")];
    await until(() => releases.length === 2);
    releases[1]?.();
    await sends[1];
    releases[0]?.();
    await sends[0];

    expect(sink.records.map((r) => [r.attributes["http.path"], r.execution_context.id, r.correlation_id])).toEqual([
      ["/two", two.id, two.correlationId],
      ["/one", one.id, one.correlationId],
    ]);
  });

  test("writes one info record with the call's fields and no others", async () => {
    const { sink, time, logging } = setup();
    const fetch: HttpFetch = async () => {
      await time.advance(25.5);
      return new Response("ok");
    };

    await chainOf(fetch, logging)({ method: "POST" });

    const record = only(sink);
    expect(record.level).toBe("info");
    expect(record.category).toBe("vipengele.http");
    expect(record.message).toBe("http request");
    expect(record.error).toBeUndefined();
    expect(record.attributes).toEqual({
      "http.method": "POST",
      "http.host": "api.test",
      "http.path": "/things",
      "http.status": 200,
      "http.elapsed": 25_500_000,
      "http.sends": 1,
    });
  });

  test("writes http.elapsed as an integer for a fraction of a nanosecond", async () => {
    const readings = [0, 0.1234567891];
    const { sink, logging } = setup({ clock: () => readings.shift() ?? 0 });

    await chainOf(answering(200), logging)();

    expect(only(sink).attributes["http.elapsed"]).toBe(123_457);
  });

  test.each([
    ["https://api.test:8443/a", "api.test:8443", "/a"],
    ["https://api.test:443/a", "api.test", "/a"],
    // biome-ignore lint/security/noSecrets: a fake credential the test asserts never reaches a record
    ["https://alice:hunter2@api.test:8443/a/b?token=s3cr3t#frag", "api.test:8443", "/a/b"],
  ])("splits %s into a host and a path", async (url, host, path) => {
    const { sink, logging } = setup();

    await chainOf(answering(200), logging)({ url: new URL(url) });

    expect(only(sink).attributes["http.host"]).toBe(host);
    expect(only(sink).attributes["http.path"]).toBe(path);
    expectNoSecrets(sink);
  });

  test("redacts the userinfo of a URL embedded in the path", async () => {
    const { sink, logging } = setup();
    // biome-ignore lint/security/noSecrets: a fake credential the test asserts never reaches a record
    const nested = "https://a.test/proxy/https://alice:hunter2@b.test/x";

    await chainOf(answering(200), logging)({ url: new URL(nested) });

    // biome-ignore lint/security/noSecrets: the redacted form of the nested URL, flagged only for its shape
    expect(only(sink).attributes["http.path"]).toBe("/proxy/https://[REDACTED]:[REDACTED]@b.test/x");
    expectNoSecrets(sink);
  });

  test.each([
    [202, "info"],
    [399, "info"],
    [400, "info"],
    [404, "info"],
    [499, "info"],
    [500, "error"],
    [503, "error"],
  ])("logs a response with status %i at %s", async (status, level) => {
    const { sink, logging } = setup();

    const response = await chainOf(answering(status), logging)();

    expect(response.status).toBe(status);
    expect(only(sink).level).toBe(level);
    expect(only(sink).attributes["http.status"]).toBe(status);
  });

  test("writes a 200 that followed a 503 at info, with every send counted", async () => {
    const { sink, logging } = setup();
    const { retry, run } = retrying(3);

    await run(chainOf(answering(503, 200), logging, retry)(), 1);

    const record = only(sink);
    expect(record.level).toBe("info");
    expect(record.message).toBe("http request");
    expect(record.attributes["http.status"]).toBe(200);
    expect(record.attributes["http.sends"]).toBe(2);
  });

  test.each([
    ["a 503", [503], 503],
    ["a 503 then a 429", [503, 429], 429],
  ])("writes a circuit refusal after %s at error, keeping the last status", async (_label, statuses, status) => {
    const { sink, logging } = setup();
    const policy = createCircuitBreaker("http", {
      ...CIRCUIT_CONFIG,
      minimumCalls: statuses.length,
      slidingWindow: { type: "count", size: statuses.length },
    });
    const { retry, run } = retrying(3);

    const error = await run(
      failureOf(() => chainOf(answering(...statuses), logging, retry, circuitBreakerFilter(policy))()),
      statuses.length,
    );

    expect(isCircuitOpenError(error)).toBe(true);
    const record = only(sink);
    expect(record.level).toBe("error");
    expect(record.message).toBe("http request");
    expect(record.attributes["http.status"]).toBe(status);
    expect(record.attributes["http.sends"]).toBe(statuses.length);
    expect(record.attributes["error.code"]).toBe((error as { code: string }).code);
  });

  test("writes a circuit refusal with no send at warn as not sent, and rethrows it", async () => {
    const { sink, logging } = setup();
    const policy = createCircuitBreaker("http", CIRCUIT_CONFIG);
    policy.forceOpen();

    const error = await failureOf(() => chainOf(answering(200), logging, circuitBreakerFilter(policy))());

    expect(isCircuitOpenError(error)).toBe(true);
    const record = only(sink);
    expect(record.level).toBe("warn");
    expect(record.message).toBe("http request not sent");
    expect(record.error).toBeUndefined();
    expect(record.attributes["http.sends"]).toBe(0);
    expect(record.attributes["error.type"]).toBe((error as Error).name);
    expect(record.attributes["error.code"]).toBe((error as { code: string }).code);
    expect(Object.keys(record.attributes)).not.toContain("http.status");
  });

  test("writes a rate limiter refusal with no 5xx at warn", async () => {
    const { sink, logging } = setup();
    const time = createManualTime(START);
    const limiter = rateLimiterFilter(createRateLimiter("http", { limitForPeriod: 1, refreshPeriodMs: 1000, maxWaitMs: 0 }, time));
    const send = chainOf(answering(200, 200), logging, limiter);
    await send();

    const error = await failureOf(() => send());

    expect(isRateLimitExceededError(error)).toBe(true);
    expect(sink.records[1]?.level).toBe("warn");
    expect(sink.records[1]?.message).toBe("http request not sent");
  });

  test("writes a bulkhead refusal with no 5xx at warn", async () => {
    const { sink, logging } = setup();
    const releases: (() => void)[] = [];
    const fetch: HttpFetch = async () => {
      await new Promise<void>((resolve) => releases.push(resolve));
      return new Response("ok");
    };
    const send = chainOf(fetch, logging, bulkheadFilter(createBulkhead("http", { maxConcurrent: 1 })));
    const held = send();
    await until(() => releases.length === 1);

    const error = await failureOf(() => send());
    releases[0]?.();
    await held;

    expect(isBulkheadFullError(error)).toBe(true);
    expect(sink.records[0]?.level).toBe("warn");
    expect(sink.records[0]?.message).toBe("http request not sent");
  });

  test("writes a response served without a send as not sent, with no status", async () => {
    const { sink, logging } = setup();
    const cache = filter({ name: "cache", order: Order.RESPONSE_CACHE, handle: async () => new Response("cached") });

    await chainOf(answering(200), logging, cache)();

    const record = only(sink);
    expect(record.level).toBe("info");
    expect(record.message).toBe("http request not sent");
    expect(record.attributes["http.sends"]).toBe(0);
    expect(Object.keys(record.attributes)).not.toContain("http.status");
  });

  test("writes a deadline that ran out at warn", async () => {
    const { sink, logging } = setup();
    const time = createManualTime(START);
    const timeout = timeoutFilter(createTimeout("http", { durationMs: 100 }, time));
    let sent = false;
    const fetch: HttpFetch = async (_input, init) => {
      sent = true;
      return new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    };

    const pending = failureOf(() => chainOf(fetch, logging, timeout)());
    await until(() => sent);
    await time.advance(100);

    expect(isOperationTimeoutError(await pending)).toBe(true);
    expect(only(sink).level).toBe("warn");
  });

  test("writes a network failure at warn", async () => {
    const { sink, logging } = setup();
    const thrown = new TypeError("fetch failed");

    const error = await failureOf(() =>
      chainOf(async () => {
        throw thrown;
      }, logging)(),
    );

    expect(error).toBe(thrown);
    expect(only(sink).level).toBe("warn");
    expect(only(sink).message).toBe("http request");
  });

  test.each([
    ["a filter's own TypeError", new TypeError("x is not a function")],
    ["a configuration error", new HttpConfigError("bad")],
  ])("writes %s at error", async (_label, thrown) => {
    const { sink, logging } = setup();
    const failing = filter({
      name: "failing",
      order: Order.AUTH,
      handle: async () => {
        throw thrown;
      },
    });

    await failureOf(() => chainOf(answering(200), logging, failing)());

    expect(only(sink).level).toBe("error");
  });

  test("writes at error a filter's error that replaces the one fetch threw", async () => {
    const { sink, logging } = setup();
    const wrap = filter({
      name: "wrap",
      order: Order.AUTH,
      handle: (ctx, next) =>
        next(ctx).catch((cause) => {
          throw new TypeError("fetch failed", { cause });
        }),
    });

    await failureOf(() =>
      chainOf(
        async () => {
          throw new TypeError("fetch failed");
        },
        logging,
        wrap,
      )(),
    );

    expect(only(sink).level).toBe("error");
  });

  test("scrubs the URL from a thrown message and rethrows the original", async () => {
    const { sink, logging } = setup();
    const thrown = new TypeError(`fetch failed for ${new URL(SECRET_URL).href}`);
    const fetch: HttpFetch = async () => {
      throw thrown;
    };

    const error = await failureOf(() => chainOf(fetch, logging)({ url: new URL(SECRET_URL) }));

    expect(error).toBe(thrown);
    const record = only(sink);
    expect(record.level).toBe("warn");
    expect(record.error).toBeUndefined();
    expect(record.attributes).toEqual({
      "http.method": "GET",
      "http.host": "api.test",
      "http.path": "/things",
      "http.elapsed": 0,
      "http.sends": 1,
      "error.type": "TypeError",
      "error.message": `fetch failed for ${REDACTED_SECRET_URL}`,
    });
    expectNoSecrets(sink);
  });

  test("scrubs the URL a filter further in rewrote the request to", async () => {
    const { sink, logging } = setup();
    const rewrite = filter({
      name: "rewrite",
      order: Order.AUTH,
      handle: async (ctx) => {
        ctx.request.url = new URL(SECRET_URL);
        throw new Error(`cannot reach ${ctx.request.url.href}`);
      },
    });

    await failureOf(() => chainOf(answering(200), logging, rewrite)());

    expect(only(sink).attributes["error.message"]).toBe(`cannot reach ${REDACTED_SECRET_URL}`);
    expect(only(sink).attributes["http.path"]).toBe(new URL(API_URL).pathname);
    expectNoSecrets(sink);
  });

  test("scrubs a URL an attempt context and an inner filter changed, and rethrows the error unchanged", async () => {
    const { sink, logging } = setup();
    const retryTime: ManualTime = createManualTime(START);
    const retry = retryFilter(createRetry("http", { maxAttempts: 1, backoff: fixedBackoff(100) }, retryTime));
    const sign = filter({
      name: "sign",
      order: Order.RETRY + 1,
      handle: (ctx, next) => {
        ctx.request.url.searchParams.set("api_key", "k3y-secret");
        return next(ctx);
      },
    });
    const failure = new Error("placeholder");
    const fetch: HttpFetch = async (input) => {
      failure.message = `fetch failed for ${String(input)}`;
      throw failure;
    };

    const error = await failureOf(() => chainOf(fetch, logging, retry, sign)());

    expect(error).toBe(failure);
    expect(failure.message).toContain("k3y-secret");
    expect(only(sink).attributes["error.message"]).toBe("fetch failed for https://api.test/things?page=2&api_key=[REDACTED]");
    expect(JSON.stringify(sink.records)).not.toContain("k3y-secret");
  });

  test("keeps sentence punctuation outside a redacted URL in the message", async () => {
    const { sink, logging } = setup();
    const fetch: HttpFetch = async () => {
      throw new Error(
        "redirected to (https://other.test/a?token=s3cr3t) then https://other.test/b?token=s3cr3t, and https://other.test/c?token=s3cr3t.",
      );
    };

    await failureOf(() => chainOf(fetch, logging)());

    expect(only(sink).attributes["error.message"]).toBe(
      // biome-ignore lint/security/noSecrets: the redacted form of the thrown message, flagged only for its shape
      "redirected to (https://other.test/a?token=[REDACTED]) then https://other.test/b?token=[REDACTED], and https://other.test/c?token=[REDACTED].",
    );
    expectNoSecrets(sink);
  });

  test.each([
    ["a parenthesis in the password", "at https://alice:p(w)d@other.test/", "at https://[REDACTED]:[REDACTED]@other.test/"],
    // biome-ignore lint/security/noSecrets: a thrown message and its redacted form, flagged only for their shape
    ["a parenthesis in a query value", "at https://other.test/x?token=ab(cd)ef", "at https://other.test/x?token=[REDACTED]"],
    ["an apostrophe in the password", "at https://alice:it's@other.test/ now", "at https://[REDACTED]:[REDACTED]@other.test/ now"],
    [
      "a URL inside parentheses",
      // biome-ignore lint/security/noSecrets: a thrown message, flagged only for its shape
      "(see https://other.test/a(b)?token=s3cr3t)",
      // biome-ignore lint/security/noSecrets: the redacted form of the thrown message, flagged only for its shape
      "(see https://other.test/a(b)?token=[REDACTED])",
    ],
    [
      "quoted and balanced URLs",
      "'https://other.test/?token=s3cr3t' and https://other.test/wiki/A_(b) and https://other.test/?q='a'",
      // biome-ignore lint/security/noSecrets: the redacted form of the thrown message, flagged only for its shape
      "'https://other.test/?token=[REDACTED]' and https://other.test/wiki/A_(b) and https://other.test/?q='a'",
    ],
    [
      "a separator with no scheme",
      "x ://y and 1+://z then https://other.test/?token=s3cr3t",
      // biome-ignore lint/security/noSecrets: the redacted form of the thrown message, flagged only for its shape
      "x ://y and 1+://z then https://other.test/?token=[REDACTED]",
    ],
    ["a bare scheme", "see https://...", "see https://..."],
    [
      "a quoted URL glued to the one before it",
      // biome-ignore lint/security/noSecrets: a fake credential the tests assert never reaches a record
      "'https://a.test/x','https://alice:hunter2@b.test/'",
      // biome-ignore lint/security/noSecrets: the redacted form of the thrown message, flagged only for its shape
      "'https://a.test/x','https://[REDACTED]:[REDACTED]@b.test/'",
    ],
    [
      "a URL inside the parentheses of the one before it",
      // biome-ignore lint/security/noSecrets: a fake credential the tests assert never reaches a record
      "https://a.test/x(https://alice:hunter2@b.test/)",
      // biome-ignore lint/security/noSecrets: the redacted form of the thrown message, flagged only for its shape
      "https://a.test/x(https://[REDACTED]:[REDACTED]@b.test/)",
    ],
    [
      "a URL in the query of another",
      // biome-ignore lint/security/noSecrets: a fake credential the tests assert never reaches a record
      "https://a.test/x?next=https://alice:hunter2@b.test/",
      // biome-ignore lint/security/noSecrets: the redacted form of the thrown message, flagged only for its shape
      "https://a.test/x?next=https://[REDACTED]:[REDACTED]@b.test/",
    ],
  ])("redacts a URL in the message with %s", async (_label, thrown, message) => {
    const { sink, logging } = setup();
    const fetch: HttpFetch = async () => {
      throw new Error(thrown);
    };

    await failureOf(() => chainOf(fetch, logging)());

    expect(only(sink).attributes["error.message"]).toBe(message);
    expectNoSecrets(sink);
  });

  test("redacts a password holding an unencoded separator", async () => {
    const { sink, logging } = setup();
    const fetch: HttpFetch = async () => {
      throw new Error("at https://alice:hunter2://x@b.test/");
    };

    await failureOf(() => chainOf(fetch, logging)());

    expect(only(sink).attributes["error.message"]).toBe("at https://[REDACTED]:[REDACTED]@b.test/");
    expectNoSecrets(sink);
  });

  test.each([
    ["a parameter after a URL in the query", "redirected to https://a.test/cb?next=https://b.test/&token=s3cr3t", ["s3cr3t"]],
    ["a parameter after a separator in a query value", "https://a.test/?a=://&token=s3cr3t", ["s3cr3t"]],
    ["a parameter after a list of URLs in the query", "https://a.test/?uris=https://x,https://y&token=s3cr3t", ["s3cr3t"]],
    ["a separator after a comma in the password", "at https://alice:p,w://x@b.test/", ["alice", "p,w"]],
  ])("keeps the secrets out of a message with %s", async (_label, thrown, secrets) => {
    const { sink, logging } = setup();
    const fetch: HttpFetch = async () => {
      throw new Error(thrown);
    };

    await failureOf(() => chainOf(fetch, logging)());

    const message = String(only(sink).attributes["error.message"]);
    for (const secret of secrets) {
      expect(message).not.toContain(secret);
    }
  });

  test.each([
    ["a long run of dots inside a URL", `https://a.test/${".".repeat(200_000)}x`],
    ["a long run of letters with no separator", "A".repeat(200_000)],
    ["a long chain of schemes", "a://".repeat(50_000)],
  ])("scans a message with %s in linear time", async (_label, thrown) => {
    const { sink, logging } = setup();
    const fetch: HttpFetch = async () => {
      throw new Error(thrown);
    };

    const started = performance.now();
    await failureOf(() => chainOf(fetch, logging)());
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(5000);
    // The logger cuts a long string value, so the message arrives as an unchanged prefix of the thrown one.
    // biome-ignore lint/security/noSecrets: the truncation suffix, flagged only for its shape
    const logged = String(only(sink).attributes["error.message"]).replace("…[truncated]", "");
    expect(logged.length).toBeGreaterThan(1000);
    expect(thrown.startsWith(logged)).toBe(true);
  });

  test.each([
    ["a string", "failed at https://alice:hunter2@api.test/", "string", "failed at https://[REDACTED]:[REDACTED]@api.test/"],
    ["an error with a numeric code", Object.assign(new Error("nope"), { code: 42 }), "Error", "nope"],
    ["an object without a prototype", Object.create(null), "object", "a value of type object"],
  ])("describes %s", async (_label, thrown, type, message) => {
    const { sink, logging } = setup();
    const fetch: HttpFetch = async () => {
      throw thrown;
    };

    await failureOf(() => chainOf(fetch, logging)());

    expect(only(sink).attributes["error.type"]).toBe(type);
    expect(only(sink).attributes["error.message"]).toBe(message);
    expect(Object.keys(only(sink).attributes)).not.toContain("error.code");
  });

  test.each([
    ["the platform's own reason", undefined],
    ["a custom reason", new Error("navigated away")],
    ["a reason that reads as a deadline", new TypeError("fetch failed")],
  ])("writes a caller cancel with %s at info and rethrows the reason", async (_label, reason) => {
    const { sink, logging } = setup();
    const controller = new AbortController();
    const fetch: HttpFetch = async (_input, init) => {
      controller.abort(reason);
      throw (init.signal as AbortSignal).reason;
    };

    const error = await failureOf(() => chainOf(fetch, logging)({ signal: controller.signal }));

    expect(error).toBe(controller.signal.reason);
    expect(only(sink).level).toBe("info");
  });

  test("writes at warn an abort of a signal a filter further in set, the caller's own still live", async () => {
    const { sink, logging } = setup();
    const caller = new AbortController();
    const inner = filter({
      name: "deadline",
      order: Order.TIMEOUT,
      handle: async (ctx, next) => {
        const deadline = new AbortController();
        deadline.abort();
        ctx.request.signal = deadline.signal;
        return next(ctx);
      },
    });
    const fetch: HttpFetch = async (_input, init) => {
      throw (init.signal as AbortSignal).reason;
    };

    await failureOf(() => chainOf(fetch, logging, inner)({ signal: caller.signal }));

    expect(only(sink).level).toBe("warn");
  });

  test("writes no URL userinfo or secret parameter on success", async () => {
    const { sink, logging } = setup();

    await chainOf(answering(200), logging)({ url: new URL(SECRET_URL) });

    expect(only(sink).attributes["http.path"]).toBe("/things");
    expectNoSecrets(sink);
  });

  test("writes no nested URL userinfo from a message's query value under a non-secret key", async () => {
    const { sink, logging } = setup();
    const fetch: HttpFetch = async () => {
      // biome-ignore lint/security/noSecrets: a fake credential the test asserts never reaches a record
      throw new Error("at https://a.test/cb?next=https%3A%2F%2Falice%3Ahunter2%40b.test%2F");
    };

    await failureOf(() => chainOf(fetch, logging)());

    expect(only(sink).attributes["error.message"]).toContain("https://a.test/cb?next=");
    expectNoSecrets(sink);
  });

  test("writes no body and no Response, and leaves the response unread", async () => {
    const { sink, logging } = setup({ headers: true });

    const response = await chainOf(answering(200), logging)();

    expect(response.bodyUsed).toBe(false);
    expect(await response.text()).toBe("body-secret");
    for (const value of Object.values(only(sink).attributes)) {
      expect(value).not.toBeInstanceOf(Response);
    }
    expectNoSecrets(sink);
  });
});

describe("loggingFilter OAuth2 failures", () => {
  const TOKEN_URL = "https://auth.test/token";
  const source = clientCredentials({ tokenUrl: TOKEN_URL, clientId: "id", clientSecret: "s3cr3t" });

  /** Sends once through the logging filter and an `oauth2Filter` whose token endpoint is `token`. */
  async function refusedBy(token: HttpFetch, from = source) {
    const { sink, logging } = setup();
    const fetch: HttpFetch = (input, init) => (String(input) === TOKEN_URL ? token(input, init) : answering(200)(input, init));
    const error = await failureOf(() => chainOf(fetch, logging, oauth2Filter({ source: from, authorize: () => true }))());
    return { error, record: only(sink), sink };
  }

  const json =
    (status: number, body = "{}"): HttpFetch =>
    async () =>
      new Response(body, { status });

  test("writes a refused token request at error", async () => {
    const { error, record } = await refusedBy(json(401));

    expect(isOAuth2TokenRefusedError(error)).toBe(true);
    expect(record.level).toBe("error");
    expect(record.message).toBe("http request not sent");
  });

  test.each([
    ["a 4xx status", json(403)],
    ["a 5xx status", json(503)],
    ["a bad payload", json(200)],
  ])("writes a token request failed by %s at error", async (_label, token) => {
    const { error, record, sink } = await refusedBy(token);

    expect(isOAuth2TokenError(error)).toBe(true);
    expect(record.level).toBe("error");
    expectNoSecrets(sink);
  });

  test("writes an unreachable token endpoint at warn", async () => {
    const { error, record } = await refusedBy(async () => {
      throw new TypeError("fetch failed");
    });

    expect(isOAuth2TokenError(error)).toBe(true);
    expect(record.level).toBe("warn");
  });

  test("writes a custom source's own TypeError after a successful token fetch at error", async () => {
    const { record } = await refusedBy(json(200), {
      async getToken(request) {
        await request.fetch(TOKEN_URL, { signal: request.signal });
        throw new TypeError("x is not a function");
      },
    });

    expect(record.level).toBe("error");
  });

  test("writes a fetch failure a custom source lets through at warn", async () => {
    const unreachable: HttpFetch = async () => {
      throw new TypeError("fetch failed");
    };
    const { error, record } = await refusedBy(unreachable, {
      async getToken(request) {
        await request.fetch(TOKEN_URL, { signal: request.signal });
        return { accessToken: "unused" };
      },
    });

    expect(isOAuth2TokenError(error) && error.unreachable).toBe(true);
    expect(record.level).toBe("warn");
  });

  test("writes a token fetch rejected with something other than a TypeError at error", async () => {
    const { record } = await refusedBy(async () => {
      throw new DOMException("aborted", "AbortError");
    });

    expect(record.level).toBe("error");
  });

  test("writes a token refresh that ran past its deadline at warn", async () => {
    const { sink, logging } = setup();
    const time = createManualTime(START);
    const oauth2 = oauth2Filter({ source, scheduler: time.scheduler, refreshTimeoutMs: 100, authorize: () => true });
    let asked = false;
    const fetch: HttpFetch = () => {
      asked = true;
      return new Promise<Response>(() => {});
    };

    const pending = failureOf(() => chainOf(fetch, logging, oauth2)());
    await until(() => asked);
    await time.advance(100);

    expect(isOAuth2TokenError(await pending)).toBe(true);
    expect(only(sink).level).toBe("warn");
  });

  test.each([
    ["refused", "error"],
    ["requested", "info"],
  ])("writes a session signed out as %s at %s", async (reason, level) => {
    const { sink, logging } = setup();
    const fetch: HttpFetch = async () => new Response("{}", { status: 401 });
    const coordinator = createTokenCoordinator({ scope: `logging-${reason}`, source, fetch, locks: null, channel: null });
    if (reason === "requested") {
      await coordinator.signOut();
    } else {
      await failureOf(() => coordinator.token({ fetch }));
    }

    const error = await failureOf(() => chainOf(fetch, logging, oauth2Filter({ coordinator, authorize: () => true }))());
    coordinator.close();

    expect(isOAuth2SignedOutError(error)).toBe(true);
    expect((error as { reason: string }).reason).toBe(reason);
    expect(only(sink).level).toBe(level);
  });
});

describe("loggingFilter downstream request ID", () => {
  const answeringWith =
    (...ids: string[]): HttpFetch =>
    async () => {
      const headers = new Headers();
      for (const id of ids) {
        headers.append("X-Request-Id", id);
      }
      return new Response("ok", { headers });
    };

  test("writes the response's X-Request-Id at the top level of the record, not among its attributes", async () => {
    const { sink, logging } = setup();

    await chainOf(answeringWith("r-1"), logging)({ headers: new Headers({ "X-Request-Id": "mine" }) });

    expect(only(sink).downstream_request_id).toBe("r-1");
    expect(only(sink).attributes).not.toHaveProperty("downstream_request_id");
  });

  test.each([
    { name: "no", ids: [] },
    { name: "an invalid", ids: ["not valid"] },
    { name: "an overlong", ids: ["r".repeat(129)] },
    { name: "a repeated", ids: ["r-1", "r-2"] },
  ])("writes none for a response with $name X-Request-Id", async ({ ids }) => {
    const { sink, logging } = setup();

    await chainOf(answeringWith(...ids), logging)();

    expect(only(sink)).not.toHaveProperty("downstream_request_id");
    expect(only(sink).attributes).not.toHaveProperty("downstream_request_id");
  });
});

describe("loggingFilter headers", () => {
  const sendWithHeaders = (fetch: HttpFetch, logging: Filter) =>
    chainOf(fetch, logging)({ headers: new Headers({ Authorization: "Bearer abc", "X-Request-Id": "r-1", Accept: "text/plain" }) });

  test("records the redacted request and response headers with headers: true", async () => {
    const { sink, logging } = setup({ headers: true });
    const fetch: HttpFetch = async () => {
      const headers = new Headers({ "Content-Type": "text/plain" });
      headers.append("Set-Cookie", "session=xyz");
      headers.append("Set-Cookie", "theme=dark");
      headers.append("Vary", "Accept");
      headers.append("Vary", "Origin");
      return new Response("ok", { headers });
    };

    await sendWithHeaders(fetch, logging);

    const { attributes } = only(sink);
    expect(attributes["http.request.headers"]).toEqual({ accept: "text/plain", authorization: "[REDACTED]", "x-request-id": "r-1" });
    // A browser's Response drops Set-Cookie, a forbidden response header; Node keeps it.
    const { "set-cookie": cookies, ...rest } = attributes["http.response.headers"] as Record<string, string>;
    expect(rest).toEqual({ "content-type": "text/plain", vary: "Accept, Origin" });
    expect(cookies ?? "[REDACTED]").toMatch(/^\[REDACTED\](, \[REDACTED\])*$/);
    expectNoSecrets(sink);
  });

  test("records only the request headers when the call throws", async () => {
    const { sink, logging } = setup({ headers: true });
    const fetch: HttpFetch = async () => {
      throw new TypeError("fetch failed");
    };

    await failureOf(() => sendWithHeaders(fetch, logging));

    expect(only(sink).attributes["http.request.headers"]).toEqual({
      accept: "text/plain",
      authorization: "[REDACTED]",
      "x-request-id": "r-1",
    });
    expect(Object.keys(only(sink).attributes)).not.toContain("http.response.headers");
    expectNoSecrets(sink);
  });

  test("records no header without headers: true", async () => {
    const { sink, logging } = setup();

    await sendWithHeaders(answering(200), logging);

    expect(Object.keys(only(sink).attributes).filter((key) => key.includes("headers"))).toEqual([]);
    expectNoSecrets(sink);
  });
});

describe("loggingFilter redaction", () => {
  const redaction = { policy: { keys: [{ segments: "key" }, { segments: "sig" }] } };
  const KEYED_URL = "https://api.test/things?key=k-123&sig=s-456&page=2";

  test("redacts a thrown message with the given policy", async () => {
    const { sink, logging } = setup({ redaction });
    const fetch: HttpFetch = async () => {
      throw new TypeError(`fetch ${KEYED_URL} failed, redirected from https://other.test/?sig=s-789`);
    };

    await failureOf(() => chainOf(fetch, logging)({ url: new URL(KEYED_URL) }));

    expect(only(sink).attributes["error.message"]).toBe(
      // biome-ignore lint/security/noSecrets: the redacted form of the thrown message, flagged only for its shape
      "fetch https://api.test/things?key=[REDACTED]&sig=[REDACTED]&page=2 failed, redirected from https://other.test/?sig=[REDACTED]",
    );
  });

  test("redacts headers with the given policy", async () => {
    const { sink, logging } = setup({ headers: true, redaction });
    const fetch: HttpFetch = async () => new Response("ok", { headers: { "X-Sig": "s-456" } });

    await chainOf(fetch, logging)({ headers: new Headers({ "X-Api-Key": "k-123", Accept: "text/plain" }) });

    const { attributes } = only(sink);
    expect(attributes["http.request.headers"]).toEqual({ accept: "text/plain", "x-api-key": "[REDACTED]" });
    expect(attributes["http.response.headers"]).toEqual({ "content-type": "text/plain;charset=UTF-8", "x-sig": "[REDACTED]" });
  });

  test("adds the given policy to secretKeys rather than replacing it", async () => {
    const { sink, logging } = setup({ headers: true, redaction: { policy: { keys: ["sig"] } } });

    const fetch: HttpFetch = async (input) => {
      throw new TypeError(`cannot reach ${String(input)}`);
    };

    await failureOf(() =>
      chainOf(
        fetch,
        logging,
      )({
        url: new URL("https://api.test/things?token=s3cr3t&sig=s-456"),
        headers: new Headers({ Authorization: "Bearer abc" }),
      }),
    );

    const { attributes } = only(sink);
    // biome-ignore lint/security/noSecrets: the redacted form of the request URL, flagged only for its shape
    expect(attributes["error.message"]).toBe("cannot reach https://api.test/things?token=[REDACTED]&sig=[REDACTED]");
    expect(attributes["http.request.headers"]).toEqual({ authorization: "[REDACTED]" });
    expectNoSecrets(sink);
  });
});

describe("loggingFilter length limits", () => {
  // biome-ignore lint/security/noSecrets: a fake credential the tests assert never reaches a record
  const NESTED = "https://alice:hunter2@b.test/";
  /** A URL whose nested `NESTED` starts at offset 8176, so offset 8192 falls inside its password. */
  const STRADDLING = `https://a.test/cb?next=${"x".repeat(8176 - 23)}${NESTED}`;

  test("writes every parameter of a URL with more than a hundred of them", async () => {
    const { sink, logging } = setup();
    const url = `https://api.test/things?${Array.from({ length: 105 }, (_, i) => `p${i}=${i}`).join("&")}`;
    const fetch: HttpFetch = async () => {
      throw new TypeError(url);
    };

    await failureOf(() => chainOf(fetch, logging)({ url: new URL(url) }));

    const message = String(only(sink).attributes["error.message"]);
    expect(message).toBe(url);
    expect(message).not.toContain("[Truncated:");
  });

  test("writes no nested userinfo the length cut falls inside in http.path", async () => {
    const { sink, logging } = setup();

    // The nested URL starts at offset 8176 of the path.
    await chainOf(answering(200), logging)({ url: new URL(`https://a.test/p/${"x".repeat(8176 - 3)}${NESTED}`) });

    const path = String(only(sink).attributes["http.path"]);
    expect(path).toMatch(/…\[truncated\]$/);
    expect(path).not.toContain("alice");
    expect(path).not.toContain("hunter2");
  });

  test("writes no nested userinfo the length cut falls inside in error.message", async () => {
    const { sink, logging } = setup();
    const fetch: HttpFetch = async () => {
      throw new TypeError(STRADDLING);
    };

    await failureOf(() => chainOf(fetch, logging)());

    const message = String(only(sink).attributes["error.message"]);
    expect(message).toMatch(/^https:\/\/a\.test\/cb\?next=x+https:\/\/\[REDACTE…\[truncated\]$/);
    expect(message).not.toContain("alice");
    expect(message).not.toContain("hunter2");
  });
});

describe("loggingFilter laziness", () => {
  /** A fetch whose response counts the header reads, which only the attribute thunk makes. */
  function counting(status: number) {
    const reads = { count: 0 };
    const fetch: HttpFetch = async () => {
      const response = new Response("ok", { status });
      const get = response.headers.get.bind(response.headers);
      response.headers.get = (name) => {
        reads.count++;
        return get(name);
      };
      return response;
    };
    return { reads, fetch };
  }

  test("runs the attribute thunk for a record let through", async () => {
    const { logging } = setup();
    const { reads, fetch } = counting(200);

    await chainOf(fetch, logging)();

    expect(reads.count).toBe(1);
  });

  test("runs no attribute thunk when the provider has no sink", async () => {
    const time = createManualTime(START);
    const provider = Logging.createProvider((b) => b.ignoreEnvironment().addLevels({ "vipengele.http": "info" }));
    const logging = loggingFilter({ logger: provider.logger("vipengele.http"), clock: time.clock });
    const { reads, fetch } = counting(500);
    let described = 0;

    await chainOf(fetch, logging)();
    await failureOf(() =>
      chainOf(async () => {
        throw Object.defineProperty(new TypeError(), "message", { get: () => String(++described) });
      }, logging)(),
    );

    expect(reads.count).toBe(0);
    expect(described).toBe(0);
  });

  test("runs no attribute thunk below the category's level", async () => {
    const { sink, logging } = setup({}, { "vipengele.http": "warn" });
    const { reads, fetch } = counting(200);

    await chainOf(fetch, logging)();

    expect(reads.count).toBe(0);
    expect(sink.records).toEqual([]);
  });
});

describe("loggingFilter default logger", () => {
  afterEach(() => {
    Logging.reset();
  });

  test("writes through Logging.logger('vipengele.http') on the default provider", async () => {
    const sink = createTestSink();
    Logging.configure((b) => b.addLevels({ "vipengele.http": "info" }).addSink(sink));

    await chainOf(answering(200), loggingFilter())();

    expect(only(sink).category).toBe("vipengele.http");
    expect(only(sink).attributes["http.path"]).toBe("/things");
  });

  test("is a no-op on an unconfigured default provider", async () => {
    const response = await chainOf(answering(500), loggingFilter())();

    expect(response.status).toBe(500);
  });

  test("writes nothing for a 200 under the default warn threshold", async () => {
    const sink = createTestSink();
    Logging.configure((b) => b.ignoreEnvironment().addLevels({ other: "info" }).addSink(sink));

    await chainOf(answering(200), loggingFilter())();

    expect(sink.records).toEqual([]);
  });
});
