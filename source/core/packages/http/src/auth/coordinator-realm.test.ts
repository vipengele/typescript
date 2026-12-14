import { afterEach, describe, expect, test } from "vitest";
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
