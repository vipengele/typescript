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
  type SignedOutEvent,
  type TokenCoordinatorChannel,
  type TokenCoordinatorLocks,
  type TokenCoordinatorOptions,
} from "./coordinator";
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

function setup(source: OAuth2TokenSource, options: Partial<TokenCoordinatorOptions> = {}) {
  const time = createManualTime(START);
  const coordinator = createTokenCoordinator({ scope: "api", source, clock: time.clock, scheduler: time.scheduler, ...options });
  const events: SignedOutEvent[] = [];
  coordinator.signedOut.on((event) => events.push(event));
  return { time, coordinator, events };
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
    expect(sent.fetch).toBe(rawFetch);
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

  test("resume while signed in leaves the session, and a later sign-out still rejects its waiters", async () => {
    const gate = deferred<OAuth2Token>();
    const { coordinator } = setup(scriptedSource(() => gate.promise));

    const waiter = failureOf(() => coordinator.token(request()));
    coordinator.resume();
    await coordinator.signOut();

    expect(isOAuth2SignedOutError(await waiter)).toBe(true);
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

  test("close leaves the token working in this realm", async () => {
    const { coordinator } = setup(scriptedSource({ accessToken: "first" }));

    coordinator.close();

    expect((await coordinator.token(request())).token.accessToken).toBe("first");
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
    ["injected locks and channel", { locks, channel }],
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
