import {
  type Attributes,
  type Context,
  type ContextManager,
  context,
  propagation,
  ROOT_CONTEXT,
  type Span,
  type SpanContext,
  type SpanOptions,
  type SpanStatus,
  type TextMapPropagator,
  trace,
} from "@opentelemetry/api";

/** A span as it was written to. */
export type RecordedSpan = Span & {
  name: string;
  readonly kind: SpanOptions["kind"];
  readonly attributes: Attributes;
  readonly parent: SpanContext | undefined;
  readonly exceptions: unknown[];
  status: SpanStatus | undefined;
  ends: number;
};

const spans: RecordedSpan[] = [];

function startSpan(name: string, options: SpanOptions = {}, parent: Context = context.active()): RecordedSpan {
  const parentContext = trace.getSpanContext(parent);
  const spanId = String(spans.length + 1).padStart(16, "0");
  const span: RecordedSpan = {
    name,
    kind: options.kind,
    attributes: { ...options.attributes },
    parent: parentContext,
    exceptions: [],
    status: undefined,
    ends: 0,
    spanContext: () => ({ traceId: parentContext?.traceId ?? "f".repeat(32), spanId, traceFlags: 1 }),
    setAttribute(key, value) {
      span.attributes[key] = value;
      return span;
    },
    setAttributes(attributes) {
      Object.assign(span.attributes, attributes);
      return span;
    },
    updateName(updated) {
      span.name = updated;
      return span;
    },
    setStatus(status) {
      span.status = status;
      return span;
    },
    recordException(exception) {
      span.exceptions.push(exception);
    },
    end() {
      span.ends += 1;
    },
    isRecording: () => true,
    addEvent: () => span,
    addLink: () => span,
    addLinks: () => span,
  };
  spans.push(span);
  return span;
}

/** Holds the active context for the length of a synchronous call, as a stack. */
function stackContextManager(): ContextManager {
  let active = ROOT_CONTEXT;
  const manager: ContextManager = {
    active: () => active,
    with(next, fn, thisArg, ...args) {
      const previous = active;
      active = next;
      try {
        return fn.call(thisArg as never, ...args);
      } finally {
        active = previous;
      }
    },
    bind: (_, target) => target,
    enable: () => manager,
    disable: () => manager,
  };
  return manager;
}

/** Reads a `traceparent` header of the W3C form, without validating it. */
const propagator: TextMapPropagator = {
  inject: () => {},
  extract(base, carrier, getter) {
    getter.keys(carrier);
    const sent = getter.get(carrier, "traceparent");
    if (typeof sent !== "string") {
      return base;
    }
    const [, traceId = "", spanId = ""] = sent.split("-");
    return trace.setSpanContext(base, { traceId, spanId, traceFlags: 1, isRemote: true });
  },
  fields: () => ["traceparent"],
};

/** Registers a recording tracer, a propagator and a context manager for this test file. */
export function registerTracing(): { readonly spans: RecordedSpan[]; startSpan: (name: string) => RecordedSpan } {
  context.setGlobalContextManager(stackContextManager());
  propagation.setGlobalPropagator(propagator);
  trace.setGlobalTracerProvider({ getTracer: () => ({ startSpan, startActiveSpan: () => undefined as never }) });
  return { spans, startSpan };
}
