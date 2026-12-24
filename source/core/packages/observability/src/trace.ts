/**
 * The OpenTelemetry span a log record or an Error Event is correlated to (ADR-0007): its trace and span ids as hex
 * text, in the case OpenTelemetry gave them, and its W3C trace flags.
 */
export interface LogTrace {
  /** 32 hex characters, not all zeros. */
  readonly traceId: string;
  /** 16 hex characters, not all zeros. */
  readonly spanId: string;
  /** The span context's `traceFlags`, an integer. */
  readonly flags: number;
}

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/i;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/i;
const ALL_ZEROS_PATTERN = /^0+$/;

interface SpanLike {
  spanContext(): { traceId?: unknown; spanId?: unknown; traceFlags?: unknown };
}

/** Whether `value` is a valid trace id: 32 hex characters, either case, not all zeros. */
export function isTraceId(value: unknown): value is string {
  return typeof value === "string" && TRACE_ID_PATTERN.test(value) && !ALL_ZEROS_PATTERN.test(value);
}

/** Whether `value` is a valid span id: 16 hex characters, either case, not all zeros. */
export function isSpanId(value: unknown): value is string {
  return typeof value === "string" && SPAN_ID_PATTERN.test(value) && !ALL_ZEROS_PATTERN.test(value);
}

/** Whether `value` is valid trace flags: an integer. */
export function isTraceFlags(value: unknown): value is number {
  return Number.isInteger(value);
}

/**
 * The ids and flags of `span` as a fresh frozen {@link LogTrace}. `undefined` stands for no span, ids
 * that are malformed or all zeros (the no-op tracer's), and flags that are not an integer. A throw
 * from the span is caught and gives `undefined`, so a broken span never reaches the caller.
 */
export function readSpanTrace(span: SpanLike | undefined): LogTrace | undefined {
  if (span === undefined) {
    return undefined;
  }
  try {
    const { traceId, spanId, traceFlags } = span.spanContext();
    if (!isTraceId(traceId) || !isSpanId(spanId) || !isTraceFlags(traceFlags)) {
      return undefined;
    }
    return Object.freeze({ traceId, spanId, flags: traceFlags });
  } catch {
    return undefined;
  }
}
