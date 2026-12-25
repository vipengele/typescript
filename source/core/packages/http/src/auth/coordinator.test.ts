import { createManualTime } from "@vipengele/ts-core-common/testing";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { HttpFetch } from "../context";
import {
  isHttpConfigError,
  isOAuth2SignedOutError,
  isOAuth2TokenError,
  OAuth2TokenError,
  OAuth2TokenRefusedError,
} from "../errors/http-errors";
import {
  createTokenCoordinator,
  type ResumedEvent,
  type SignedOutEvent,
  type TokenCoordinatorChannel,
  type TokenCoordinatorLocks,
  type TokenCoordinatorOptions,
} from "./coordinator";
import { resetCoordinatorRealm } from "./coordinator-realm";
import type { OAuth2SignOutRequest, OAuth2Token, OAuth2TokenRequest, OAuth2TokenSource } from "./token";

const TOKEN_URL = "https://auth.test/oauth/token";
const START = Date.parse("2040-01-01T00:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Answer = OAuth2Token | Error | (() => Promise<OAuth2Token>);

/** A source answering each request with the next answer, the last one repeating, and recording every request. */
function scriptedSource(...answers: Answer[]): OAuth2TokenSource & { requests: OAuth2TokenRequest[] } {
  const requests: OAuth2TokenRequest[] = [];
  return {
    requests,
    async getToken(request) {
      requests.push(request);
      const answer = answers[Math.min(requests.length, answers.length) - 1] as Answer;
      if (answer instanceof Error) {
        throw answer;
      }
      return typeof answer === "function" ? answer() : answer;
    },
  };
}

const refused = (): OAuth2TokenRefusedError => new OAuth2TokenRefusedError({ tokenUrl: TOKEN_URL, status: 400, error: "invalid_grant" });
const unreachable = (): OAuth2TokenError =>
  new OAuth2TokenError({ tokenUrl: TOKEN_URL, reason: "the token endpoint could not be reached" });

const rawFetch: HttpFetch = async () => new Response("unused");
const request = (signal?: AbortSignal) => ({ fetch: rawFetch, signal });

/** One coordinator alone in its realm, with no lock and no channel unless `options` give them. */
function setup(source: OAuth2TokenSource, options: Partial<TokenCoordinatorOptions> = {}) {
  const time = createManualTime(START);
  const coordinator = createTokenCoordinator({
    scope: "api",
    source,
    clock: time.clock,
    scheduler: time.scheduler,
    locks: null,
    channel: null,
    ...options,
  });
  const events: SignedOutEvent[] = [];
  coordinator.signedOut.on((event) => events.push(event));
  const resumed: ResumedEvent[] = [];
  coordinator.resumed.on((event) => resumed.push(event));
  return { time, coordinator, events, resumed };
}

/** Hops real macrotasks until `condition` holds. */
async function until(condition: () => boolean): Promise<void> {
  for (let hops = 0; !condition(); hops++) {
    if (hops > 100) {
      throw new Error("the condition never held");
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

const reasons = (source: { requests: OAuth2TokenRequest[] }): string[] => source.requests.map((r) => r.reason);

afterEach(() => {
  vi.unstubAllGlobals();
  resetCoordinatorRealm();
});

describe("createTokenCoordinator tokens", () => {
  test("holds nothing until the first request, then installs the token at generation 1 and reuses it", async () => {
    const source = scriptedSource({ accessToken: "first" });
    const { coordinator, time } = setup(source);

    expect(coordinator.current()).toBeUndefined();
    const first = await coordinator.token(request());
    const second = await coordinator.token(request());

    expect(first).toEqual({ token: { accessToken: "first" }, generation: 1 });
    expect(second).toEqual(first);
    expect(coordinator.current()).toEqual(first);
    expect(reasons(source)).toEqual(["initial"]);
    const sent = source.requests[0] as OAuth2TokenRequest;
    expect(await (await sent.fetch(TOKEN_URL, {})).text()).toBe("unused");
    expect(sent.clock).toBe(time.clock);
    expect(sent.signal.aborted).toBe(false);
    expect(time.pendingSleeps).toBe(0);
  });

  test("refreshes refreshSkewMs before expiry and installs the new token one generation up", async () => {
    const source = scriptedSource(
      { accessToken: "first", expiresAt: START + HOUR },
      { accessToken: "second", expiresAt: START + 2 * HOUR },
    );
    const { coordinator, time } = setup(source);

    await coordinator.token(request());
    await time.advance(HOUR - 30_001);
    expect((await coordinator.token(request())).token.accessToken).toBe("first");
    await time.advance(1);
    const refreshed = await coordinator.token(request());

    expect(refreshed).toEqual({ token: { accessToken: "second", expiresAt: START + 2 * HOUR }, generation: 2 });
    expect(reasons(source)).toEqual(["initial", "expired"]);
  });

  test("caps the skew at half the remaining lifetime and refreshes an already expired token at once", async () => {
    const source = scriptedSource(
      { accessToken: "short", expiresAt: START + 10_000 },
      { accessToken: "old", expiresAt: START - 1 },
      { accessToken: "next" },
    );
    const { coordinator, time } = setup(source);

    await coordinator.token(request());
    await time.advance(4_999);
    await coordinator.token(request());
    expect(reasons(source)).toEqual(["initial"]);
    await time.advance(1);
    await coordinator.token(request());
    const next = await coordinator.token(request());

    expect(next.token.accessToken).toBe("next");
    expect(reasons(source)).toEqual(["initial", "expired", "expired"]);
  });

  test("uses a token without expiresAt until a server rejects it", async () => {
    const source = scriptedSource({ accessToken: "forever" });
    const { coordinator, time } = setup(source, { refreshSkewMs: 0 });

    await coordinator.token(request());
    await time.advance(1_000 * HOUR);
    await coordinator.token(request());

    expect(reasons(source)).toEqual(["initial"]);
  });

  test("runs one refresh for every concurrent waiter", async () => {
    const gate = deferred<OAuth2Token>();
    const source = scriptedSource(() => gate.promise);
    const { coordinator } = setup(source);

    const waiters = [coordinator.token(request()), coordinator.token(request()), coordinator.token(request())];
    gate.resolve({ accessToken: "shared" });
    const tokens = await Promise.all(waiters);

    expect(tokens.map((t) => t.generation)).toEqual([1, 1, 1]);
    expect(source.requests).toHaveLength(1);
  });

  test("fails a refresh that outlives refreshTimeoutMs with an OAuth2TokenError and aborts the source's signal", async () => {
    const source = scriptedSource(() => new Promise<OAuth2Token>(() => {}), { accessToken: "late" });
    const { coordinator, time } = setup(source, { refreshTimeoutMs: 5_000 });

    const pending = failureOf(() => coordinator.token(request()));
    await until(() => time.pendingSleeps === 1);
    await time.advance(5_000);
    const error = await pending;

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as Error).cause).toBeUndefined();
    expect((source.requests[0] as OAuth2TokenRequest).signal.aborted).toBe(true);
    expect((error as OAuth2TokenError).timedOut).toBe(true);
    expect(coordinator.current()).toBeUndefined();
    expect((await coordinator.token(request())).token.accessToken).toBe("late");
  });

  test("wraps a source's untyped failure in an OAuth2TokenError with that cause", async () => {
    const cause = new Error("boom");
    const { coordinator } = setup(scriptedSource(cause));

    const error = await failureOf(() => coordinator.token(request()));

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as Error).cause).toBe(cause);
  });

  test("fails without a cause when the source returns no access token", async () => {
    const { coordinator } = setup(scriptedSource(() => Promise.resolve({} as OAuth2Token)));

    const error = await failureOf(() => coordinator.token(request()));

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as Error).cause).toBeUndefined();
  });

  test("never installs an access token outside the b64token charset, and never echoes it", async () => {
    const { coordinator, events } = setup(scriptedSource({ accessToken: "bad token\n" }));

    const error = await failureOf(() => coordinator.token(request()));

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as Error).message).not.toContain("bad token");
    expect(coordinator.current()).toBeUndefined();
    expect(events).toEqual([]);
  });

  test("a transport failure leaves the held token and its generation as they were, and the next request tries again", async () => {
    const source = scriptedSource({ accessToken: "first", expiresAt: START + HOUR }, unreachable(), { accessToken: "second" });
    const { coordinator, time, events } = setup(source);

    const first = await coordinator.token(request());
    await time.advance(HOUR);
    const error = await failureOf(() => coordinator.token(request()));

    expect(isOAuth2TokenError(error)).toBe(true);
    expect(coordinator.current()).toEqual(first);
    expect(events).toEqual([]);
    expect(await coordinator.token(request())).toEqual({ token: { accessToken: "second" }, generation: 2 });
  });
});

describe("createTokenCoordinator rejected tokens", () => {
  test("refreshes with reason rejected when the rejected generation is the held one", async () => {
    const source = scriptedSource({ accessToken: "first" }, { accessToken: "second" });
    const { coordinator } = setup(source);

    const first = await coordinator.token(request());
    const second = await coordinator.refresh(request(), first.generation);

    expect(second).toEqual({ token: { accessToken: "second" }, generation: 2 });
    expect(reasons(source)).toEqual(["initial", "rejected"]);
    expect(await coordinator.token(request())).toEqual(second);
  });

  test("answers a rejection of an older generation with the held token, without a refresh", async () => {
    const source = scriptedSource({ accessToken: "first" }, { accessToken: "second" });
    const { coordinator } = setup(source);

    const first = await coordinator.token(request());
    const second = await coordinator.refresh(request(), first.generation);
    const again = await coordinator.refresh(request(), first.generation);

    expect(again).toEqual(second);
    expect(reasons(source)).toEqual(["initial", "rejected"]);
  });

  test("keeps the rejection across a failed refresh, so the next request refreshes again", async () => {
    const source = scriptedSource({ accessToken: "first" }, unreachable(), { accessToken: "second" });
    const { coordinator } = setup(source);

    const first = await coordinator.token(request());
    await failureOf(() => coordinator.refresh(request(), first.generation));
    const next = await coordinator.token(request());

    expect(next.token.accessToken).toBe("second");
    expect(reasons(source)).toEqual(["initial", "rejected", "rejected"]);
  });

  test("retries a refusal once and installs the token the retry returns", async () => {
    const source = scriptedSource(refused(), { accessToken: "granted" });
    const { coordinator, events } = setup(source);

    const granted = await coordinator.token(request());

    expect(granted).toEqual({ token: { accessToken: "granted" }, generation: 1 });
    expect(source.requests).toHaveLength(2);
    expect(events).toEqual([]);
  });

  test("a refusal followed by a transport failure rejects with the failure and does not sign out", async () => {
    const failure = unreachable();
    const { coordinator, events } = setup(scriptedSource(refused(), failure, { accessToken: "later" }));

    const error = await failureOf(() => coordinator.token(request()));

    expect(error).toBe(failure);
    expect(events).toEqual([]);
    expect((await coordinator.token(request())).token.accessToken).toBe("later");
  });

  test("a second refusal signs out with reason refused without calling the source's signOut", async () => {
    const signOut = vi.fn(async (_request: OAuth2SignOutRequest) => {});
    const source = Object.assign(scriptedSource({ accessToken: "first" }, refused()), { signOut });
    const { coordinator, events } = setup(source);

    const first = await coordinator.token(request());
    const waiters = [coordinator.refresh(request(), first.generation), coordinator.token(request())].map((p) => failureOf(() => p));
    const errors = await Promise.all(waiters);

    for (const error of errors) {
      expect(isOAuth2SignedOutError(error)).toBe(true);
      expect((error as { reason: string }).reason).toBe("refused");
    }
    expect(events).toEqual([{ reason: "refused", generation: 2 }]);
    expect(signOut).not.toHaveBeenCalled();
    expect(coordinator.current()).toBeUndefined();
    expect(source.requests).toHaveLength(3);
    expect(isOAuth2SignedOutError(await failureOf(() => coordinator.token(request())))).toBe(true);
  });
});

describe("createTokenCoordinator waiters", () => {
  test("a waiter's abort rejects only that waiter and leaves the refresh running", async () => {
    const gate = deferred<OAuth2Token>();
    const source = scriptedSource(() => gate.promise);
    const { coordinator } = setup(source);
    const controller = new AbortController();
    const reason = new Error("caller gave up");

    const aborted = coordinator.token(request(controller.signal));
    const other = coordinator.token(request());
    controller.abort(reason);
    await expect(aborted).rejects.toBe(reason);
    gate.resolve({ accessToken: "shared" });

    expect((await other).token.accessToken).toBe("shared");
    expect((source.requests[0] as OAuth2TokenRequest).signal.aborted).toBe(false);
  });

  test("a request whose signal is already aborted rejects without starting a refresh", async () => {
    const source = scriptedSource({ accessToken: "a" });
    const { coordinator } = setup(source);
    const reason = new Error("already gone");

    await expect(coordinator.token(request(AbortSignal.abort(reason)))).rejects.toBe(reason);
    expect(source.requests).toHaveLength(0);
  });
});

describe("createTokenCoordinator sign-out", () => {
  test("signOut calls the source's signOut with fetch and a signal, drops the token, moves the generation on and fires signedOut", async () => {
    const signOut = vi.fn(async (_request: OAuth2SignOutRequest) => {});
    const source = Object.assign(scriptedSource({ accessToken: "first" }, { accessToken: "second" }), { signOut });
    const fetch: HttpFetch = async () => new Response(null, { status: 204 });
    const { coordinator, events } = setup(source, { fetch });

    await coordinator.token(request());
    await coordinator.signOut();

    expect(signOut).toHaveBeenCalledTimes(1);
    const sent = signOut.mock.calls[0]?.[0] as OAuth2SignOutRequest;
    expect(sent.fetch).toBe(fetch);
    expect(sent.signal.aborted).toBe(false);
    expect(events).toEqual([{ reason: "requested", generation: 2 }]);
    expect(coordinator.current()).toBeUndefined();
    const error = await failureOf(() => coordinator.token(request()));
    expect(isOAuth2SignedOutError(error)).toBe(true);
    expect((error as { reason: string }).reason).toBe("requested");
    expect(isOAuth2SignedOutError(await failureOf(() => coordinator.refresh(request(), 1)))).toBe(true);

    coordinator.resume();
    expect(await coordinator.token(request())).toEqual({ token: { accessToken: "second" }, generation: 3 });
    expect(reasons(source)).toEqual(["initial", "initial"]);
  });

  test("signs out with a source that has no signOut", async () => {
    const { coordinator, events } = setup(scriptedSource({ accessToken: "first" }));

    await coordinator.signOut();

    expect(events).toEqual([{ reason: "requested", generation: 1 }]);
  });

  test("reports a failed logout call on the event and still signs out", async () => {
    const failure = new Error("logout failed");
    const source = Object.assign(scriptedSource({ accessToken: "first" }), { signOut: async () => Promise.reject(failure) });
    const { coordinator, events } = setup(source);

    await coordinator.token(request());
    await coordinator.signOut();

    expect(events).toEqual([{ reason: "requested", generation: 2, error: failure }]);
    expect(coordinator.current()).toBeUndefined();
  });

  test("bounds the logout call by refreshTimeoutMs and reports the timeout", async () => {
    let signal: AbortSignal | undefined;
    const source = Object.assign(scriptedSource({ accessToken: "first" }), {
      signOut: (sent: OAuth2SignOutRequest) => {
        signal = sent.signal;
        return new Promise<void>(() => {});
      },
    });
    const { coordinator, events, time } = setup(source, { refreshTimeoutMs: 1_000 });

    const done = coordinator.signOut();
    await until(() => time.pendingSleeps === 1);
    await time.advance(1_000);
    await done;

    expect(signal?.aborted).toBe(true);
    expect(isOAuth2TokenError(events[0]?.error)).toBe(true);
  });

  test("goes through globalThis.fetch, read when signOut runs, when no fetch is given", async () => {
    const calls: string[] = [];
    const source = Object.assign(scriptedSource({ accessToken: "first" }), {
      signOut: async ({ fetch }: OAuth2SignOutRequest) => {
        await fetch("https://auth.test/logout", { method: "POST" });
      },
    });
    const { coordinator } = setup(source);
    vi.stubGlobal("fetch", async (input: string) => {
      calls.push(input);
      return new Response(null, { status: 204 });
    });

    await coordinator.signOut();

    expect(calls).toEqual(["https://auth.test/logout"]);
  });

  test("rejects the waiters of a refresh in flight and discards its token", async () => {
    const gate = deferred<OAuth2Token>();
    const source = scriptedSource(() => gate.promise, { accessToken: "after" });
    const { coordinator } = setup(source);

    const waiter = failureOf(() => coordinator.token(request()));
    await until(() => source.requests.length === 1);
    await coordinator.signOut();
    expect(isOAuth2SignedOutError(await waiter)).toBe(true);
    gate.resolve({ accessToken: "discarded" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(coordinator.current()).toBeUndefined();
    coordinator.resume();
    expect(await coordinator.token(request())).toEqual({ token: { accessToken: "after" }, generation: 2 });
  });

  test("a refresh from before a sign-out never clears the refresh started after resume", async () => {
    const stale = deferred<OAuth2Token>();
    const fresh = deferred<OAuth2Token>();
    const source = scriptedSource(
      () => stale.promise,
      () => fresh.promise,
    );
    const { coordinator } = setup(source);

    void failureOf(() => coordinator.token(request()));
    await until(() => source.requests.length === 1);
    await coordinator.signOut();
    coordinator.resume();
    const waiter = coordinator.token(request());
    await until(() => source.requests.length === 2);
    stale.resolve({ accessToken: "stale" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const joined = coordinator.token(request());
    fresh.resolve({ accessToken: "fresh" });

    expect(await waiter).toEqual({ token: { accessToken: "fresh" }, generation: 2 });
    expect(await joined).toEqual(await waiter);
    expect(source.requests).toHaveLength(2);
  });

  test("a refusal that lands after a sign-out is not retried", async () => {
    const gate = deferred<OAuth2Token>();
    const source = scriptedSource(() => gate.promise, { accessToken: "after" });
    const { coordinator, events } = setup(source);

    const waiter = failureOf(() => coordinator.token(request()));
    await until(() => source.requests.length === 1);
    await coordinator.signOut();
    gate.reject(refused());
    await waiter;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(source.requests).toHaveLength(1);
    expect(events.map((e) => e.reason)).toEqual(["requested"]);
  });

  test("a second refusal that lands after a sign-out does not sign out again", async () => {
    const retry = deferred<OAuth2Token>();
    const source = scriptedSource(refused(), () => retry.promise);
    const { coordinator, events } = setup(source);

    const waiter = failureOf(() => coordinator.token(request()));
    await until(() => source.requests.length === 2);
    await coordinator.signOut();
    retry.reject(refused());
    const error = await waiter;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect((error as { reason: string }).reason).toBe("requested");
    expect(events.map((e) => e.reason)).toEqual(["requested"]);
  });

  test("resume fires resumed once with the generation it left the signed-out state at", async () => {
    const { coordinator, resumed } = setup(scriptedSource({ accessToken: "first" }));

    await coordinator.token(request());
    await coordinator.signOut();
    expect(resumed).toEqual([]);
    coordinator.resume();
    coordinator.resume();

    expect(resumed).toEqual([{ generation: 2 }]);
  });

  test("resume while signed in leaves the session, fires nothing, and a later sign-out still rejects its waiters", async () => {
    const gate = deferred<OAuth2Token>();
    const { coordinator, resumed } = setup(scriptedSource(() => gate.promise));

    const waiter = failureOf(() => coordinator.token(request()));
    coordinator.resume();
    await coordinator.signOut();

    expect(isOAuth2SignedOutError(await waiter)).toBe(true);
    expect(resumed).toEqual([]);
  });

  test("a throwing listener never stops the listeners after it, and an unsubscribed one hears nothing", async () => {
    const { coordinator, events } = setup(scriptedSource({ accessToken: "first" }));
    const later: SignedOutEvent[] = [];
    const gone: SignedOutEvent[] = [];
    coordinator.signedOut.on(() => {
      throw new Error("listener failed");
    });
    coordinator.signedOut.on((event) => later.push(event));
    const unsubscribe = coordinator.signedOut.on((event) => gone.push(event));
    unsubscribe();

    await coordinator.signOut();

    expect(events).toHaveLength(1);
    expect(later).toEqual(events);
    expect(gone).toEqual([]);
  });

  test("keeps tokens out of the signed-out error and the event", async () => {
    const { coordinator, events } = setup(scriptedSource({ accessToken: "secret-token" }, refused()));

    const first = await coordinator.token(request());
    const error = await failureOf(() => coordinator.refresh(request(), first.generation));

    expect((error as Error).message).not.toContain("secret-token");
    expect(JSON.stringify(events)).not.toContain("secret-token");
  });

  test("a closed handle's token() and refresh() reject with an OAuth2TokenError carrying no token, and never call a source", async () => {
    const time = createManualTime(START);
    const old = scriptedSource({ accessToken: "old-secret" });
    const fresh = scriptedSource({ accessToken: "new-secret" });
    const options = { scope: "api", clock: time.clock, scheduler: time.scheduler, locks: null, channel: null };
    const one = createTokenCoordinator({ ...options, source: old });
    const held = await one.token(request());
    one.close();
    const two = createTokenCoordinator({ ...options, source: fresh });

    const tokenFailure = await failureOf(() => one.token(request()));
    const refreshFailure = await failureOf(() => one.refresh(request(), held.generation));

    for (const failure of [tokenFailure, refreshFailure]) {
      expect(isOAuth2TokenError(failure)).toBe(true);
      expect((failure as Error).message).toContain("closed");
      expect((failure as Error).message).not.toContain("secret");
    }
    expect(old.requests).toHaveLength(1);
    expect(fresh.requests).toHaveLength(0);
    expect(two.current()).toBeUndefined();
    two.close();
  });
});

describe("createTokenCoordinator options", () => {
  const locks: TokenCoordinatorLocks = { request: async (_name, _options, callback) => callback(null) };
  const channel = (_name: string): TokenCoordinatorChannel => ({
    postMessage: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    close: () => {},
  });

  test.each([
    ["a missing scope", { scope: undefined }],
    ["an empty scope", { scope: "" }],
    ["a scope that is not a string", { scope: 1 }],
    ["a missing source", { source: undefined }],
    ["a source without getToken", { source: {} }],
    ["a negative refreshSkewMs", { refreshSkewMs: -1 }],
    ["a NaN refreshSkewMs", { refreshSkewMs: Number.NaN }],
    ["a zero refreshTimeoutMs", { refreshTimeoutMs: 0 }],
    ["a non-finite refreshTimeoutMs", { refreshTimeoutMs: Number.POSITIVE_INFINITY }],
    ["a fetch that is not a function", { fetch: "fetch" }],
    ["a negative askTimeoutMs", { askTimeoutMs: -1 }],
    ["a non-finite askTimeoutMs", { askTimeoutMs: Number.POSITIVE_INFINITY }],
    ["locks without request", { locks: {} }],
    ["a channel that is not a function", { channel: {} }],
  ])("rejects %s with an HttpConfigError", (_name, overrides) => {
    const options = { scope: "api", source: scriptedSource({ accessToken: "a" }), ...overrides } as TokenCoordinatorOptions;

    let error: unknown;
    try {
      createTokenCoordinator(options);
    } catch (thrown) {
      error = thrown;
    }

    expect(isHttpConfigError(error)).toBe(true);
  });

  test.each([
    ["null locks and channel", { locks: null, channel: null }],
    ["injected locks and channel", { locks, channel, askTimeoutMs: 0 }],
    ["a zero askTimeoutMs", { askTimeoutMs: 0 }],
    ["a zero refreshSkewMs", { refreshSkewMs: 0 }],
  ])("accepts %s", async (_name, overrides) => {
    const { coordinator } = setup(scriptedSource({ accessToken: "a" }), overrides);

    expect((await coordinator.token(request())).token.accessToken).toBe("a");
  });

  test("navigator.locks and a BroadcastChannel factory fit the option types", () => {
    const platformLocks: TokenCoordinatorLocks | undefined = (globalThis.navigator as Navigator | undefined)?.locks;
    const platformChannel: (name: string) => TokenCoordinatorChannel = (name) => new BroadcastChannel(name);

    expect(platformLocks === undefined || typeof platformLocks.request === "function").toBe(true);
    expect(typeof platformChannel).toBe("function");
  });
});

const NAME = "vipengele.http.token-coordinator:api";

type Sent = { readonly name: string; readonly data: Record<string, unknown> };
type Listener = (event: { readonly data: unknown }) => void;

/**
 * A fake BroadcastChannel network. A message reaches every other open channel of its name, cloned,
 * on a microtask; `hold` models delivery lag by queueing messages until `release`. `inject` delivers
 * a message from outside every coordinator at once.
 */
function createBus() {
  const channels = new Set<{ readonly name: string; readonly listeners: Set<Listener> }>();
  const sent: Sent[] = [];
  let held: Array<() => void> | undefined;
  function deliver(from: unknown, name: string, data: unknown): void {
    for (const channel of [...channels]) {
      if (channel !== from && channel.name === name) {
        for (const listener of [...channel.listeners]) {
          listener({ data: structuredClone(data) });
        }
      }
    }
  }
  const open = (name: string): TokenCoordinatorChannel => {
    const channel = { name, listeners: new Set<Listener>() };
    channels.add(channel);
    return {
      postMessage(message) {
        sent.push({ name, data: structuredClone(message) as Record<string, unknown> });
        const send = () => deliver(channel, name, message);
        if (held === undefined) {
          queueMicrotask(send);
        } else {
          held.push(send);
        }
      },
      addEventListener: (_type, listener) => channel.listeners.add(listener),
      removeEventListener: (_type, listener) => channel.listeners.delete(listener),
      close: () => channels.delete(channel),
    };
  };
  return {
    open,
    sent,
    of: (type: string) => sent.filter((m) => m.data.type === type).map((m) => m.data),
    openChannels: () => channels.size,
    hold() {
      held = [];
    },
    release() {
      const queued = held ?? [];
      held = undefined;
      for (const send of queued) {
        send();
      }
    },
    inject: (data: unknown) => deliver(undefined, NAME, data),
  };
}

/** A fake LockManager: one holder per name, waiters granted in order, a waiter's abort rejects it with the signal's reason. */
function createLocks() {
  const waiting = new Map<string, Array<() => void>>();
  const busy = new Set<string>();
  const requested: string[] = [];
  const next = (name: string): void => waiting.get(name)?.shift()?.();
  const locks: TokenCoordinatorLocks = {
    request<T>(name: string, { signal }: { readonly signal?: AbortSignal }, callback: (lock: unknown) => Promise<T>) {
      requested.push(name);
      return new Promise<T>((resolve, reject) => {
        const queue = waiting.get(name) ?? [];
        waiting.set(name, queue);
        const onAbort = (): void => {
          queue.splice(queue.indexOf(grant), 1);
          reject(signal?.reason);
        };
        const grant = (): void => {
          signal?.removeEventListener("abort", onAbort);
          busy.add(name);
          void Promise.resolve()
            .then(() => callback(null))
            .then(resolve, reject)
            .finally(() => {
              busy.delete(name);
              next(name);
            });
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        queue.push(grant);
        if (!busy.has(name)) {
          next(name);
        }
      });
    },
  };
  return { locks, requested };
}

/** Every tab of a test on one clock, one bus and one lock manager; each tab is a realm of its own. */
function createTabs() {
  const time = createManualTime(START);
  const bus = createBus();
  const { locks, requested } = createLocks();
  function open(source: OAuth2TokenSource, options: Partial<TokenCoordinatorOptions> = {}) {
    resetCoordinatorRealm();
    const coordinator = createTokenCoordinator({
      scope: "api",
      source,
      clock: time.clock,
      scheduler: time.scheduler,
      locks,
      channel: bus.open,
      ...options,
    });
    const events: SignedOutEvent[] = [];
    coordinator.signedOut.on((event) => events.push(event));
    const resumed: ResumedEvent[] = [];
    coordinator.resumed.on((event) => resumed.push(event));
    return { coordinator, events, resumed };
  }
  /** The first token of a tab with no sibling to answer it: it asks, waits out the ask and refreshes. */
  async function alone(coordinator: { token(r: ReturnType<typeof request>): Promise<unknown> }) {
    const pending = coordinator.token(request());
    await until(() => time.pendingSleeps === 1);
    await time.advance(500);
    return pending;
  }
  return { time, bus, locks, requested, open, alone };
}

const settle = (): Promise<void> => until(() => true).then(() => new Promise((resolve) => setTimeout(resolve, 0)));

/** The tab id of the coordinator that broadcast `accessToken`. */
function tabOf(bus: ReturnType<typeof createBus>, accessToken: string): string {
  const message = bus.of("token").find((m) => (m.token as OAuth2Token).accessToken === accessToken);
  return message?.tab as string;
}

describe("createTokenCoordinator across tabs", () => {
  test("a tab holding no token asks, adopts a sibling's fresh token without refreshing, and nothing but token fields travels", async () => {
    const tabs = createTabs();
    const issued = { accessToken: "shared", expiresAt: START + HOUR, refreshToken: "never-sent" } as OAuth2Token;
    const sourceA = scriptedSource(issued);
    const a = tabs.open(sourceA);
    await tabs.alone(a.coordinator);
    const sourceB = scriptedSource({ accessToken: "unused" });
    const b = tabs.open(sourceB);

    const adopted = await b.coordinator.token(request());

    expect(adopted).toEqual({ token: { accessToken: "shared", expiresAt: START + HOUR }, generation: 1 });
    expect(sourceB.requests).toHaveLength(0);
    expect(tabs.time.pendingSleeps).toBe(0);
    expect(tabs.requested).toEqual([NAME]);
    expect(tabs.bus.sent.map((m) => m.data.type)).toEqual(["ask", "token", "ask", "answer"]);
    expect(tabs.bus.sent.every((m) => m.name === NAME)).toBe(true);
    expect(tabs.bus.of("answer")[0]?.by).toBe(tabOf(tabs.bus, "shared"));
    for (const { data } of tabs.bus.sent) {
      expect(Object.keys(data).every((key) => ["type", "tab", "by", "generation", "token", "reason"].includes(key))).toBe(true);
      expect(Object.keys(data.token ?? {}).every((key) => ["accessToken", "expiresAt"].includes(key))).toBe(true);
    }
    expect(JSON.stringify(tabs.bus.sent)).not.toContain("never-sent");
  });

  test("a fresh tab joining tabs whose tokens are stale starts from their generation, refreshes above it, and they adopt its token", async () => {
    const tabs = createTabs();
    const sourceA = scriptedSource(
      { accessToken: "a1", expiresAt: START + HOUR },
      { accessToken: "a2", expiresAt: START + HOUR },
      { accessToken: "a3", expiresAt: START + HOUR },
    );
    const a = tabs.open(sourceA);
    await tabs.alone(a.coordinator);
    await a.coordinator.refresh(request(), 1);
    await a.coordinator.refresh(request(), 2);
    const sourceB = scriptedSource({ accessToken: "unused" });
    const b = tabs.open(sourceB);
    expect((await b.coordinator.token(request())).generation).toBe(3);
    await tabs.time.advance(HOUR);
    const sourceC = scriptedSource({ accessToken: "c4", expiresAt: START + 3 * HOUR });
    const c = tabs.open(sourceC);

    const fresh = await tabs.alone(c.coordinator);
    await settle();

    expect(fresh).toEqual({ token: { accessToken: "c4", expiresAt: START + 3 * HOUR }, generation: 4 });
    expect(
      tabs.bus
        .of("answer")
        .slice(1)
        .map((m) => [m.generation, m.token]),
    ).toEqual([
      [3, undefined],
      [3, undefined],
    ]);
    expect(a.coordinator.current()).toEqual(fresh);
    expect(b.coordinator.current()).toEqual(fresh);
    expect(await a.coordinator.token(request())).toEqual(fresh);
    expect(sourceA.requests).toHaveLength(3);
    expect(sourceB.requests).toHaveLength(0);
  });

  test("two tokens at one generation, broadcast with lag, converge on the lower tab id's token", async () => {
    const tabs = createTabs();
    const a = tabs.open(scriptedSource({ accessToken: "a1" }, { accessToken: "a2" }));
    await tabs.alone(a.coordinator);
    const b = tabs.open(scriptedSource({ accessToken: "b2" }));
    await b.coordinator.token(request());

    tabs.bus.hold();
    expect((await a.coordinator.refresh(request(), 1)).generation).toBe(2);
    expect((await b.coordinator.refresh(request(), 1)).generation).toBe(2);
    tabs.bus.release();
    await settle();

    const winner = tabOf(tabs.bus, "a2") < tabOf(tabs.bus, "b2") ? "a2" : "b2";
    expect(a.coordinator.current()).toEqual({ token: { accessToken: winner }, generation: 2 });
    expect(b.coordinator.current()).toEqual(a.coordinator.current());
  });

  test("two tabs asking at once never refresh concurrently, and the second adopts the first's token under the lock", async () => {
    const tabs = createTabs();
    let active = 0;
    let most = 0;
    const gate = deferred<void>();
    const counted = (accessToken: string) =>
      scriptedSource(async () => {
        active += 1;
        most = Math.max(most, active);
        await gate.promise;
        active -= 1;
        return { accessToken };
      });
    const sourceA = counted("a");
    const sourceB = counted("b");
    const a = tabs.open(sourceA);
    const b = tabs.open(sourceB);

    const waiters = [a.coordinator.token(request()), b.coordinator.token(request())];
    await until(() => tabs.time.pendingSleeps === 2);
    await tabs.time.advance(500);
    await until(() => sourceA.requests.length + sourceB.requests.length === 1);
    await settle();
    expect(sourceA.requests.length + sourceB.requests.length).toBe(1);
    gate.resolve();
    const [tokenA, tokenB] = await Promise.all(waiters);

    expect(most).toBe(1);
    expect(tokenA).toEqual(tokenB);
    expect(tokenA?.generation).toBe(1);
    expect(sourceA.requests.length + sourceB.requests.length).toBe(1);
    expect(tabs.bus.of("answer").map((m) => m.generation)).toEqual([0, 0]);
  });

  test("a tab that raised its generation from an answer adopts a token answered at that generation", async () => {
    const tabs = createTabs();
    const source = scriptedSource({ accessToken: "unused" });
    const c = tabs.open(source);

    const pending = c.coordinator.token(request());
    await until(() => tabs.bus.of("ask").length === 1);
    tabs.bus.inject({ type: "answer", tab: "x", generation: 3 });
    tabs.bus.inject({ type: "answer", tab: "y", generation: 3, token: { accessToken: "answered" } });

    expect(await pending).toEqual({ token: { accessToken: "answered" }, generation: 3 });
    expect(source.requests).toHaveLength(0);
  });

  test("a refusal adopts a newer token a sibling broadcast meanwhile instead of retrying", async () => {
    const tabs = createTabs();
    const source = scriptedSource(async () => {
      tabs.bus.inject({ type: "token", tab: "sibling", generation: 7, token: { accessToken: "from-sibling" } });
      throw refused();
    });
    const a = tabs.open(source);

    const adopted = await tabs.alone(a.coordinator);

    expect(adopted).toEqual({ token: { accessToken: "from-sibling" }, generation: 7 });
    expect(source.requests).toHaveLength(1);
    expect(a.events).toEqual([]);
  });

  test("a refusal is retried once holding the lock", async () => {
    const tabs = createTabs();
    const source = scriptedSource(refused(), { accessToken: "granted" });
    const a = tabs.open(source, { askTimeoutMs: 0 });

    expect(await a.coordinator.token(request())).toEqual({ token: { accessToken: "granted" }, generation: 1 });
    expect(source.requests).toHaveLength(2);
    expect(tabs.requested).toEqual([NAME]);
  });

  test("a second refusal signs every tab out with reason refused, and a sibling never broadcasts it again", async () => {
    const tabs = createTabs();
    const signOutA = vi.fn(async (_request: OAuth2SignOutRequest) => {});
    const signOutB = vi.fn(async (_request: OAuth2SignOutRequest) => {});
    const a = tabs.open(Object.assign(scriptedSource({ accessToken: "a1" }), { signOut: signOutA }));
    await tabs.alone(a.coordinator);
    const b = tabs.open(Object.assign(scriptedSource(refused()), { signOut: signOutB }));
    await b.coordinator.token(request());

    const error = await failureOf(() => b.coordinator.refresh(request(), 1));
    await settle();

    expect((error as { reason: string }).reason).toBe("refused");
    expect(b.events).toEqual([{ reason: "refused", generation: 2 }]);
    expect(a.events).toEqual([{ reason: "refused", generation: 2 }]);
    expect(a.coordinator.current()).toBeUndefined();
    expect(tabs.bus.of("signed-out")).toEqual([{ type: "signed-out", tab: expect.any(String), generation: 2, reason: "refused" }]);
    expect(signOutA).not.toHaveBeenCalled();
    expect(signOutB).not.toHaveBeenCalled();
    expect(isOAuth2SignedOutError(await failureOf(() => a.coordinator.token(request())))).toBe(true);
  });

  test("signOut reaches every tab once, and only the tab signing out calls its source", async () => {
    const tabs = createTabs();
    const signOutA = vi.fn(async (_request: OAuth2SignOutRequest) => {});
    const signOutB = vi.fn(async (_request: OAuth2SignOutRequest) => {});
    const a = tabs.open(Object.assign(scriptedSource({ accessToken: "a1" }), { signOut: signOutA }));
    await tabs.alone(a.coordinator);
    const b = tabs.open(Object.assign(scriptedSource({ accessToken: "unused" }), { signOut: signOutB }));
    await b.coordinator.token(request());

    await a.coordinator.signOut();
    await settle();

    expect(a.events).toEqual([{ reason: "requested", generation: 2 }]);
    expect(b.events).toEqual([{ reason: "requested", generation: 2 }]);
    expect(signOutA).toHaveBeenCalledTimes(1);
    expect(signOutB).not.toHaveBeenCalled();
    expect(tabs.bus.of("signed-out")).toHaveLength(1);
    expect(b.coordinator.current()).toBeUndefined();
    expect(isOAuth2SignedOutError(await failureOf(() => b.coordinator.token(request())))).toBe(true);
  });

  test("a signed-out tab adopts no token, hears no second sign-out, and ignores a refused sign-out older than its generation", async () => {
    const tabs = createTabs();
    const a = tabs.open(scriptedSource({ accessToken: "a1" }));
    await tabs.alone(a.coordinator);
    const b = tabs.open(scriptedSource({ accessToken: "b1" }), { askTimeoutMs: 0 });
    await b.coordinator.token(request());
    await settle();
    expect(b.coordinator.current()?.generation).toBe(1);

    tabs.bus.inject({ type: "signed-out", tab: "x", generation: 0, reason: "refused" });
    expect(a.events).toEqual([]);
    expect(a.coordinator.current()?.generation).toBe(1);
    await a.coordinator.signOut();
    tabs.bus.inject({ type: "token", tab: "x", generation: 99, token: { accessToken: "late" } });
    tabs.bus.inject({ type: "signed-out", tab: "x", generation: 99, reason: "refused" });

    expect(a.coordinator.current()).toBeUndefined();
    expect(a.events.map((e) => e.reason)).toEqual(["requested"]);
  });

  test("a requested sign-out below a tab's generation still signs it out, once, without lowering its generation", async () => {
    const tabs = createTabs();
    const a = tabs.open(scriptedSource({ accessToken: "a1" }, { accessToken: "a2" }, { accessToken: "a3" }), { askTimeoutMs: 0 });
    await a.coordinator.token(request());
    await a.coordinator.refresh(request(), 1);
    await a.coordinator.refresh(request(), 2);
    expect(a.coordinator.current()?.generation).toBe(3);

    tabs.bus.inject({ type: "signed-out", tab: "x", generation: 2, reason: "requested" });
    tabs.bus.inject({ type: "signed-out", tab: "y", generation: 2, reason: "requested" });
    await settle();

    expect(a.coordinator.current()).toBeUndefined();
    expect(a.events).toEqual([{ reason: "requested", generation: 3 }]);
    expect(tabs.bus.of("signed-out")).toEqual([]);
    expect(isOAuth2SignedOutError(await failureOf(() => a.coordinator.token(request())))).toBe(true);
  });

  test("a refused sign-out below a tab's generation leaves it signed in with its token", async () => {
    const tabs = createTabs();
    const a = tabs.open(scriptedSource({ accessToken: "a1" }, { accessToken: "a2" }), { askTimeoutMs: 0 });
    await a.coordinator.token(request());
    await a.coordinator.refresh(request(), 1);

    tabs.bus.inject({ type: "signed-out", tab: "x", generation: 1, reason: "refused" });
    await settle();

    expect(a.coordinator.current()).toEqual({ token: { accessToken: "a2" }, generation: 2 });
    expect(a.events).toEqual([]);
    expect(await a.coordinator.token(request())).toEqual({ token: { accessToken: "a2" }, generation: 2 });
  });

  test("a transport failure signs nobody out and leaves every tab's token as it was", async () => {
    const tabs = createTabs();
    const failure = unreachable();
    const a = tabs.open(scriptedSource({ accessToken: "a1" }));
    await tabs.alone(a.coordinator);
    const b = tabs.open(scriptedSource(failure));
    await b.coordinator.token(request());

    const error = await failureOf(() => b.coordinator.refresh(request(), 1));
    await settle();

    expect(error).toBe(failure);
    expect(a.events).toEqual([]);
    expect(b.events).toEqual([]);
    expect(tabs.bus.of("signed-out")).toEqual([]);
    expect(b.coordinator.current()).toEqual({ token: { accessToken: "a1" }, generation: 1 });
    expect(a.coordinator.current()).toEqual(b.coordinator.current());
  });

  test("bounds the wait for the lock by refreshTimeoutMs and fails with an OAuth2TokenError", async () => {
    const tabs = createTabs();
    const release = deferred<void>();
    void tabs.locks.request(NAME, {}, () => release.promise);
    const source = scriptedSource({ accessToken: "later" });
    const a = tabs.open(source, { askTimeoutMs: 0, refreshTimeoutMs: 2_000 });

    const pending = failureOf(() => a.coordinator.token(request()));
    await until(() => tabs.time.pendingSleeps === 1);
    await tabs.time.advance(2_000);
    const error = await pending;
    release.resolve();

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as Error).cause).toBeUndefined();
    expect(source.requests).toHaveLength(0);
    expect((error as OAuth2TokenError).timedOut).toBe(true);
    expect((await a.coordinator.token(request())).token.accessToken).toBe("later");
  });

  test("a sign-out while waiting for the lock never calls the source once the lock is granted", async () => {
    const tabs = createTabs();
    const release = deferred<void>();
    void tabs.locks.request(NAME, {}, () => release.promise);
    const source = scriptedSource({ accessToken: "discarded" });
    const a = tabs.open(source, { askTimeoutMs: 0 });

    const waiter = failureOf(() => a.coordinator.token(request()));
    await until(() => tabs.requested.length === 2);
    await a.coordinator.signOut();
    release.resolve();
    await settle();

    expect(isOAuth2SignedOutError(await waiter)).toBe(true);
    expect(source.requests).toHaveLength(0);
    expect(a.coordinator.current()).toBeUndefined();
  });

  test("adopts a broadcast token only above its generation, or at it from a lower tab id", async () => {
    const tabs = createTabs();
    const a = tabs.open(scriptedSource({ accessToken: "own" }));
    await tabs.alone(a.coordinator);
    const own = a.coordinator.current();

    tabs.bus.inject({ type: "token", tab: "x", generation: 0, token: { accessToken: "older" } });
    tabs.bus.inject({ type: "token", tab: "g", generation: 1, token: { accessToken: "higher-tab" } });
    tabs.bus.inject({ type: "answer", tab: "x", generation: 1 });
    expect(a.coordinator.current()).toEqual(own);

    tabs.bus.inject({ type: "token", tab: "0", generation: 1, token: { accessToken: "lower-tab" } });
    expect(a.coordinator.current()).toEqual({ token: { accessToken: "lower-tab" }, generation: 1 });
    tabs.bus.inject({ type: "token", tab: "x", generation: 5, token: { accessToken: "newer", expiresAt: START + HOUR } });
    expect(a.coordinator.current()).toEqual({ token: { accessToken: "newer", expiresAt: START + HOUR }, generation: 5 });
  });

  test("a tie at one generation goes to the token installed by the lower tab id, not the lower answering tab", async () => {
    const tabs = createTabs();
    const a = tabs.open(scriptedSource({ accessToken: "own" }));
    await tabs.alone(a.coordinator);

    tabs.bus.inject({ type: "answer", tab: "0", by: "z", generation: 1, token: { accessToken: "higher-installer" } });
    expect(a.coordinator.current()).toEqual({ token: { accessToken: "own" }, generation: 1 });

    tabs.bus.inject({ type: "answer", tab: "z", by: "0", generation: 1, token: { accessToken: "lower-installer" } });
    expect(a.coordinator.current()).toEqual({ token: { accessToken: "lower-installer" }, generation: 1 });
  });

  test.each([
    ["a non-string", 5],
    ["an empty string", ""],
    ["null", null],
  ])("reads an answer whose installer is %s as installed by its sender", async (_name, by) => {
    const tabs = createTabs();
    const a = tabs.open(scriptedSource({ accessToken: "own" }));
    await tabs.alone(a.coordinator);

    tabs.bus.inject({ type: "answer", tab: "z", by, generation: 1, token: { accessToken: "higher-sender" } });
    expect(a.coordinator.current()).toEqual({ token: { accessToken: "own" }, generation: 1 });

    tabs.bus.inject({ type: "answer", tab: "0", by, generation: 1, token: { accessToken: "lower-sender" } });
    expect(a.coordinator.current()).toEqual({ token: { accessToken: "lower-sender" }, generation: 1 });
  });

  test("a tab whose token a server rejected never re-adopts it from a sibling's answer, and refreshes instead", async () => {
    const tabs = createTabs();
    const source = scriptedSource({ accessToken: "dead" }, { accessToken: "fresh" });
    const a = tabs.open(source);
    await tabs.alone(a.coordinator);
    const release = deferred<void>();
    void tabs.locks.request(NAME, {}, () => release.promise);

    const pending = a.coordinator.refresh(request(), 1);
    await until(() => tabs.requested.length === 3);
    tabs.bus.inject({ type: "answer", tab: "0", by: "0", generation: 1, token: { accessToken: "dead" } });
    release.resolve();

    expect(await pending).toEqual({ token: { accessToken: "fresh" }, generation: 2 });
    expect(reasons(source)).toEqual(["initial", "rejected"]);
  });

  test("ignores its own broadcasts", async () => {
    const tabs = createTabs();
    const a = tabs.open(scriptedSource({ accessToken: "own" }));
    await tabs.alone(a.coordinator);
    const tab = tabOf(tabs.bus, "own");
    const sent = tabs.bus.sent.length;

    tabs.bus.inject({ type: "token", tab, generation: 9, token: { accessToken: "echo" } });
    tabs.bus.inject({ type: "ask", tab });
    tabs.bus.inject({ type: "signed-out", tab, generation: 9, reason: "requested" });
    await settle();

    expect(a.coordinator.current()).toEqual({ token: { accessToken: "own" }, generation: 1 });
    expect(a.events).toEqual([]);
    expect(tabs.bus.sent).toHaveLength(sent);
  });

  test("a resume reaches every signed-out tab, which resumes and fires resumed without broadcasting it again", async () => {
    const tabs = createTabs();
    const a = tabs.open(scriptedSource({ accessToken: "a1" }));
    await tabs.alone(a.coordinator);
    const sourceB = scriptedSource({ accessToken: "b1" }, { accessToken: "b3" });
    const b = tabs.open(sourceB, { askTimeoutMs: 0 });
    await b.coordinator.token(request());
    await a.coordinator.signOut();
    await settle();

    a.coordinator.resume();
    await settle();

    expect(tabs.bus.of("resumed")).toEqual([{ type: "resumed", tab: tabs.bus.of("signed-out")[0]?.tab, generation: 2 }]);
    expect(b.events.map((e) => e.reason)).toEqual(["requested"]);
    expect(a.resumed).toEqual([{ generation: 2 }]);
    expect(b.resumed).toEqual([{ generation: 2 }]);
    expect(await b.coordinator.token(request())).toEqual({ token: { accessToken: "b3" }, generation: 3 });
    await settle();
    expect(tabs.bus.of("resumed")).toHaveLength(1);
    expect(a.coordinator.current()).toEqual({ token: { accessToken: "b3" }, generation: 3 });
  });

  test("a signed-out tab ignores a resume older than its sign-out, and resumes on one at its generation", async () => {
    const tabs = createTabs();
    const a = tabs.open(scriptedSource({ accessToken: "a1" }, { accessToken: "a3" }), { askTimeoutMs: 0 });
    await a.coordinator.token(request());
    await a.coordinator.signOut();

    tabs.bus.inject({ type: "resumed", tab: "x", generation: 1 });
    expect(isOAuth2SignedOutError(await failureOf(() => a.coordinator.token(request())))).toBe(true);
    expect(a.resumed).toEqual([]);

    tabs.bus.inject({ type: "resumed", tab: "x", generation: 2 });
    expect(a.resumed).toEqual([{ generation: 2 }]);
    expect(await a.coordinator.token(request())).toEqual({ token: { accessToken: "a3" }, generation: 3 });
    expect(a.events.map((e) => e.reason)).toEqual(["requested"]);
    expect(tabs.bus.of("resumed")).toEqual([]);
  });

  test.each([
    ["its own tab", (tab: string) => ({ type: "resumed", tab, generation: 9 })],
    ["no generation", () => ({ type: "resumed", tab: "x" })],
    ["a negative generation", () => ({ type: "resumed", tab: "x", generation: -1 })],
    ["an empty tab", () => ({ type: "resumed", tab: "", generation: 9 })],
  ])("a signed-out tab ignores a resume from %s", async (_name, data) => {
    const tabs = createTabs();
    const a = tabs.open(scriptedSource({ accessToken: "a1" }), { askTimeoutMs: 0 });
    await a.coordinator.token(request());
    await a.coordinator.signOut();
    const tab = tabs.bus.of("signed-out")[0]?.tab as string;

    tabs.bus.inject(data(tab));
    await settle();

    expect(isOAuth2SignedOutError(await failureOf(() => a.coordinator.token(request())))).toBe(true);
    expect(tabs.bus.of("resumed")).toEqual([]);
    expect(a.resumed).toEqual([]);
  });

  test("a resume heard while signed in leaves the session and fires nothing, so a later sign-out still rejects its waiters", async () => {
    const tabs = createTabs();
    const gate = deferred<OAuth2Token>();
    const a = tabs.open(
      scriptedSource({ accessToken: "a1" }, () => gate.promise),
      { askTimeoutMs: 0 },
    );
    await a.coordinator.token(request());
    const sent = tabs.bus.sent.length;
    const waiter = failureOf(() => a.coordinator.refresh(request(), 1));

    tabs.bus.inject({ type: "resumed", tab: "x", generation: 1 });
    await settle();
    expect(a.coordinator.current()).toEqual({ token: { accessToken: "a1" }, generation: 1 });
    expect(tabs.bus.sent).toHaveLength(sent);
    expect(a.resumed).toEqual([]);
    await a.coordinator.signOut();
    gate.resolve({ accessToken: "discarded" });

    expect(isOAuth2SignedOutError(await waiter)).toBe(true);
    expect(a.events.map((e) => e.reason)).toEqual(["requested"]);
  });

  const token = { accessToken: "valid" };
  test.each([
    ["null", null],
    ["a string", "token"],
    ["no tab", { type: "token", generation: 9, token }],
    ["an empty tab", { type: "token", tab: "", generation: 9, token }],
    ["a negative generation", { type: "token", tab: "x", generation: -1, token }],
    ["a fractional generation", { type: "token", tab: "x", generation: 1.5, token }],
    ["a string generation", { type: "token", tab: "x", generation: "9", token }],
    ["an unknown sign-out reason", { type: "signed-out", tab: "x", generation: 9, reason: "bored" }],
    ["a token message without a token", { type: "token", tab: "x", generation: 9 }],
    ["a null token", { type: "token", tab: "x", generation: 9, token: null }],
    ["a non-string access token", { type: "token", tab: "x", generation: 9, token: { accessToken: 5 } }],
    ["an access token outside b64token", { type: "token", tab: "x", generation: 9, token: { accessToken: "bad token" } }],
    ["a string expiresAt", { type: "answer", tab: "x", generation: 9, token: { accessToken: "valid", expiresAt: "soon" } }],
    ["an infinite expiresAt", { type: "token", tab: "x", generation: 9, token: { accessToken: "valid", expiresAt: Infinity } }],
    ["an unknown type", { type: "rotate", tab: "x", generation: 9, token }],
  ])("ignores a message with %s", async (_name, data) => {
    const tabs = createTabs();
    const a = tabs.open(scriptedSource({ accessToken: "own" }));
    await tabs.alone(a.coordinator);
    const sent = tabs.bus.sent.length;

    tabs.bus.inject(data);
    await settle();

    expect(a.coordinator.current()).toEqual({ token: { accessToken: "own" }, generation: 1 });
    expect(a.events).toEqual([]);
    expect(tabs.bus.sent).toHaveLength(sent);
  });

  test("an ask started after a sign-out and a resume still wakes on a sibling's token once the earlier ask has ended", async () => {
    const tabs = createTabs();
    const a = tabs.open(scriptedSource({ accessToken: "unused" }));
    const abandoned = failureOf(() => a.coordinator.token(request()));
    await until(() => tabs.time.pendingSleeps === 1);
    await a.coordinator.signOut();
    await tabs.time.advance(100);
    a.coordinator.resume();
    const asked = a.coordinator.token(request());
    await until(() => tabs.time.pendingSleeps === 2);
    await tabs.time.advance(400);
    expect(isOAuth2SignedOutError(await abandoned)).toBe(true);

    tabs.bus.inject({ type: "token", tab: "sibling", generation: 5, token: { accessToken: "sibling-token" } });
    await settle();

    expect(tabs.time.pendingSleeps).toBe(0);
    expect(await asked).toEqual({ token: { accessToken: "sibling-token" }, generation: 5 });
  });
});

describe("createTokenCoordinator without a lock or a channel", () => {
  test("with both null, tabs neither talk nor lock and each refreshes on its own", async () => {
    const tabs = createTabs();
    const sourceA = scriptedSource({ accessToken: "a" });
    const sourceB = scriptedSource({ accessToken: "b" });
    const a = tabs.open(sourceA, { locks: null, channel: null });
    const b = tabs.open(sourceB, { locks: null, channel: null });

    expect((await a.coordinator.token(request())).token.accessToken).toBe("a");
    expect((await b.coordinator.token(request())).token.accessToken).toBe("b");
    expect(tabs.bus.sent).toEqual([]);
    expect(tabs.requested).toEqual([]);
  });

  test("without a channel it never asks but still refreshes under the lock", async () => {
    const tabs = createTabs();
    const a = tabs.open(scriptedSource({ accessToken: "a" }), { channel: null });

    expect((await a.coordinator.token(request())).token.accessToken).toBe("a");
    expect(tabs.requested).toEqual([NAME]);
    expect(tabs.bus.sent).toEqual([]);
  });

  test("without locks it asks, refreshes and broadcasts", async () => {
    const tabs = createTabs();
    const a = tabs.open(scriptedSource({ accessToken: "a" }), { locks: null });

    expect((await tabs.alone(a.coordinator)) as unknown).toEqual({ token: { accessToken: "a" }, generation: 1 });
    expect(tabs.requested).toEqual([]);
    expect(tabs.bus.sent.map((m) => m.data.type)).toEqual(["ask", "token"]);
  });

  test("detects navigator.locks and BroadcastChannel on globalThis when neither is given", async () => {
    const tabs = createTabs();
    vi.stubGlobal("navigator", { locks: tabs.locks });
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        constructor(name: string) {
          // biome-ignore lint/correctness/noConstructorReturn: a fake BroadcastChannel hands out a bus channel
          return tabs.bus.open(name);
        }
      },
    );
    const a = tabs.open(scriptedSource({ accessToken: "a" }), { locks: undefined, channel: undefined });

    await tabs.alone(a.coordinator);

    expect(tabs.requested).toEqual([NAME]);
    expect(tabs.bus.sent.map((m) => m.data.type)).toEqual(["ask", "token"]);
  });

  test("falls back to its realm alone when the runtime has neither", async () => {
    const tabs = createTabs();
    vi.stubGlobal("navigator", undefined);
    vi.stubGlobal("BroadcastChannel", undefined);
    const a = tabs.open(scriptedSource({ accessToken: "a" }), { locks: undefined, channel: undefined });

    expect((await a.coordinator.token(request())).token.accessToken).toBe("a");
    expect(tabs.time.pendingSleeps).toBe(0);
  });
});

describe("createTokenCoordinator handles", () => {
  test("close stops a tab hearing its siblings, and its token() rejects from then on", async () => {
    const tabs = createTabs();
    const a = tabs.open(scriptedSource({ accessToken: "a1" }, { accessToken: "a2" }));
    await tabs.alone(a.coordinator);
    const b = tabs.open(scriptedSource({ accessToken: "unused" }));
    await b.coordinator.token(request());
    expect(tabs.bus.openChannels()).toBe(2);

    b.coordinator.close();
    await a.coordinator.refresh(request(), 1);
    await settle();

    expect(tabs.bus.openChannels()).toBe(1);
    expect(b.coordinator.current()).toBeUndefined();
    expect(isOAuth2TokenError(await failureOf(() => b.coordinator.token(request())))).toBe(true);
  });

  test("a closed handle's current() returns undefined though it held a token", async () => {
    const time = createManualTime(START);
    const options = {
      scope: "api",
      source: scriptedSource({ accessToken: "held" }),
      clock: time.clock,
      scheduler: time.scheduler,
      locks: null,
      channel: null,
    };
    const handle = createTokenCoordinator(options);
    await handle.token(request());
    expect(handle.current()).toEqual({ token: { accessToken: "held" }, generation: 1 });

    handle.close();

    expect(handle.current()).toBeUndefined();
  });

  test("coordinators for one scope and one source in a realm share its state and the first one's options, and its channel and state until the last closes", async () => {
    const time = createManualTime(START);
    const bus = createBus();
    const source = scriptedSource({ accessToken: "first" });
    const options = { scope: "api", source, clock: time.clock, scheduler: time.scheduler, locks: null, channel: bus.open, askTimeoutMs: 0 };
    const one = createTokenCoordinator(options);
    const two = createTokenCoordinator({ ...options, channel: null });

    expect(await two.token(request())).toEqual({ token: { accessToken: "first" }, generation: 1 });
    expect(one.current()).toEqual(two.current());
    expect(source.requests).toHaveLength(1);
    expect(bus.openChannels()).toBe(1);

    one.close();
    one.close();
    expect(bus.openChannels()).toBe(1);
    two.close();
    expect(bus.openChannels()).toBe(0);
    const three = createTokenCoordinator(options);
    expect(bus.openChannels()).toBe(1);
    expect(three.current()).toBeUndefined();
    three.close();
  });

  test("rejects a second coordinator for a scope with a different source, naming the scope but no token, and registers no handle", async () => {
    const time = createManualTime(START);
    const bus = createBus();
    const first = scriptedSource({ accessToken: "first-secret" });
    const second = scriptedSource({ accessToken: "second-secret" });
    const options = { scope: "api", clock: time.clock, scheduler: time.scheduler, locks: null, channel: bus.open, askTimeoutMs: 0 };
    const one = createTokenCoordinator({ ...options, source: first });
    await one.token(request());

    let error: unknown;
    try {
      createTokenCoordinator({ ...options, source: second });
    } catch (thrown) {
      error = thrown;
    }

    expect(isHttpConfigError(error)).toBe(true);
    expect((error as Error).message).toContain('"api"');
    expect((error as Error).message).not.toContain("secret");
    expect(second.requests).toHaveLength(0);
    one.close();
    expect(bus.openChannels()).toBe(0);
  });

  test("a coordinator with a new source, created once every handle for the scope is closed, starts on a fresh state and never sees the old one's token", async () => {
    const time = createManualTime(START);
    const old = scriptedSource({ accessToken: "old-token" });
    const fresh = scriptedSource({ accessToken: "new-token" });
    const options = { scope: "api", clock: time.clock, scheduler: time.scheduler, locks: null, channel: null };
    const one = createTokenCoordinator({ ...options, source: old });
    expect(await one.token(request())).toEqual({ token: { accessToken: "old-token" }, generation: 1 });
    one.close();

    const two = createTokenCoordinator({ ...options, source: fresh });

    expect(two.current()).toBeUndefined();
    expect(await two.token(request())).toEqual({ token: { accessToken: "new-token" }, generation: 1 });
    expect(reasons(fresh)).toEqual(["initial"]);
    expect(old.requests).toHaveLength(1);
    expect(one.current()).toBeUndefined();
    expect(() => createTokenCoordinator({ ...options, source: old })).toThrowError(/open coordinator/);
    two.close();
  });

  test("listeners registered through a closed handle never fire on a later coordinator's sign-out or resume", async () => {
    const time = createManualTime(START);
    const options = { scope: "api", clock: time.clock, scheduler: time.scheduler, locks: null, channel: null };
    const one = createTokenCoordinator({ ...options, source: scriptedSource({ accessToken: "old-token" }) });
    const stale: unknown[] = [];
    one.signedOut.on((event) => stale.push(event));
    one.resumed.on((event) => stale.push(event));
    one.close();

    const two = createTokenCoordinator({ ...options, source: scriptedSource({ accessToken: "new-token" }) });
    const events: unknown[] = [];
    two.signedOut.on((event) => events.push(event));
    two.resumed.on((event) => events.push(event));
    await two.signOut();
    two.resume();

    expect(events).toEqual([{ reason: "requested", generation: 1 }, { generation: 1 }]);
    expect(stale).toEqual([]);
    two.close();
  });

  test("a closed handle's signOut() signs out the scope's current coordinator, fires its signedOut and broadcasts the sign-out", async () => {
    const time = createManualTime(START);
    const bus = createBus();
    const oldSignOut = vi.fn(async () => {});
    const newSignOut = vi.fn(async () => {});
    const old = Object.assign(scriptedSource({ accessToken: "old-token" }), { signOut: oldSignOut });
    const fresh = Object.assign(scriptedSource({ accessToken: "new-token" }), { signOut: newSignOut });
    const options = { scope: "api", clock: time.clock, scheduler: time.scheduler, locks: null, channel: bus.open, askTimeoutMs: 0 };
    const one = createTokenCoordinator({ ...options, source: old });
    const stale: SignedOutEvent[] = [];
    one.signedOut.on((event) => stale.push(event));
    one.close();
    const two = createTokenCoordinator({ ...options, source: fresh });
    const events: SignedOutEvent[] = [];
    two.signedOut.on((event) => events.push(event));
    expect(await two.token(request())).toEqual({ token: { accessToken: "new-token" }, generation: 1 });

    await one.signOut();

    expect(newSignOut).toHaveBeenCalledTimes(1);
    expect(oldSignOut).not.toHaveBeenCalled();
    expect(events).toEqual([{ reason: "requested", generation: 2 }]);
    expect(stale).toEqual([]);
    expect(bus.of("signed-out")).toEqual([expect.objectContaining({ generation: 2, reason: "requested" })]);
    expect(two.current()).toBeUndefined();
    expect(isOAuth2SignedOutError(await failureOf(() => two.token(request())))).toBe(true);
    expect(old.requests).toHaveLength(0);
    two.close();
  });

  test("a closed handle's signOut() with no state in the slot broadcasts over a channel opened for it, and the next coordinator with the source stays signed out", async () => {
    const time = createManualTime(START);
    const bus = createBus();
    const heard: unknown[] = [];
    bus.open(NAME).addEventListener("message", (event) => heard.push(event.data));
    const source = scriptedSource({ accessToken: "t1" }, { accessToken: "t2" });
    const options = { scope: "api", source, clock: time.clock, scheduler: time.scheduler, locks: null, channel: bus.open, askTimeoutMs: 0 };
    const one = createTokenCoordinator(options);
    await one.token(request());
    one.close();
    expect(bus.openChannels()).toBe(1);

    await one.signOut();
    await settle();

    expect(heard).toEqual([
      expect.objectContaining({ type: "token", generation: 1 }),
      expect.objectContaining({ type: "signed-out", generation: 2, reason: "requested" }),
    ]);
    expect(bus.openChannels()).toBe(1);
    const two = createTokenCoordinator(options);
    expect(isOAuth2SignedOutError(await failureOf(() => two.token(request())))).toBe(true);
    two.resume();
    expect(await two.token(request())).toEqual({ token: { accessToken: "t2" }, generation: 3 });
    two.close();
  });

  test("a coordinator signed out, closed and created again with the same source stays signed out until resume()", async () => {
    const time = createManualTime(START);
    const bus = createBus();
    const source = scriptedSource({ accessToken: "t1" }, { accessToken: "t2" });
    const options = { scope: "api", source, clock: time.clock, scheduler: time.scheduler, locks: null, channel: bus.open, askTimeoutMs: 0 };
    const one = createTokenCoordinator(options);
    await one.token(request());
    await one.signOut();
    one.close();
    expect(bus.openChannels()).toBe(0);

    const two = createTokenCoordinator(options);
    const resumed: ResumedEvent[] = [];
    two.resumed.on((event) => resumed.push(event));

    expect(bus.openChannels()).toBe(1);
    expect(isOAuth2SignedOutError(await failureOf(() => two.token(request())))).toBe(true);
    expect(source.requests).toHaveLength(1);
    two.resume();
    expect(resumed).toEqual([{ generation: 2 }]);
    expect(bus.of("resumed")).toHaveLength(1);
    expect(await two.token(request())).toEqual({ token: { accessToken: "t2" }, generation: 3 });
    two.close();
  });

  test("a coordinator signed out and closed is replaced by a fresh state for a different source, without an HttpConfigError", async () => {
    const time = createManualTime(START);
    const old = scriptedSource({ accessToken: "old-token" });
    const fresh = scriptedSource({ accessToken: "new-token" });
    const options = { scope: "api", clock: time.clock, scheduler: time.scheduler, locks: null, channel: null };
    const one = createTokenCoordinator({ ...options, source: old });
    await one.token(request());
    await one.signOut();
    one.close();

    const two = createTokenCoordinator({ ...options, source: fresh });

    expect(two.current()).toBeUndefined();
    expect(await two.token(request())).toEqual({ token: { accessToken: "new-token" }, generation: 1 });
    expect(reasons(fresh)).toEqual(["initial"]);
    expect(() => createTokenCoordinator({ ...options, source: old })).toThrowError(/open coordinator/);
    two.close();
  });

  test("a closed handle's resume() of a signed-out state no handle holds releases it, so the next coordinator starts afresh", async () => {
    const time = createManualTime(START);
    const source = scriptedSource({ accessToken: "t1" }, { accessToken: "t2" });
    const options = { scope: "api", source, clock: time.clock, scheduler: time.scheduler, locks: null, channel: null };
    const one = createTokenCoordinator(options);
    await one.token(request());
    await one.signOut();
    one.close();
    const resumed: ResumedEvent[] = [];
    one.resumed.on((event) => resumed.push(event));

    one.resume();

    expect(resumed).toEqual([{ generation: 2 }]);
    const two = createTokenCoordinator(options);
    expect(await two.token(request())).toEqual({ token: { accessToken: "t2" }, generation: 1 });
    two.close();
  });

  test("a coordinator closed and created again with the same source starts as a fresh tab, asking its siblings before refreshing", async () => {
    const time = createManualTime(START);
    const bus = createBus();
    const source = scriptedSource({ accessToken: "t1" }, { accessToken: "t2" });
    const options = { scope: "api", source, clock: time.clock, scheduler: time.scheduler, locks: null, channel: bus.open };
    const first = async (coordinator: { token(r: ReturnType<typeof request>): Promise<unknown> }) => {
      const pending = coordinator.token(request());
      await until(() => time.pendingSleeps === 1);
      await time.advance(500);
      return pending;
    };
    const one = createTokenCoordinator(options);
    expect(await first(one)).toEqual({ token: { accessToken: "t1" }, generation: 1 });
    one.close();

    const two = createTokenCoordinator(options);

    expect(two.current()).toBeUndefined();
    expect(await first(two)).toEqual({ token: { accessToken: "t2" }, generation: 1 });
    expect(reasons(source)).toEqual(["initial", "initial"]);
    const asks = bus.of("ask");
    expect(asks).toHaveLength(2);
    expect(asks[0]?.tab).not.toBe(asks[1]?.tab);
    two.close();
  });

  test("a coordinator with a different source while another for the scope is open is refused and leaves the open one's state as it was", async () => {
    const time = createManualTime(START);
    const first = scriptedSource({ accessToken: "first" });
    const second = scriptedSource({ accessToken: "second" });
    const options = { scope: "api", clock: time.clock, scheduler: time.scheduler, locks: null, channel: null };
    const one = createTokenCoordinator({ ...options, source: first });
    const held = await one.token(request());
    const gone = createTokenCoordinator({ ...options, source: first });
    gone.close();

    expect(() => createTokenCoordinator({ ...options, source: second })).toThrowError(/open coordinator/);

    expect(one.current()).toEqual(held);
    expect(await one.token(request())).toEqual(held);
    expect(first.requests).toHaveLength(1);
    expect(second.requests).toHaveLength(0);
    one.close();
  });

  test("a scope whose first coordinator failed validation keeps nothing, so the next one brings its own source", async () => {
    const rejectedSource = scriptedSource({ accessToken: "rejected" });
    const source = scriptedSource({ accessToken: "accepted" });
    expect(() => createTokenCoordinator({ scope: "api", source: rejectedSource, refreshTimeoutMs: 0 })).toThrowError(/refreshTimeoutMs/);

    const { coordinator } = setup(source);

    expect((await coordinator.token(request())).token.accessToken).toBe("accepted");
    expect(rejectedSource.requests).toHaveLength(0);
  });
});
