import { type Attributes as SpanAttributes, context, type Span, type SpanOptions, SpanStatusCode, trace } from "@opentelemetry/api";
import { type SerializedError, serializeError } from "@vipengele/ts-core-common";
import { contextProperties, type ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { type RedactionPolicy, redactUrlsInText, secretKeys } from "@vipengele/ts-core-redaction";
import { type RedactionSetting, redactAttributes, redactError } from "../redaction";

const TRACER_NAME = "@vipengele/ts-core-observability";

export interface RunInSpanOptions extends SpanOptions {
  /**
   * The policy the context's properties and a thrown error are redacted with: `secretKeys` when
   * absent, nothing when `null`. The logger's and reporter's policies are not picked up.
   */
  readonly redaction?: RedactionSetting;
}

/** The context's properties that are strings, numbers or booleans, redacted with `policy`. */
function propertyAttributes(ctx: ExecutionContext, policy: RedactionSetting): SpanAttributes {
  const attributes: SpanAttributes = {};
  const properties = contextProperties(ctx);
  for (const [name, value] of Object.entries(policy === null ? properties : redactAttributes(properties, policy))) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      attributes[name] = value;
    }
  }
  return attributes;
}

/**
 * `thrown` as it is recorded on a span: redacted as a record's error is, and every URL in its message
 * and stack redacted too, since a `fetch` error can quote the request's. The strings are serialized
 * whole and cut by `redactUrlsInText`: a cut made first can hide a URL's password from the scan.
 */
function describeFailure(thrown: unknown, policy: RedactionPolicy | null): SerializedError {
  if (policy === null) {
    return serializeError(thrown);
  }
  const error = redactError(serializeError(thrown, { maxStringLength: Number.POSITIVE_INFINITY }), policy);
  return {
    ...error,
    message: redactUrlsInText(error.message, policy),
    ...(error.stack === undefined ? {} : { stack: redactUrlsInText(error.stack, policy) }),
  };
}

/**
 * Records `thrown` on `span` as an exception, redacted with `policy` or as given when it is `null`, and
 * marks the span failed.
 *
 * Framework-internal, not for application use.
 */
export function recordFailure(span: Span, thrown: unknown, policy: RedactionPolicy | null): void {
  const { type, message, stack, code } = describeFailure(thrown, policy);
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
 * `options.redaction`, then `options.attributes` as given, then `execution_context.id`, `execution_context.chain`,
 * `execution_context.entry_point` and `correlation_id`, a later one winning a shared key.
 *
 * The span ends when `fn` returns, or, when it returns a promise, when that settles. What `fn` throws
 * or rejects with is recorded on the span, redacted with `options.redaction`, and reaches the caller
 * unchanged. The URLs in an error's message and stack are redacted with it: userinfo, and each query
 * and fragment parameter whose name it matches. Any other text in them is recorded as it is.
 *
 * `options.redaction` defaults to `secretKeys`, and `null` disables redaction. A policy given to the
 * logger or the reporter is not picked up: pass it here too, or what only it matches is exported in
 * clear.
 */
export function runInSpan<T>(ctx: ExecutionContext, name: string, fn: (ctx: ExecutionContext) => T, options?: RunInSpanOptions): T {
  const { redaction = secretKeys, ...spanOptions } = options ?? {};
  // `ctx.span` is read only through `spanContext()`, all a parent needs.
  const held = ctx.span as Span | undefined;
  const parent = held === undefined ? trace.deleteSpan(context.active()) : trace.setSpan(context.active(), held);
  const { id, chain, entryPoint, correlationId } = ctx;
  const span = trace.getTracer(TRACER_NAME).startSpan(
    name,
    {
      ...spanOptions,
      attributes: {
        ...propertyAttributes(ctx, redaction),
        ...spanOptions.attributes,
        "execution_context.id": id,
        "execution_context.chain": chain.join(","),
        "execution_context.entry_point": entryPoint,
        ...(correlationId === undefined ? {} : { correlation_id: correlationId }),
      },
    },
    parent,
  );

  const fail = (thrown: unknown): never => {
    recordFailure(span, thrown, redaction);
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
