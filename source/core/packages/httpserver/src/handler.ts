import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import type { DeclaredExample, SecurityRequirement } from "./document";

/** The parts of a request a handler names a type for, under the names openapi-typescript gives them. */
export type RequestShape = {
  readonly path?: unknown;
  readonly query?: unknown;
  readonly header?: unknown;
  readonly cookie?: unknown;
  readonly body?: unknown;
};

/** The shape of a request whose handler names none: parameters by the names their document gives them. */
export type AnyRequestShape = {
  readonly path?: Readonly<Record<string, unknown>>;
  readonly query?: Readonly<Record<string, unknown>>;
  readonly header?: Readonly<Record<string, unknown>>;
  readonly cookie?: Readonly<Record<string, unknown>>;
  readonly body?: unknown;
};

/** What a document declares of the operation a request matched. Every request of it shares this, so it is not to be changed. */
export type MatchedOperation = {
  /** The operationId, when there is one. */
  readonly id: string | undefined;
  /** The method of the document, in upper case: a `HEAD` request served by a `GET` operation has `GET`. */
  readonly method: string;
  /** The path as the document writes it, its parameters in braces. */
  readonly path: string;
  /** The alternatives in effect, each the scopes needed by the name of their security scheme. */
  readonly security: readonly SecurityRequirement[];
  /** The examples of the response bodies, ordered by status, media type and name. */
  readonly examples: readonly DeclaredExample[];
};

/** A request as its handler receives it. */
export type HttpRequest<T extends RequestShape = AnyRequestShape> = {
  readonly path: T["path"];
  readonly query: T["query"];
  readonly header: T["header"];
  readonly cookie: T["cookie"];
  readonly body: T["body"];
  readonly operation: MatchedOperation;
};

/** What a handler answers, unless it answers a `Response` itself. */
export type HttpResponse<R = unknown> = {
  /** 200 when absent. */
  readonly status?: number;
  readonly headers?: HeadersInit;
  /** Sent as JSON; no body when absent. */
  readonly body?: R;
};

/**
 * Serves an operation. It refuses a request by throwing a `RequestRefusedError`; whatever else it
 * throws is answered 500.
 */
export type Handler<T extends RequestShape = AnyRequestShape, R = unknown> = (
  ctx: ExecutionContext,
  request: HttpRequest<T>,
) => Promise<HttpResponse<R> | Response>;
