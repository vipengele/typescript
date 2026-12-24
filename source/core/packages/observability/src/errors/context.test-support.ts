import { contextKey, ExecutionContext, type SpanLike } from "@vipengele/ts-core-common/execution-context";
import { resetRootContext } from "@vipengele/ts-core-common/testing";

// biome-ignore lint/security/noSecrets: the W3C Trace Context example trace id, flagged only for its entropy
export const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
export const SPAN_ID = "00f067aa0ba902b7";

/** The `trace` of an event captured under a context holding {@link SPAN}. */
export const TRACE = { traceId: TRACE_ID, spanId: SPAN_ID, flags: 1 };

export const SPAN: SpanLike = { spanContext: () => ({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: 1 }) };

/** Sets each of `properties` on `context` under a key of its name. */
export function setAll(context: ExecutionContext, properties: Readonly<Record<string, unknown>>): void {
  for (const [name, value] of Object.entries(properties)) {
    context.set(contextKey(name), value);
  }
}

/**
 * A context beginning a Unit of Work beneath a fresh root, holding `properties`. The root is replaced
 * because every context in a browser shares its trail, so without that a test there would read the
 * breadcrumbs of the ones before it.
 */
export function aContext(properties: Readonly<Record<string, unknown>> = {}): ExecutionContext {
  resetRootContext();
  const context = ExecutionContext.root().newUnitOfWork("request");
  setAll(context, properties);
  return context;
}

/** Leaves the realm with a Resource whose every key is unset, so one a test sets never reaches the next. */
export function clearResource(): void {
  delete (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("vipengele:scope:resource")];
}
