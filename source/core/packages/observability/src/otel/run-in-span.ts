import { type Attributes as SpanAttributes, context, type Span, type SpanOptions, SpanStatusCode, trace } from "@opentelemetry/api";
import { serializeError } from "@vipengele/ts-core-common";
import { contextProperties, type ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { secretKeys } from "@vipengele/ts-core-redaction";
import { redactAttributes, redactError } from "../redaction";

const TRACER_NAME = "@vipengele/ts-core-observability";

/** The context's properties that are strings, numbers or booleans, redacted with `secretKeys`. */
function propertyAttributes(ctx: ExecutionContext): SpanAttributes {
  const attributes: SpanAttributes = {};
  for (const [name, value] of Object.entries(redactAttributes(contextProperties(ctx), secretKeys))) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      attributes[name] = value;
    }
  }
  return attributes;
}

/** Records `thrown` on `span` as an exception, redacted as a record's error is, and marks the span failed. */
function recordFailure(span: Span, thrown: unknown): void {
  const { type, message, stack, code } = redactError(serializeError(thrown), secretKeys);
  span.recordException({
    name: type,
    message,
    ...(stack === undefined ? {} : { stack }),
    ...(code === undefined ? {} : { code }),
  });
  span.setStatus({ code: SpanStatusCode.ERROR, message });
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as Partial<PromiseLike<unknown>> | null | undefined)?.then === "function";
}

/**
 * Runs `fn` in a new span named `name`, a child of the span `ctx` holds. With no span on `ctx` the
 * new span starts a trace: a span that is only ambient belongs to other work (ADR-0045).
 *
 * `fn` receives `ctx` holding the new span, so what is logged or captured under it carries the
 * span's IDs, and the span is OpenTelemetry's active one while `fn` runs.
 *
 * The span's attributes are `ctx`'s string, number and boolean properties redacted with
 * `secretKeys`, then `options.attributes`, then `execution_context.id`, `execution_context.chain`,
 * `execution_context.entry_point` and `correlation_id`, a later one winning a shared key.
 *
 * The span ends when `fn` returns, or, when it returns a promise, when that settles. What `fn` throws
 * or rejects with is recorded on the span and reaches the caller unchanged.
 */
export function runInSpan<T>(ctx: ExecutionContext, name: string, fn: (ctx: ExecutionContext) => T, options?: SpanOptions): T {
  // `ctx.span` is read only through `spanContext()`, all a parent needs.
  const held = ctx.span as Span | undefined;
  const parent = held === undefined ? trace.deleteSpan(context.active()) : trace.setSpan(context.active(), held);
  const { id, chain, entryPoint, correlationId } = ctx;
  const span = trace.getTracer(TRACER_NAME).startSpan(
    name,
    {
      ...options,
      attributes: {
        ...propertyAttributes(ctx),
        ...options?.attributes,
        "execution_context.id": id,
        "execution_context.chain": chain.join(","),
        "execution_context.entry_point": entryPoint,
        ...(correlationId === undefined ? {} : { correlation_id: correlationId }),
      },
    },
    parent,
  );

  const fail = (thrown: unknown): never => {
    recordFailure(span, thrown);
    span.end();
    throw thrown;
  };

  let result: T;
  try {
    result = context.with(trace.setSpan(parent, span), fn, undefined, ctx.withSpan(span));
  } catch (thrown) {
    return fail(thrown);
  }
  if (!isThenable(result)) {
    span.end();
    return result;
  }
  return result.then((value) => {
    span.end();
    return value;
  }, fail) as T;
}
