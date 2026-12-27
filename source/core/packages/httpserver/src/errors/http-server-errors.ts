import { VipengeleError } from "@vipengele/ts-core-common";

/** The `code` every {@link HttpServerStartupError} carries. */
export const HTTP_SERVER_STARTUP_ERROR_CODE = "httpserver.startup";

/** The `code` every {@link HttpServerConfigError} carries. */
export const HTTP_SERVER_CONFIG_ERROR_CODE = "httpserver.config";

/**
 * What is wrong with the documents, or with the handlers registered for them:
 *
 * - `invalid_document`: a document that is not valid OpenAPI 3.1.
 * - `duplicate_operation`: a method and path that two documents declare. The names of path parameters do not tell paths apart.
 * - `dynamic_ref`: a use of `$dynamicRef`.
 * - `external_ref`: a `$ref` that leaves its document.
 * - `reserved_path`: a declaration of `/livez` or `/readyz`.
 * - `missing_handler`: a declared operation without a handler, with no `catchAll`.
 * - `unknown_operation`: a handler naming no declared operation.
 * - `duplicate_handler`: a second handler for one operation.
 */
export type StartupProblemKind =
  | "invalid_document"
  | "duplicate_operation"
  | "dynamic_ref"
  | "external_ref"
  | "reserved_path"
  | "missing_handler"
  | "unknown_operation"
  | "duplicate_handler";

/** One reason the server cannot start. */
export type StartupProblem = {
  readonly kind: StartupProblemKind;
  /** The index of the document at fault, or `undefined` when the fault is in none, as for a handler naming no operation. */
  readonly document: number | undefined;
  /** The JSON Pointer of the fault within the document; empty for the whole document and for a problem in none. */
  readonly pointer: string;
  readonly message: string;
};

/** Raised when the documents and the handlers cannot be served, with every reason why. */
export class HttpServerStartupError extends VipengeleError {
  readonly code = HTTP_SERVER_STARTUP_ERROR_CODE;

  readonly problems: readonly StartupProblem[];

  constructor(problems: readonly StartupProblem[], options?: ErrorOptions) {
    super([`the server cannot start: ${problems.length} problem(s)`, ...problems.map(describe)].join("\n- "), options);
    this.problems = [...problems];
  }
}

function describe({ kind, document, pointer, message }: StartupProblem): string {
  if (document === undefined) {
    return `${kind}: ${message}`;
  }
  return `document ${document}${pointer === "" ? "" : ` at ${pointer}`}: ${kind}: ${message}`;
}

/** Raised when the server's builder is misused. */
export class HttpServerConfigError extends VipengeleError {
  readonly code = HTTP_SERVER_CONFIG_ERROR_CODE;
}

/** Narrows `value` to an {@link HttpServerStartupError}; matches on `code`, not class identity. */
export function isHttpServerStartupError(value: unknown): value is HttpServerStartupError {
  return value instanceof Error && (value as Partial<VipengeleError>).code === HTTP_SERVER_STARTUP_ERROR_CODE;
}

/** Narrows `value` to an {@link HttpServerConfigError}; matches on `code`, not class identity. */
export function isHttpServerConfigError(value: unknown): value is HttpServerConfigError {
  return value instanceof Error && (value as Partial<VipengeleError>).code === HTTP_SERVER_CONFIG_ERROR_CODE;
}
