import { type Attributes, context, propagation, SpanKind, SpanStatusCode, type TextMapGetter, trace } from "@opentelemetry/api";
import { recordFailure } from "@vipengele/ts-core-observability/otel";
import { type RedactionPolicy, redactUrlsInText, secretKeys } from "@vipengele/ts-core-redaction";
import type { TracedRequest, Tracing } from "../builder";

const TRACER_NAME = "@vipengele/ts-core-httpserver";

// The methods the semantic conventions name. Any other is a client's own text, which would make an
// unbounded set of span names.
const METHODS: ReadonlySet<string> = new Set(["CONNECT", "DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT", "TRACE"]);

const headerGetter: TextMapGetter<Headers> = {
  keys: (headers) => [...headers.keys()],
  get: (headers, name) => headers.get(name) ?? undefined,
};

export interface ServerTracingOptions {
  /**
   * The policy a failed request's thrown error and the span's `url.path` are redacted with:
   * `secretKeys` when absent, and `null` for none. The logger's and reporter's policies are not picked
   * up. `url.path` reaches the tracing with its URLs redacted with `secretKeys` whatever this is.
   */
  readonly redaction?: RedactionPolicy | null;
}

/** The span's name and the attributes known when a request arrives. No query is among them. */
function describe({ method, path, route }: TracedRequest): { name: string; attributes: Attributes } {
  const known = METHODS.has(method);
  const named = known ? method : "HTTP";
  const all = {
    "http.request.method": known ? method : "_OTHER",
    "http.request.method_original": known ? undefined : method,
    "url.path": path,
    "http.route": route,
  };
  return {
    name: route === undefined ? named : `${named} ${route}`,
    attributes: Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined)),
  };
}

/**
 * One server span per request, given to `HttpServer.builder().tracing(...)`.
 *
 * The span continues the trace the registered OpenTelemetry propagator reads from the request headers,
 * trusting the caller's trace ID and sampling flag. It is named by the method and the path template,
 * or by the method alone when no operation matched, and carries the HTTP semantic conventions'
 * `http.request.method`, `url.path`, `http.route` and `http.response.status_code`. A status of 500 or
 * more marks it failed; a 4xx does not. The thrown error of a failed request is recorded on it,
 * redacted with `options.redaction`, the URLs in its message and stack included: userinfo, and each
 * query and fragment parameter whose name it matches. The URLs inside `url.path` are redacted with it
 * too.
 *
 * When OpenTelemetry has an active span already, as when the application's own instrumentation opened
 * one, that span is renamed and annotated instead, and is left for its owner to end.
 *
 * The request's `ExecutionContext` holds the span, and the span is OpenTelemetry's active one while
 * the request is answered, where a context manager is registered. A browser and a Worker have none by
 * default, so a handler there reaches the span through its context alone.
 */
export function serverTracing({ redaction = secretKeys }: ServerTracingOptions = {}): Tracing {
  return {
    startSpan(ctx, request) {
      const path = redaction === null ? request.path : redactUrlsInText(request.path, redaction);
      const { name, attributes } = describe({ ...request, path });
      const active = trace.getActiveSpan();
      const parent = active === undefined ? propagation.extract(context.active(), request.headers, headerGetter) : context.active();
      const span = active ?? trace.getTracer(TRACER_NAME).startSpan(name, { kind: SpanKind.SERVER, attributes }, parent);
      if (active !== undefined) {
        active.updateName(name);
        active.setAttributes(attributes);
      }
      return {
        context: ctx.withSpan(span),
        run: (fn) => context.with(trace.setSpan(parent, span), fn),
        end(status, error) {
          span.setAttribute("http.response.status_code", status);
          if (status >= 500) {
            if (error === undefined) {
              span.setStatus({ code: SpanStatusCode.ERROR });
            } else {
              recordFailure(span, error, redaction);
            }
          }
          if (active === undefined) {
            span.end();
          }
        },
      };
    },
  };
}
