import { type ExecutionContext, REQUEST_ID_HEADER } from "@vipengele/ts-core-common/execution-context";
import { Logging } from "@vipengele/ts-core-observability/logger";
import { redactPath, startAccessRecord } from "./access-log";
import { createCors, createHostCheck, createOriginCheck } from "./boundary";
import { type DeclaredOperation, operationKey } from "./document";
import { isRequestRefusedError, RequestRefusedError } from "./errors";
import type { HttpResponse, MatchedOperation } from "./handler";
import { createHealthStage, HEALTH_PATHS } from "./health/health";
import { forbidsBody, isFinalStatus, problemResponse } from "./problem";
import { createRequestContext, entryPointOf } from "./request-context";
import { createRequestCheck } from "./request-shape";
import { createResponseCheck, isResponseRefusedError } from "./response-shape";
import { createMatcher, type Match } from "./routing/matcher";
import { decodePath, isEscapedWell, pathOfTarget, queryOfTarget } from "./routing/target";
import { createAccess, isOpen } from "./security/access";
import type { ServerDefinition } from "./server";

/** A request as a host received it. */
export type ServerRequest = {
  readonly method: string;
  /** The request target as sent: a path and query, an absolute URL, or `*`. */
  readonly target: string;
  /**
   * The headers as sent. The host of a request is checked by `Host` unless `target` is an absolute URL, so a host
   * that receives it elsewhere, as HTTP/2 does in `:authority`, sets `Host` to it.
   */
  readonly headers: Headers;
  /** The body as it arrives, when there is one. */
  readonly body?: ReadableStream<Uint8Array> | null;
  /** Keeps `work` alive after the request ends, for a host that can end a request early. */
  readonly waitUntil?: (work: Promise<unknown>) => void;
};

/**
 * Returns what answers the requests of a server: the stages a request goes through, in their order.
 * The answer rejects only when `Tracing.startSpan` or `RequestSpan.end` throws.
 */
export function createPipeline(definition: ServerDefinition): (request: ServerRequest) => Promise<Response> {
  const match = createMatcher(definition.operations);
  const checkRequest = createRequestCheck(definition);
  const checkResponse = createResponseCheck(definition);
  const logger = definition.logger ?? Logging.logger("vipengele.httpserver");
  const health = createHealthStage({ liveness: definition.liveness, readiness: definition.readiness, logger });
  const access = createAccess(definition, logger);
  const checkHost = createHostCheck(definition.allowedHosts);
  const checkOrigin = createOriginCheck(definition.allowedOrigins);
  const cors = createCors(definition.cors, definition.allowedOrigins);
  /** What answers a request, and whether it gets the server's `Cache-Control` when it has none of its own. */
  type Answer = { readonly response: Response; readonly shareable: boolean };
  // Said by the first request: building a server draws no ID, which a record needs.
  let unsaid = access.closed;

  async function serve(
    context: ExecutionContext,
    method: string,
    path: string,
    found: Match | undefined,
    { target, headers, body, waitUntil }: ServerRequest,
  ): Promise<Answer> {
    checkHost({ target, headers });
    checkOrigin(headers);
    // Ahead of everything that reads the path or asks for credentials, which a preflight never carries.
    const preflight = cors.preflight({ method, headers });
    if (preflight !== undefined) {
      return { response: preflight, shareable: false };
    }
    harden(path);
    // The health stage, ahead of authentication: a probe needs no credentials.
    if (HEALTH_PATHS.has(path)) {
      return { response: await health({ context, method, path, waitUntil }), shareable: false };
    }
    // Ahead of routing, so that only an authenticated caller learns that a path or method is undeclared.
    const principal = await access.authenticate(context, found?.operation, { method, target, headers });
    const { operation, params } = declared(found);
    const matched: MatchedOperation = {
      id: operation.id,
      method: operation.method,
      path: operation.template.path,
      security: operation.security,
      examples: operation.examples,
    };
    await access.authorize(context, principal, matched);
    // After authorization, so that the body of a refused caller is not read.
    const values = await checkRequest(operation, { path: params, query: queryOfTarget(target), headers, body });
    const handler = definition.handlers.get(operationKey(operation.method, operation.template.path)) ?? definition.catchAll;
    // `build` has seen to it that an operation without a handler has a catchAll.
    const result = toResponse(await (handler as NonNullable<typeof handler>)(context, { ...values, operation: matched }));
    const response = await checkResponse(operation, result);
    // A shared cache may give a stored response to any caller, and go on serving a stored error after its cause has
    // passed, so only an open operation's answer with a status below 400 gets the server's value.
    return { response, shareable: isOpen(operation) && response.status < 400 };
  }

  /**
   * `response` as it is sent: carrying the Request ID and the headers every response has, and without its body for
   * a HEAD request. One without a `Cache-Control` gets `cacheControl`. It is a copy, since the headers of a Response can be immutable and one Response can answer many
   * requests. It throws for a Response that cannot be copied: of a status no response is built with, such as that
   * of `Response.error()`, or with a body already read.
   */
  function outgoing(response: Response, { method, headers }: ServerRequest, requestId: string, cacheControl = "no-store"): Response {
    let { body } = response;
    if (method === "HEAD") {
      // A body a handler has locked cannot be cancelled, and is the handler's to end.
      body?.cancel().catch(() => undefined);
      body = null;
    }
    const sent = new Response(body, response);
    sent.headers.set(REQUEST_ID_HEADER, requestId);
    sent.headers.set("X-Content-Type-Options", "nosniff");
    if (!sent.headers.has("Cache-Control")) {
      sent.headers.set("Cache-Control", cacheControl);
    }
    cors.mark(sent.headers, headers);
    return sent;
  }

  return async (sent) => {
    const { method, target, headers } = sent;
    const record = startAccessRecord(logger);
    const path = pathOfTarget(target);
    const found = match(method, path);
    const instance = decodePath(path);
    const { context: received, requestId } = createRequestContext(headers, entryPointOf(path, found?.operation));
    const span = HEALTH_PATHS.has(path)
      ? undefined
      : definition.tracing?.startSpan(received, { method, path: redactPath(instance), route: found?.operation?.template.path, headers });
    // What is written and called from here on carries the trace.
    const context = span?.context ?? received;
    if (unsaid) {
      unsaid = false;
      logger.warn(context, "every request to a secured operation is answered 401: the server needs an authenticator and an authorizer");
    }

    const answer = () => serve(context, method, path, found, sent);
    let response: Response;
    let failure: unknown;
    try {
      const answered = await (span === undefined ? answer() : span.run(answer));
      response = outgoing(answered.response, sent, requestId, answered.shareable ? definition.cacheControl : undefined);
    } catch (thrown) {
      const refused = isRequestRefusedError(thrown);
      const refusal = refused ? thrown : new RequestRefusedError({ status: 500, code: "internal_error", message: "internal server error" });
      if (isResponseRefusedError(thrown)) {
        failure = thrown;
        logger.error(context, "http response refused", undefined, {
          method,
          path: redactPath(instance),
          operation_id: found?.operation?.id,
          keyword: thrown.keyword,
          location: thrown.location,
        });
      } else if (!refused || (thrown.cause !== undefined && !(isFinalStatus(thrown.status) && thrown.status < 500))) {
        // A refusal is the handler's own answer, so only the cause of a server error is news.
        failure = refused ? thrown.cause : thrown;
        logger.error(context, "http handler error", failure, {
          method,
          path: redactPath(instance),
          code: refusal.code,
        });
      }
      response = outgoing(problemResponse(refusal, instance, requestId), sent, requestId);
    }
    record(context, { method, path: instance, status: response.status });
    span?.end(response.status, failure);
    return response;
  };
}

/** The hardening stage: what a request must satisfy whatever it asks for. */
function harden(path: string): void {
  if (!isEscapedWell(path)) {
    throw new RequestRefusedError({ status: 400, code: "bad_request", message: "bad request" });
  }
}

/** The routing stage: the operation declared for the request, or a 404 or 405. */
function declared(found: Match | undefined): Match & { readonly operation: DeclaredOperation } {
  if (found === undefined) {
    throw new RequestRefusedError({ status: 404, code: "not_found", message: "not found" });
  }
  const { operation } = found;
  if (operation === undefined) {
    throw new RequestRefusedError({
      status: 405,
      code: "method_not_allowed",
      message: "method not allowed",
      headers: { Allow: found.allow.join(", ") },
    });
  }
  return { ...found, operation };
}

function toResponse(result: HttpResponse | Response): Response {
  if (result instanceof Response) {
    return result;
  }
  const { status = 200, headers, body } = result;
  if (!isFinalStatus(status)) {
    throw new RangeError(`a handler answered the status ${status}`);
  }
  const merged = new Headers(headers);
  if (body === undefined || forbidsBody(status)) {
    return new Response(null, { status, headers: merged });
  }
  if (!merged.has("Content-Type")) {
    merged.set("Content-Type", "application/json");
  }
  return new Response(JSON.stringify(body), { status, headers: merged });
}
