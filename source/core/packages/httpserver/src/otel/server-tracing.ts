import {
  type Attributes,
  type Context,
  context,
  isSpanContextValid,
  propagation,
  type Span,
  SpanKind,
  SpanStatusCode,
  type TextMapGetter,
  trace,
} from "@opentelemetry/api";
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
   * Continues the trace the request headers name, in place of starting one linked to it. `false` when
   * absent. Only for a server that trusted callers alone can reach: the caller then chooses the trace
   * the span joins and whether it is sampled.
   */
  readonly continueTrace?: boolean;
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
 * What the registered propagator reads from the headers, on top of `own` and without the caller's baggage.
 * Any client can send these headers, so ones the propagator throws on are ignored: a throw here would
 * reject the request before anything answers or records it.
 */
function extractRemote(own: Context, headers: Headers): Context {
  let extracted: Context;
  try {
    extracted = propagation.extract(own, headers, headerGetter);
  } catch {
    return own;
  }
  const remote = propagation.deleteBaggage(extracted);
  const baggage = propagation.getBaggage(own);
  return baggage === undefined ? remote : propagation.setBaggage(remote, baggage);
}

/** The active span when it is a server's. The API's `Span` has no `kind`; an SDK's spans have one. */
function activeServerSpan(): Span | undefined {
  const active = trace.getActiveSpan() as (Span & { readonly kind?: unknown }) | undefined;
  return active?.kind === SpanKind.SERVER ? active : undefined;
}

/**
 * Opens the request's span, and returns it with the context it is made active in. Under an active span
 * it is that span's child and the headers are not read.
 */
function openSpan(name: string, attributes: Attributes, headers: Headers, continueTrace: boolean): { span: Span; parent: Context } {
  const tracer = trace.getTracer(TRACER_NAME);
  const own = context.active();
  if (trace.getSpan(own) !== undefined) {
    return { span: tracer.startSpan(name, { kind: SpanKind.SERVER, attributes }, own), parent: own };
  }
  const remote = extractRemote(own, headers);
  if (continueTrace) {
    return { span: tracer.startSpan(name, { kind: SpanKind.SERVER, attributes }, remote), parent: remote };
  }
  const caller = trace.getSpanContext(remote);
  const links = caller !== undefined && isSpanContextValid(caller) ? [{ context: caller }] : [];
  return { span: tracer.startSpan(name, { kind: SpanKind.SERVER, attributes, links, root: true }, own), parent: own };
}

/**
 * One server span per request, given to `HttpServer.builder().tracing(...)`.
 *
 * The span starts a new trace, linked to the span the registered OpenTelemetry propagator reads from the
 * request headers when that is valid, so a caller chooses neither the trace nor whether it is sampled.
 * With `options.continueTrace` it continues the caller's trace instead. The caller's baggage is dropped
 * either way. The span is named by the method and the path template, or by the method alone when no
 * operation matched, and carries the HTTP semantic conventions' `http.request.method`, `url.path`,
 * `http.route` and `http.response.status_code`. A status of 500 or more marks it failed; a 4xx does not.
 * The thrown error of a failed request is recorded on it, redacted with `options.redaction`, the URLs in
 * its message and stack included: userinfo, and each query and fragment parameter whose name it matches.
 * The URLs inside `url.path` are redacted with it too.
 *
 * When OpenTelemetry's active span is a server span already, as when the application's own
 * instrumentation opened one, that span is renamed and annotated instead, and is left for its owner to
 * end. Under any other active span, one whose kind cannot be read included, the server span is that
 * span's child and the active span is not written to. In both cases the request headers are not read,
 * so `options.continueTrace` has no effect and no link is made.
 *
 * The request's `ExecutionContext` holds the span, and the span is OpenTelemetry's active one while
 * the request is answered, where a context manager is registered. A browser and a Worker have none by
 * default, so a handler there reaches the span through its context alone.
 */
export function serverTracing({ continueTrace = false, redaction = secretKeys }: ServerTracingOptions = {}): Tracing {
  return {
    startSpan(ctx, request) {
      const path = redaction === null ? request.path : redactUrlsInText(request.path, redaction);
      const { name, attributes } = describe({ ...request, path });
      const adopted = activeServerSpan();
      const { span, parent } =
        adopted === undefined ? openSpan(name, attributes, request.headers, continueTrace) : { span: adopted, parent: context.active() };
      if (adopted !== undefined) {
        adopted.updateName(name);
        adopted.setAttributes(attributes);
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
          if (adopted === undefined) {
            span.end();
          }
        },
      };
    },
  };
}
