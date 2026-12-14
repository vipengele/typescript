import { type Clock, type Scheduler, systemClock, systemScheduler } from "@vipengele/ts-core-common";
import type { HttpContext, HttpRequest } from "../context";
import { HttpConfigError } from "../errors/http-errors";
import { type Filter, filter, Order } from "../filter";
import type { OAuth2Token, OAuth2TokenRequest, OAuth2TokenSource, OAuth2TokenStore } from "./token";
import {
  assertBearer,
  DEFAULT_REFRESH_SKEW_MS,
  DEFAULT_REFRESH_TIMEOUT_MS,
  noop,
  obtainToken,
  raceSignal,
  refreshAtOf,
  validateTokenOptions,
  withDeadline,
} from "./token-support";

/** Options for {@link oauth2Filter}. */
export type OAuth2FilterOptions = {
  /** Acquires a token whenever the filter holds none it can use. */
  readonly source: OAuth2TokenSource;
  /** Where the token is kept; defaults to an in-memory store belonging to this filter alone. */
  readonly store?: OAuth2TokenStore;
  /** The clock `expiresAt` and the staleness check share; defaults to `systemClock`. */
  readonly clock?: Clock;
  /** The scheduler the refresh deadline waits on; defaults to `systemScheduler`. */
  readonly scheduler?: Scheduler;
  /** How long before `expiresAt` a token counts as stale, at most half its remaining lifetime. Defaults to 30 000 ms. */
  readonly refreshSkewMs?: number;
  /** How long one refresh may take before it is aborted and fails. Defaults to 30 000 ms. */
  readonly refreshTimeoutMs?: number;
  /**
   * Whether `request` gets a token. Required: the filter knows no `baseUrl` to default to, and a
   * filter that authorized every request would send the token to any absolute URL. `() => true`
   * authorizes every request explicitly.
   */
  readonly authorize: (request: HttpRequest) => boolean;
};

/**
 * Options for `HttpClientBuilder.oauth2`: {@link OAuth2FilterOptions} with `authorize` optional.
 * Without one, only a request whose URL has the client's `baseUrl` origin gets a token.
 */
export type OAuth2Options = Omit<OAuth2FilterOptions, "authorize"> & {
  readonly authorize?: OAuth2FilterOptions["authorize"];
};

function inMemoryStore(): OAuth2TokenStore {
  let held: OAuth2Token | undefined;
  return {
    get: () => held,
    set: (token) => {
      held = token;
    },
  };
}

/**
 * @internal Checks every option but `authorize`, so the builder can refuse bad options before it
 * knows the `baseUrl` the default `authorize` binds to.
 */
export function validateOAuth2Options(options: OAuth2Options): void {
  validateTokenOptions("oauth2Filter", options);
  if (options.authorize !== undefined && typeof options.authorize !== "function") {
    throw new HttpConfigError("oauth2Filter needs authorize to be a function");
  }
}

/** Sets `Authorization: Bearer` from `token`, failing without the token's value when it is not a `b64token`. */
function setBearer(headers: Headers, token: OAuth2Token): void {
  assertBearer(token);
  headers.set("authorization", `Bearer ${token.accessToken}`);
}

/**
 * A filter, named `"oauth2"` at {@link Order.AUTH}, that sends `Authorization: Bearer <token>` with
 * every request `authorize` accepts and that does not already carry an `Authorization` header; any
 * other request passes through untouched.
 *
 * **Token.** The filter reads the token from `store` on every request. It uses the held token
 * unless it is stale or is the access token a server last rejected. When it first sees a token it
 * fixes `refreshAt = expiresAt - min(refreshSkewMs, (expiresAt - now) / 2)`, so a short-lived token
 * is not refreshed on every request; a token without `expiresAt` is used until a server rejects it.
 * An access token outside the RFC 6750 `b64token` charset fails with an {@link OAuth2TokenError}
 * that never carries its value.
 *
 * **Refresh.** One refresh runs at a time per filter, and every request needing a token meanwhile
 * waits on it. It calls `source.getToken` with the request's raw `fetch`, so no filter sees the
 * token request, a signal the filter owns, the filter's clock and why a token is wanted, and
 * installs the result with `store.set`. After `refreshTimeoutMs` on `scheduler` the signal is
 * aborted and the refresh fails with an {@link OAuth2TokenError} without a cause. An error from the
 * source that passes `isOAuth2TokenError` or `isOAuth2TokenRefusedError` propagates as it is; any
 * other rejection is wrapped in an {@link OAuth2TokenError} with that cause, and a result without a
 * string `accessToken` fails without one. A waiter whose own request signal aborts rejects with that
 * signal's reason and leaves the refresh running for the rest. A failure is not remembered: the next
 * request starts a new refresh.
 *
 * **401.** A 401 marks its access token as rejected. When the request's body can be sent again, the
 * 401's body is cancelled, a token is obtained as above (refreshing only when the store still holds
 * the rejected access token, compared as a string), and the request is replayed once on a fork of
 * the context with the new header. A 401 to the replay is returned with its body intact. A request
 * whose body can be sent only once is never replayed: its 401 is returned untouched, and the next
 * request refreshes. The store is never cleared; the rejection is remembered by the filter.
 *
 * Every client sharing the filter instance shares its token and its in-flight refresh.
 *
 * @throws HttpConfigError when `source` has no `getToken` method, `refreshSkewMs` is negative or not
 *   finite, `refreshTimeoutMs` is not a finite number above zero, or `authorize` is not a function.
 */
export function oauth2Filter(options: OAuth2FilterOptions): Filter {
  validateOAuth2Options(options);
  if (options.authorize === undefined) {
    throw new HttpConfigError("oauth2Filter needs an authorize function; give () => true to send the token with every request");
  }
  const {
    source,
    store = inMemoryStore(),
    clock = systemClock,
    scheduler = systemScheduler,
    refreshSkewMs = DEFAULT_REFRESH_SKEW_MS,
    refreshTimeoutMs = DEFAULT_REFRESH_TIMEOUT_MS,
    authorize,
  } = options;

  /** The access token the filter last saw and when it turns stale. */
  let seen: { readonly accessToken: string; readonly refreshAt: number } | undefined;
  /** The access token a server last answered with a 401. */
  let rejected: string | undefined;
  let inFlight: Promise<OAuth2Token> | undefined;

  function refreshAtFor(token: OAuth2Token): number {
    if (seen?.accessToken !== token.accessToken) {
      seen = { accessToken: token.accessToken, refreshAt: refreshAtOf(token, clock(), refreshSkewMs) };
    }
    return seen.refreshAt;
  }

  async function refresh(ctx: HttpContext, reason: OAuth2TokenRequest["reason"]): Promise<OAuth2Token> {
    const token = await withDeadline(scheduler, refreshTimeoutMs, "the token refresh timed out", (signal) =>
      obtainToken(source, { fetch: ctx.fetch, signal, clock, reason }),
    );
    assertBearer(token);
    store.set(token);
    rejected = undefined;
    refreshAtFor(token);
    return token;
  }

  /** A usable token: the held one, or the result of the one refresh in flight, started when none is. */
  function tokenFor(ctx: HttpContext): Promise<OAuth2Token> {
    const held = store.get();
    if (held !== undefined && held.accessToken !== rejected && clock() < refreshAtFor(held)) {
      return Promise.resolve(held);
    }
    const signal = ctx.request.signal;
    if (signal?.aborted) {
      return Promise.reject(signal.reason);
    }
    if (inFlight === undefined) {
      const reason = held === undefined ? "initial" : held.accessToken === rejected ? "rejected" : "expired";
      const started = refresh(ctx, reason).finally(() => {
        inFlight = undefined;
      });
      inFlight = started;
    }
    return raceSignal(inFlight, signal);
  }

  return filter({
    name: "oauth2",
    order: Order.AUTH,
    async handle(ctx, next) {
      if (ctx.request.headers.has("authorization") || !authorize(ctx.request)) {
        return next(ctx);
      }
      const token = await tokenFor(ctx);
      setBearer(ctx.request.headers, token);
      const response = await next(ctx);
      if (response.status !== 401) {
        return response;
      }
      rejected = token.accessToken;
      if (!ctx.replayable) {
        return response;
      }
      response.body?.cancel().catch(noop);
      const fresh = await tokenFor(ctx);
      const fork = ctx.fork();
      setBearer(fork.request.headers, fresh);
      const replayed = await next(fork);
      if (replayed.status === 401) {
        rejected = fresh.accessToken;
      }
      return replayed;
    },
  });
}
