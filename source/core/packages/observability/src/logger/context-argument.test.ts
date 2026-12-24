import { contextKey, ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { describe, expect, test } from "vitest";
import { createLoggerProvider } from "./provider";
import { createTestSink } from "./test-sink";

const ERROR = new Error("boom");

describe("the context argument of a Logger", () => {
  test("every emit method takes the context first, then its message, error and attributes", () => {
    const sink = createTestSink();
    const logger = createLoggerProvider((b) => b.addLevels({ "*": "trace" }).addSink(sink)).logger("app");
    const context = ExecutionContext.root().child("job");
    context.set(contextKey("job"), 7);

    for (const level of ["trace", "debug", "info"] as const) {
      logger[level](context, "m", { k: level });
    }
    for (const level of ["warn", "error", "fatal"] as const) {
      logger[level](context, "m", ERROR, { k: level });
    }

    expect(sink.records.map(({ level, attributes }) => [level, attributes])).toEqual(
      ["trace", "debug", "info", "warn", "error", "fatal"].map((level) => [level, { job: 7, k: level }]),
    );
    expect(sink.records.map(({ error }) => error?.message)).toEqual([undefined, undefined, undefined, "boom", "boom", "boom"]);
    expect(sink.records.every((record) => record.execution_context.id === context.id)).toBe(true);
  });

  // Each call below compiles only with its `@ts-expect-error`: `pnpm type-check` fails when a method
  // accepts a call without a context.
  test("a call without a context is a type error, and at run time writes nothing and does not throw", () => {
    const sink = createTestSink();
    const logger = createLoggerProvider((b) => b.addLevels({ "*": "trace" }).addSink(sink)).logger("app");

    // @ts-expect-error a context is required
    logger.trace("m");
    // @ts-expect-error a context is required
    logger.debug("m", { k: 1 });
    // @ts-expect-error a context is required
    logger.info("m", () => ({ k: 1 }));
    // @ts-expect-error a context is required
    logger.warn("m", ERROR);
    // @ts-expect-error a context is required
    logger.error("m", ERROR, { k: 1 });
    // @ts-expect-error a context is required
    logger.fatal("m");
    // @ts-expect-error an absent context is not accepted either
    logger.info(undefined, "m");
    // @ts-expect-error Cloudflare's ExecutionContext, the `waitUntil` handle, is not one
    logger.info({ waitUntil: () => {}, passThroughOnException: () => {} }, "m");

    expect(sink.records).toEqual([]);
  });
});
