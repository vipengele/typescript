import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { createManualTime } from "@vipengele/ts-core-common/testing";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";
import { createRegistry, fixedBackoff } from "@vipengele/ts-core-resilience";
import { afterEach, describe, expect, test } from "vitest";
import { logCircuitTransitions } from "./circuit-transitions";
import * as barrel from "./index";

const START = Date.parse("2040-01-01T00:00:00Z");

function setup() {
  const sink = createTestSink();
  const time = createManualTime(START);
  const provider = Logging.createProvider((b) => b.ignoreEnvironment().addLevels({ "vipengele.http": "warn" }).addSink(sink));
  const registry = createRegistry((b) => b.clock(time.clock).scheduler(time.scheduler));
  const breaker = registry.circuitBreaker("api", {
    slidingWindow: { type: "count", size: 1 },
    minimumCalls: 1,
    waitDurationInOpenMs: 200,
    permittedCallsInHalfOpen: 1,
  });
  return { sink, time, provider, registry, breaker };
}

const fail = () => Promise.reject(new Error("down"));

describe("logCircuitTransitions", () => {
  afterEach(() => {
    Logging.reset();
  });

  test("is exported from the barrel", () => {
    expect(barrel.logCircuitTransitions).toBe(logCircuitTransitions);
  });

  test("logs each transition at warn with its name, states and reason", async () => {
    const { sink, time, provider, registry, breaker } = setup();
    logCircuitTransitions(registry.events, provider.logger("vipengele.http"));

    await expect(breaker.execute(fail)).rejects.toThrow("down");
    await time.advance(200);
    await breaker.execute(() => "ok");

    expect(sink.records.map((r) => [r.level, r.message, r.attributes])).toEqual([
      ["warn", "circuit breaker state changed", { name: "api", from: "closed", to: "open", reason: "failure-rate" }],
      ["warn", "circuit breaker state changed", { name: "api", from: "open", to: "half-open", reason: "wait-elapsed" }],
      ["warn", "circuit breaker state changed", { name: "api", from: "half-open", to: "closed", reason: "half-open-passed" }],
    ]);
    expect(sink.records.map((r) => r.execution_context.id)).toEqual(Array(3).fill(ExecutionContext.root().id));
  });

  test("ignores events of other kinds", async () => {
    const { sink, time, provider, registry } = setup();
    logCircuitTransitions(registry.events, provider.logger("vipengele.http"));
    const retry = registry.retry("api", { maxAttempts: 2, backoff: fixedBackoff(40) });
    let calls = 0;

    const result = retry.execute(() => {
      calls += 1;
      if (calls === 1) {
        throw new Error("first attempt fails");
      }
      return "done";
    });
    for (let i = 0; i < 50 && time.pendingSleeps !== 1; i += 1) {
      await Promise.resolve();
    }
    await time.advance(40);

    await expect(result).resolves.toBe("done");
    expect(sink.records).toEqual([]);
  });

  test("stops logging once the returned Unsubscribe has run", async () => {
    const { sink, provider, registry, breaker } = setup();
    const unsubscribe = logCircuitTransitions(registry.events, provider.logger("vipengele.http"));
    unsubscribe();

    await expect(breaker.execute(fail)).rejects.toThrow("down");

    expect(breaker.state).toBe("open");
    expect(sink.records).toEqual([]);
  });

  test("writes through Logging.logger('vipengele.http') when given no logger", async () => {
    const { registry, breaker } = setup();
    const sink = createTestSink();
    Logging.configure((b) => b.ignoreEnvironment().addLevels({ "vipengele.http": "warn" }).addSink(sink));
    const unsubscribe = logCircuitTransitions(registry.events);

    await expect(breaker.execute(fail)).rejects.toThrow("down");

    unsubscribe();
    expect(sink.records.map((r) => [r.category, r.level, r.message, r.attributes])).toEqual([
      ["vipengele.http", "warn", "circuit breaker state changed", { name: "api", from: "closed", to: "open", reason: "failure-rate" }],
    ]);
  });
});
