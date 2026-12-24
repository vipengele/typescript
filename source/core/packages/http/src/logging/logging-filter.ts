import { type AttributesInput, type Clock, systemClock } from "@vipengele/ts-core-common";
import { isValidCorrelationId } from "@vipengele/ts-core-common/execution-context";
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
import type { HttpContext } from "../context";
import { type Filter, filter, Order } from "../filter";
import { HttpResilienceAttributes } from "../resilience/predicates";

/** Options for {@link loggingFilter}. */
export type LoggingFilterOptions = {
  /** The Logger every record is written through. Defaults to `Logging.logger("vipengele.http")`. */
  readonly logger?: Logger;
  /** The clock `http.duration_ms` is measured on. Defaults to `systemClock`. */
  readonly clock?: Clock;
  /** Whether a record carries the redacted request and response headers. Defaults to `false`. */
  readonly headers?: boolean;
  /**
   * How every URL and header is redacted. `policy` is added to `secretKeys`, never in place of it, so
   * a key it lists is redacted alongside the defaults. `except` is policy-wide once composed, so an
   * `except` in `policy` also exempts a `secretKeys` key it matches: a deliberate opt-out.
   * Only `keys` and `except` apply: `detectors` are ignored, so a sensitive query parameter or header
   * has to be matched by name in `keys`.
   */
  readonly redaction?: { readonly policy?: RedactionPolicy };
};

const MESSAGE = "http request";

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

/**
 * A filter, named `"logging"` at {@link Order.OBSERVABILITY}, that writes one record, `"http request"`,
 * per logical call through `options.logger`, under the Execution Context the send was given, once the rest of the chain has returned or thrown.
 *
 * The record carries `http.request.method`, `url.full` (the URL redacted like a URL in a message, as a string),
 * `http.response.status_code` (absent when the call threw), `http.duration_ms` on `options.clock`,
 * `http.attempts` (the retry filter's count under `HttpResilienceAttributes.attempts`, else the
 * context's `attempt`) and `http.circuit_state` (the circuit breaker filter's state, absent without
 * one). A response with exactly one valid `X-Request-Id`, checked as a correlation ID is, gives
 * `downstream_request_id`, which the Logger writes at the top level of the record. A status below 400 logs at `info`, a 4xx at `warn`, a 5xx at `error`. A throw logs at `error`,
 * or at `warn` when the caller's own signal, as the filter received it, has aborted, and the thrown
 * value is rethrown as it is.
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
 * for a later pass to read; `url.full` and `error.message` are cut to 8192 UTF-16 code units, with
 * `"…[truncated]"` appended, once, after every pass. A body or a `Response` never reaches a record,
 * and the response body is never read or cloned.
 *
 * The attributes are a thunk, so redaction and message scrubbing run only for a call the Logger's
 * level, sinks, sampling and rate limit let through.
 */
export function loggingFilter(options: LoggingFilterOptions = {}): Filter {
  const logger = options.logger ?? Logging.logger("vipengele.http");
  const clock = options.clock ?? systemClock;
  const withHeaders = options.headers === true;
  const policy = options.redaction?.policy === undefined ? secretKeys : composePolicies(secretKeys, options.redaction.policy);
  const redaction: UrlRedaction = { policy, maxStringLength: Number.POSITIVE_INFINITY, maxBreadth: Number.POSITIVE_INFINITY };

  return filter({
    name: "logging",
    order: Order.OBSERVABILITY,
    async handle(ctx: HttpContext, next) {
      const { request } = ctx;
      const href = request.url.href;
      const signal = request.signal;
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
        const duration = clock() - started;
        const attributes = (): AttributesInput => {
          const url = redactUrlsInText(redactUrl(href, redaction), policy);
          const attempts = ctx.attributes.get(HttpResilienceAttributes.attempts);
          const requestId = response?.headers.get("x-request-id");
          const circuitState = ctx.attributes.get(HttpResilienceAttributes.circuitState);
          return {
            "http.request.method": request.method,
            "url.full": url,
            ...(response === undefined ? {} : { "http.response.status_code": response.status }),
            "http.duration_ms": duration,
            "http.attempts": typeof attempts === "number" ? attempts : ctx.attempt,
            ...(circuitState === undefined ? {} : { "http.circuit_state": circuitState }),
            ...(isValidCorrelationId(requestId) ? { downstream_request_id: requestId } : {}),
            ...(withHeaders ? { "http.request.headers": headerRecord(request.headers, policy) } : {}),
            ...(withHeaders && response !== undefined ? { "http.response.headers": headerRecord(response.headers, policy) } : {}),
            ...(thrown ? describeThrown(error, [href, request.url.href], redaction) : {}),
          };
        };
        if (thrown) {
          if (signal?.aborted === true) {
            logger.warn(ctx.execution, MESSAGE, undefined, attributes);
          } else {
            logger.error(ctx.execution, MESSAGE, undefined, attributes);
          }
        } else {
          const status = (response as Response).status;
          if (status >= 500) {
            logger.error(ctx.execution, MESSAGE, undefined, attributes);
          } else if (status >= 400) {
            logger.warn(ctx.execution, MESSAGE, undefined, attributes);
          } else {
            logger.info(ctx.execution, MESSAGE, attributes);
          }
        }
      }
    },
  });
}
