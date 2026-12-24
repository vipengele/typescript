import {
  type Context,
  type ContextManager,
  context,
  INVALID_SPANID,
  INVALID_TRACEID,
  ROOT_CONTEXT,
  TraceFlags,
  trace,
} from "@opentelemetry/api";
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { afterEach, describe, expect, test } from "vitest";
import { createLoggerProvider } from "./logger/provider";
import { createTestSink } from "./logger/test-sink";
import { readSpanTrace } from "./trace";

// These tests drive the real `@opentelemetry/api`: its spans are what an application attaches to an
// Execution Context.

// biome-ignore lint/security/noSecrets: the W3C Trace Context example trace id, flagged only for its entropy
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN_ID = "00f067aa0ba902b7";

/** A synchronous context manager: the active context is the top of a stack `with` pushes and pops. */
function createStackContextManager(): ContextManager {
  const stack: Context[] = [];
  const manager: ContextManager = {
    active: () => stack.at(-1) ?? ROOT_CONTEXT,
    with(ctx, fn, thisArg, ...args) {
      stack.push(ctx);
      try {
        return fn.call(thisArg, ...args);
      } finally {
        stack.pop();
      }
    },
    bind(ctx, target) {
      if (typeof target !== "function") {
        return target;
      }
      return function (this: unknown, ...args: unknown[]) {
        return manager.with(ctx, () => target.apply(this, args));
      } as typeof target;
    },
    enable: () => manager,
    disable() {
      stack.length = 0;
      return manager;
    },
  };
  return manager;
}

function withSpan<T>(spanContext: { traceId: string; spanId: string; traceFlags: number }, fn: () => T): T {
  const span = trace.wrapSpanContext(spanContext);
  return context.with(trace.setSpan(context.active(), span), fn);
}

afterEach(() => {
  context.disable();
  trace.disable();
});

describe("readSpanTrace against @opentelemetry/api", () => {
  test("reads the ids and flags of a span", () => {
    const span = trace.wrapSpanContext({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: TraceFlags.NONE });

    expect(readSpanTrace(span)).toEqual({ traceId: TRACE_ID, spanId: SPAN_ID, flags: 0 });
  });

  test("gives nothing for a span of the API's no-op tracer, whose ids are the invalid ones", () => {
    const span = trace.getTracer("contract").startSpan("noop");

    expect(span.spanContext()).toMatchObject({ traceId: INVALID_TRACEID, spanId: INVALID_SPANID });
    expect(readSpanTrace(span)).toBeUndefined();
  });
});

describe("a Logger's records against @opentelemetry/api", () => {
  test("carry the ids of a span attached with withSpan, and none of a span that is only active", () => {
    context.setGlobalContextManager(createStackContextManager());
    const sink = createTestSink();
    const logger = createLoggerProvider((b) => b.addLevels({ "*": "info" }).addSink(sink)).logger("app");
    const root = ExecutionContext.root();
    const active = { traceId: TRACE_ID, spanId: "00000000000000a1", traceFlags: 1 };
    const attached = trace.wrapSpanContext({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: TraceFlags.SAMPLED });

    withSpan(active, () => {
      expect(trace.getActiveSpan()).toBeDefined();
      logger.info(root, "unattached");
      logger.info(root.withSpan(attached), "attached");
      logger.info(root.withSpan(attached).child("step"), "inherited");
    });

    const ids = { traceId: TRACE_ID, spanId: SPAN_ID, flags: 1 };
    expect(sink.records.map((record) => [record.message, record.trace])).toEqual([
      ["unattached", undefined],
      ["attached", ids],
      ["inherited", ids],
    ]);
  });
});
