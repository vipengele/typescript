import {
  CORRELATION_ID_HEADER,
  isValidServiceName,
  UPSTREAM_ID_HEADER,
  UPSTREAM_SERVICE_HEADER,
} from "@vipengele/ts-core-common/execution-context";
import { detectRuntime, type Runtime } from "@vipengele/ts-core-common/runtime";
import { Scope } from "@vipengele/ts-core-common/scope";
import { filter, Order } from "./filter";

// Lowercase, as `Headers` lists a name: the pairs recorded under `CORRELATION_HEADERS` carry these.
const CORRELATION_HEADER = CORRELATION_ID_HEADER.toLowerCase();
const UPSTREAM_HEADER = UPSTREAM_ID_HEADER.toLowerCase();
const SERVICE_HEADER = UPSTREAM_SERVICE_HEADER.toLowerCase();

/** The headers the filter owns: a value the request already carries under one of them is never sent. */
const OWNED_HEADERS = [CORRELATION_HEADER, UPSTREAM_HEADER, SERVICE_HEADER, "x-service-name"] as const;

/**
 * The key in `HttpContext.attributes` the filter records what it did to the headers it owns under, for
 * a request made for the call outside the chain, such as a token request, to carry the same.
 */
export const CORRELATION_HEADERS: unique symbol = Symbol.for("vipengele:http:correlation-headers");

/** Each header the filter owns with the value it sent, or `null` when it sent none. */
export type CorrelationHeaders = readonly (readonly [name: string, value: string | null])[];

/**
 * The runtimes where a client sends the correlation headers unless told otherwise. Elsewhere a
 * custom header turns a simple cross-origin call into a preflighted one, so it takes an opt-in.
 */
const SERVER_RUNTIMES: ReadonlySet<Runtime> = new Set(["node", "deno", "bun", "edge"]);

/** Whether a client sends the correlation headers: `configured`, or what the runtime defaults to. */
export function sendsCorrelationHeaders(configured: boolean | undefined): boolean {
  return configured ?? SERVER_RUNTIMES.has(detectRuntime());
}

/**
 * The `"correlation"` filter at {@link Order.CORRELATION}. It replaces whatever the request holds
 * under the headers it owns with `X-Correlation-Id`, the context's correlation ID when it has one;
 * `X-Upstream-Id`, the context's Execution ID; and `X-Upstream-Service`, the context's service name
 * or else the Resource's `service.name`, when that is a valid service name.
 *
 * It runs outside authentication and retry, so every replay and attempt is forked from a request
 * that already carries the headers. What it sent is recorded under {@link CORRELATION_HEADERS}.
 */
export const correlationFilter = filter({
  name: "correlation",
  order: Order.CORRELATION,
  handle(ctx, next) {
    const { execution } = ctx;
    const { headers } = ctx.request;
    for (const name of OWNED_HEADERS) {
      headers.delete(name);
    }
    if (execution.correlationId !== undefined) {
      headers.set(CORRELATION_HEADER, execution.correlationId);
    }
    headers.set(UPSTREAM_HEADER, execution.id);
    const service = execution.serviceName ?? Scope.resource()["service.name"];
    if (isValidServiceName(service)) {
      headers.set(SERVICE_HEADER, service);
    }
    const recorded: CorrelationHeaders = OWNED_HEADERS.map((name) => [name, headers.get(name)]);
    ctx.attributes.set(CORRELATION_HEADERS, recorded);
    return next(ctx);
  },
});
