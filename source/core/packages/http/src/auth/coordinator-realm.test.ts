import { createManualTime } from "@vipengele/ts-core-common/testing";
import { afterEach, describe, expect, test } from "vitest";
import { isOAuth2SignedOutError, isOAuth2TokenError, isOAuth2TokenRefusedError, OAuth2TokenRefusedError } from "../errors/http-errors";
import { createTokenCoordinator, type TokenCoordinatorChannel, type TokenCoordinatorOptions } from "./coordinator";
import { peekScopeState, releaseScopeState, resetCoordinatorRealm, scopeState } from "./coordinator-realm";
import type { OAuth2Token, OAuth2TokenSource } from "./token";

afterEach(() => {
  resetCoordinatorRealm();
});

describe("scopeState", () => {
  test("creates a scope's state once and returns it to every later call, whose create never runs", () => {
    const state = scopeState("api", () => ({ name: "first" }));

    expect(scopeState("api", () => ({ name: "second" }))).toBe(state);
    expect(state).toEqual({ name: "first" });
  });

  test("keeps one state per scope", () => {
    const api = scopeState("api", () => ({ name: "api" }));
    const admin = scopeState("admin", () => ({ name: "admin" }));

    expect(admin).not.toBe(api);
    expect(scopeState("admin", () => ({ name: "other" }))).toBe(admin);
  });

  test("keeps nothing when create throws, so the next call creates afresh", () => {
    const failure = new Error("create failed");

    expect(() =>
      scopeState("api", () => {
        throw failure;
      }),
    ).toThrow(failure);
    expect(scopeState("api", () => ({ name: "retried" }))).toEqual({ name: "retried" });
  });

  test("another copy of the module shares the same state through the globalThis slot", async () => {
    const state = scopeState("api", () => ({ name: "first" }));
    const specifier = "./coordinator-realm?copy=1";
    const copy: typeof import("./coordinator-realm") = await import(/* @vite-ignore */ specifier);

    expect(copy.scopeState("api", () => ({ name: "copy" }))).toBe(state);
    copy.resetCoordinatorRealm();
    expect(scopeState("api", () => ({ name: "after reset" }))).toEqual({ name: "after reset" });
  });

  test("releasing the scope's current state removes it, so the next call creates afresh", () => {
    const state = scopeState("api", () => ({ name: "first" }));
    const admin = scopeState("admin", () => ({ name: "admin" }));

    releaseScopeState("api", state);

    expect(scopeState("api", () => ({ name: "second" }))).toEqual({ name: "second" });
    expect(scopeState("admin", () => ({ name: "other" }))).toBe(admin);
  });

  test("releasing a state already replaced leaves its replacement in place", () => {
    const old = scopeState("api", () => ({ name: "old" }));
    releaseScopeState("api", old);
    const replacement = scopeState("api", () => ({ name: "replacement" }));

    releaseScopeState("api", old);

    expect(scopeState("api", () => ({ name: "other" }))).toBe(replacement);
  });

  test("releasing in a realm that never held a scope does nothing", () => {
    expect(() => releaseScopeState("api", {})).not.toThrow();
    expect(scopeState("api", () => ({ name: "first" }))).toEqual({ name: "first" });
  });

  test("peeking returns the scope's state, or undefined without creating one", () => {
    expect(peekScopeState("api")).toBeUndefined();
    const state = scopeState("api", () => ({ name: "first" }));

    expect(peekScopeState("api")).toBe(state);
    expect(peekScopeState("admin")).toBeUndefined();
    expect(scopeState("admin", () => ({ name: "admin" }))).toEqual({ name: "admin" });
    releaseScopeState("api", state);
    expect(peekScopeState("api")).toBeUndefined();
  });

  test("lives behind the Symbol.for key", () => {
    const state = scopeState("api", () => ({ name: "first" }));
    const slot = (globalThis as unknown as Record<symbol, Map<string, unknown>>)[Symbol.for("vipengele.http.token-coordinator.v1")];

    expect(slot?.get("api")).toBe(state);
  });
});

describe("createTokenCoordinator when the channel factory throws", () => {
  const START = Date.parse("2040-01-01T00:00:00Z");
  const time = createManualTime(START);
  const failure = new Error("channel unavailable");
  const source = () => ({ getToken: async () => ({ accessToken: "t", expiresAt: START + 3_600_000 + 3_600_000 }) });
  const quietChannel = (): TokenCoordinatorChannel => ({
    postMessage() {},
    close() {},
    addEventListener() {},
    removeEventListener() {},
  });
  const create = (options: Partial<TokenCoordinatorOptions>) =>
    createTokenCoordinator({ scope: "api", source: source(), clock: time.clock, scheduler: time.scheduler, locks: null, ...options });
  const throwing = () => {
    throw failure;
  };

  test("leaves no state behind, so the scope accepts another source", () => {
    expect(() => create({ channel: throwing })).toThrow(failure);

    const other = create({ channel: quietChannel });
    expect(other.current()).toBeUndefined();
    other.close();
  });

  test("leaves the state released when the factory throws once, so a retry with the same source opens afresh", () => {
    let calls = 0;
    const channel = () => (++calls === 1 ? throwing() : quietChannel());
    const first = source();

    expect(() => create({ source: first, channel })).toThrow(failure);
    const retried = create({ source: first, channel });

    expect(calls).toBe(2);
    retried.close();
  });

  test("keeps a signed-out state no handle holds", async () => {
    const first = source();
    let calls = 0;
    const channel = () => (++calls === 2 ? throwing() : quietChannel());
    const handle = create({ source: first, channel });
    await handle.signOut();
    handle.close();

    expect(() => create({ source: first, channel })).toThrow(failure);

    const again = create({ source: first, channel });
    await expect(again.token({ fetch: async () => new Response("unused") })).rejects.toSatisfy(isOAuth2SignedOutError);
    again.close();
  });
});

describe("createTokenCoordinator with a refresh in flight on a released state", () => {
  const START = Date.parse("2040-01-01T00:00:00Z");
  const HOUR = 3_600_000;
  type Listener = (event: { readonly data: unknown }) => void;

  /** Every channel of the realm on one name: a post reaches every other open channel of its name at once, one-shot channels included. */
  function createRealmChannels() {
    const channels = new Set<{ readonly name: string; readonly listeners: Set<Listener> }>();
    const sent: Array<Record<string, unknown>> = [];
    const open = (name: string): TokenCoordinatorChannel => {
      const channel = { name, listeners: new Set<Listener>() };
      channels.add(channel);
      return {
        postMessage(message) {
          sent.push(structuredClone(message) as Record<string, unknown>);
          for (const other of [...channels]) {
            if (other !== channel && other.name === name) {
              for (const listener of [...other.listeners]) {
                listener({ data: structuredClone(message) });
              }
            }
          }
        },
        addEventListener: (_type, listener) => channel.listeners.add(listener),
        removeEventListener: (_type, listener) => channel.listeners.delete(listener),
        close: () => channels.delete(channel),
      };
    };
    return { open, of: (type: string) => sent.filter((m) => m.type === type) };
  }

  /** A source whose first call waits for `answer`; every later call is refused. */
  function heldSource() {
    let answer!: { resolve(token: OAuth2Token): void; reject(error: unknown): void };
    let calls = 0;
    const source: OAuth2TokenSource = {
      getToken() {
        calls += 1;
        if (calls === 1) {
          return new Promise<OAuth2Token>((resolve, reject) => {
            answer = { resolve, reject };
          });
        }
        return Promise.reject(
          new OAuth2TokenRefusedError({ tokenUrl: "https://auth.test/oauth/token", status: 400, error: "invalid_grant" }),
        );
      },
    };
    return { source, answer: () => answer, calls: () => calls };
  }

  const request = { fetch: async () => new Response("unused") };

  async function orphan() {
    const time = createManualTime(START);
    const realm = createRealmChannels();
    const create = (source: OAuth2TokenSource) =>
      createTokenCoordinator({
        scope: "api",
        source,
        clock: time.clock,
        scheduler: time.scheduler,
        locks: null,
        askTimeoutMs: 0,
        channel: realm.open,
      });
    const held = heldSource();
    const one = create(held.source);
    const pending = one.token(request);
    pending.catch(() => {});
    for (let hops = 0; hops < 50 && held.calls() === 0; hops++) {
      await Promise.resolve();
    }
    expect(held.calls()).toBe(1);
    one.close();
    const two = create({ getToken: async () => ({ accessToken: "two", expiresAt: START + HOUR }) });
    const signedOut: unknown[] = [];
    two.signedOut.on((event) => signedOut.push(event));
    await expect(two.token(request)).resolves.toEqual({ token: { accessToken: "two", expiresAt: START + HOUR }, generation: 1 });
    return { realm, held, pending, two, signedOut };
  }

  test("a refusal on a released state is not retried and signs nothing out, so a replacement state stays signed in", async () => {
    const { realm, held, pending, two, signedOut } = await orphan();

    held.answer().reject(new OAuth2TokenRefusedError({ tokenUrl: "https://auth.test/oauth/token", status: 400, error: "invalid_grant" }));

    await expect(pending).rejects.toSatisfy(isOAuth2TokenRefusedError);
    expect(held.calls()).toBe(1);
    expect(realm.of("signed-out")).toEqual([]);
    expect(signedOut).toEqual([]);
    await expect(two.token(request)).resolves.toMatchObject({ token: { accessToken: "two" }, generation: 1 });
    two.close();
  });

  test("answered, installs and broadcasts nothing", async () => {
    const { realm, held, pending, two } = await orphan();

    held.answer().resolve({ accessToken: "orphan", expiresAt: START + HOUR });

    await expect(pending).rejects.toSatisfy(isOAuth2TokenError);
    await expect(pending).rejects.toThrow("the token coordinator is closed");
    expect(realm.of("token").map((m) => (m.token as OAuth2Token).accessToken)).toEqual(["two"]);
    expect(two.current()).toMatchObject({ token: { accessToken: "two" }, generation: 1 });
    two.close();
  });

  test("a refresh waiting for the lock when the state is released never calls the source", async () => {
    const time = createManualTime(START);
    const realm = createRealmChannels();
    let grant!: () => void;
    const gate = new Promise<void>((resolve) => {
      grant = resolve;
    });
    let calls = 0;
    const source: OAuth2TokenSource = {
      getToken: async () => {
        calls += 1;
        return { accessToken: "late", expiresAt: START + HOUR };
      },
    };
    const one = createTokenCoordinator({
      scope: "api",
      source,
      clock: time.clock,
      scheduler: time.scheduler,
      locks: { request: (_name, _options, callback) => gate.then(() => callback(undefined)) },
      askTimeoutMs: 0,
      channel: realm.open,
    });
    const pending = one.token(request);
    pending.catch(() => {});
    one.close();

    grant();

    await expect(pending).rejects.toSatisfy(isOAuth2TokenError);
    await expect(pending).rejects.toThrow("the token coordinator is closed");
    expect(calls).toBe(0);
    expect(realm.of("signed-out")).toEqual([]);
  });

  test("a retry refused after the state is released signs nothing out", async () => {
    const time = createManualTime(START);
    const realm = createRealmChannels();
    const refusal = () => new OAuth2TokenRefusedError({ tokenUrl: "https://auth.test/oauth/token", status: 400, error: "invalid_grant" });
    let calls = 0;
    let second!: { reject(error: unknown): void };
    const source: OAuth2TokenSource = {
      getToken() {
        calls += 1;
        if (calls === 1) {
          return Promise.reject(refusal());
        }
        return new Promise<OAuth2Token>((_resolve, reject) => {
          second = { reject };
        });
      },
    };
    const one = createTokenCoordinator({
      scope: "api",
      source,
      clock: time.clock,
      scheduler: time.scheduler,
      locks: null,
      askTimeoutMs: 0,
      channel: realm.open,
    });
    const pending = one.token(request);
    pending.catch(() => {});
    for (let hops = 0; hops < 50 && calls < 2; hops++) {
      await Promise.resolve();
    }
    expect(calls).toBe(2);
    one.close();

    second.reject(refusal());

    await expect(pending).rejects.toSatisfy(isOAuth2TokenRefusedError);
    expect(realm.of("signed-out")).toEqual([]);
  });
});
