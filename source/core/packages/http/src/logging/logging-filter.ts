import { type AttributesInput, type Clock, systemClock } from "@vipengele/ts-core-common";
import { type Logger, Logging } from "@vipengele/ts-core-observability/logger";
import { redactHeaders, redactUrl } from "@vipengele/ts-core-redaction";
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
};

const MESSAGE = "http request";

const TRAILING_PUNCTUATION = /[.,;:!]+$/;

/** A URL-shaped run of text: a scheme, `://`, then everything up to whitespace, a quote, an angle bracket or a parenthesis. */
const URL_IN_TEXT = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>()]+/gi;

/** A redacted `Headers` as a record of lower-cased name to value, repeated names joined as `Headers.get` joins them. */
function headerRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  for (const [name, value] of redactHeaders(headers)) {
    const held = record[name];
    record[name] = held === undefined ? value : `${held}, ${value}`;
  }
  return record;
}

/**
 * The type, code and message of a thrown value, with every raw URL in `rawUrls` replaced by its
 * `redactUrl` form in the message and every other URL-shaped substring passed through `redactUrl`, its
 * trailing sentence punctuation kept outside the URL. Read structurally, so a `DOMException` or an error from another realm
 * is described like an `Error`; a value with no string `message` is described through `String`, or
 * by its type when that conversion throws.
 */
function describeThrown(error: unknown, rawUrls: readonly string[]): AttributesInput {
  const fields = (typeof error === "object" && error !== null ? error : {}) as { name?: unknown; code?: unknown; message?: unknown };
  let message: string;
  try {
    message = typeof fields.message === "string" ? fields.message : String(error);
  } catch {
    message = `a value of type ${typeof error}`;
  }
  for (const raw of rawUrls) {
    message = message.replaceAll(raw, redactUrl(raw));
  }
  message = message.replace(URL_IN_TEXT, (match) => {
    const url = match.replace(TRAILING_PUNCTUATION, "");
    return redactUrl(url) + match.slice(url.length);
  });
  return {
    "error.type": typeof fields.name === "string" ? fields.name : typeof error,
    ...(typeof fields.code === "string" ? { "error.code": fields.code } : {}),
    "error.message": message,
  };
}

/**
 * A filter, named `"logging"` at {@link Order.OBSERVABILITY}, that writes one record, `"http request"`,
 * per logical call through `options.logger`, once the rest of the chain has returned or thrown.
 *
 * The record carries `http.request.method`, `url.full` (the URL through `redactUrl`, as a string),
 * `http.response.status_code` (absent when the call threw), `http.duration_ms` on `options.clock`,
 * `http.attempts` (the retry filter's count under `HttpResilienceAttributes.attempts`, else the
 * context's `attempt`) and `http.circuit_state` (the circuit breaker filter's state, absent without
 * one). A status below 400 logs at `info`, a 4xx at `warn`, a 5xx at `error`. A throw logs at `error`,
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
 * `http.response.headers`, each through `redactHeaders`. A body or a `Response` never reaches a
 * record, and the response body is never read or cloned.
 *
 * The attributes are a thunk, so redaction and message scrubbing run only for a call the Logger's
 * level, sinks, sampling and rate limit let through.
 */
export function loggingFilter(options: LoggingFilterOptions = {}): Filter {
  const logger = options.logger ?? Logging.logger("vipengele.http");
  const clock = options.clock ?? systemClock;
  const withHeaders = options.headers === true;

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
          const url = redactUrl(href);
          const attempts = ctx.attributes.get(HttpResilienceAttributes.attempts);
          const circuitState = ctx.attributes.get(HttpResilienceAttributes.circuitState);
          return {
            "http.request.method": request.method,
            "url.full": url,
            ...(response === undefined ? {} : { "http.response.status_code": response.status }),
            "http.duration_ms": duration,
            "http.attempts": typeof attempts === "number" ? attempts : ctx.attempt,
            ...(circuitState === undefined ? {} : { "http.circuit_state": circuitState }),
            ...(withHeaders ? { "http.request.headers": headerRecord(request.headers) } : {}),
            ...(withHeaders && response !== undefined ? { "http.response.headers": headerRecord(response.headers) } : {}),
            ...(thrown ? describeThrown(error, [href, request.url.href]) : {}),
          };
        };
        if (thrown) {
          if (signal?.aborted === true) {
            logger.warn(MESSAGE, undefined, attributes);
          } else {
            logger.error(MESSAGE, undefined, attributes);
          }
        } else {
          const status = (response as Response).status;
          if (status >= 500) {
            logger.error(MESSAGE, undefined, attributes);
          } else if (status >= 400) {
            logger.warn(MESSAGE, undefined, attributes);
          } else {
            logger.info(MESSAGE, attributes);
          }
        }
      }
    },
  });
}
