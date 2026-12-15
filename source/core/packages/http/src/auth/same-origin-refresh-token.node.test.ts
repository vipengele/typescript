import { createManualTime } from "@vipengele/ts-core-common/testing";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { HttpFetch } from "../context";
import { isHttpConfigError } from "../errors/http-errors";
import { sameOriginRefreshTokenSource } from "./same-origin-refresh-token";

// Node-only: Node has no `location`, so the page origin comes from a stubbed `globalThis.location`
// or from nowhere. The browser suite reads the runner's real `location`.

afterEach(() => {
  vi.unstubAllGlobals();
});

function configErrorOf(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

describe("sameOriginRefreshTokenSource page origin under Node", () => {
  test("fails without an origin option where there is no location", () => {
    expect("location" in globalThis).toBe(false);
    const error = configErrorOf(() => sameOriginRefreshTokenSource({ url: "/auth/refresh" }));

    expect(isHttpConfigError(error)).toBe(true);
    expect((error as Error).message).toContain("origin option");
  });

  test("resolves against globalThis.location.origin", async () => {
    vi.stubGlobal("location", { origin: "https://app.test" });
    const calls: string[] = [];
    const fetch: HttpFetch = async (input) => {
      calls.push(input);
      return new Response(JSON.stringify({ access_token: "token", expires_in: 60 }));
    };
    const time = createManualTime(0);
    await sameOriginRefreshTokenSource({ url: "/auth/refresh" }).getToken({
      fetch,
      signal: new AbortController().signal,
      clock: time.clock,
      reason: "initial",
    });

    expect(calls).toEqual(["https://app.test/auth/refresh"]);
  });

  test("prefers the origin option over the location", () => {
    vi.stubGlobal("location", { origin: "https://app.test" });

    expect(() => sameOriginRefreshTokenSource({ url: "https://other.test/auth/refresh", origin: "https://other.test" })).not.toThrow();
  });

  test.each([
    ["a null location", null],
    ["a location without an origin", {}],
    ["a non-string origin", { origin: 42 }],
    ["an opaque origin", { origin: "null" }],
    ["a non-http origin", { origin: "file:///srv/app" }],
  ])("fails with %s", (_name, location) => {
    vi.stubGlobal("location", location);
    const error = configErrorOf(() => sameOriginRefreshTokenSource({ url: "/auth/refresh" }));

    expect(isHttpConfigError(error)).toBe(true);
    expect((error as Error).cause).toBeUndefined();
  });
});
