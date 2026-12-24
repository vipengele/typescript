import { context, propagation, type Span, SpanKind, SpanStatusCode, type TextMapSetter, trace } from "@opentelemetry/api";
import { composePolicies, type RedactionPolicy, redactUrl, redactUrlsInText, secretKeys } from "@vipengele/ts-core-redaction";
import { type Filter, filter, Order } from "../filter";

const TRACER_NAME = "@vipengele/ts-core-http";

/** The headers the filter owns: a value the request already carries under one of them is never sent. */
const OWNED_HEADERS = ["traceparent", "tracestate"] as const;

const headerSetter: TextMapSetter<Headers> = {
  set: (headers, name, value) => headers.set(name, value),
};

/** The `name` of a thrown value, or its type when it has no string one. */
function errorType(thrown: unknown): string {
  const name = (thrown as { name?: unknown } | null | undefined)?.name;
  return typeof name === "string" ? name : typeof thrown;
}

/** Options for {@link clientSpanFilter}. */
export type ClientSpanFilterOptions = {
  /**
   * How `url.full` is redacted. `policy` is added to `secretKeys`, never in place of it, so a key it
   * lists is redacted alongside the defaults. `except` is policy-wide once composed, so an `except` in
   * `policy` also exempts a `secretKeys` key it matches: a deliberate opt-out. Only `keys` and
   * `except` apply to a URL: `detectors` are ignored, so a sensitive query parameter has to be matched by
   * name in `keys`. The policy given to `loggingFilter` is not picked up: each filter takes its own.
   */
  readonly redaction?: { readonly policy?: RedactionPolicy };
};

/**
 * The `"client-span"` filter at {@link Order.TRACING}: one client span per logical call, a call the
 * response cache answers included, named by the request method. It runs outside the response cache,
 * authentication and retry, so every attempt and replay is forked from a request that already
 * carries the span's headers.
 *
 * The span is a child of the span the call's `ExecutionContext` holds. With none it starts a trace:
 * a span that is only ambient belongs to other work (ADR-0045).
 *
 * The span carries `http.request.method`, `url.full` (the URL redacted like a URL in a message, a URL
 * nested in a query value included, with `secretKeys` composed once with `options.redaction.policy`
 * when one is given, and cut to 8192 UTF-16 code units with `"…[truncated]"` appended) and
 * `http.response.status_code`, and ends when the response arrives, before its body is read. A status
 * of 400 or more marks it failed, as does a throw, which adds `error.type` (the thrown value's
 * `name`) and reaches the caller unchanged. The error's message is not recorded: a `fetch` error can
 * quote the whole URL, secrets included.
 *
 * The filter owns `traceparent` and `tracestate`: a value the request already carries under either,
 * in any casing, is removed, and the registered OpenTelemetry propagator writes the span's. With no
 * propagator registered neither is sent. Baggage is not propagated.
 */
export function clientSpanFilter(options: ClientSpanFilterOptions = {}): Filter {
  const policy = options.redaction?.policy === undefined ? secretKeys : composePolicies(secretKeys, options.redaction.policy);
  // No length or breadth limit, so this pass writes no marker for `redactUrlsInText` to read.
  const redaction = { policy, maxStringLength: Number.POSITIVE_INFINITY, maxBreadth: Number.POSITIVE_INFINITY };

  return filter({
    name: "client-span",
    order: Order.TRACING,
    async handle(ctx, next) {
      const { method, url, headers } = ctx.request;
      // `execution.span` is read only through `spanContext()`, all a parent needs.
      const held = ctx.execution.span as Span | undefined;
      const parent = held === undefined ? trace.deleteSpan(context.active()) : trace.setSpan(context.active(), held);
      const urlFull = redactUrlsInText(redactUrl(url.href, redaction), policy);
      const span = trace
        .getTracer(TRACER_NAME)
        .startSpan(method, { kind: SpanKind.CLIENT, attributes: { "http.request.method": method, "url.full": urlFull } }, parent);
      for (const name of OWNED_HEADERS) {
        headers.delete(name);
      }
      propagation.inject(propagation.deleteBaggage(trace.setSpan(parent, span)), headers, headerSetter);
      try {
        const response = await next(ctx);
        span.setAttribute("http.response.status_code", response.status);
        if (response.status >= 400) {
          span.setStatus({ code: SpanStatusCode.ERROR });
        }
        return response;
      } catch (thrown) {
        span.setAttribute("error.type", errorType(thrown));
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw thrown;
      } finally {
        span.end();
      }
    },
  });
}
