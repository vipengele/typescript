import { serializeError } from "@vipengele/ts-core-common/serialization";
import { createManualTime } from "@vipengele/ts-core-common/testing";
import { describe, expect, test } from "vitest";
import type { HttpFetch } from "../context";
import {
  isHttpConfigError,
  isOAuth2TokenError,
  isOAuth2TokenRefusedError,
  type OAuth2TokenError,
  type OAuth2TokenRefusedError,
} from "../errors/http-errors";
import { createTokenCoordinator, type SignedOutEvent } from "./coordinator";
import { type SameOriginRefreshTokenSourceOptions, sameOriginRefreshTokenSource } from "./same-origin-refresh-token";
import type { OAuth2SignOutRequest, OAuth2TokenRequest, OAuth2TokenSource } from "./token";

const ORIGIN = "https://app.test";
const START = Date.parse("2040-01-01T00:00:00Z");
const csrf = ["csrf", "header", "value"].join("-");
const accessToken = ["tok", "en", "value"].join("-");
const password = ["pa", "ss"].join("");

type Call = { input: string; init: RequestInit };

/** A fetch answering each call with the next response in `replies`, the last one repeating, and recording every call. */
function scriptedFetch(...replies: Array<() => Response>): { fetch: HttpFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: HttpFetch = async (input, init) => {
    calls.push({ input, init });
    return (replies[Math.min(calls.length, replies.length) - 1] as () => Response)();
  };
  return { fetch, calls };
}

const json =
  (payload: unknown, status = 200): (() => Response) =>
  () =>
    new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });

const ok = (extra: Record<string, unknown> = {}) => json({ access_token: accessToken, token_type: "Bearer", expires_in: 300, ...extra });

/** A response whose body records whether it was read and whether it was cancelled. */
function watchedBody(status: number): { reply: () => Response; state: { cancelled: boolean; pulled: boolean } } {
  const state = { cancelled: false, pulled: false };
  const reply = () =>
    new Response(
      new ReadableStream(
        {
          pull(controller) {
            state.pulled = true;
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ access_token: accessToken, error: "invalid_grant" })));
            controller.close();
          },
          cancel() {
            state.cancelled = true;
          },
        },
        // A high-water mark of 0 pulls only when the body is read, never to fill a queue.
        { highWaterMark: 0 },
      ),
      { status },
    );
  return { reply, state };
}

const refusingCancel = (status: number) => () =>
  new Response(
    new ReadableStream({
      cancel() {
        throw new Error("cancel refused");
      },
    }),
    { status },
  );

const redirected = (reply: () => Response) => () => {
  const response = reply();
  Object.defineProperty(response, "redirected", { value: true });
  return response;
};

/** What a browser resolves a redirect to under `redirect: "manual"`. */
const opaqueRedirect = () => {
  const response = new Response(null);
  Object.defineProperties(response, { type: { value: "opaqueredirect" }, status: { value: 0 }, ok: { value: false } });
  return response;
};

const headersOf = (init: RequestInit): Record<string, string> => Object.fromEntries(new Headers(init.headers));

function requestOf(fetch: HttpFetch, signal: AbortSignal = new AbortController().signal): OAuth2TokenRequest {
  const time = createManualTime(START);
  return { fetch, signal, clock: time.clock, reason: "initial" };
}

const signOutOf = (fetch: HttpFetch, signal: AbortSignal = new AbortController().signal): OAuth2SignOutRequest => ({ fetch, signal });

const source = (options: Partial<SameOriginRefreshTokenSourceOptions> = {}): OAuth2TokenSource =>
  sameOriginRefreshTokenSource({ url: "/auth/refresh", origin: ORIGIN, headers: { "x-csrf-token": csrf }, ...options });

async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

function configErrorOf(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

/** Fails unless `error` serializes, its whole chain included, without the header value, the token or a password. */
function expectNoLeak(error: unknown): void {
  const text = JSON.stringify(serializeError(error));
  expect(text).not.toContain(csrf);
  expect(text).not.toContain(accessToken);
  expect(text).not.toContain(password);
}

function expectConfigError(error: unknown): void {
  expect(isHttpConfigError(error)).toBe(true);
  expect((error as Error).cause).toBeUndefined();
  expectNoLeak(error);
}

describe("sameOriginRefreshTokenSource URLs", () => {
  test.each([
    ["a relative path", "auth/refresh", `${ORIGIN}/auth/refresh`],
    ["a root-relative path", "/auth/refresh", `${ORIGIN}/auth/refresh`],
    ["a path climbing above the root", "../auth/refresh", `${ORIGIN}/auth/refresh`],
    ["an absolute URL on the origin", `${ORIGIN}/auth/refresh?x=1`, `${ORIGIN}/auth/refresh?x=1`],
  ])("accepts %s", async (_name, url, expected) => {
    const { fetch, calls } = scriptedFetch(ok());
    await source({ url }).getToken(requestOf(fetch));

    expect(calls[0]?.input).toBe(expected);
  });

  test("accepts a URL object on the origin", async () => {
    const { fetch, calls } = scriptedFetch(ok());
    await source({ url: new URL(`${ORIGIN}/auth/refresh`) }).getToken(requestOf(fetch));

    expect(calls[0]?.input).toBe(`${ORIGIN}/auth/refresh`);
  });

  test.each([
    ["another origin", "https://evil.test/auth/refresh"],
    ["another port", "https://app.test:8443/auth/refresh"],
    ["another scheme", "http://app.test/auth/refresh"],
    ["a protocol-relative URL", "//evil.test/auth/refresh"],
    ["userinfo", `https://user:${password}@app.test/auth/refresh`],
    ["a blob URL on the origin", `blob:${ORIGIN}/0b8a6a4e-6a7e-4f0c-9d3a-1f2e3d4c5b6a`],
    ["a scheme without slashes", "localhost:3000/auth/refresh"],
    ["a data URL", "data:text/plain,hello"],
  ])("rejects %s before any request", (_name, url) => {
    expectConfigError(configErrorOf(() => source({ url })));
  });

  test.each([
    ["another origin", new URL("https://evil.test/auth/refresh")],
    ["a blob URL on the origin", new URL(`blob:${ORIGIN}/0b8a6a4e-6a7e-4f0c-9d3a-1f2e3d4c5b6a`)],
    ["userinfo", new URL(`https://user:${password}@app.test/auth/refresh`)],
  ])("rejects a URL object with %s", (_name, url) => {
    expectConfigError(configErrorOf(() => source({ url })));
  });

  test("binds logoutUrl to the origin the same way", () => {
    expectConfigError(configErrorOf(() => source({ logoutUrl: "https://evil.test/auth/logout" })));
    expectConfigError(configErrorOf(() => source({ logoutUrl: "//evil.test/auth/logout" })));
  });
});

describe("sameOriginRefreshTokenSource origin option", () => {
  test("drops a path, query and hash from the origin", async () => {
    const { fetch, calls } = scriptedFetch(ok());
    await source({ origin: `${ORIGIN}/app/home?x=1#top`, url: "auth/refresh" }).getToken(requestOf(fetch));

    expect(calls[0]?.input).toBe(`${ORIGIN}/auth/refresh`);
  });

  test("keeps a non-default port", async () => {
    const { fetch, calls } = scriptedFetch(ok());
    await source({ origin: "http://localhost:3000", url: "http://localhost:3000/auth/refresh" }).getToken(requestOf(fetch));

    expect(calls[0]?.input).toBe("http://localhost:3000/auth/refresh");
  });

  test.each([
    ["unparseable", "not a url"],
    ["opaque", "null"],
    ["not http or https", "file:///srv/app"],
    ["empty", ""],
  ])("rejects an %s origin", (_name, origin) => {
    expectConfigError(configErrorOf(() => source({ origin })));
  });
});

describe("sameOriginRefreshTokenSource requests", () => {
  test("posts no body with the cookie, no redirects, the signal, accept and the given headers", async () => {
    const { fetch, calls } = scriptedFetch(ok());
    const controller = new AbortController();
    await source().getToken(requestOf(fetch, controller.signal));

    expect(calls).toHaveLength(1);
    const { init } = calls[0] as Call;
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBe(controller.signal);
    expect(init.body).toBeUndefined();
    expect(headersOf(init)).toEqual({ accept: "application/json", "x-csrf-token": csrf });
  });

  test("sends only accept without headers", async () => {
    const { fetch, calls } = scriptedFetch(ok());
    await sameOriginRefreshTokenSource({ url: "/auth/refresh", origin: ORIGIN }).getToken(requestOf(fetch));

    expect(headersOf((calls[0] as Call).init)).toEqual({ accept: "application/json" });
  });

  test("rejects a header value the platform refuses without echoing it", () => {
    const secret = `${csrf}\r\nx-injected: 1`;
    const error = configErrorOf(() => source({ headers: { "x-csrf-token": secret } }));

    expectConfigError(error);
  });

  test("returns the token and its expiry on the request's clock", async () => {
    const { fetch } = scriptedFetch(ok({ expires_in: "60" }));

    expect(await source().getToken(requestOf(fetch))).toEqual({ accessToken, expiresAt: START + 60_000 });
  });
});

describe("sameOriginRefreshTokenSource failures", () => {
  test("refuses on a 401 without reading the body", async () => {
    const { reply, state } = watchedBody(401);
    const { fetch } = scriptedFetch(reply);
    const error = await failureOf(() => source().getToken(requestOf(fetch)));

    expect(isOAuth2TokenRefusedError(error)).toBe(true);
    const refused = error as OAuth2TokenRefusedError;
    expect(refused.status).toBe(401);
    expect(refused.error).toBeUndefined();
    expect(refused.tokenUrl).toBe(`${ORIGIN}/auth/refresh`);
    expect(refused.cause).toBeUndefined();
    expect(state.pulled).toBe(false);
    expect(state.cancelled).toBe(true);
    expectNoLeak(error);
  });

  test.each([400, 403, 404, 500, 503])("fails without refusing on a %i and cancels the body", async (status) => {
    const { reply, state } = watchedBody(status);
    const { fetch } = scriptedFetch(reply);
    const error = await failureOf(() => source().getToken(requestOf(fetch)));

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as OAuth2TokenError).status).toBe(status);
    expect((error as Error).cause).toBeUndefined();
    expect(state.pulled).toBe(false);
    expect(state.cancelled).toBe(true);
    expectNoLeak(error);
  });

  test("fails on a status even when its body is absent or refuses to cancel", async () => {
    for (const reply of [() => new Response(null, { status: 502 }), refusingCancel(502), refusingCancel(401)]) {
      const { fetch } = scriptedFetch(reply);
      const error = await failureOf(() => source().getToken(requestOf(fetch)));

      expect((error as OAuth2TokenError).status).toBe(reply().status);
      expect((error as Error).cause).toBeUndefined();
    }
  });

  test("fails on a 3xx answer", async () => {
    const { fetch } = scriptedFetch(() => new Response(null, { status: 302, headers: { location: "https://evil.test/" } }));
    const error = await failureOf(() => source().getToken(requestOf(fetch)));

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as OAuth2TokenError).status).toBe(302);
    expect((error as OAuth2TokenError).unreachable).toBe(false);
  });

  test("fails on an opaque redirect as a redirect, not as a network failure", async () => {
    const { fetch } = scriptedFetch(opaqueRedirect);
    const error = await failureOf(() => source().getToken(requestOf(fetch)));

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as Error).message).toContain("redirected");
    expect((error as OAuth2TokenError).unreachable).toBe(false);
    expect((error as OAuth2TokenError).status).toBeUndefined();
    expect((error as Error).cause).toBeUndefined();
    expectNoLeak(error);
  });

  test("fails on a redirected response, even a 200 or a 401, without reading it", async () => {
    for (const status of [200, 401]) {
      const { reply, state } = watchedBody(status);
      const { fetch } = scriptedFetch(redirected(reply));
      const error = await failureOf(() => source().getToken(requestOf(fetch)));

      expect(isOAuth2TokenError(error)).toBe(true);
      expect((error as Error).message).toContain("redirected");
      expect((error as Error).cause).toBeUndefined();
      expect(state.pulled).toBe(false);
      expectNoLeak(error);
    }
  });

  test("marks a fetch TypeError unreachable and keeps it as the cause", async () => {
    const thrown = new TypeError("Failed to fetch");
    const fetch: HttpFetch = async () => {
      throw thrown;
    };
    const error = await failureOf(() => source().getToken(requestOf(fetch)));

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as OAuth2TokenError).status).toBeUndefined();
    expect((error as OAuth2TokenError).unreachable).toBe(true);
    expect((error as Error).cause).toBe(thrown);
    expectNoLeak(error);
  });

  test.each([
    ["not JSON", () => new Response(`${accessToken}<`, { status: 200 })],
    ["not an object", json([accessToken])],
    ["no access_token", json({ token_type: "Bearer", expires_in: 300 })],
    ["another token_type", ok({ token_type: "mac" })],
    ["no expires_in", json({ access_token: accessToken, token_type: "Bearer" })],
    ["a non-numeric expires_in", ok({ expires_in: "soon" })],
    ["a zero expires_in", ok({ expires_in: 0 })],
    ["a negative expires_in", ok({ expires_in: -5 })],
  ])("fails on a response with %s", async (_name, reply) => {
    const { fetch } = scriptedFetch(reply);
    const error = await failureOf(() => source().getToken(requestOf(fetch)));

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as Error).cause).toBeUndefined();
    expectNoLeak(error);
  });

  test("names an invalid expires_in as such", async () => {
    const { fetch } = scriptedFetch(json({ access_token: accessToken }));
    const error = await failureOf(() => source().getToken(requestOf(fetch)));

    expect((error as Error).message).toContain("invalid expires_in");
  });
});

describe("sameOriginRefreshTokenSource signOut", () => {
  test("is absent without logoutUrl", () => {
    expect(source().signOut).toBeUndefined();
    expect("signOut" in source()).toBe(false);
  });

  test("posts to logoutUrl with the same init and cancels the body", async () => {
    const { reply, state } = watchedBody(200);
    const { fetch, calls } = scriptedFetch(reply);
    const controller = new AbortController();
    await source({ logoutUrl: "/auth/logout" }).signOut?.(signOutOf(fetch, controller.signal));

    expect(calls).toHaveLength(1);
    const { input, init } = calls[0] as Call;
    expect(input).toBe(`${ORIGIN}/auth/logout`);
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBe(controller.signal);
    expect(init.body).toBeUndefined();
    expect(headersOf(init)).toEqual({ accept: "application/json", "x-csrf-token": csrf });
    expect(state.pulled).toBe(false);
    expect(state.cancelled).toBe(true);
  });

  test.each([401, 500])("fails on a %i naming logoutUrl", async (status) => {
    const { reply, state } = watchedBody(status);
    const { fetch } = scriptedFetch(reply);
    const error = await failureOf(async () => source({ logoutUrl: "/auth/logout" }).signOut?.(signOutOf(fetch)));

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as OAuth2TokenError).tokenUrl).toBe(`${ORIGIN}/auth/logout`);
    expect((error as OAuth2TokenError).status).toBe(status);
    expect((error as Error).cause).toBeUndefined();
    expect(state.cancelled).toBe(true);
    expectNoLeak(error);
  });

  test("fails on a redirected response", async () => {
    const { fetch } = scriptedFetch(redirected(() => new Response(null, { status: 200 })));
    const error = await failureOf(async () => source({ logoutUrl: "/auth/logout" }).signOut?.(signOutOf(fetch)));

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as OAuth2TokenError).tokenUrl).toBe(`${ORIGIN}/auth/logout`);
  });

  test.each([
    ["an opaque redirect", opaqueRedirect, undefined],
    ["a 302", () => new Response(null, { status: 302 }), 302],
  ])("fails on %s without marking it unreachable", async (_name, reply, status) => {
    const { fetch } = scriptedFetch(reply);
    const error = await failureOf(async () => source({ logoutUrl: "/auth/logout" }).signOut?.(signOutOf(fetch)));

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as OAuth2TokenError).tokenUrl).toBe(`${ORIGIN}/auth/logout`);
    expect((error as OAuth2TokenError).unreachable).toBe(false);
    expect((error as OAuth2TokenError).status).toBe(status);
    expect((error as Error).cause).toBeUndefined();
  });

  test("wraps a thrown fetch error as the cause", async () => {
    const thrown = new DOMException("aborted", "AbortError");
    const fetch: HttpFetch = async () => {
      throw thrown;
    };
    const error = await failureOf(async () => source({ logoutUrl: "/auth/logout" }).signOut?.(signOutOf(fetch)));

    expect(isOAuth2TokenError(error)).toBe(true);
    expect((error as OAuth2TokenError).tokenUrl).toBe(`${ORIGIN}/auth/logout`);
    expect((error as Error).cause).toBe(thrown);
    expectNoLeak(error);
  });
});

describe("sameOriginRefreshTokenSource as a coordinator source", () => {
  let scopes = 0;

  /** A coordinator alone in its realm on a scope no other test uses, since a signed-out scope outlives its handles. */
  function setup(fetch: HttpFetch) {
    const time = createManualTime(START);
    scopes += 1;
    const coordinator = createTokenCoordinator({
      scope: `same-origin-${scopes}`,
      source: source({ logoutUrl: "/auth/logout" }),
      fetch,
      clock: time.clock,
      scheduler: time.scheduler,
      locks: null,
      channel: null,
    });
    const events: SignedOutEvent[] = [];
    coordinator.signedOut.on((event) => events.push(event));
    return { coordinator, events };
  }

  test("supplies the token and signs out through logoutUrl", async () => {
    const { fetch, calls } = scriptedFetch(ok(), () => new Response(null, { status: 200 }));
    const { coordinator, events } = setup(fetch);

    expect((await coordinator.token({ fetch })).token.accessToken).toBe(accessToken);
    await coordinator.signOut();
    coordinator.close();

    expect(calls.map((call) => call.input)).toEqual([`${ORIGIN}/auth/refresh`, `${ORIGIN}/auth/logout`]);
    expect(events).toHaveLength(1);
    expect(events[0]?.reason).toBe("requested");
    expect(events[0]?.error).toBeUndefined();
  });

  test("hands a failed logout to the signed-out event", async () => {
    const { fetch } = scriptedFetch(() => new Response(null, { status: 500 }));
    const { coordinator, events } = setup(fetch);

    await coordinator.signOut();
    coordinator.close();

    const error = events[0]?.error as OAuth2TokenError;
    expect(isOAuth2TokenError(error)).toBe(true);
    expect(error.tokenUrl).toBe(`${ORIGIN}/auth/logout`);
    expectNoLeak(error);
  });
});
