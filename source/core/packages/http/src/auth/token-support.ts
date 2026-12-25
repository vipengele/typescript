import type { Scheduler } from "@vipengele/ts-core-common";
import type { HttpContext, HttpFetch } from "../context";
import { CORRELATION_HEADERS, type CorrelationHeaders } from "../correlation-filter";
import { HttpConfigError, isOAuth2TokenError, isOAuth2TokenRefusedError, OAuth2TokenError } from "../errors/http-errors";
import type { OAuth2Token, OAuth2TokenRequest, OAuth2TokenSource } from "./token";

/** How long before `expiresAt` a token counts as stale, unless an owner says otherwise. */
export const DEFAULT_REFRESH_SKEW_MS = 30_000;

/** How long one call to a token source may take, unless an owner says otherwise. */
export const DEFAULT_REFRESH_TIMEOUT_MS = 30_000;

/**
 * The `tokenUrl` of an {@link OAuth2TokenError} raised outside a source: only the source sees the
 * URL it requests, so these errors name the source instead.
 */
const TOKEN_SOURCE_LABEL = "the token source";

/** RFC 6750 section 2.1 `b64token`: the only access tokens sent, so `Headers.set` never throws on one and echoes it. */
const B64TOKEN = /^[A-Za-z0-9\-._~+/]+=*$/;

export function noop(): void {}

/** An {@link OAuth2TokenError} naming the token source, with a fixed `reason` that never carries a token. */
export const tokenError = (reason: string, options?: ErrorOptions, unreachable = false): OAuth2TokenError =>
  new OAuth2TokenError({ tokenUrl: TOKEN_SOURCE_LABEL, reason, unreachable }, options);

/** The {@link tokenError} of a deadline that ran out: `timedOut`, and without a cause. */
export const deadlineError = (reason: string): OAuth2TokenError =>
  new OAuth2TokenError({ tokenUrl: TOKEN_SOURCE_LABEL, reason, timedOut: true });

/** Fails, without the token's value, when `token`'s access token is not a `b64token`. */
export function assertBearer(token: OAuth2Token): void {
  if (!B64TOKEN.test(token.accessToken)) {
    throw tokenError("the access token is not a valid bearer token");
  }
}

/**
 * When `token` turns stale, fixed at `now`, the moment its holder first sees it:
 * `expiresAt - min(skewMs, remaining / 2)` with the remaining lifetime floored at 0, so a
 * short-lived token is not refreshed on every request and an expired one is refreshed at once. A
 * token without `expiresAt` never turns stale.
 */
export function refreshAtOf(token: OAuth2Token, now: number, skewMs: number): number {
  const { expiresAt } = token;
  if (expiresAt === undefined) {
    return Number.POSITIVE_INFINITY;
  }
  const remaining = Math.max(0, expiresAt - now);
  return expiresAt - Math.min(skewMs, remaining / 2);
}

/**
 * Calls `source.getToken`. An error passing `isOAuth2TokenError` or `isOAuth2TokenRefusedError`
 * propagates as it is, any other rejection becomes an {@link OAuth2TokenError} with that cause, and
 * a result without a string `accessToken` fails without one. That error is `unreachable` only when
 * the rejection is the very `TypeError` the request's `fetch` threw: one the source throws itself
 * says nothing about the network.
 */
export async function obtainToken(source: OAuth2TokenSource, request: OAuth2TokenRequest): Promise<OAuth2Token> {
  const fetchThrew = new Set<unknown>();
  const fetch: HttpFetch = async (input, init) => {
    try {
      return await request.fetch(input, init);
    } catch (error) {
      fetchThrew.add(error);
      throw error;
    }
  };
  let token: OAuth2Token;
  try {
    token = await source.getToken({ ...request, fetch });
  } catch (error) {
    if (isOAuth2TokenError(error) || isOAuth2TokenRefusedError(error)) {
      throw error;
    }
    throw tokenError("the token source failed", { cause: error }, error instanceof TypeError && fetchThrew.has(error));
  }
  if (typeof token?.accessToken !== "string") {
    throw tokenError("the token source returned no access token");
  }
  return token;
}

/**
 * Runs `run` on a signal aborted after `timeoutMs` on `scheduler`; the deadline aborts the signal
 * and fails with an {@link OAuth2TokenError} without a cause, carrying `timeoutReason`.
 */
export async function withDeadline<T>(
  scheduler: Scheduler,
  timeoutMs: number,
  timeoutReason: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = new AbortController();
  const deadline = new Promise<never>((_resolve, reject) => {
    scheduler.sleep(timeoutMs, timer.signal).then(() => {
      const error = deadlineError(timeoutReason);
      controller.abort(error);
      reject(error);
    }, noop);
  });
  try {
    return await Promise.race([run(controller.signal), deadline]);
  } finally {
    timer.abort();
  }
}

/**
 * Settles with `promise`, or rejects with `signal`'s reason once it aborts, whichever comes first.
 * Abandoning `promise` this way leaves it running. A signal already aborted never fires, so a
 * caller checks `signal.aborted` first.
 */
export function raceSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Checks the `source`, `refreshSkewMs` and `refreshTimeoutMs` an `owner` is given, naming `owner` in the error. */
export function validateTokenOptions(
  owner: string,
  options: { readonly source?: OAuth2TokenSource; readonly refreshSkewMs?: number; readonly refreshTimeoutMs?: number },
): void {
  const { source, refreshSkewMs, refreshTimeoutMs } = options;
  if (typeof source?.getToken !== "function") {
    throw new HttpConfigError(`${owner} needs a source with a getToken method`);
  }
  if (refreshSkewMs !== undefined && !(Number.isFinite(refreshSkewMs) && refreshSkewMs >= 0)) {
    throw new HttpConfigError(`${owner} needs a finite, non-negative refreshSkewMs, got ${String(refreshSkewMs)}`);
  }
  if (refreshTimeoutMs !== undefined && !(Number.isFinite(refreshTimeoutMs) && refreshTimeoutMs > 0)) {
    throw new HttpConfigError(`${owner} needs a finite refreshTimeoutMs above zero, got ${String(refreshTimeoutMs)}`);
  }
}

/**
 * The fetch a token request made for `ctx`'s call goes through: the call's raw fetch, sending the
 * headers the correlation filter recorded for that call in place of the request's own. Without a
 * record it is the raw fetch itself.
 *
 * It belongs to the refresh this call starts, so it is built per call and never kept. The headers go
 * on a copy of the `init` a source passes: a source may reuse one `init` or `Headers` for every
 * refresh, and one written to would carry this call's IDs into a later call's refresh.
 */
export function tokenFetch(ctx: HttpContext): HttpFetch {
  const { fetch } = ctx;
  const recorded = ctx.attributes.get(CORRELATION_HEADERS) as CorrelationHeaders | undefined;
  if (recorded === undefined) {
    return fetch;
  }
  return (input, init) => {
    const headers = new Headers(init.headers);
    for (const [name, value] of recorded) {
      if (value === null) {
        headers.delete(name);
      } else {
        headers.set(name, value);
      }
    }
    return fetch(input, { ...init, headers });
  };
}

/** Reads `response`'s body as JSON; a body that is empty, unreadable or not JSON gives `undefined`. */
export async function readJson(response: Response): Promise<unknown> {
  try {
    return JSON.parse(await response.text());
  } catch {
    // A body that is unreadable or not JSON has no usable content; the platform error can quote it.
    return undefined;
  }
}

/** What {@link parseTokenPayload} needs besides the payload. */
export type TokenPayloadContext = {
  /** The token endpoint URL a failure names. */
  readonly tokenUrl: string | URL;
  /** The status the endpoint answered with, carried by a failure when given. */
  readonly status?: number;
  /** The moment `expires_in` counts from, in epoch milliseconds. */
  readonly now: number;
  /** Whether a payload without `expires_in` fails instead of giving a token with no `expiresAt`. */
  readonly requireExpiry: boolean;
};

/**
 * Reads an OAuth2 token response. `access_token` must be a non-empty string; an absent `token_type`
 * reads as `Bearer` and any other value but `Bearer` (case-insensitively) fails; `expires_in` must
 * be a finite number above zero (a numeric string counts). Every failure is an
 * {@link OAuth2TokenError} with a fixed reason and no `cause`, since a parse error can quote the value.
 */
export function parseTokenPayload(payload: unknown, context: TokenPayloadContext): OAuth2Token {
  const { tokenUrl, status, now, requireExpiry } = context;
  const fail = (reason: string): OAuth2TokenError =>
    new OAuth2TokenError({ tokenUrl, reason, ...(status === undefined ? {} : { status }) });
  if (typeof payload !== "object" || payload === null) {
    throw fail("the response is not a JSON object");
  }
  const { access_token: accessToken, token_type: tokenType, expires_in: expiresIn } = payload as Record<string, unknown>;
  if (typeof accessToken !== "string" || accessToken === "") {
    throw fail("the response has no access_token");
  }
  if (tokenType !== undefined && (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer")) {
    throw fail("the token_type is not Bearer");
  }
  if (expiresIn === undefined) {
    if (requireExpiry) {
      throw fail("invalid expires_in");
    }
    return { accessToken };
  }
  const seconds = typeof expiresIn === "string" && expiresIn.trim() !== "" ? Number(expiresIn) : expiresIn;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    throw fail("invalid expires_in");
  }
  return { accessToken, expiresAt: now + seconds * 1000 };
}
