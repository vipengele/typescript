import { type Clock, type Scheduler, systemClock, systemScheduler } from "@vipengele/ts-core-common";
import type { Listenable } from "@vipengele/ts-core-resilience";
import type { HttpFetch } from "../context";
import { HttpConfigError, isOAuth2TokenRefusedError, OAuth2SignedOutError } from "../errors/http-errors";
import type { OAuth2Token, OAuth2TokenRequest, OAuth2TokenSource } from "./token";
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

/** The Web Locks a coordinator takes its scope's lock from; `navigator.locks` fits. */
export interface TokenCoordinatorLocks {
  request<T>(name: string, options: { readonly signal?: AbortSignal }, callback: (lock: unknown) => Promise<T>): Promise<T>;
}

/** A channel every tab of a scope posts to and hears from; a `BroadcastChannel` fits. */
export interface TokenCoordinatorChannel {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  close(): void;
}

/** Options for {@link createTokenCoordinator}. */
export type TokenCoordinatorOptions = {
  /** The Coordination Scope: names the lock and the channel, and is never derived from a URL. */
  readonly scope: string;
  /** Acquires a token whenever the coordinator holds none it can use, and ends the session on `signOut()`. */
  readonly source: OAuth2TokenSource;
  /** The fetch `signOut()` and a refresh no request started go through; defaults to `globalThis.fetch`, read when called. */
  readonly fetch?: HttpFetch;
  /** The clock `expiresAt` and the staleness check share; defaults to `systemClock`. */
  readonly clock?: Clock;
  /** The scheduler every deadline waits on; defaults to `systemScheduler`. */
  readonly scheduler?: Scheduler;
  /** How long before `expiresAt` a token counts as stale, at most half its remaining lifetime. Defaults to 30 000 ms. */
  readonly refreshSkewMs?: number;
  /** How long one call to the source, or to its `signOut`, may take before it is aborted and fails. Defaults to 30 000 ms. */
  readonly refreshTimeoutMs?: number;
  /** How long a coordinator holding no token waits for a sibling's answer before refreshing; 0 never asks. */
  readonly askTimeoutMs?: number;
  /** The locks to coordinate refreshes with; `null` takes none. */
  readonly locks?: TokenCoordinatorLocks | null;
  /** Opens the scope's channel, given its name; `null` opens none. */
  readonly channel?: ((name: string) => TokenCoordinatorChannel) | null;
};

/** What a request waiting on the coordinator gives it, as `OAuth2TokenRequest` gives a source. */
export type TokenCoordinatorRequest = {
  /** The raw fetch a refresh this request starts goes through, so no filter sees the token request. */
  readonly fetch: HttpFetch;
  /** Aborts this request's wait alone; the refresh keeps running for every other waiter. */
  readonly signal?: AbortSignal;
};

/** A token and the Token Generation it was installed at. */
export type CoordinatedToken = {
  readonly token: OAuth2Token;
  readonly generation: number;
};

/** Fired once a coordinator has signed out; it never carries a token. */
export type SignedOutEvent = {
  /** `"refused"` when the source refused twice in a row, `"requested"` when `signOut()` was called. */
  readonly reason: "refused" | "requested";
  /** The generation the sign-out moved to. */
  readonly generation: number;
  /** What the source's `signOut` failed with, when it failed; the coordinator signed out regardless. */
  readonly error?: unknown;
};

/** Holds one token for a Coordination Scope, refreshes it single-flight and signs the scope out. */
export interface TokenCoordinator {
  /** The held token and its generation, stale or not; `undefined` when none is held. */
  current(): CoordinatedToken | undefined;
  /** A usable token: the held one, or the result of a refresh, started when none is in flight. */
  token(request: TokenCoordinatorRequest): Promise<CoordinatedToken>;
  /**
   * A token to replace the one at `rejectedGeneration`, which a server rejected. When the held
   * token is newer it is returned without a refresh; otherwise a refresh with reason `"rejected"`.
   */
  refresh(request: TokenCoordinatorRequest, rejectedGeneration: number): Promise<CoordinatedToken>;
  /**
   * Ends the session: rejects every waiter, drops the token, moves the generation on, calls the
   * source's `signOut` when it has one and fires `signedOut`. Resolves once the event fired; never rejects.
   */
  signOut(): Promise<void>;
  /** Leaves the signed-out state, so the next request acquires a token again. */
  resume(): void;
  /** Closes the coordinator's channel, if it opened one; the token keeps working in this realm. */
  close(): void;
  /** Fires on every sign-out, whether `signOut()` asked for it or the source refused twice. */
  readonly signedOut: Listenable<SignedOutEvent>;
}

type Held = CoordinatedToken & { readonly refreshAt: number };

type Emitter<E> = { readonly listenable: Listenable<E>; emit(event: E): void };

/**
 * Each `on` call is its own subscription, and `emit` walks a snapshot. A throwing listener is
 * swallowed and never stops the listeners after it, so a sign-out always completes.
 */
function createEmitter<E>(): Emitter<E> {
  let listeners: ReadonlyArray<{ readonly listener: (event: E) => void }> = [];
  return {
    listenable: {
      on(listener) {
        const subscription = { listener };
        listeners = [...listeners, subscription];
        return () => {
          listeners = listeners.filter((s) => s !== subscription);
        };
      },
    },
    emit(event) {
      for (const { listener } of listeners) {
        try {
          listener(event);
        } catch {
          // A listener's failure must not reach the sign-out or the listeners after it.
        }
      }
    },
  };
}

function validateCoordinatorOptions(options: TokenCoordinatorOptions): void {
  const { scope, fetch, askTimeoutMs, locks, channel } = options;
  if (typeof scope !== "string" || scope === "") {
    throw new HttpConfigError("createTokenCoordinator needs a non-empty scope");
  }
  validateTokenOptions("createTokenCoordinator", options);
  if (fetch !== undefined && typeof fetch !== "function") {
    throw new HttpConfigError("createTokenCoordinator needs fetch to be a function");
  }
  if (askTimeoutMs !== undefined && !(Number.isFinite(askTimeoutMs) && askTimeoutMs >= 0)) {
    throw new HttpConfigError(`createTokenCoordinator needs a finite, non-negative askTimeoutMs, got ${String(askTimeoutMs)}`);
  }
  if (locks != null && typeof locks.request !== "function") {
    throw new HttpConfigError("createTokenCoordinator needs locks with a request method");
  }
  if (channel != null && typeof channel !== "function") {
    throw new HttpConfigError("createTokenCoordinator needs channel to be a function opening a channel by name");
  }
}

/**
 * Creates a {@link TokenCoordinator} for `scope`, wrapping `source`.
 *
 * **Generation.** Every installed token takes `max(own, highest seen) + 1`, and a sign-out moves the
 * generation on as well, so a request records the generation it was sent with and a 401 on an older
 * one is answered with the held token instead of a refresh.
 *
 * **Staleness.** When a token is installed the coordinator fixes `refreshAt = expiresAt -
 * min(refreshSkewMs, (expiresAt - now) / 2)`; a token without `expiresAt` is used until a server
 * rejects it. An access token outside the RFC 6750 `b64token` charset is never installed and fails
 * with an `OAuth2TokenError` that does not carry its value.
 *
 * **Refresh.** One refresh runs at a time; every request needing a token meanwhile waits on it, and
 * a waiter's own signal aborts only that waiter. Each call to the source runs on a signal aborted
 * after `refreshTimeoutMs`, failing with an `OAuth2TokenError` without a cause. A refusal
 * (`OAuth2TokenRefusedError`) is retried once; a second refusal signs out with reason `"refused"`
 * without calling the source's `signOut`. Any other failure (`OAuth2TokenError`) rejects the waiters
 * and leaves the held token and generation as they were; the next request tries again.
 *
 * **Sign-out.** Once signed out, every waiter and every later request rejects with an
 * `OAuth2SignedOutError` until `resume()`, and a refresh in flight when the sign-out landed discards
 * its token.
 *
 * @throws HttpConfigError when `scope` is not a non-empty string, `source` has no `getToken` method,
 *   `refreshSkewMs` is negative or not finite, `refreshTimeoutMs` is not a finite number above zero,
 *   `askTimeoutMs` is negative or not finite, `fetch` or `channel` is not a function, or `locks` has
 *   no `request` method.
 */
export function createTokenCoordinator(options: TokenCoordinatorOptions): TokenCoordinator {
  validateCoordinatorOptions(options);
  const {
    source,
    clock = systemClock,
    scheduler = systemScheduler,
    refreshSkewMs = DEFAULT_REFRESH_SKEW_MS,
    refreshTimeoutMs = DEFAULT_REFRESH_TIMEOUT_MS,
  } = options;
  const fetch: HttpFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const signedOut = createEmitter<SignedOutEvent>();

  let held: Held | undefined;
  let generation = 0;
  /** The highest generation any sibling has reported; a new token is installed above it. */
  let highestSeen = 0;
  /** The generation of the held token a server last rejected. */
  let rejected: number | undefined;
  let inFlight: Promise<CoordinatedToken> | undefined;
  /** Aborted, with the `OAuth2SignedOutError` as its reason, when the session signs out. */
  let session = new AbortController();

  function snapshot(current: Held): CoordinatedToken {
    return { token: current.token, generation: current.generation };
  }

  /** Drops the token, moves the generation on and rejects every waiter with an `OAuth2SignedOutError`. */
  function endSession(reason: SignedOutEvent["reason"]): number {
    held = undefined;
    rejected = undefined;
    inFlight = undefined;
    generation = Math.max(generation, highestSeen) + 1;
    highestSeen = generation;
    session.abort(new OAuth2SignedOutError({ reason }));
    return generation;
  }

  function install(token: OAuth2Token): CoordinatedToken {
    generation = Math.max(generation, highestSeen) + 1;
    highestSeen = generation;
    held = { token, generation, refreshAt: refreshAtOf(token, clock(), refreshSkewMs) };
    rejected = undefined;
    return snapshot(held);
  }

  async function run(request: TokenCoordinatorRequest, reason: OAuth2TokenRequest["reason"], own: AbortSignal): Promise<CoordinatedToken> {
    const attempt = (): Promise<OAuth2Token> =>
      withDeadline(scheduler, refreshTimeoutMs, "the token refresh timed out", (signal) =>
        obtainToken(source, { fetch: request.fetch, signal, clock, reason }),
      );
    let token: OAuth2Token;
    try {
      token = await attempt();
    } catch (error) {
      if (!isOAuth2TokenRefusedError(error) || own.aborted) {
        throw error;
      }
      try {
        token = await attempt();
      } catch (retried) {
        if (isOAuth2TokenRefusedError(retried) && !own.aborted) {
          const ended = endSession("refused");
          signedOut.emit({ reason: "refused", generation: ended });
        }
        throw retried;
      }
    }
    if (own.aborted) {
      throw own.reason;
    }
    assertBearer(token);
    return install(token);
  }

  function token(request: TokenCoordinatorRequest): Promise<CoordinatedToken> {
    const own = session.signal;
    if (own.aborted) {
      return Promise.reject(own.reason);
    }
    if (held !== undefined && held.generation !== rejected && clock() < held.refreshAt) {
      return Promise.resolve(snapshot(held));
    }
    const { signal } = request;
    if (signal?.aborted) {
      return Promise.reject(signal.reason);
    }
    if (inFlight === undefined) {
      const reason = held === undefined ? "initial" : held.generation === rejected ? "rejected" : "expired";
      const started: Promise<CoordinatedToken> = run(request, reason, own).finally(() => {
        if (inFlight === started) {
          inFlight = undefined;
        }
      });
      inFlight = started;
    }
    return raceSignal(raceSignal(inFlight, own), signal);
  }

  return {
    current: () => (held === undefined ? undefined : snapshot(held)),
    token,
    refresh(request, rejectedGeneration) {
      if (held?.generation === rejectedGeneration) {
        rejected = rejectedGeneration;
      }
      return token(request);
    },
    async signOut() {
      let event: SignedOutEvent = { reason: "requested", generation: endSession("requested") };
      if (typeof source.signOut === "function") {
        const signOut = source.signOut.bind(source);
        try {
          await withDeadline(scheduler, refreshTimeoutMs, "the sign-out timed out", (signal) => signOut({ fetch, signal }));
        } catch (error) {
          event = { ...event, error };
        }
      }
      signedOut.emit(event);
    },
    resume() {
      if (session.signal.aborted) {
        session = new AbortController();
      }
    },
    close: noop,
    signedOut: signedOut.listenable,
  };
}
