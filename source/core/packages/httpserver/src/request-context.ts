import {
  CORRELATION_ID_HEADER,
  ExecutionContext,
  isValidCorrelationId,
  REQUEST_ID_HEADER,
  requestIdKey,
  UPSTREAM_ID_HEADER,
  UPSTREAM_SERVICE_HEADER,
} from "@vipengele/ts-core-common/execution-context";
import type { DeclaredOperation } from "./document";

const HEALTH_PATHS: ReadonlySet<string> = new Set(["/livez", "/readyz"]);

/** What the context of a request runs as: the health check, the operation it matched, or neither. */
export function entryPointOf(path: string, operation: DeclaredOperation | undefined): string {
  if (HEALTH_PATHS.has(path)) {
    return "http.health";
  }
  if (operation === undefined) {
    return "http.unmatched";
  }
  return operation.id || `${operation.method} ${operation.template.path}`;
}

/**
 * The execution context and the Request ID of one request: a Unit of Work continuing what the caller
 * sent of its own. Any client can send these headers, so they are labels that never decide access. An
 * invalid value is ignored, a repeated header included, since `Headers` joins its values with a comma.
 */
export function createRequestContext(headers: Headers, entryPoint: string): { context: ExecutionContext; requestId: string } {
  const sent = (name: string): string | undefined => headers.get(name) ?? undefined;
  const context = ExecutionContext.root().continueFrom(
    {
      correlationId: sent(CORRELATION_ID_HEADER),
      upstreamId: sent(UPSTREAM_ID_HEADER),
      upstreamService: sent(UPSTREAM_SERVICE_HEADER),
    },
    entryPoint,
  );
  const inbound = sent(REQUEST_ID_HEADER);
  const requestId = isValidCorrelationId(inbound) ? inbound : newRequestId();
  context.set(requestIdKey, requestId);
  return { context, requestId };
}

/** 32 random lowercase hexadecimal characters. */
function newRequestId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
