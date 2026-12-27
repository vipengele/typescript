import { VipengeleError } from "@vipengele/ts-core-common";

/** The `code` every {@link OpenApiRequestError} carries. */
const OPENAPI_REQUEST_ERROR_CODE = "openapi-client.request";

/** The `code` every {@link OpenApiUnexpectedAnswerError} carries. */
const OPENAPI_UNEXPECTED_ANSWER_ERROR_CODE = "openapi-client.unexpected-answer";

/** What an {@link OpenApiRequestError} reports. It holds no parameter value. */
export type OpenApiRequestErrorDetails = {
  /** The request method. */
  readonly method: string;
  /** The path template, such as `/things/{id}`, never the filled path. */
  readonly path: string;
  /** Where the parameter at fault is written. */
  readonly location: "path" | "query" | "header";
  /** The parameter's name. */
  readonly parameter: string;
};

/**
 * Raised when a request cannot be written, before anything is sent. It takes no `cause`: an
 * engine's encoding error quotes the value.
 */
export class OpenApiRequestError extends VipengeleError {
  readonly code = OPENAPI_REQUEST_ERROR_CODE;

  /** The request method. */
  readonly method: string;

  /** The path template. */
  readonly path: string;

  /** Where the parameter at fault is written. */
  readonly location: OpenApiRequestErrorDetails["location"];

  /** The parameter's name. */
  readonly parameter: string;

  constructor({ method, path, location, parameter }: OpenApiRequestErrorDetails) {
    super(`${method} ${path}: cannot write the ${location} parameter "${parameter}"`);
    this.method = method;
    this.path = path;
    this.location = location;
    this.parameter = parameter;
  }
}

/** What an {@link OpenApiUnexpectedAnswerError} reports about the answer. */
export type OpenApiUnexpectedAnswerErrorDetails = {
  /** The response status code. */
  readonly status: number;
  /** The request method. */
  readonly method: string;
  /** The path template, such as `/things/{id}`, never the filled path. */
  readonly path: string;
  /** What about the answer is unexpected: its status, its media type or its body. */
  readonly reason: "status" | "media-type" | "body";
  /** The response headers. */
  readonly headers: Headers;
  /** The parsed `application/problem+json` object, when the answer holds one. */
  readonly problem?: Readonly<Record<string, unknown>> | undefined;
};

/**
 * Raised when an answer is not one the call returns. `problem` and `headers` come from the server,
 * so both are non-enumerable and neither is part of the message: logging or serializing the error
 * writes none of them. It takes no `cause`: a JSON parse error quotes the body.
 */
export class OpenApiUnexpectedAnswerError extends VipengeleError {
  readonly code = OPENAPI_UNEXPECTED_ANSWER_ERROR_CODE;

  /** The response status code. */
  readonly status: number;

  /** The request method. */
  readonly method: string;

  /** The path template. */
  readonly path: string;

  /** What about the answer is unexpected. */
  readonly reason: OpenApiUnexpectedAnswerErrorDetails["reason"];

  /** The problem object as the server sent it; nothing has checked its members. */
  declare readonly problem: Readonly<Record<string, unknown>> | undefined;

  /** The response headers. */
  declare readonly headers: Headers;

  constructor({ status, method, path, reason, headers, problem }: OpenApiUnexpectedAnswerErrorDetails) {
    super(`${method} ${path} → ${status}: unexpected ${reason}`);
    this.status = status;
    this.method = method;
    this.path = path;
    this.reason = reason;
    Object.defineProperty(this, "problem", { value: problem });
    Object.defineProperty(this, "headers", { value: headers });
  }
}

/** Narrows `value` to an {@link OpenApiRequestError}; matches on `code`, not class identity. */
export function isOpenApiRequestError(value: unknown): value is OpenApiRequestError {
  return value instanceof Error && (value as Partial<VipengeleError>).code === OPENAPI_REQUEST_ERROR_CODE;
}

/** Narrows `value` to an {@link OpenApiUnexpectedAnswerError}; matches on `code`, not class identity. */
export function isOpenApiUnexpectedAnswerError(value: unknown): value is OpenApiUnexpectedAnswerError {
  return value instanceof Error && (value as Partial<VipengeleError>).code === OPENAPI_UNEXPECTED_ANSWER_ERROR_CODE;
}
