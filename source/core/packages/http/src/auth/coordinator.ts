import { type Clock, type Scheduler, systemClock, systemScheduler } from "@vipengele/ts-core-common";
import { detectCapability, type RuntimeSource } from "@vipengele/ts-core-common/runtime";
import type { Listenable } from "@vipengele/ts-core-resilience";
import type { HttpFetch } from "../context";
import { HttpConfigError, isOAuth2TokenRefusedError, OAuth2SignedOutError } from "../errors/http-errors";
import { peekScopeState, releaseScopeState, scopeState } from "./coordinator-realm";
import type { OAuth2Token, OAuth2TokenRequest, OAuth2TokenSource } from "./token";
import {
  assertBearer,
  DEFAULT_REFRESH_SKEW_MS,
  DEFAULT_REFRESH_TIMEOUT_MS,
  noop,
  obtainToken,
  raceSignal,
  refreshAtOf,
  tokenError,
  validateTokenOptions,
  withDeadline,
} from "./token-support";

/** How long a coordinator holding no token waits for a sibling's answer, unless its options say otherwise. */
const DEFAULT_ASK_TIMEOUT_MS = 500;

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
  /** How long a coordinator holding no token waits for a sibling's answer before refreshing; 0 never asks. Defaults to 500 ms. */
  readonly askTimeoutMs?: number;
  /** The locks to coordinate refreshes with; `null` takes none. Defaults to `navigator.locks` where the runtime has Web Locks. */
  readonly locks?: TokenCoordinatorLocks | null;
  /** Opens the scope's channel, given its name; `null` opens none. Defaults to a `BroadcastChannel` where the runtime has one. */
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

/** Fired once a coordinator leaves the signed-out state; it never carries a token. */
export type ResumedEvent = {
  /** The generation of the resume that ended the signed-out state. */
  readonly generation: number;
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
  /**
   * Leaves the signed-out state, so the next request acquires a token again, and tells every sibling
   * of the scope to leave it too, and fires `resumed`. Does nothing while signed in, or once this
   * handle is closed and the scope's state is no longer the one it was created on.
   */
  resume(): void;
  /**
   * Releases this handle, once however often it is called. When every handle for the scope in the
   * realm is closed, the scope's channel closes, and its state is released unless it is signed out, so
   * the next coordinator for the scope starts afresh or finds the sign-out. Once closed, this handle's
   * `token()` and `refresh()` reject with an `OAuth2TokenError`, its `current()` returns `undefined`, its `signOut()` acts on the scope's
   * current state, and its `resume()` acts only on the state it was created on while the scope still
   * holds that state, so it never ends a sign-out another coordinator's state is in.
   */
  close(): void;
  /**
   * Fires on every sign-out, whether `signOut()` asked for it or the source refused twice. An app
   * holding per-user state resets it here.
   */
  readonly signedOut: Listenable<SignedOutEvent>;
  /**
   * Fires whenever this tab leaves the signed-out state, through its own `resume()` or a sibling's.
   * The next request acquires whatever session the source now has, possibly another user's, so an
   * app holding per-user state may check identity here before sending requests.
   */
  readonly resumed: Listenable<ResumedEvent>;
}

/** The held token, when it turns stale, and the tab that installed it, which a tie at its generation is settled by. */
type Held = CoordinatedToken & { readonly refreshAt: number; readonly tab: string };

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

/** A token as it travels between tabs: the access token and its expiry, nothing the source added. */
type WireToken = { readonly accessToken: string; readonly expiresAt?: number };

/**
 * What tabs of a scope tell each other. `tab` names the sender; an answer carrying a token also names
 * `by`, the tab that installed it, which a tie at its generation is settled by. A message carries
 * nothing beyond a token, a generation, a sign-out reason and those tab ids.
 */
type Message =
  | { readonly type: "ask"; readonly tab: string }
  | { readonly type: "resumed"; readonly tab: string; readonly generation: number }
  | { readonly type: "token"; readonly tab: string; readonly generation: number; readonly token: OAuth2Token }
  | { readonly type: "answer"; readonly tab: string; readonly generation: number; readonly token?: undefined }
  | { readonly type: "answer"; readonly tab: string; readonly generation: number; readonly token: OAuth2Token; readonly by: string }
  | { readonly type: "signed-out"; readonly tab: string; readonly generation: number; readonly reason: SignedOutEvent["reason"] };

/** A sibling's token, or `undefined` when it is not an object with a `b64token` access token and a finite or absent expiry. */
function readToken(value: unknown): OAuth2Token | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const { accessToken, expiresAt } = value as Record<string, unknown>;
  if (typeof accessToken !== "string" || !(expiresAt === undefined || Number.isFinite(expiresAt))) {
    return undefined;
  }
  const token: OAuth2Token = expiresAt === undefined ? { accessToken } : { accessToken, expiresAt: expiresAt as number };
  try {
    assertBearer(token);
  } catch {
    return undefined;
  }
  return token;
}

/**
 * A sibling's message, or `undefined` for anything malformed: a sibling is another program, so nothing
 * it sends is trusted. An answer's `by` that is not a non-empty string is read as its sender, `tab`.
 */
function readMessage(data: unknown): Message | undefined {
  if (typeof data !== "object" || data === null) {
    return undefined;
  }
  const { type, tab, generation, token, reason, by } = data as Record<string, unknown>;
  if (typeof tab !== "string" || tab === "") {
    return undefined;
  }
  if (type === "ask") {
    return { type, tab };
  }
  if (!Number.isSafeInteger(generation) || (generation as number) < 0) {
    return undefined;
  }
  const at = generation as number;
  if (type === "resumed") {
    return { type, tab, generation: at };
  }
  if (type === "signed-out") {
    return reason === "refused" || reason === "requested" ? { type, tab, generation: at, reason } : undefined;
  }
  if (type === "answer" && token === undefined) {
    return { type, tab, generation: at };
  }
  const read = type === "token" || type === "answer" ? readToken(token) : undefined;
  if (read === undefined) {
    return undefined;
  }
  if (type === "token") {
    return { type, tab, generation: at, token: read };
  }
  return { type: "answer", tab, generation: at, token: read, by: typeof by === "string" && by !== "" ? by : tab };
}

/** A random tab id; a tie between two tokens at one generation goes to the lower one. */
function newTabId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** `navigator.locks` when the runtime has Web Locks, read from `globalThis` when a scope's state is created. */
function platformLocks(): TokenCoordinatorLocks | undefined {
  return detectCapability("webLocks", globalThis as RuntimeSource) ? (globalThis.navigator as Navigator).locks : undefined;
}

/** Opens a `BroadcastChannel` when the runtime has one, read from `globalThis` when a scope's state is created. */
function platformChannel(): ((name: string) => TokenCoordinatorChannel) | undefined {
  return detectCapability("broadcastChannel", globalThis as RuntimeSource) ? (name) => new BroadcastChannel(name) : undefined;
}

/**
 * The state of one Coordination Scope in one realm, held in the realm's slot and shared by every
 * coordinator created for the scope, from any copy of the package. The realm is one tab, so the
 * token, the generation, the refresh in flight, the signed-out state, the tab id, the lock and the
 * channel all belong here; a coordinator is only a handle that keeps the channel and the state open.
 */
type ScopeCoordinator = Omit<TokenCoordinator, "close"> & {
  /** The source the state was created with; every coordinator created on it must pass the same object. */
  readonly source: OAuth2TokenSource;
  /**
   * Registers a handle and opens the channel if none is open. The returned close is idempotent; the
   * last one closes the channel and, unless the state is signed out, releases it from the realm's slot.
   */
  attach(): () => void;
  /** Whether a handle is attached. */
  isOpen(): boolean;
  /** Whether the session has ended and not been resumed. */
  isSignedOut(): boolean;
};

/** A scope's options with every default filled in; `locks` and `openChannel` are `undefined` when there are none. */
type ScopeSettings = {
  readonly scope: string;
  readonly source: OAuth2TokenSource;
  readonly fetch: HttpFetch;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly refreshSkewMs: number;
  readonly refreshTimeoutMs: number;
  readonly askTimeoutMs: number;
  readonly locks: TokenCoordinatorLocks | undefined;
  readonly openChannel: ((name: string) => TokenCoordinatorChannel) | undefined;
};

/** Fills in a scope's defaults, detecting the platform's locks and channel when the options name none. */
function resolveScopeSettings(options: TokenCoordinatorOptions): ScopeSettings {
  const {
    scope,
    source,
    clock = systemClock,
    scheduler = systemScheduler,
    refreshSkewMs = DEFAULT_REFRESH_SKEW_MS,
    refreshTimeoutMs = DEFAULT_REFRESH_TIMEOUT_MS,
    askTimeoutMs = DEFAULT_ASK_TIMEOUT_MS,
  } = options;
  return {
    scope,
    source,
    fetch: options.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    clock,
    scheduler,
    refreshSkewMs,
    refreshTimeoutMs,
    askTimeoutMs,
    locks: options.locks === undefined ? platformLocks() : (options.locks ?? undefined),
    openChannel: options.channel === undefined ? platformChannel() : (options.channel ?? undefined),
  };
}

function createScopeCoordinator(options: TokenCoordinatorOptions): ScopeCoordinator {
  const { scope, source, fetch, clock, scheduler, refreshSkewMs, refreshTimeoutMs, askTimeoutMs, locks, openChannel } =
    resolveScopeSettings(options);
  const name = `vipengele.http.token-coordinator:${scope}`;
  const tab = newTabId();
  const signedOut = createEmitter<SignedOutEvent>();
  const resumed = createEmitter<ResumedEvent>();

  let held: Held | undefined;
  let generation = 0;
  /** The generation of the sign-out that ended the session; a resume below it is ignored. */
  let signedOutAt = 0;
  /** The highest generation any sibling has reported; a new token is installed above it. */
  let highestSeen = 0;
  /** The generation of the held token a server last rejected. */
  let rejected: number | undefined;
  let inFlight: Promise<CoordinatedToken> | undefined;
  /** Aborted, with the `OAuth2SignedOutError` as its reason, when the session signs out. */
  let session = new AbortController();
  let channel: TokenCoordinatorChannel | undefined;
  let attached = 0;
  /**
   * Set once the last handle detaches and the state leaves the realm's slot. A refresh still running on
   * it then installs nothing and signs nothing out, since a sign-out broadcast reaches a replacement
   * state of the scope in this realm too.
   */
  let released = false;
  /** Ends the wait for answers early, once a sibling's token was adopted. */
  let wakeAsk: (() => void) | undefined;

  function snapshot(current: Held): CoordinatedToken {
    return { token: current.token, generation: current.generation };
  }

  /** The held token when a request may use it: not rejected and not stale. */
  function usable(): Held | undefined {
    return held !== undefined && held.generation !== rejected && clock() < held.refreshAt ? held : undefined;
  }

  function post(message: Message): void {
    channel?.postMessage(message);
  }

  /**
   * Posts a message every sibling must hear even when no handle holds the channel open, over one opened
   * for it and closed right after. A channel that fails to open loses the message, never the local change.
   */
  function broadcast(message: Message): void {
    if (channel !== undefined) {
      channel.postMessage(message);
      return;
    }
    if (openChannel === undefined) {
      return;
    }
    let once: TokenCoordinatorChannel;
    try {
      once = openChannel(name);
    } catch {
      return;
    }
    once.postMessage(message);
    once.close();
  }

  const wire = (token: OAuth2Token): WireToken => ({ accessToken: token.accessToken, expiresAt: token.expiresAt });

  /**
   * Drops the token, moves the generation to `to`, records `at` as the sign-out's own generation and
   * rejects every waiter with an `OAuth2SignedOutError`.
   */
  function endSession(reason: SignedOutEvent["reason"], to: number, at: number): void {
    held = undefined;
    rejected = undefined;
    inFlight = undefined;
    generation = to;
    signedOutAt = at;
    highestSeen = Math.max(highestSeen, to);
    session.abort(new OAuth2SignedOutError({ reason }));
  }

  /**
   * Signs this tab out and tells every sibling, over a channel opened for the message when no handle
   * holds one open; a sibling hearing it never tells anyone again. The state is put back in an empty
   * slot, so the next coordinator for the scope finds the sign-out.
   */
  function signOutEverywhere(reason: SignedOutEvent["reason"]): number {
    const to = Math.max(generation, highestSeen) + 1;
    endSession(reason, to, to);
    broadcast({ type: "signed-out", tab, generation, reason });
    scopeState(scope, () => state);
    return generation;
  }

  function install(token: OAuth2Token): CoordinatedToken {
    generation = Math.max(generation, highestSeen) + 1;
    highestSeen = generation;
    held = { token, generation, tab, refreshAt: refreshAtOf(token, clock(), refreshSkewMs) };
    rejected = undefined;
    post({ type: "token", tab, generation, token: wire(token) });
    return snapshot(held);
  }

  /**
   * Takes a sibling's token, installed by tab `from`, when its generation is above this tab's, or equal
   * to it while this tab holds nothing or holds a different token installed by a higher tab id, so
   * every tab of a tie converges on one token. A copy of the held token never clears its rejection.
   */
  function adopt(token: OAuth2Token, at: number, from: string): void {
    if (
      at < generation ||
      (at === generation && held !== undefined && (token.accessToken === held.token.accessToken || from >= held.tab))
    ) {
      return;
    }
    generation = at;
    held = { token, generation: at, tab: from, refreshAt: refreshAtOf(token, clock(), refreshSkewMs) };
    rejected = undefined;
    wakeAsk?.();
  }

  function hear(message: Message): void {
    if (message.type === "ask") {
      const current = usable();
      post(
        current === undefined
          ? { type: "answer", tab, generation }
          : { type: "answer", tab, generation, token: wire(current.token), by: current.tab },
      );
      return;
    }
    highestSeen = Math.max(highestSeen, message.generation);
    if (message.type === "resumed") {
      // A resume older than the sign-out that ended this tab's session was meant for an earlier
      // session; this one stays signed out.
      if (session.signal.aborted && message.generation >= signedOutAt) {
        session = new AbortController();
        resumed.emit({ generation: message.generation });
      }
      return;
    }
    if (session.signal.aborted) {
      return;
    }
    if (message.type === "signed-out") {
      // A requested sign-out ends the session whatever token this tab installed meanwhile; a refused
      // one leaves a tab holding a newer token signed in, since that token is the refusal's answer.
      if (message.reason === "requested" || message.generation >= generation) {
        endSession(message.reason, Math.max(generation, message.generation), message.generation);
        signedOut.emit({ reason: message.reason, generation });
      }
      return;
    }
    if (message.token !== undefined) {
      adopt(message.token, message.generation, message.type === "answer" ? message.by : message.tab);
    } else if (held === undefined) {
      generation = Math.max(generation, message.generation);
    }
  }

  const onMessage = (event: { readonly data: unknown }): void => {
    const message = readMessage(event.data);
    if (message !== undefined && message.tab !== tab) {
      hear(message);
    }
  };

  /** Asks the siblings for a token and waits `askTimeoutMs` for their answers, or until one adopted. */
  async function ask(): Promise<void> {
    const woken = new AbortController();
    const wake = (): void => woken.abort();
    wakeAsk = wake;
    post({ type: "ask", tab });
    try {
      await scheduler.sleep(askTimeoutMs, woken.signal);
    } catch {
      // Woken by an adopted token; the caller reads it.
    } finally {
      // A sign-out and a resume let a new ask start before this one settles; its wake stays in place.
      if (wakeAsk === wake) {
        wakeAsk = undefined;
      }
    }
  }

  /** Runs `work` holding the scope's lock, when there are locks; the wait for the lock is bounded by `refreshTimeoutMs`. */
  async function underLock<T>(work: () => Promise<T>): Promise<T> {
    if (locks === undefined) {
      return work();
    }
    const timer = new AbortController();
    const gaveUp = new AbortController();
    scheduler.sleep(refreshTimeoutMs, timer.signal).then(() => gaveUp.abort(tokenError("waiting for the token lock timed out")), noop);
    try {
      return await locks.request(name, { signal: gaveUp.signal }, () => {
        timer.abort();
        return work();
      });
    } catch (error) {
      throw gaveUp.signal.aborted ? gaveUp.signal.reason : error;
    } finally {
      timer.abort();
    }
  }

  async function run(request: TokenCoordinatorRequest, reason: OAuth2TokenRequest["reason"], own: AbortSignal): Promise<CoordinatedToken> {
    if (held === undefined && channel !== undefined && askTimeoutMs > 0) {
      await ask();
      const answered = usable();
      if (answered !== undefined) {
        return snapshot(answered);
      }
    }
    return underLock(async () => {
      if (own.aborted) {
        throw own.reason;
      }
      if (released) {
        throw tokenError("the token coordinator is closed");
      }
      // A token usable now was adopted from a sibling that refreshed while this tab waited for the lock.
      const moved = usable();
      if (moved !== undefined) {
        return snapshot(moved);
      }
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
        if (released) {
          throw error;
        }
        // A refusal is most often a sibling's rotation landing first; its token, once heard, is the answer.
        const sibling = usable();
        if (sibling !== undefined) {
          return snapshot(sibling);
        }
        try {
          token = await attempt();
        } catch (retried) {
          if (isOAuth2TokenRefusedError(retried) && !own.aborted && !released) {
            signedOut.emit({ reason: "refused", generation: signOutEverywhere("refused") });
          }
          throw retried;
        }
      }
      if (own.aborted) {
        throw own.reason;
      }
      if (released) {
        throw tokenError("the token coordinator is closed");
      }
      assertBearer(token);
      return install(token);
    });
  }

  function token(request: TokenCoordinatorRequest): Promise<CoordinatedToken> {
    const own = session.signal;
    if (own.aborted) {
      return Promise.reject(own.reason);
    }
    const current = usable();
    if (current !== undefined) {
      return Promise.resolve(snapshot(current));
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

  const state: ScopeCoordinator = {
    current: () => (held === undefined ? undefined : snapshot(held)),
    token,
    refresh(request, rejectedGeneration) {
      if (held?.generation === rejectedGeneration) {
        rejected = rejectedGeneration;
      }
      return token(request);
    },
    async signOut() {
      let event: SignedOutEvent = { reason: "requested", generation: signOutEverywhere("requested") };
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
        broadcast({ type: "resumed", tab, generation });
        resumed.emit({ generation });
        // A signed-out state no handle holds stays in the slot only to carry the sign-out.
        if (attached === 0) {
          releaseScopeState(scope, state);
        }
      }
    },
    signedOut: signedOut.listenable,
    resumed: resumed.listenable,
    source,
    attach() {
      if (channel === undefined && openChannel !== undefined) {
        const opened = openChannel(name);
        opened.addEventListener("message", onMessage);
        channel = opened;
      }
      attached += 1;
      // A signed-out state a closed handle put back in the slot is attached to again.
      released = false;
      let detached = false;
      return () => {
        if (detached) {
          return;
        }
        detached = true;
        attached -= 1;
        if (attached > 0) {
          return;
        }
        if (channel !== undefined) {
          channel.removeEventListener("message", onMessage);
          channel.close();
          channel = undefined;
        }
        if (!session.signal.aborted) {
          released = true;
          releaseScopeState(scope, state);
        }
      };
    },
    isOpen: () => attached > 0,
    isSignedOut: () => session.signal.aborted,
  };
  return state;
}

/**
 * Creates a {@link TokenCoordinator} for `scope`, wrapping `source`.
 *
 * **One state per scope per realm.** The token, its generation, the refresh in flight, the
 * signed-out state, the tab id, the lock and the channel of a scope live behind a `globalThis` slot,
 * so every coordinator created for the scope in a realm, from any copy of the package, shares them.
 * The call that creates a scope's state fixes its options; while a coordinator for the scope is open,
 * a later call must pass the same `source` object, and its other options are checked and otherwise
 * ignored. Each coordinator is a handle: the channel and the state stay open until every handle is
 * closed. Once every coordinator for the scope is closed the channel closes and the state is
 * released, and the next coordinator for the scope starts as a fresh tab of the scope, with its own
 * source, tab id, listeners and channel: it may adopt a sibling's token, since a scope is one
 * issuer's session across the origin. A signed-out state is kept instead: its channel is closed and
 * its listener removed, so it hears no sibling while no coordinator for the scope is open and a
 * resume broadcast then is not heard in this realm. The next coordinator with the same source stays
 * signed out until its own `resume()`, and one with a different source replaces it with a fresh
 * state. An account switch goes through `signOut()`, which ends every tab's session.
 * A closed handle's `token()` and `refresh()` reject with an `OAuth2TokenError` and reach no state, and
 * its `current()` returns `undefined`, so it never hands out a token a later sign-out ended. A refresh
 * already running when the state is released installs no token and signs nothing out, and once the
 * state is released a refresh makes no further call to the source, rejecting its waiters with the refusal or
 * an `OAuth2TokenError`, so it never reaches a replacement state;
 * its `signOut()` acts on the scope's current state, or on its own when the slot holds none, and a
 * sign-out or a resume with no channel open is broadcast over one opened for it. Its `resume()` acts only on its
 * own state while the slot still holds it, so a closed handle never ends a sign-out of a state a
 * later coordinator created, possibly with another source. A scope names
 * one issuer's session across the whole origin, since its channel reaches every tab of the origin, so
 * it must be unique per issuer there; a coordinator holds one session for its realm, never per-user
 * state in a server realm many users share.
 *
 * **Generation.** Every installed token takes `max(own, highest seen) + 1`, and a sign-out moves the
 * generation on as well, so a request records the generation it was sent with and a 401 on an older
 * one is answered with the held token instead of a refresh.
 *
 * **Staleness.** When a token is installed or adopted the coordinator fixes `refreshAt = expiresAt -
 * min(refreshSkewMs, (expiresAt - now) / 2)`; a token without `expiresAt` is used until a server
 * rejects it. An access token outside the RFC 6750 `b64token` charset is never installed and fails
 * with an `OAuth2TokenError` that does not carry its value; a sibling's such token is ignored.
 *
 * **Tabs.** The scope names a Web Lock and a `BroadcastChannel`, each detected on `globalThis`
 * unless injected, and each turned off by `null`; without them the coordinator coordinates within
 * its realm alone. A coordinator holding no token asks its siblings first and waits `askTimeoutMs`:
 * every sibling answers with its generation, and with its token when that token is not stale; the
 * asker raises its generation to the highest answered and adopts a token without refreshing. With
 * no token in hand, or holding a stale or rejected one, it refreshes under the lock, unless a
 * sibling's token was adopted while it waited. A new token is broadcast with its generation, and a
 * sibling's token is adopted only at a higher generation than the held one; at an equal generation
 * the token installed by the lower tab id wins, and an answer names that installer beside its sender.
 * A copy of the held token never clears a server's rejection of it. Messages from a sibling are
 * checked, malformed ones ignored, and never carry more than a token, a generation, a sign-out reason
 * and tab ids.
 *
 * **Refresh.** One refresh runs at a time in a realm, and one at a time across tabs holding the
 * lock; every request needing a token meanwhile waits on it, and a waiter's own signal aborts only
 * that waiter. The wait for the lock and each call to the source run on a deadline of
 * `refreshTimeoutMs`, failing with an `OAuth2TokenError` without a cause. A refusal
 * (`OAuth2TokenRefusedError`) adopts a newer token a sibling broadcast meanwhile, or is retried
 * once still holding the lock; a second refusal signs every tab out with reason `"refused"` without
 * calling the source's `signOut`. Any other failure (`OAuth2TokenError`) rejects the waiters and
 * leaves the held token and generation as they were; the next request tries again.
 *
 * **Sign-out.** A sign-out is broadcast to every sibling, which signs out with the same reason, at
 * the higher of its own generation and the sign-out's, without broadcasting again or calling its
 * source's `signOut`. A requested sign-out ends every tab's session whatever its generation; a
 * refused one ends only the session of a tab not holding a newer token. Once signed out, every
 * waiter and every later request rejects with an `OAuth2SignedOutError` until `resume()`, and a
 * refresh in flight when the sign-out landed discards its token. A signed-out tab never adopts a
 * sibling's token; only a resume leaves the signed-out state. `resume()` is broadcast with the
 * generation the tab holds and fires `resumed`, and every signed-out sibling that hears it resumes
 * too and fires `resumed`, without broadcasting again, unless the sign-out that ended its session was
 * at a higher generation than the one resumed; a resume heard while signed in fires nothing. An app
 * holding per-user state resets it on `signedOut` and may check identity on `resumed` before sending
 * requests, since the next token is whatever session the source now has. A resumed tab holds no
 * token and acquires one as a fresh tab does: it asks its siblings, else refreshes under the lock.
 *
 * @throws HttpConfigError when `scope` is not a non-empty string, `source` has no `getToken` method,
 *   `refreshSkewMs` is negative or not finite, `refreshTimeoutMs` is not a finite number above zero,
 *   `askTimeoutMs` is negative or not finite, `fetch` or `channel` is not a function, `locks` has
 *   no `request` method, or `source` is a different object from the scope's while another coordinator
 *   for the scope is open in this realm.
 */
export function createTokenCoordinator(options: TokenCoordinatorOptions): TokenCoordinator {
  validateCoordinatorOptions(options);
  const { scope } = options;
  const existing = peekScopeState(scope) as ScopeCoordinator | undefined;
  // A scope shared with another source would hand that source's token to this caller's requests.
  if (existing !== undefined && existing.source !== options.source) {
    if (existing.isOpen()) {
      throw new HttpConfigError(
        `createTokenCoordinator: scope "${scope}" already has an open coordinator in this realm with a different source`,
      );
    }
    releaseScopeState(scope, existing);
  }
  const shared = scopeState(scope, () => createScopeCoordinator(options));
  let detach: () => void;
  try {
    detach = shared.attach();
  } catch (error) {
    // A failed attach leaves the state with no handle: it fails only while opening the channel of a state no handle
    // holds. Left in the slot, the next coordinator with the same source would reuse it with this call's options, its
    // channel factory included, instead of starting afresh; a signed-out state stays to carry the sign-out.
    if (!shared.isSignedOut()) {
      releaseScopeState(scope, shared);
    }
    throw error;
  }
  let closed = false;
  const closedError = (): Promise<never> => Promise.reject(tokenError("the token coordinator is closed"));
  /** The state a sign-out acts on: the scope's current one once this handle is closed, since ending a session fails safe. */
  const live = (): ScopeCoordinator => (closed ? ((peekScopeState(scope) as ScopeCoordinator | undefined) ?? shared) : shared);
  return {
    current: () => (closed ? undefined : shared.current()),
    token: (request) => (closed ? closedError() : shared.token(request)),
    refresh: (request, rejectedGeneration) => (closed ? closedError() : shared.refresh(request, rejectedGeneration)),
    signOut: () => live().signOut(),
    resume() {
      // A closed handle resuming another state would undo a sign-out it never issued, and let the
      // next request call that state's source.
      if (!closed || peekScopeState(scope) === shared) {
        shared.resume();
      }
    },
    close() {
      closed = true;
      detach();
    },
    signedOut: shared.signedOut,
    resumed: shared.resumed,
  };
}
