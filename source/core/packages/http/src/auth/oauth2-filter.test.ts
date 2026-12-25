import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { serializeError } from "@vipengele/ts-core-common/serialization";
import { createManualTime, type ManualTime } from "@vipengele/ts-core-common/testing";
import { createRetry, fixedBackoff } from "@vipengele/ts-core-resilience";
import { afterEach, describe, expect, test } from "vitest";
import { compose } from "../chain";
import { HttpClient } from "../client";
import { createRootContext, type HttpFetch, type HttpRequest } from "../context";
import { dispatch } from "../dispatch";
import {
  isHttpConfigError,
  isOAuth2SignedOutError,
  isOAuth2TokenError,
  OAuth2TokenError,
  OAuth2TokenRefusedError,
} from "../errors/http-errors";
import { type Filter, filter, Order } from "../filter";
import { HttpResilienceAttributes } from "../resilience/predicates";
import { retryFilter } from "../resilience/retry-filter";
import { clientCredentials } from "./client-credentials";
import {
  createTokenCoordinator,
  type SignedOutEvent,
  type TokenCoordinator,
  type TokenCoordinatorChannel,
  type TokenCoordinatorLocks,
  type TokenCoordinatorOptions,
} from "./coordinator";
import { resetCoordinatorRealm } from "./coordinator-realm";
import * as barrel from "./index";
import { type OAuth2FilterOptions, oauth2Filter } from "./oauth2-filter";
import type { OAuth2SignOutRequest, OAuth2Token, OAuth2TokenRequest, OAuth2TokenSource, OAuth2TokenStore } from "./token";

const execution = ExecutionContext.root();

const API_URL = "https://api.test/things";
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

type ApiCall = { input: string; init: RequestInit; authorization: string | null };

/** A fetch answering with `reply(call, index)` and recording every call with its Authorization header. */
function api(reply: (call: ApiCall, index: number) => Response = () => new Response("ok")): { fetch: HttpFetch; calls: ApiCall[] } {
  const calls: ApiCall[] = [];
  const fetch: HttpFetch = async (input, init) => {
    const call = { input, init, authorization: new Headers(init.headers).get("authorization") };
    calls.push(call);
    return reply(call, calls.length - 1);
  };
  return { fetch, calls };
}

/** Answers 401 to any request carrying `rejected`, 200 otherwise. */
const rejecting =
  (...rejected: string[]) =>
  (call: ApiCall): Response =>
    rejected.some((token) => call.authorization === `Bearer ${token}`) ? new Response("unauthorized", { status: 401 }) : new Response("ok");

function chainOf(fetch: HttpFetch, ...filters: Filter[]) {
  const run = compose(
    [...filters].sort((a, b) => a.order - b.order),
    dispatch,
  );
  return (init: Partial<HttpRequest> = {}): Promise<Response> =>
    run(createRootContext({ url: new URL(API_URL), method: "GET", headers: new Headers(), ...init }, fetch, execution));
}

/** Sends one call for `given` through `auth` and gives the execution of each context dispatch-side filters see. */
async function executionsSeen(fetch: HttpFetch, auth: Filter, given: ExecutionContext): Promise<ExecutionContext[]> {
  const seen: ExecutionContext[] = [];
  const inner = filter({
    name: "inner",
    order: Order.ATTEMPT,
    handle: (ctx, next) => {
      seen.push(ctx.execution);
      return next();
    },
  });
  await HttpClient.builder().fetch(fetch).filter(auth, inner).build().get(API_URL).send(given);
  return seen;
}

/** The options of a filter that refreshes from its own source. */
type SourceOptions = Extract<OAuth2FilterOptions, { readonly source: OAuth2TokenSource }>;

function setup(answers: Answer[], options: Partial<SourceOptions> = {}, reply?: (call: ApiCall, index: number) => Response) {
  const time = createManualTime(START);
  const source = scriptedSource(...answers);
  const { fetch, calls } = api(reply);
  const oauth2 = oauth2Filter({ source, clock: time.clock, scheduler: time.scheduler, authorize: () => true, ...options });
  return { time, source, calls, oauth2, send: chainOf(fetch, oauth2) };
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

/** A 401 whose body records whether it was cancelled. */
function trackedUnauthorized(): { response: Response; cancelled: () => boolean } {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("denied"));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { response: new Response(body, { status: 401 }), cancelled: () => cancelled };
}

const authorizations = (calls: ApiCall[]): Array<string | null> => calls.map((call) => call.authorization);
const reasons = (source: { requests: OAuth2TokenRequest[] }): string[] => source.requests.map((request) => request.reason);

afterEach(() => {
  resetCoordinatorRealm();
});

describe("oauth2Filter tokens", () => {
  test("is named oauth2 at Order.AUTH", () => {
    const { oauth2 } = setup([{ accessToken: "a" }]);

    expect(oauth2.name).toBe("oauth2");
    expect(oauth2.order).toBe(Order.AUTH);
  });

  test("fetches a token on the first request, sends it as a bearer header and reuses it", async () => {
    const { send, source, calls, time } = setup([{ accessToken: "first" }]);

    await send();
    await send();

    expect(authorizations(calls)).toEqual(["Bearer first", "Bearer first"]);
    expect(reasons(source)).toEqual(["initial"]);
    const request = source.requests[0] as OAuth2TokenRequest;
    expect(request.clock).toBe(time.clock);
    expect(request.signal.aborted).toBe(false);
    expect(time.pendingSleeps).toBe(0);
  });

  test("refreshes a token refreshSkewMs before it expires", async () => {
    const { send, source, calls, time } = setup([
      { accessToken: "first", expiresAt: START + HOUR },
      { accessToken: "second", expiresAt: START + 2 * HOUR },
    ]);

    await send();
    await time.advance(HOUR - 30_001);
    await send();
    await time.advance(1);
    await send();

    expect(authorizations(calls)).toEqual(["Bearer first", "Bearer first", "Bearer second"]);
    expect(reasons(source)).toEqual(["initial", "expired"]);
  });

  test("clamps the skew to half the remaining lifetime of a short-lived token", async () => {
    const { send, source, calls, time } = setup([{ accessToken: "short", expiresAt: START + 20_000 }, { accessToken: "next" }], {
      refreshSkewMs: 30_000,
    });

    await send();
    await time.advance(9_999);
    await send();
    await time.advance(1);
    await send();

    expect(authorizations(calls)).toEqual(["Bearer short", "Bearer short", "Bearer next"]);
    expect(reasons(source)).toEqual(["initial", "expired"]);
  });

  test("treats a held token already past its expiry as stale", async () => {
    const store = storeHolding({ accessToken: "old", expiresAt: START - 1 });
    const { send, source, calls } = setup([{ accessToken: "new" }], { store });

    await send();

    expect(reasons(source)).toEqual(["expired"]);
    expect(authorizations(calls)).toEqual(["Bearer new"]);
  });

  test("starts one token request for concurrent requests", async () => {
    const pending = deferred<OAuth2Token>();
    const { send, source, calls } = setup([() => pending.promise]);

    const responses = Promise.all([send(), send(), send(), send()]);
    await until(() => source.requests.length === 1);
    pending.resolve({ accessToken: "shared" });
    await responses;

    expect(source.requests).toHaveLength(1);
    expect(authorizations(calls)).toEqual(Array(4).fill("Bearer shared"));
  });

  test("a waiter's abort rejects only that waiter and leaves the refresh running", async () => {
    const pending = deferred<OAuth2Token>();
    const { send, source, calls } = setup([() => pending.promise]);
    const controller = new AbortController();
    const reason = new Error("caller gave up");

    const aborted = send({ signal: controller.signal });
    const kept = send({ signal: new AbortController().signal });
    await until(() => source.requests.length === 1);
    controller.abort(reason);

    await expect(aborted).rejects.toBe(reason);
    expect((source.requests[0] as OAuth2TokenRequest).signal.aborted).toBe(false);
    pending.resolve({ accessToken: "late" });
    await expect(kept).resolves.toBeInstanceOf(Response);
    expect(authorizations(calls)).toEqual(["Bearer late"]);
  });

  test("a request whose signal is already aborted rejects without starting a refresh", async () => {
    const { send, source } = setup([{ accessToken: "a" }]);
    const reason = new Error("already gone");

    await expect(send({ signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(source.requests).toHaveLength(0);
  });

  test("a hung refresh fails at refreshTimeoutMs with a causeless token error, and the next request refreshes again", async () => {
    const { send, source, time, calls } = setup([() => new Promise<OAuth2Token>(() => {}), { accessToken: "second" }], {
      refreshTimeoutMs: 5_000,
    });

    const hung = failureOf(() => send());
    await until(() => time.pendingSleeps === 1);
    await time.advance(4_999);
    expect(source.requests).toHaveLength(1);
    await time.advance(1);

    const error = await hung;
    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as Error).cause).toBeUndefined();
    expect((error as OAuth2TokenError).tokenUrl).toBe("the token source");
    expect((source.requests[0] as OAuth2TokenRequest).signal.aborted).toBe(true);

    await send();
    expect(reasons(source)).toEqual(["initial", "initial"]);
    expect(authorizations(calls)).toEqual(["Bearer second"]);
  });

  test("does not remember a failed refresh", async () => {
    const { send, source, calls } = setup([new OAuth2TokenError({ tokenUrl: TOKEN_URL, reason: "down" }), { accessToken: "ok" }]);

    expect(isOAuth2TokenError(await failureOf(() => send({ signal: new AbortController().signal })))).toBe(true);
    await send();

    expect(source.requests).toHaveLength(2);
    expect(authorizations(calls)).toEqual(["Bearer ok"]);
  });

  test("measures the deadline on the system scheduler by default", async () => {
    const source = scriptedSource({ accessToken: "a" });
    const { fetch, calls } = api();

    await chainOf(fetch, oauth2Filter({ source, authorize: () => true }))();

    expect(authorizations(calls)).toEqual(["Bearer a"]);
  });
});

describe("oauth2Filter 401", () => {
  test("the replay carries the same execution as the first attempt", async () => {
    const source = scriptedSource({ accessToken: "old" }, { accessToken: "new" });
    const given = execution.child("replayed");

    const seen = await executionsSeen(api(rejecting("old")).fetch, oauth2Filter({ source, authorize: () => true }), given);

    expect(seen).toHaveLength(2);
    expect(seen.every((each) => each === given)).toBe(true);
  });

  test("cancels the 401 body, refreshes with reason rejected and replays once with the new header", async () => {
    const first = trackedUnauthorized();
    const { send, source, calls } = setup([{ accessToken: "old" }, { accessToken: "new" }], {}, (call) =>
      call.authorization === "Bearer old" ? first.response : new Response("ok"),
    );

    const response = await send();

    expect(response.status).toBe(200);
    expect(first.cancelled()).toBe(true);
    expect(reasons(source)).toEqual(["initial", "rejected"]);
    expect(authorizations(calls)).toEqual(["Bearer old", "Bearer new"]);
  });

  test("replays a 401 with no body", async () => {
    const { send, calls } = setup([{ accessToken: "old" }, { accessToken: "new" }], {}, (call) =>
      call.authorization === "Bearer old" ? new Response(null, { status: 401 }) : new Response("ok"),
    );

    expect((await send()).status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  test("returns a second 401 with its body intact and refreshes on the next request", async () => {
    const { send, source, calls } = setup([{ accessToken: "a" }, { accessToken: "b" }, { accessToken: "c" }], {}, rejecting("a", "b"));

    const response = await send();

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe("unauthorized");
    expect(authorizations(calls)).toEqual(["Bearer a", "Bearer b"]);

    expect((await send()).status).toBe(200);
    expect(reasons(source)).toEqual(["initial", "rejected", "rejected"]);
    expect(authorizations(calls)).toEqual(["Bearer a", "Bearer b", "Bearer c"]);
  });

  test("propagates the typed error of a refresh that fails after a 401", async () => {
    const refused = new OAuth2TokenRefusedError({ tokenUrl: TOKEN_URL, status: 400, error: "invalid_client" });
    const { send, calls } = setup([{ accessToken: "a" }, refused], {}, rejecting("a"));

    expect(await failureOf(() => send())).toBe(refused);
    expect(calls).toHaveLength(1);
  });

  test.each([
    ["the same object", (token: OAuth2Token) => token],
    ["fresh copies", (token: OAuth2Token) => ({ ...token })],
  ])("replays without refreshing when the store already holds a different token, returning %s", async (_name, copy) => {
    let held: OAuth2Token | undefined;
    const store: OAuth2TokenStore = {
      get: () => (held === undefined ? undefined : copy(held)),
      set: (token) => {
        held = token;
      },
    };
    const { send, source, calls } = setup([{ accessToken: "a" }], { store }, (call, index) => {
      if (index === 0) {
        held = { accessToken: "rotated" };
      }
      return rejecting("a")(call);
    });

    expect((await send()).status).toBe(200);
    expect(reasons(source)).toEqual(["initial"]);
    expect(authorizations(calls)).toEqual(["Bearer a", "Bearer rotated"]);
    await send();
    expect(source.requests).toHaveLength(1);
  });

  test("refreshes once for concurrent 401s", async () => {
    const second = deferred<OAuth2Token>();
    const store = storeHolding({ accessToken: "a" });
    const { send, source, calls } = setup([() => second.promise], { store }, rejecting("a"));

    const responses = Promise.all([send(), send(), send()]);
    await until(() => source.requests.length === 1 && calls.length === 3);
    second.resolve({ accessToken: "b" });
    const statuses = (await responses).map((response) => response.status);

    expect(statuses).toEqual([200, 200, 200]);
    expect(reasons(source)).toEqual(["rejected"]);
    expect(authorizations(calls)).toEqual(["Bearer a", "Bearer a", "Bearer a", "Bearer b", "Bearer b", "Bearer b"]);
  });

  test("a non-replayable 401 is returned untouched, the store is kept, and the next request refreshes with reason rejected", async () => {
    const store = storeHolding(undefined);
    const { send, source, calls } = setup([{ accessToken: "a" }, { accessToken: "b" }], { store }, rejecting("a"));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });

    const response = await send({ method: "POST", body });

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe("unauthorized");
    expect(calls).toHaveLength(1);
    expect(reasons(source)).toEqual(["initial"]);
    expect(store.get()).toEqual({ accessToken: "a" });

    await send();
    expect(reasons(source)).toEqual(["initial", "rejected"]);
    expect(authorizations(calls)).toEqual(["Bearer a", "Bearer b"]);
  });
});

describe("oauth2Filter pass-through", () => {
  test("passes a request authorize declines through untouched", async () => {
    const seen: HttpRequest[] = [];
    const { send, source, calls } = setup([{ accessToken: "a" }], {
      authorize: (request) => {
        seen.push(request);
        return request.url.origin === "https://other.test";
      },
    });

    await send();

    expect(seen).toHaveLength(1);
    expect(calls[0]?.authorization).toBeNull();
    expect(source.requests).toHaveLength(0);
  });

  test("passes a request carrying its own Authorization through untouched, even on a 401", async () => {
    const { send, source, calls } = setup([{ accessToken: "a" }], {}, () => new Response("no", { status: 401 }));

    const response = await send({ headers: new Headers({ Authorization: "Basic abc" }) });

    expect(response.status).toBe(401);
    expect(authorizations(calls)).toEqual(["Basic abc"]);
    expect(source.requests).toHaveLength(0);
  });
});

describe("oauth2Filter custom sources", () => {
  test.each([
    ["a token error", new OAuth2TokenError({ tokenUrl: TOKEN_URL, reason: "down" })],
    ["a refusal", new OAuth2TokenRefusedError({ tokenUrl: TOKEN_URL, status: 401 })],
  ])("propagates %s as it is", async (_name, thrown) => {
    const { send } = setup([thrown]);

    expect(await failureOf(() => send())).toBe(thrown);
  });

  test("wraps any other rejection in a token error with that cause", async () => {
    const thrown = new TypeError("vault unreachable");
    const { send } = setup([thrown]);

    const error = await failureOf(() => send());

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as Error).cause).toBe(thrown);
  });

  test("wraps a synchronous throw from getToken", async () => {
    const thrown = new Error("sync");
    const source: OAuth2TokenSource = {
      getToken() {
        throw thrown;
      },
    };
    const { fetch } = api();
    const time = createManualTime(START);

    const error = await failureOf(() =>
      chainOf(fetch, oauth2Filter({ source, clock: time.clock, scheduler: time.scheduler, authorize: () => true }))(),
    );

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as Error).cause).toBe(thrown);
  });

  test.each([
    ["undefined", undefined],
    ["null", null],
    ["an object without accessToken", { token: "a" }],
    ["a non-string accessToken", { accessToken: 42 }],
  ])("fails with a causeless token error on a result that is %s", async (_name, result) => {
    const { send } = setup([() => Promise.resolve(result as unknown as OAuth2Token)]);

    const error = await failureOf(() => send());

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as Error).cause).toBeUndefined();
  });

  test.each([
    ["holds a space", "abc def"],
    ["holds a newline", "abc\ndef"],
    ["is empty", ""],
    ["has padding inside", "ab=cd"],
  ])("fails without leaking an access token that %s, and stores nothing", async (_name, accessToken) => {
    const store = storeHolding(undefined);
    const { send, calls } = setup([{ accessToken }], { store });

    const error = await failureOf(() => send());

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as Error).cause).toBeUndefined();
    if (accessToken !== "") {
      expect(JSON.stringify(serializeError(error))).not.toContain(accessToken);
    }
    expect(store.get()).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  test("fails without leaking an invalid access token a shared store holds", async () => {
    const secret = "in valid";
    const { send, source, calls } = setup([{ accessToken: "unused" }], { store: storeHolding({ accessToken: secret }) });

    const error = await failureOf(() => send());

    expect(isOAuth2TokenError(error)).toBe(true);
    expect(JSON.stringify(serializeError(error))).not.toContain(secret);
    expect(source.requests).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  test("accepts every b64token character and trailing padding", async () => {
    const accessToken = "AZaz09-._~+/==";
    const { send, calls } = setup([{ accessToken }]);

    await send();

    expect(authorizations(calls)).toEqual([`Bearer ${accessToken}`]);
  });
});

describe("oauth2Filter composition", () => {
  test("sends the token request through the raw fetch, past every downstream filter", async () => {
    const time = createManualTime(START);
    const seen: string[] = [];
    const downstream = filter({
      name: "spy",
      order: Order.ATTEMPT,
      handle: (ctx, next) => {
        seen.push(ctx.request.url.href);
        return next();
      },
    });
    const { fetch, calls } = api((call) =>
      call.input === TOKEN_URL
        ? new Response(JSON.stringify({ access_token: "issued", token_type: "Bearer" }), {
            headers: { "content-type": "application/json" },
          })
        : new Response("ok"),
    );
    const source = clientCredentials({ tokenUrl: TOKEN_URL, clientId: "id", clientSecret: "secret" });

    await chainOf(fetch, oauth2Filter({ source, clock: time.clock, scheduler: time.scheduler, authorize: () => true }), downstream)();

    expect(seen).toEqual([API_URL]);
    expect(calls.map((call) => call.input)).toEqual([TOKEN_URL, API_URL]);
    expect(calls[1]?.authorization).toBe("Bearer issued");
  });

  test("a replay re-enters the retry filter with a fresh budget", async () => {
    const time = createManualTime(START);
    const retryTime: ManualTime = createManualTime(START);
    const retry = retryFilter(createRetry("http", { maxAttempts: 2, backoff: fixedBackoff(100) }, retryTime));
    const source = scriptedSource({ accessToken: "a" }, { accessToken: "b" });
    const statuses = [503, 401, 503, 200];
    const { fetch, calls } = api((_call, index) => new Response(`body ${index}`, { status: statuses[index] }));
    const run = compose([oauth2Filter({ source, clock: time.clock, scheduler: time.scheduler, authorize: () => true }), retry], dispatch);
    const attributes = new Map<string | symbol, unknown>();

    const pending = run(createRootContext({ url: new URL(API_URL), method: "GET", headers: new Headers() }, fetch, execution, attributes));
    for (let wait = 0; wait < 2; wait++) {
      await until(() => retryTime.pendingSleeps === 1);
      await retryTime.advance(100);
    }
    const response = await pending;

    expect(response.status).toBe(200);
    expect(authorizations(calls)).toEqual(["Bearer a", "Bearer a", "Bearer b", "Bearer b"]);
    expect(attributes.get(HttpResilienceAttributes.attempts)).toBe(2);
  });
});

describe("oauth2Filter options", () => {
  test.each([
    ["a missing source", { source: undefined }],
    ["a source without getToken", { source: {} }],
    ["a negative refreshSkewMs", { refreshSkewMs: -1 }],
    ["a non-finite refreshSkewMs", { refreshSkewMs: Number.POSITIVE_INFINITY }],
    ["a NaN refreshSkewMs", { refreshSkewMs: Number.NaN }],
    ["a zero refreshTimeoutMs", { refreshTimeoutMs: 0 }],
    ["a negative refreshTimeoutMs", { refreshTimeoutMs: -5 }],
    ["a non-finite refreshTimeoutMs", { refreshTimeoutMs: Number.POSITIVE_INFINITY }],
    ["a missing authorize", { authorize: undefined }],
    ["an authorize that is not a function", { authorize: true }],
  ])("rejects %s with an HttpConfigError", (_name, overrides) => {
    const options = { source: scriptedSource({ accessToken: "a" }), authorize: () => true, ...overrides } as OAuth2FilterOptions;

    let error: unknown;
    try {
      oauth2Filter(options);
    } catch (thrown) {
      error = thrown;
    }

    expect(isHttpConfigError(error)).toBe(true);
  });

  test("accepts a zero refreshSkewMs", async () => {
    const { send, source, time } = setup([{ accessToken: "a", expiresAt: START + 1_000 }, { accessToken: "b" }], { refreshSkewMs: 0 });

    await send();
    await time.advance(999);
    await send();
    await time.advance(1);
    await send();

    expect(reasons(source)).toEqual(["initial", "expired"]);
  });

  test("the barrel exports oauth2Filter", () => {
    expect(barrel.oauth2Filter).toBe(oauth2Filter);
  });
});

function storeHolding(token: OAuth2Token | undefined): OAuth2TokenStore {
  let held = token;
  return {
    get: () => held,
    set: (next) => {
      held = next;
    },
  };
}

type Listener = (event: { readonly data: unknown }) => void;

/**
 * A fake BroadcastChannel network: a message reaches every other open channel of its name, cloned,
 * on a microtask; `hold` queues messages until `release`, modelling delivery lag.
 */
function createBus() {
  const channels = new Set<{ readonly name: string; readonly listeners: Set<Listener> }>();
  let held: Array<() => void> | undefined;
  const open = (name: string): TokenCoordinatorChannel => {
    const channel = { name, listeners: new Set<Listener>() };
    channels.add(channel);
    const deliver = (message: unknown): void => {
      for (const other of [...channels]) {
        if (other !== channel && other.name === name) {
          for (const listener of [...other.listeners]) {
            listener({ data: structuredClone(message) });
          }
        }
      }
    };
    return {
      postMessage(message) {
        const send = () => deliver(message);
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
  };
}

/** A fake LockManager: one holder per name, waiters granted in order. */
function createLocks(): TokenCoordinatorLocks {
  const waiting = new Map<string, Array<() => void>>();
  const busy = new Set<string>();
  const next = (name: string): void => waiting.get(name)?.shift()?.();
  return {
    request<T>(name: string, _options: { readonly signal?: AbortSignal }, callback: (lock: unknown) => Promise<T>) {
      return new Promise<T>((resolve, reject) => {
        const queue = waiting.get(name) ?? [];
        waiting.set(name, queue);
        queue.push(() => {
          busy.add(name);
          void Promise.resolve()
            .then(() => callback(null))
            .then(resolve, reject)
            .finally(() => {
              busy.delete(name);
              next(name);
            });
        });
        if (!busy.has(name)) {
          next(name);
        }
      });
    },
  };
}

/** A server answering 401 to every access token in `rejected`, 200 otherwise, recording every call. */
function createServer() {
  const rejected = new Set<string>();
  const { fetch, calls } = api((call) =>
    [...rejected].some((token) => call.authorization === `Bearer ${token}`)
      ? new Response("unauthorized", { status: 401 })
      : new Response("ok"),
  );
  return { fetch, calls, rejected };
}

/** Tabs on one clock, one bus, one lock manager and one server; each tab is a realm of its own with its own client. */
function createTabs() {
  const time = createManualTime(START);
  const bus = createBus();
  const locks = createLocks();
  const server = createServer();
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
    return { coordinator, events, send: chainOf(server.fetch, oauth2Filter({ coordinator, authorize: () => true })) };
  }
  /** The first request of a tab no sibling answers: it asks, waits out the ask and refreshes. */
  async function alone(send: () => Promise<Response>): Promise<Response> {
    const pending = send();
    await until(() => time.pendingSleeps === 1);
    await time.advance(500);
    return pending;
  }
  return { time, bus, server, open, alone };
}

/** A tab A holding `first` at generation 1 and a tab B that adopted it from A. */
async function twoTabs(sourceA: OAuth2TokenSource, sourceB: OAuth2TokenSource) {
  const tabs = createTabs();
  const a = tabs.open(sourceA);
  await tabs.alone(a.send);
  const b = tabs.open(sourceB);
  await b.send();
  return { tabs, a, b };
}

const refusal = (): OAuth2TokenRefusedError => new OAuth2TokenRefusedError({ tokenUrl: TOKEN_URL, status: 400, error: "invalid_grant" });

/** A coordinator alone in its realm, with no lock and no channel, on a manual clock. */
function inRealm(source: OAuth2TokenSource): TokenCoordinator {
  const time = createManualTime(START);
  return createTokenCoordinator({ scope: "api", source, clock: time.clock, scheduler: time.scheduler, locks: null, channel: null });
}

describe("oauth2Filter with a coordinator", () => {
  test("sends the coordinator's token and keeps none of its own", async () => {
    const source = scriptedSource({ accessToken: "coordinated" });
    const coordinator = inRealm(source);
    const { fetch, calls } = api();
    const send = chainOf(fetch, oauth2Filter({ coordinator, authorize: () => true }));

    await send();
    await send();

    expect(authorizations(calls)).toEqual(["Bearer coordinated", "Bearer coordinated"]);
    expect(coordinator.current()).toEqual({ token: { accessToken: "coordinated" }, generation: 1 });
    expect(reasons(source)).toEqual(["initial"]);
  });

  test("without locks or a channel, filters sharing a coordinator refresh once for concurrent requests and concurrent 401s", async () => {
    const gate = deferred<OAuth2Token>();
    const source = scriptedSource({ accessToken: "a" }, () => gate.promise);
    const coordinator = inRealm(source);
    const server = createServer();
    const first = chainOf(server.fetch, oauth2Filter({ coordinator, authorize: () => true }));
    const second = chainOf(server.fetch, oauth2Filter({ coordinator, authorize: () => true }));

    await Promise.all([first(), second(), first()]);
    server.rejected.add("a");
    const responses = Promise.all([first(), second()]);
    await until(() => source.requests.length === 2);
    gate.resolve({ accessToken: "b" });

    expect((await responses).map((response) => response.status)).toEqual([200, 200]);
    expect(reasons(source)).toEqual(["initial", "rejected"]);
    expect(authorizations(server.calls)).toEqual(["Bearer a", "Bearer a", "Bearer a", "Bearer a", "Bearer a", "Bearer b", "Bearer b"]);
  });

  test("passes a request authorize declines, or one carrying its own Authorization, through without a token", async () => {
    const source = scriptedSource({ accessToken: "a" });
    const coordinator = inRealm(source);
    const { fetch, calls } = api(() => new Response("no", { status: 401 }));
    const declining = chainOf(fetch, oauth2Filter({ coordinator, authorize: () => false }));
    const accepting = chainOf(fetch, oauth2Filter({ coordinator, authorize: () => true }));

    await declining();
    const own = await accepting({ headers: new Headers({ Authorization: "Basic abc" }) });

    expect(own.status).toBe(401);
    expect(authorizations(calls)).toEqual([null, "Basic abc"]);
    expect(source.requests).toHaveLength(0);
  });

  test("a coordinated replay carries the same execution as the first attempt", async () => {
    const coordinator = inRealm(scriptedSource({ accessToken: "a" }, { accessToken: "b" }));
    const given = execution.child("replayed");

    const seen = await executionsSeen(api(rejecting("a")).fetch, oauth2Filter({ coordinator, authorize: () => true }), given);

    expect(seen).toHaveLength(2);
    expect(seen.every((each) => each === given)).toBe(true);
  });

  test("a 401 on the current generation cancels its body, refreshes and replays once; a 401 to the replay is returned and the next request refreshes", async () => {
    const source = scriptedSource({ accessToken: "a" }, { accessToken: "b" }, { accessToken: "c" });
    const coordinator = inRealm(source);
    const first = trackedUnauthorized();
    const { fetch, calls } = api((call, index) => (index === 0 ? first.response : rejecting("b")(call)));
    const send = chainOf(fetch, oauth2Filter({ coordinator, authorize: () => true }));

    const replayed = await send();

    expect(first.cancelled()).toBe(true);
    expect(replayed.status).toBe(401);
    await expect(replayed.text()).resolves.toBe("unauthorized");
    expect(authorizations(calls)).toEqual(["Bearer a", "Bearer b"]);

    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect(reasons(source)).toEqual(["initial", "rejected", "rejected"]);
    expect(authorizations(calls)).toEqual(["Bearer a", "Bearer b", "Bearer c", "Bearer c"]);
  });

  test("replays a 401 with no body", async () => {
    const source = scriptedSource({ accessToken: "a" }, { accessToken: "b" });
    const coordinator = inRealm(source);
    const { fetch, calls } = api((call) => (call.authorization === "Bearer a" ? new Response(null, { status: 401 }) : new Response("ok")));

    expect((await chainOf(fetch, oauth2Filter({ coordinator, authorize: () => true }))()).status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  test("a non-replayable 401 is returned untouched and the next request refreshes with reason rejected", async () => {
    const source = scriptedSource({ accessToken: "a" }, { accessToken: "b" });
    const coordinator = inRealm(source);
    const { fetch, calls } = api(rejecting("a"));
    const send = chainOf(fetch, oauth2Filter({ coordinator, authorize: () => true }));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });

    const response = await send({ method: "POST", body });

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe("unauthorized");
    expect(reasons(source)).toEqual(["initial"]);

    expect((await send()).status).toBe(200);
    expect(reasons(source)).toEqual(["initial", "rejected"]);
    expect(authorizations(calls)).toEqual(["Bearer a", "Bearer b"]);
  });
});

describe("oauth2Filter with a coordinator across tabs", () => {
  test("a new tab adopts a sibling's token, and refreshes only when nobody answers", async () => {
    const tabs = createTabs();
    const sourceA = scriptedSource({ accessToken: "shared", expiresAt: START + HOUR });
    const a = tabs.open(sourceA);
    await tabs.alone(a.send);
    const sourceB = scriptedSource({ accessToken: "unused" });
    const b = tabs.open(sourceB);

    await b.send();

    expect(sourceA.requests).toHaveLength(1);
    expect(sourceB.requests).toHaveLength(0);
    expect(authorizations(tabs.server.calls)).toEqual(["Bearer shared", "Bearer shared"]);
    expect(b.coordinator.current()).toEqual(a.coordinator.current());
  });

  test("two tabs never refresh concurrently, and the second adopts the first's token", async () => {
    let active = 0;
    let most = 0;
    const gate = deferred<void>();
    const refreshing = async (): Promise<OAuth2Token> => {
      active++;
      most = Math.max(most, active);
      await gate.promise;
      active--;
      return { accessToken: "second" };
    };
    const sourceA = scriptedSource({ accessToken: "first" }, refreshing);
    const sourceB = scriptedSource(refreshing);
    const { tabs, a, b } = await twoTabs(sourceA, sourceB);
    tabs.server.rejected.add("first");

    const responses = Promise.all([a.send(), b.send()]);
    await until(() => active === 1 && tabs.server.calls.length === 4);
    gate.resolve();

    expect((await responses).map((response) => response.status)).toEqual([200, 200]);
    expect(most).toBe(1);
    expect(sourceA.requests.length + sourceB.requests.length).toBe(2);
    expect(a.coordinator.current()).toEqual(b.coordinator.current());
    expect(authorizations(tabs.server.calls).slice(4)).toEqual(["Bearer second", "Bearer second"]);
  });

  test("a 401 on a generation a sibling superseded replays with the current token without refreshing", async () => {
    const tabs = createTabs();
    const sourceA = scriptedSource({ accessToken: "first" });
    const a = tabs.open(sourceA);
    await tabs.alone(a.send);
    const sourceB = scriptedSource({ accessToken: "second" });
    const b = tabs.open(sourceB);
    await b.send();
    const calls: Array<string | null> = [];
    const fetch: HttpFetch = async (_input, init) => {
      const authorization = new Headers(init.headers).get("authorization");
      calls.push(authorization);
      if (authorization === "Bearer first") {
        await b.coordinator.refresh({ fetch: tabs.server.fetch }, 1);
        await until(() => a.coordinator.current()?.generation === 2);
        return new Response("unauthorized", { status: 401 });
      }
      return new Response("ok");
    };
    const send = chainOf(fetch, oauth2Filter({ coordinator: a.coordinator, authorize: () => true }));

    expect((await send()).status).toBe(200);

    expect(calls).toEqual(["Bearer first", "Bearer second"]);
    expect(reasons(sourceA)).toEqual(["initial"]);
    expect(reasons(sourceB)).toEqual(["rejected"]);
  });

  test("a refused refresh adopts a newer token a sibling broadcast meanwhile, signing nobody out", async () => {
    const tabs = createTabs();
    const sourceA = scriptedSource({ accessToken: "first" }, () => {
      tabs.bus.release();
      return Promise.reject(refusal());
    });
    const sourceB = scriptedSource({ accessToken: "second" });
    const a = tabs.open(sourceA);
    await tabs.alone(a.send);
    const b = tabs.open(sourceB);
    await b.send();
    tabs.server.rejected.add("first");
    tabs.bus.hold();

    expect((await b.send()).status).toBe(200);
    expect((await a.send()).status).toBe(200);

    expect(reasons(sourceA)).toEqual(["initial", "rejected"]);
    expect(reasons(sourceB)).toEqual(["rejected"]);
    expect(authorizations(tabs.server.calls).slice(-2)).toEqual(["Bearer first", "Bearer second"]);
    expect([...a.events, ...b.events]).toEqual([]);
  });

  test("a refresh refused twice signs every tab out and rejects every waiting request as signed out", async () => {
    const sourceA = scriptedSource({ accessToken: "first" }, refusal());
    const sourceB = scriptedSource({ accessToken: "unused" });
    const { tabs, a, b } = await twoTabs(sourceA, sourceB);
    tabs.server.rejected.add("first");

    const failures = Promise.all([failureOf(() => a.send()), failureOf(() => a.send()), failureOf(() => b.send())]);
    const errors = await failures;

    expect(errors.every(isOAuth2SignedOutError)).toBe(true);
    expect(reasons(sourceA)).toEqual(["initial", "rejected", "rejected"]);
    expect(sourceB.requests).toHaveLength(0);
    expect(a.events).toEqual([{ reason: "refused", generation: 2 }]);
    expect(b.events).toEqual([{ reason: "refused", generation: 2 }]);
    expect(isOAuth2SignedOutError(await failureOf(() => b.send()))).toBe(true);
  });

  test("a transport failure on refresh signs nobody out, and the next request tries again", async () => {
    const unreachable = new OAuth2TokenError({ tokenUrl: TOKEN_URL, reason: "the token endpoint could not be reached" });
    const sourceA = scriptedSource({ accessToken: "first" }, unreachable, { accessToken: "second" });
    const sourceB = scriptedSource({ accessToken: "unused" });
    const { tabs, a, b } = await twoTabs(sourceA, sourceB);
    tabs.server.rejected.add("first");

    expect(await failureOf(() => a.send())).toBe(unreachable);
    expect([...a.events, ...b.events]).toEqual([]);

    expect((await a.send()).status).toBe(200);
    expect((await b.send()).status).toBe(200);
    expect(reasons(sourceA)).toEqual(["initial", "rejected", "rejected"]);
    expect(authorizations(tabs.server.calls).slice(-2)).toEqual(["Bearer second", "Bearer second"]);
  });
});

describe("oauth2Filter coordinator options", () => {
  const coordinatorFor = (): TokenCoordinator =>
    createTokenCoordinator({ scope: "options", source: scriptedSource({ accessToken: "a" }), locks: null, channel: null });

  test.each([
    ["source", { source: scriptedSource({ accessToken: "a" }) }],
    ["store", { store: storeHolding(undefined) }],
    ["clock", { clock: () => START }],
    ["scheduler", { scheduler: createManualTime(START).scheduler }],
    ["refreshSkewMs", { refreshSkewMs: 0 }],
    ["refreshTimeoutMs", { refreshTimeoutMs: 1_000 }],
  ])("rejects a coordinator given with %s, naming it", (name, extra) => {
    const options = { coordinator: coordinatorFor(), authorize: () => true, ...extra } as unknown as OAuth2FilterOptions;

    const error = (() => {
      try {
        oauth2Filter(options);
      } catch (thrown) {
        return thrown;
      }
    })();

    expect(isHttpConfigError(error)).toBe(true);
    expect((error as Error).message).toContain(name);
  });

  test.each([
    ["null", null],
    ["an object without token", {}],
    ["an object without refresh", { token: async () => undefined }],
  ])("rejects a coordinator that is %s", (_name, coordinator) => {
    const options = { coordinator, authorize: () => true } as unknown as OAuth2FilterOptions;

    expect(() => oauth2Filter(options)).toThrowError(/createTokenCoordinator/);
  });

  test("rejects a coordinator without authorize", () => {
    const options = { coordinator: coordinatorFor() } as unknown as OAuth2FilterOptions;

    expect(() => oauth2Filter(options)).toThrowError(/authorize/);
  });

  test("the barrel exports createTokenCoordinator", () => {
    expect(barrel.createTokenCoordinator).toBe(createTokenCoordinator);
  });
});

describe("oauth2Filter correlation headers on token requests", () => {
  const LOGOUT_URL = "https://auth.test/logout";
  const NAMES = ["x-correlation-id", "x-upstream-id", "x-upstream-service", "x-service-name"];

  /**
   * A client whose source sends one shared `init` for every token request and the sign-out, so a
   * header written to it would show in the next one. The first token request waits for `gate`.
   */
  function correlated(kind: "own source" | "coordinator", correlationHeaders = true) {
    const time = createManualTime(START);
    const gate = deferred<void>();
    const sent: { url: string; ids: Record<string, string> }[] = [];
    const fetch: HttpFetch = async (url, init) => {
      const headers = new Headers(init.headers);
      const ids = Object.fromEntries([...headers].filter(([name]) => NAMES.includes(name)));
      sent.push({ url, ids });
      return new Response("ok");
    };
    const init: RequestInit = { method: "POST", headers: new Headers({ "x-service-name": "from-source" }) };
    let issued = 0;
    const source = {
      async getToken(request: OAuth2TokenRequest): Promise<OAuth2Token> {
        await request.fetch(TOKEN_URL, init);
        await gate.promise;
        issued += 1;
        return { accessToken: `t${issued}`, expiresAt: time.clock() + HOUR };
      },
      async signOut(request: OAuth2SignOutRequest): Promise<void> {
        await request.fetch(LOGOUT_URL, init);
      },
    };
    const shared = { source, clock: time.clock, scheduler: time.scheduler };
    const coordinator = createTokenCoordinator({ scope: "correlated", fetch, locks: null, channel: null, ...shared });
    const oauth2 = kind === "coordinator" ? { coordinator, authorize: () => true } : { ...shared, authorize: () => true };
    const client = HttpClient.builder().fetch(fetch).correlationHeaders(correlationHeaders).oauth2(oauth2).build();
    const send = (context: ExecutionContext): Promise<Response> => client.get(API_URL).send(context);
    const to = (url: string) => sent.filter((call) => call.url === url).map((call) => call.ids);
    return { time, gate, coordinator, send, to };
  }

  const unit = (serviceName: string): ExecutionContext => execution.newUnitOfWork("test", { serviceName });
  const idsOf = (context: ExecutionContext) => ({
    "x-correlation-id": context.correlationId,
    "x-upstream-id": context.id,
    "x-upstream-service": context.serviceName,
  });

  test.each(["own source", "coordinator"] as const)(
    "with its %s, a shared refresh carries the headers of the call that started it, and a later one its own caller's",
    async (kind) => {
      const { time, gate, send, to } = correlated(kind);
      const [first, second, third] = [unit("first"), unit("second"), unit("third")];

      const pending = [send(first), send(second)];
      await until(() => to(TOKEN_URL).length === 1);
      gate.resolve();
      await Promise.all(pending);

      expect(to(TOKEN_URL)).toEqual([idsOf(first)]);
      expect(to(API_URL)).toEqual([idsOf(first), idsOf(second)]);

      await time.advance(HOUR);
      await send(third);
      await time.advance(HOUR);
      await send(execution);

      expect(to(TOKEN_URL)).toEqual([idsOf(first), idsOf(third), { "x-upstream-id": execution.id }]);
    },
  );

  test("a coordinator's sign-out sends none, whatever the refresh before it carried", async () => {
    const { gate, coordinator, send, to } = correlated("coordinator");
    const caller = unit("caller");
    gate.resolve();

    await send(caller);
    await coordinator.signOut();

    expect(to(TOKEN_URL)).toEqual([idsOf(caller)]);
    expect(to(LOGOUT_URL)).toEqual([{ "x-service-name": "from-source" }]);
  });

  test("a client that sends no correlation headers leaves the token request as the source built it", async () => {
    const { gate, send, to } = correlated("own source", false);
    gate.resolve();

    await send(unit("caller"));

    expect(to(TOKEN_URL)).toEqual([{ "x-service-name": "from-source" }]);
  });
});
