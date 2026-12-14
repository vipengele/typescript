import { createManualTime } from "@vipengele/ts-core-common/testing";
import { afterEach, describe, expect, test } from "vitest";
import { isOAuth2SignedOutError } from "../errors/http-errors";
import { createTokenCoordinator, type TokenCoordinatorChannel, type TokenCoordinatorOptions } from "./coordinator";
import { peekScopeState, releaseScopeState, resetCoordinatorRealm, scopeState } from "./coordinator-realm";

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
