import { type AttributesInput, type Clock, systemClock } from "@vipengele/ts-core-common";
import { isValidCorrelationId, REQUEST_ID_HEADER } from "@vipengele/ts-core-common/execution-context";
import { type Logger, Logging } from "@vipengele/ts-core-observability/logger";
import {
  composePolicies,
  type RedactionPolicy,
  type RedactStringOptions,
  redactHeaders,
  redactUrl,
  redactUrlsInText,
  secretKeys,
} from "@vipengele/ts-core-redaction";
import {
  isBulkheadFullError,
  isCircuitOpenError,
  isOperationTimeoutError,
  isRateLimitExceededError,
} from "@vipengele/ts-core-resilience/errors";
import type { HttpContext } from "../context";
import { type DispatchRecord, readDispatchRecord } from "../dispatch-record";
import { isOAuth2SignedOutError, isOAuth2TokenError, isOAuth2TokenRefusedError } from "../errors/http-errors";
import { type Filter, filter, Order } from "../filter";
import { bodyAttributes, bodyRedaction, type CapturedBody, captureResponseBody, requestBodyAttributes } from "./bodies";

/** Options for {@link loggingFilter}. */
export type LoggingFilterOptions = {
  /** The Logger every record is written through. Defaults to `Logging.logger("vipengele.http")`. */
  readonly logger?: Logger;
  /** The clock `http.elapsed` is measured on. Defaults to `systemClock`. */
  readonly clock?: Clock;
  /** Whether a record carries the redacted request and response headers. Defaults to `false`. */
  readonly headers?: boolean;
  /**
   * Whether a record carries the redacted request and response bodies, or their sizes. Defaults to
   * `false`, when no body is read. With `true`, a call whose response has a JSON or form body waits
   * for that body, at most one second, before it resolves. See {@link loggingFilter}.
   */
  readonly bodies?: boolean;
  /**
   * How every URL, header and body is redacted. `policy` is added to `secretKeys`, never in place of it, so
   * a key it lists is redacted alongside the defaults. `except` is policy-wide once composed, so an
   * `except` in `policy` also exempts a `secretKeys` key it matches: a deliberate opt-out.
   * The same `except` exempts a matching key in a body. The Logger's own redaction still applies
   * after the filter's, so a key both redact needs the exemption in both.
   *
   * URLs and headers are redacted by `keys` and `except` alone: `detectors` are ignored there, so a
   * sensitive query parameter or header has to be matched by name in `keys`. Bodies are also scanned
   * by `detectors`, added to `valueDetectors`.
   */
  readonly redaction?: { readonly policy?: RedactionPolicy };
};

const MESSAGE = "http request";
const NOT_SENT_MESSAGE = "http request not sent";

/** The options every single URL is redacted with. */
type UrlRedaction = RedactStringOptions & { readonly policy: RedactionPolicy };

/** A redacted `Headers` as a record of lower-cased name to value, repeated names joined as `Headers.get` joins them. */
function headerRecord(headers: Headers, policy: RedactionPolicy): Record<string, string> {
  const record: Record<string, string> = {};
  for (const [name, value] of redactHeaders(headers, { policy })) {
    const held = record[name];
    record[name] = held === undefined ? value : `${held}, ${value}`;
  }
  return record;
}

/**
 * The type, code and message of a thrown value, with every raw URL in `rawUrls` replaced by its
 * `redactUrl` form in the message and every other URL in it redacted by `redactUrlsInText`, which
 * cuts the message once, after every pass. Read structurally, so a `DOMException` or an error from another realm
 * is described like an `Error`; a value with no string `message` is described through `String`, or
 * by its type when that conversion throws.
 */
function describeThrown(error: unknown, rawUrls: readonly string[], redaction: UrlRedaction): AttributesInput {
  const fields = (typeof error === "object" && error !== null ? error : {}) as { name?: unknown; code?: unknown; message?: unknown };
  let message: string;
  try {
    message = typeof fields.message === "string" ? fields.message : String(error);
  } catch {
    message = `a value of type ${typeof error}`;
  }
  for (const raw of rawUrls) {
    message = message.replaceAll(raw, redactUrl(raw, redaction));
  }
  return {
    "error.type": typeof fields.name === "string" ? fields.name : typeof error,
    ...(typeof fields.code === "string" ? { "error.code": fields.code } : {}),
    "error.message": redactUrlsInText(message, redaction.policy),
  };
}

/** The level of a call that threw `error`; the first condition that holds decides. */
function thrownLevel(error: unknown, signal: AbortSignal | undefined, record: DispatchRecord): "info" | "warn" | "error" {
  if (signal?.aborted === true) {
    return "info";
  }
  if (isOAuth2SignedOutError(error)) {
    return error.reason === "refused" ? "error" : "info";
  }
  if (isOAuth2TokenRefusedError(error)) {
    return "error";
  }
  if (isOAuth2TokenError(error)) {
    return error.timedOut || error.unreachable ? "warn" : "error";
  }
  if (isOperationTimeoutError(error)) {
    return "warn";
  }
  if (isCircuitOpenError(error) || isRateLimitExceededError(error) || isBulkheadFullError(error)) {
    return record.sawServerError ? "error" : "warn";
  }
  // Identity tells a network failure from a TypeError a filter threw.
  return record.fetchError !== undefined && record.fetchError.thrown === error ? "warn" : "error";
}

/**
 * A filter, named `"logging"` at {@link Order.OBSERVABILITY}, that writes one record per logical call
 * through `options.logger`, under the Execution Context the send was given, once the rest of the chain
 * has returned or thrown. The message is `"http request"`, or `"http request not sent"` when `fetch`
 * was never called (a refusal, or a response served without a send).
 *
 * The level follows the final outcome, whatever earlier attempts met. A resolved response logs at
 * `info`, or at `error` from status 500. A thrown value logs at the level of the first line that holds:
 *
 * | thrown | level |
 * | --- | --- |
 * | anything, with the caller's signal (as the filter received it) aborted | `info` |
 * | `OAuth2SignedOutError` | `error` for reason `"refused"`, else `info` |
 * | `OAuth2TokenRefusedError` | `error` |
 * | `OAuth2TokenError` | `warn` when `timedOut` or `unreachable`; else `error` |
 * | `OperationTimeoutError` | `warn` |
 * | circuit open, rate limit exceeded, bulkhead full | `error` when a send of the call got a 5xx, else `warn` |
 * | the value `fetch` threw, for a request it refuses to send too | `warn` |
 * | anything else | `error` |
 *
 * The thrown value is rethrown as it is.
 *
 * The record carries `http.method`; `http.host` (the URL's host, with a port only when the URL names
 * one, never userinfo); `http.path` (no query or fragment, URLs inside it redacted); `http.status`,
 * the last status `fetch` resolved with, absent when none, and kept beside a later error;
 * `http.elapsed`, the whole call on `options.clock` in integer nanoseconds; and `http.sends`, the
 * number of `fetch` calls. A response with exactly one valid `X-Request-Id`, checked as a correlation
 * ID is, gives `downstream_request_id`, which the Logger writes at the top level of the record.
 *
 * A thrown value is never handed to the Logger as an error: a `fetch` failure quotes the whole URL,
 * userinfo and secret parameters included, and the Logger's redaction matches keys, not text inside
 * a message. The record carries `error.type` (its `name`), `error.code` (when it is a string) and
 * `error.message` with every URL in it, the request's or any other a `fetch` error quotes (a retry
 * attempt's, a redirect target), passed through `redactUrl`; no stack and no cause.
 *
 * With `headers: true` the record also carries `http.request.headers` and, when there is a response,
 * `http.response.headers`, each through `redactHeaders`. Every URL and header is redacted with
 * `secretKeys`, composed once with `options.redaction.policy` when one is given. Every URL pass runs
 * with no length or breadth limit, so no pass cuts a secret or writes a `[Truncated: N more]` marker
 * for a later pass to read; `http.path` and `error.message` are cut to 8192 UTF-16 code units, with
 * `"…[truncated]"` appended, once, after every pass. A `Response` never reaches a record.
 *
 * With `bodies: true` the record also describes each body there is, by its content
 * (`http.request.body`, `http.response.body`) or else by its size in bytes when that is known
 * (`http.request.body_size`, `http.response.body_size`), never both. Without it, no body is read.
 *
 * - Content is logged for `application/json`, any `+json` type and
 *   `application/x-www-form-urlencoded`, when the body is at most 64 KiB, is valid UTF-8, parses and
 *   redacts. It is a structured value, a form being an object of names to values with an array for a
 *   repeated name, so the Logger's depth and breadth limits apply. It is redacted with the policy
 *   above, `valueDetectors` and, in string values and keys, `redactUrlsInText`. A key is redacted as
 *   text, after the key rules match the name the body holds, and takes a `#2`, `#3` suffix when its
 *   redacted name is another's.
 * - A string value or key that carries a document is replaced whole, since no key rule sees the
 *   document's keys: one that holds a JSON key (a `"` then a `:`) or starts with `name=value`. A
 *   percent-encoded piece of any other is decoded once and replaced when that shows a document or a
 *   secret, does not decode or leaves another escape. Any other encoding, such as base64, is read as
 *   text.
 * - A body also redacts the keys that name OAuth and device-grant codes, one-time and recovery
 *   codes, PINs, card security codes and SSNs; the package README lists them under "Bodies". The
 *   exact key `code` is redacted only in an OAuth request, which the README's list of top-level
 *   markers identifies; a `code` in any other body is written unless a detector matches it.
 * - A JSON integer of 14 to 19 digits that a detector matches is redacted. A 13-digit one is not
 *   scanned, so as not to redact epoch-millisecond timestamps: a 13-digit card number sent as a
 *   number is written.
 * - A request body is the one the filter received. A stream, an async iterable, a `Blob` and
 *   `FormData` are never read, and only a `Blob` among them has a known size.
 * - A response body is read from a clone, so the caller's stays unread, and only when the Logger is
 *   enabled at the call's level; a record that sampling or a rate limit then drops has still paid for
 *   the read. The call resolves once the read ends: at the end of the body, past 64 KiB, after one
 *   second, on an abort of the caller's signal or on a read error. All but the first leave the size
 *   from `Content-Length`, absent under a `Content-Encoding`. The read changes neither the outcome
 *   nor the level, and `http.elapsed` leaves it out.
 *
 * The attributes are a thunk, so redaction and message scrubbing run only for a call the Logger's
 * level, sinks, sampling and rate limit let through.
 */
export function loggingFilter(options: LoggingFilterOptions = {}): Filter {
  const logger = options.logger ?? Logging.logger("vipengele.http");
  const clock = options.clock ?? systemClock;
  const withHeaders = options.headers === true;
  const withBodies = options.bodies === true;
  const policy = options.redaction?.policy === undefined ? secretKeys : composePolicies(secretKeys, options.redaction.policy);
  const redaction: UrlRedaction = { policy, maxStringLength: Number.POSITIVE_INFINITY, maxBreadth: Number.POSITIVE_INFINITY };
  const forBodies = bodyRedaction(policy);

  return filter({
    name: "logging",
    order: Order.OBSERVABILITY,
    async handle(ctx: HttpContext, next) {
      const { request } = ctx;
      const href = request.url.href;
      const signal = request.signal;
      const requestBody = request.body;
      const requestType = request.headers.get("content-type");
      const started = clock();
      let response: Response | undefined;
      let thrown = false;
      let error: unknown;
      try {
        response = await next(ctx);
        return response;
      } catch (caught) {
        thrown = true;
        error = caught;
        throw caught;
      } finally {
        const elapsed = Math.round((clock() - started) * 1e6);
        const record = readDispatchRecord(ctx.attributes);
        const message = record.fetchCount === 0 ? NOT_SENT_MESSAGE : MESSAGE;
        const level = thrown ? thrownLevel(error, signal, record) : (response as Response).status >= 500 ? "error" : "info";
        let responseBody: CapturedBody = {};
        if (withBodies && response !== undefined && logger.enabled(level)) {
          responseBody = await captureResponseBody(response, signal);
        }
        const attributes = (): AttributesInput => {
          const { host, pathname } = new URL(href);
          const requestId = response?.headers.get(REQUEST_ID_HEADER);
          return {
            "http.method": request.method,
            "http.host": host,
            "http.path": redactUrlsInText(pathname, policy),
            ...(record.lastStatus === undefined ? {} : { "http.status": record.lastStatus }),
            "http.elapsed": elapsed,
            "http.sends": record.fetchCount,
            ...(isValidCorrelationId(requestId) ? { downstream_request_id: requestId } : {}),
            ...(withHeaders ? { "http.request.headers": headerRecord(request.headers, policy) } : {}),
            ...(withHeaders && response !== undefined ? { "http.response.headers": headerRecord(response.headers, policy) } : {}),
            ...(withBodies ? requestBodyAttributes(requestBody, requestType, forBodies) : {}),
            ...(withBodies && response !== undefined
              ? bodyAttributes("http.response.body", responseBody, response.headers.get("content-type"), forBodies)
              : {}),
            ...(thrown ? describeThrown(error, [href, request.url.href], redaction) : {}),
          };
        };
        if (level === "info") {
          logger.info(ctx.execution, message, attributes);
        } else {
          logger[level](ctx.execution, message, undefined, attributes);
        }
      }
    },
  });
}
