import { type AttributesInput, type Clock, systemClock } from "@vipengele/ts-core-common";
import { isValidCorrelationId } from "@vipengele/ts-core-common/execution-context";
import { type Logger, Logging } from "@vipengele/ts-core-observability/logger";
import {
  composePolicies,
  type RedactionPolicy,
  type RedactStringOptions,
  redactHeaders,
  redactUrl,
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
   */
  readonly redaction?: { readonly policy?: RedactionPolicy };
};

const MESSAGE = "http request";

const SCHEME_CHARACTER = /[A-Za-z0-9+.-]/;

const ASCII_LETTER = /[A-Za-z]/;

/** A character that ends a URL in text. `(`, `)` and `'` do not: URL serialisation leaves them unencoded in userinfo and the query. */
const URL_TERMINATOR = /[\s"<>]/;

const SENTENCE_PUNCTUATION = ".,;:!";

/** UTF-16 code units of `url.full` and `error.message` kept before {@link cut} suffixes them; the redaction package's default string length. */
const MAX_LENGTH = 8192;

/**
 * `value` cut to {@link MAX_LENGTH} UTF-16 code units with `"…[truncated]"` appended, as the redaction
 * package cuts a string. The cut can split a surrogate pair, leaving a lone high surrogate before the suffix.
 */
function cut(value: string): string {
  return value.length > MAX_LENGTH ? `${value.slice(0, MAX_LENGTH)}…[truncated]` : value;
}

/**
 * `message` with every URL-shaped run — a scheme starting with a letter, `://`, then everything up to
 * whitespace, `"`, `<` or `>`, or, when `cutAtNextScheme` is set, up to the scheme of the next
 * `scheme://` — passed through `redactUrl`. Trailing sentence punctuation, a `)` with no `(` to close
 * and a `'` with no `'` to pair stay outside the URL. One linear scan: every character is walked a
 * bounded number of times, so a long message cannot stall the caller.
 */
function redactUrlRuns(message: string, cutAtNextScheme: boolean, redaction: RedactStringOptions): string {
  const pieces: string[] = [];
  let copied = 0;
  let scanned = 0;
  for (let separator = message.indexOf("://"); separator !== -1; separator = message.indexOf("://", scanned)) {
    let start = separator;
    while (start > scanned && SCHEME_CHARACTER.test(message.charAt(start - 1))) {
      start--;
    }
    while (start < separator && !ASCII_LETTER.test(message.charAt(start))) {
      start++;
    }
    if (start === separator) {
      scanned = separator + 3;
      continue;
    }
    const next = cutAtNextScheme ? message.indexOf("://", separator + 3) : -1;
    const limit = next === -1 ? message.length : next;
    let end = separator + 3;
    let opens = 0;
    let closes = 0;
    let quotes = 0;
    for (; end < limit && !URL_TERMINATOR.test(message.charAt(end)); end++) {
      const character = message.charAt(end);
      opens += character === "(" ? 1 : 0;
      closes += character === ")" ? 1 : 0;
      quotes += character === "'" ? 1 : 0;
    }
    if (next !== -1 && end === next) {
      while (end > separator + 3 && SCHEME_CHARACTER.test(message.charAt(end - 1))) {
        end--;
      }
    }
    let urlEnd = end;
    while (urlEnd > separator + 3) {
      const character = message.charAt(urlEnd - 1);
      if (character === ")" && closes > opens) {
        closes--;
      } else if (character === "'" && quotes % 2 === 1) {
        quotes--;
      } else if (!SENTENCE_PUNCTUATION.includes(character)) {
        break;
      }
      urlEnd--;
    }
    pieces.push(message.slice(copied, start), redactUrl(message.slice(start, urlEnd), redaction));
    copied = urlEnd;
    scanned = end;
  }
  pieces.push(message.slice(copied));
  return pieces.join("");
}

/**
 * `message` with every URL in it passed through `redactUrl`, read two ways: each run whole, which
 * catches a query parameter after a nested URL and a `://` inside a query value or a password, then
 * each run cut at the next `scheme://`, which catches the userinfo of a nested or glued URL. A secret
 * either reading finds is replaced; `[REDACTED]` holds no `://`, so the second reading finds no URL the
 * first one made. A nested URL in a query value whose own password holds an unencoded `://` can still
 * leak, as can a nested URL that is percent-encoded in a query value (it holds no `://`), and text glued
 * before a URL with no path can be redacted with it.
 */
function redactUrlsInText(message: string, redaction: RedactStringOptions): string {
  return redactUrlRuns(redactUrlRuns(message, false, redaction), true, redaction);
}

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
 * `redactUrl` form in the message and every other URL in it passed through `redactUrl` by
 * {@link redactUrlsInText}. Read structurally, so a `DOMException` or an error from another realm
 * is described like an `Error`; a value with no string `message` is described through `String`, or
 * by its type when that conversion throws. The message is cut by {@link cut} once, after every pass.
 */
function describeThrown(error: unknown, rawUrls: readonly string[], redaction: RedactStringOptions): AttributesInput {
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
    "error.message": cut(redactUrlsInText(message, redaction)),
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
  const redaction: RedactStringOptions = { policy, maxStringLength: Number.POSITIVE_INFINITY, maxBreadth: Number.POSITIVE_INFINITY };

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
          const url = cut(redactUrlsInText(redactUrl(href, redaction), redaction));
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
