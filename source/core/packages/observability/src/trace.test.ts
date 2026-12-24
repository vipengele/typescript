import type { SpanLike } from "@vipengele/ts-core-common/execution-context";
import { describe, expect, test } from "vitest";
import { isSpanId, isTraceFlags, isTraceId, readSpanTrace } from "./trace";

// biome-ignore lint/security/noSecrets: the W3C Trace Context example trace id, flagged only for its entropy
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN_ID = "00f067aa0ba902b7";

function spanWith(spanContext: unknown): SpanLike {
  return { spanContext: () => spanContext as ReturnType<SpanLike["spanContext"]> };
}

describe("readSpanTrace", () => {
  test("gives nothing for no span", () => {
    expect(readSpanTrace(undefined)).toBeUndefined();
  });

  test.for([null, {}, spanWith(undefined)])("gives nothing for the malformed span %o", (span) => {
    expect(readSpanTrace(span as SpanLike)).toBeUndefined();
  });

  test("gives nothing when spanContext() throws", () => {
    const span: SpanLike = {
      spanContext: () => {
        throw new Error("boom");
      },
    };
    expect(readSpanTrace(span)).toBeUndefined();
  });

  test("keeps unsampled flags of 0", () => {
    expect(readSpanTrace(spanWith({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: 0 }))).toEqual({
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      flags: 0,
    });
  });

  test("gives the span's ids and flags alone, as a fresh frozen object", () => {
    const spanContext = { traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: 1, isRemote: true };
    const first = readSpanTrace(spanWith(spanContext));
    expect(first).toEqual({ traceId: TRACE_ID, spanId: SPAN_ID, flags: 1 });
    expect(Object.isFrozen(first)).toBe(true);
    expect(readSpanTrace(spanWith(spanContext))).not.toBe(first);
    expect(Object.isFrozen(spanContext)).toBe(false);
  });

  test.for([
    ["an all-zero trace id", { traceId: "0".repeat(32), spanId: SPAN_ID, traceFlags: 1 }],
    ["an all-zero span id", { traceId: TRACE_ID, spanId: "0".repeat(16), traceFlags: 1 }],
    ["a short trace id", { traceId: TRACE_ID.slice(1), spanId: SPAN_ID, traceFlags: 1 }],
    ["a long span id", { traceId: TRACE_ID, spanId: `${SPAN_ID}0`, traceFlags: 1 }],
    ["a non-hex trace id", { traceId: `${TRACE_ID.slice(1)}g`, spanId: SPAN_ID, traceFlags: 1 }],
    ["a non-string span id", { traceId: TRACE_ID, spanId: 42, traceFlags: 1 }],
    ["missing traceFlags", { traceId: TRACE_ID, spanId: SPAN_ID }],
    ["string traceFlags", { traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: "1" }],
    ["fractional traceFlags", { traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: 1.5 }],
  ] as const)("gives nothing for %s", ([, spanContext]) => {
    expect(readSpanTrace(spanWith(spanContext))).toBeUndefined();
  });
});

describe("isTraceId", () => {
  test.for([TRACE_ID, TRACE_ID.toUpperCase(), `${"0".repeat(31)}1`])("accepts %s", (value) => {
    expect(isTraceId(value)).toBe(true);
  });

  test.for(["0".repeat(32), TRACE_ID.slice(1), `${TRACE_ID}0`, `${TRACE_ID.slice(1)}z`, ` ${TRACE_ID.slice(1)}`, SPAN_ID, 42, undefined])(
    "rejects %o",
    (value) => {
      expect(isTraceId(value)).toBe(false);
    },
  );
});

describe("isSpanId", () => {
  test.for([SPAN_ID, SPAN_ID.toUpperCase(), `${"0".repeat(15)}1`])("accepts %s", (value) => {
    expect(isSpanId(value)).toBe(true);
  });

  test.for(["0".repeat(16), SPAN_ID.slice(1), `${SPAN_ID}0`, `${SPAN_ID.slice(1)}z`, TRACE_ID, 42, undefined])("rejects %o", (value) => {
    expect(isSpanId(value)).toBe(false);
  });
});

describe("isTraceFlags", () => {
  test.for([0, 1, 255])("accepts %d", (value) => {
    expect(isTraceFlags(value)).toBe(true);
  });

  test.for([1.5, Number.NaN, Number.POSITIVE_INFINITY, "1", undefined, null])("rejects %o", (value) => {
    expect(isTraceFlags(value)).toBe(false);
  });
});
