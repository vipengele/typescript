import { isValidServiceName } from "@vipengele/ts-core-common/execution-context";
import { detectRuntime, type Runtime } from "@vipengele/ts-core-common/runtime";
import { Scope } from "@vipengele/ts-core-common/scope";
import { filter, Order } from "./filter";

const CORRELATION_ID_HEADER = "x-correlation-id";
const UPSTREAM_ID_HEADER = "x-upstream-id";
const UPSTREAM_SERVICE_HEADER = "x-upstream-service";

/** The headers the filter owns: a value the request already carries under one of them is never sent. */
const OWNED_HEADERS = [CORRELATION_ID_HEADER, UPSTREAM_ID_HEADER, UPSTREAM_SERVICE_HEADER, "x-service-name"] as const;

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
 * that already carries the headers.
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
      headers.set(CORRELATION_ID_HEADER, execution.correlationId);
    }
    headers.set(UPSTREAM_ID_HEADER, execution.id);
    const service = execution.serviceName ?? Scope.resource()["service.name"];
    if (isValidServiceName(service)) {
      headers.set(UPSTREAM_SERVICE_HEADER, service);
    }
    return next(ctx);
  },
});
