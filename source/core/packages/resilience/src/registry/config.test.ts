import { createManualTime, type ManualTime } from "@vipengele/ts-core-common/testing";
import { describe, expect, test } from "vitest";
import { isOperationTimeoutError, isResilienceConfigError, type ResilienceConfigError } from "../errors";
import type { BackoffStrategy } from "../retry";
import { parseRegistryConfig } from "./config";
import { createRegistry } from "./index";

function errorOf(input: unknown): ResilienceConfigError {
  try {
    parseRegistryConfig(input);
  } catch (caught) {
    expect(isResilienceConfigError(caught)).toBe(true);
    return caught as ResilienceConfigError;
  }
  throw new Error("expected parseRegistryConfig to throw");
}

const at = (kind: string, field: string, value: unknown) => ({ [kind]: { api: { [field]: value } } });
const backoff = (fields: object) => at("retry", "backoff", { type: "exponential", initial: "100ms", ...fields });
const window = (fields: object) => at("circuitBreaker", "slidingWindow", { type: "count", size: 20, ...fields });

describe("parseRegistryConfig valid forms", () => {
  test.each([
    ["an empty config", {}, { defaults: undefined, configure: {} }],
    ["an empty section", { retry: {} }, { defaults: undefined, configure: { retry: {} } }],
    ["a partial entry", at("retry", "maxAttempts", 5), { defaults: undefined, configure: { retry: { api: { maxAttempts: 5 } } } }],
    [
      "every circuit breaker field",
      {
        circuitBreaker: {
          api: {
            failureRateThreshold: 12.5,
            slidingWindow: { type: "time", size: "10s" },
            minimumCalls: 4,
            waitDurationInOpen: "30s",
            permittedCallsInHalfOpen: 2,
            maxWaitInHalfOpen: "1m",
          },
        },
      },
      {
        configure: {
          circuitBreaker: {
            api: {
              failureRateThreshold: 12.5,
              slidingWindow: { type: "time", size: 10_000 },
              minimumCalls: 4,
              waitDurationInOpenMs: 30_000,
              permittedCallsInHalfOpen: 2,
              maxWaitInHalfOpenMs: 60_000,
            },
          },
        },
      },
    ],
    [
      "every rate limiter field",
      { rateLimiter: { api: { limitForPeriod: 5, refreshPeriod: "1s", maxWait: "0s", burst: 9 } } },
      { configure: { rateLimiter: { api: { limitForPeriod: 5, refreshPeriodMs: 1_000, maxWaitMs: 0, burst: 9 } } } },
    ],
    ["a timeout", at("timeout", "duration", "1.5s"), { configure: { timeout: { api: { durationMs: 1_500 } } } }],
    [
      "every bulkhead field",
      { bulkhead: { api: { maxConcurrent: 2, maxQueue: 3, maxWait: "2h" } } },
      { configure: { bulkhead: { api: { maxConcurrent: 2, maxQueue: 3, maxWaitMs: 7_200_000 } } } },
    ],
    ["a count sliding window", window({}), { configure: { circuitBreaker: { api: { slidingWindow: { type: "count", size: 20 } } } } }],
    [
      "defaults",
      { defaults: { retry: { maxAttempts: 4 }, timeout: {} } },
      { defaults: { retry: { maxAttempts: 4 }, timeout: {} }, configure: {} },
    ],
  ])("%s", (_label, input, expected) => {
    const layer = parseRegistryConfig(input);

    expect(layer).toEqual(expected);
  });

  test("accepts null-prototype objects and an own __proto__ name", () => {
    const section = JSON.parse('{"__proto__":{"maxAttempts":2}}') as object;

    const layer = parseRegistryConfig(Object.assign(Object.create(null), { retry: section }));

    expect(Object.keys(layer.configure?.retry ?? {})).toEqual(["__proto__"]);
  });

  test("a fixed backoff waits the initial duration", () => {
    const layer = parseRegistryConfig(at("retry", "backoff", { type: "fixed", initial: "200ms" }));

    const strategy = layer.configure?.retry?.api?.backoff as BackoffStrategy;

    expect([strategy(1), strategy(3)]).toEqual([200, 200]);
  });

  test("an exponential backoff follows initial, multiplier and max", () => {
    const layer = parseRegistryConfig(backoff({ multiplier: 3, max: "1s" }));

    const strategy = layer.configure?.retry?.api?.backoff as BackoffStrategy;

    expect([1, 2, 3, 4].map(strategy)).toEqual([100, 300, 900, 1_000]);
  });

  test("an exponential backoff multiplies by 2 unless told otherwise", () => {
    const strategy = parseRegistryConfig(backoff({})).configure?.retry?.api?.backoff as BackoffStrategy;

    expect([strategy(1), strategy(2)]).toEqual([100, 200]);
  });
});

describe("parseRegistryConfig errors", () => {
  test.each([
    ["null", null],
    ["undefined", undefined],
    ["an array", []],
    ["a number", 1],
    ["a string", "retry"],
    ["a class instance", new Date()],
  ])("rejects a root that is %s with an empty path", (_label, input) => {
    expect(errorOf(input).path).toEqual([]);
  });

  test.each([
    ["an unknown top-level key", { foo: {} }, ["foo"]],
    ["an own __proto__ top-level key", JSON.parse('{"__proto__":{}}'), ["__proto__"]],
    ["an unknown kind in defaults", { defaults: { foo: {} } }, ["defaults", "foo"]],
    ["an unknown key in defaults", { defaults: { retry: { foo: 1 } } }, ["defaults", "retry", "foo"]],
    ["an unknown key in a named entry", at("timeout", "foo", 1), ["timeout", "api", "foo"]],
    ["an unknown key in a backoff", backoff({ foo: 1 }), ["retry", "api", "backoff", "foo"]],
    ["an unknown key in a sliding window", window({ foo: 1 }), ["circuitBreaker", "api", "slidingWindow", "foo"]],
    ["a fixed backoff with max", at("retry", "backoff", { type: "fixed", initial: "1s", max: "2s" }), ["retry", "api", "backoff", "max"]],
    [
      "a fixed backoff with a multiplier",
      at("retry", "backoff", { type: "fixed", initial: "1s", multiplier: 2 }),
      ["retry", "api", "backoff", "multiplier"],
    ],
    ["shouldRetry", at("retry", "shouldRetry", () => true), ["retry", "api", "shouldRetry"]],
    ["retryAfter", at("retry", "retryAfter", () => 1), ["retry", "api", "retryAfter"]],
    ["isFailure", at("circuitBreaker", "isFailure", () => true), ["circuitBreaker", "api", "isFailure"]],
    ["a null defaults section", { defaults: null }, ["defaults"]],
    ["a null kind section", { rateLimiter: null }, ["rateLimiter"]],
    ["an array kind section", { rateLimiter: [] }, ["rateLimiter"]],
    ["a null entry", { retry: { api: null } }, ["retry", "api"]],
    ["a null defaults entry", { defaults: { retry: null } }, ["defaults", "retry"]],
    ["an empty entry name", { retry: { "": {} } }, ["retry", ""]],
  ])("rejects %s with its path", (_label, input, path) => {
    const error = errorOf(input);

    expect(error.path).toEqual(path);
    expect(error.message).toContain(path.join("."));
  });

  test.each([
    ["maxAttempts", at("retry", "maxAttempts", 1.5), ["retry", "api", "maxAttempts"]],
    ["maxAttempts as text", at("retry", "maxAttempts", "3"), ["retry", "api", "maxAttempts"]],
    ["failureRateThreshold as text", at("circuitBreaker", "failureRateThreshold", "50"), ["circuitBreaker", "api", "failureRateThreshold"]],
    [
      "failureRateThreshold infinite",
      at("circuitBreaker", "failureRateThreshold", Number.POSITIVE_INFINITY),
      ["circuitBreaker", "api", "failureRateThreshold"],
    ],
    ["minimumCalls", at("circuitBreaker", "minimumCalls", 1.5), ["circuitBreaker", "api", "minimumCalls"]],
    [
      "permittedCallsInHalfOpen",
      at("circuitBreaker", "permittedCallsInHalfOpen", Number.NaN),
      ["circuitBreaker", "api", "permittedCallsInHalfOpen"],
    ],
    ["waitDurationInOpen as a number", at("circuitBreaker", "waitDurationInOpen", 30), ["circuitBreaker", "api", "waitDurationInOpen"]],
    // biome-ignore lint/security/noSecrets: a config key, flagged only for its entropy
    ["maxWaitInHalfOpen", at("circuitBreaker", "maxWaitInHalfOpen", "1d"), ["circuitBreaker", "api", "maxWaitInHalfOpen"]],
    ["limitForPeriod", at("rateLimiter", "limitForPeriod", 0.5), ["rateLimiter", "api", "limitForPeriod"]],
    ["refreshPeriod", at("rateLimiter", "refreshPeriod", "-1s"), ["rateLimiter", "api", "refreshPeriod"]],
    ["rate limiter maxWait", at("rateLimiter", "maxWait", ""), ["rateLimiter", "api", "maxWait"]],
    ["burst", at("rateLimiter", "burst", "5"), ["rateLimiter", "api", "burst"]],
    // biome-ignore lint/security/noSecrets: a config key, flagged only for its entropy
    ["duration over the ceiling", at("timeout", "duration", "2147483648ms"), ["timeout", "api", "duration"]],
    ["maxConcurrent", at("bulkhead", "maxConcurrent", 1.5), ["bulkhead", "api", "maxConcurrent"]],
    ["maxQueue", at("bulkhead", "maxQueue", null), ["bulkhead", "api", "maxQueue"]],
    ["bulkhead maxWait", at("bulkhead", "maxWait", "1.0005s"), ["bulkhead", "api", "maxWait"]],
    ["a backoff that is not an object", at("retry", "backoff", "fixed"), ["retry", "api", "backoff"]],
    ["a backoff without type", at("retry", "backoff", { initial: "1s" }), ["retry", "api", "backoff", "type"]],
    ["a backoff without initial", at("retry", "backoff", { type: "fixed" }), ["retry", "api", "backoff", "initial"]],
    ["a backoff type", backoff({ type: "linear" }), ["retry", "api", "backoff", "type"]],
    ["a numeric initial", backoff({ initial: 100 }), ["retry", "api", "backoff", "initial"]],
    ["a backoff max", backoff({ max: "soon" }), ["retry", "api", "backoff", "max"]],
    ["a backoff multiplier as text", backoff({ multiplier: "2" }), ["retry", "api", "backoff", "multiplier"]],
    ["a backoff jitter", backoff({ jitter: "half" }), ["retry", "api", "backoff", "jitter"]],
    ["a sliding window that is not an object", at("circuitBreaker", "slidingWindow", 20), ["circuitBreaker", "api", "slidingWindow"]],
    ["a sliding window without type", window({ type: undefined }), ["circuitBreaker", "api", "slidingWindow", "type"]],
    ["a sliding window without size", window({ size: undefined }), ["circuitBreaker", "api", "slidingWindow", "size"]],
    ["a sliding window type", window({ type: "tumbling" }), ["circuitBreaker", "api", "slidingWindow", "type"]],
    ["a fractional count size", window({ size: 1.5 }), ["circuitBreaker", "api", "slidingWindow", "size"]],
    ["a time size as a number", window({ type: "time", size: 20 }), ["circuitBreaker", "api", "slidingWindow", "size"]],
  ])("rejects an invalid %s", (_label, input, path) => {
    expect(errorOf(input).path).toEqual(path);
  });

  test("words a duration error as the documented Invalid <path>: <detail> form", () => {
    expect(errorOf(backoff({ initial: "soon" })).message).toBe(
      'Invalid retry.api.backoff.initial: expected a duration such as "500ms", "1.5s", "2m" or "1h", got "soon"',
    );
  });

  test.each([
    ["an integer", { retry: { api: { maxAttempts: Object.create(null) } } }, ["retry", "api", "maxAttempts"]],
    ["a duration", { timeout: { api: { duration: Object.create(null) } } }, ["timeout", "api", "duration"]],
    [
      "a finite number",
      { retry: { api: { backoff: { type: "exponential", initial: "1s", multiplier: Object.create(null) } } } },
      ["retry", "api", "backoff", "multiplier"],
    ],
    ["an enum", { retry: { api: { backoff: { type: Object.create(null), initial: "1s" } } } }, ["retry", "api", "backoff", "type"]],
    ["a section that is an array holding one", { retry: { api: [Object.create(null)] } }, ["retry", "api"]],
  ])("reports a null-prototype value for %s with its path", (_label, input, path) => {
    const error = errorOf(input);

    expect(error.path).toEqual(path);
    expect(error.message).toContain(`Invalid ${path.join(".")}: expected `);
  });

  test("reports a backoff builder's error at the backoff's path with the builder's error as cause", () => {
    const error = errorOf(backoff({ multiplier: 0.5 }));

    expect(error.path).toEqual(["retry", "api", "backoff"]);
    expect(isResilienceConfigError(error.cause)).toBe(true);
    expect(error.message).toContain("multiplier");
  });
});

const fixture = {
  defaults: {
    retry: { maxAttempts: 3, backoff: { type: "exponential", initial: "100ms", multiplier: 3 } },
    circuitBreaker: { failureRateThreshold: 50 },
    timeout: { duration: "1s" },
  },
  retry: { "payments-api": { maxAttempts: 5 }, "search-api": {} },
  circuitBreaker: {
    "payments-api": { slidingWindow: { type: "count", size: 20 }, minimumCalls: 5, waitDurationInOpen: "30s", permittedCallsInHalfOpen: 2 },
  },
  rateLimiter: { "payments-api": { limitForPeriod: 10, refreshPeriod: "1s", maxWait: "0s" } },
  timeout: { "payments-api": { duration: "3s" } },
  bulkhead: { "payments-api": { maxConcurrent: 2, maxQueue: 1 } },
};

function setup(config: unknown): { time: ManualTime; registry: ReturnType<typeof createRegistry> } {
  const time = createManualTime(1_000);
  const registry = createRegistry((b) => b.clock(time.clock).scheduler(time.scheduler).fromConfig(parseRegistryConfig(config)));
  return { time, registry };
}

async function untilPending(time: ManualTime, count: number): Promise<void> {
  for (let i = 0; i < 50 && time.pendingSleeps !== count; i += 1) {
    await Promise.resolve();
  }
  expect(time.pendingSleeps).toBe(count);
}

/** Runs an always-failing op through the named retry and returns its attempts and the delays it slept. */
async function runRetry(setupResult: ReturnType<typeof setup>, name: string): Promise<{ attempts: number; delays: number[] }> {
  const { time, registry } = setupResult;
  const policy = registry.retry(name);
  const delays: number[] = [];
  policy.events.on((event) => {
    if (event.kind === "retry") {
      delays.push(event.delayMs);
    }
  });
  let attempts = 0;
  const settled = policy
    .execute(async () => {
      attempts += 1;
      throw new Error("always fails");
    })
    .catch(() => {});
  await untilPending(time, 1);
  await time.advance(1_000_000);
  await settled;
  return { attempts, delays };
}

describe("a parsed config in a registry", () => {
  test("a named entry overrides defaults and an entry with none uses them", async () => {
    const context = setup(fixture);

    expect((await runRetry(context, "payments-api")).attempts).toBe(5);
    expect((await runRetry(context, "search-api")).attempts).toBe(3);
    expect((await runRetry(context, "unlisted")).attempts).toBe(3);
  });

  test("the exponential backoff sleeps follow initial and multiplier", async () => {
    const { delays } = await runRetry(setup(fixture), "payments-api");

    expect(delays).toEqual([100, 300, 900, 2_700]);
  });

  test("a timeout rejects once its configured duration has passed, not before", async () => {
    const { time, registry } = setup(fixture);
    let outcome: unknown;
    const settled = registry
      .timeout("payments-api")
      .execute(() => new Promise<never>(() => {}))
      .catch((error: unknown) => {
        outcome = error;
      });
    await untilPending(time, 1);

    await time.advance(2_999);
    expect(outcome).toBeUndefined();
    await time.advance(1);
    await settled;

    expect(isOperationTimeoutError(outcome)).toBe(true);
  });

  test("a kind with only defaults gets them", async () => {
    const { time, registry } = setup(fixture);
    const settled = registry
      .timeout("other")
      .execute(() => new Promise<never>(() => {}))
      .catch((error: unknown) => error);
    await untilPending(time, 1);

    await time.advance(1_000);

    expect(isOperationTimeoutError(await settled)).toBe(true);
  });

  test("every kind creates a policy from the fixture", () => {
    const { registry } = setup(fixture);

    expect(registry.circuitBreaker("payments-api").name).toBe("payments-api");
    expect(registry.rateLimiter("payments-api").name).toBe("payments-api");
    expect(registry.bulkhead("payments-api").name).toBe("payments-api");
  });

  test.each([
    ["full", 0],
    ["equal", 0.5],
  ])("jitter %s keeps each sleep within the bounds of the un-jittered delay", async (jitter, lower) => {
    const config = {
      retry: { api: { maxAttempts: 4, backoff: { type: "exponential", initial: "100ms", jitter } } },
    };

    const { delays } = await runRetry(setup(config), "api");

    expect(delays).toHaveLength(3);
    delays.forEach((delay, index) => {
      const unjittered = 100 * 2 ** index;
      expect(delay).toBeGreaterThanOrEqual(unjittered * lower);
      expect(delay).toBeLessThanOrEqual(unjittered);
    });
  });
});
