import { createManualTime } from "@vipengele/ts-core-common/testing";
import { describe, expect, test } from "vitest";
import type { HttpFetch } from "../context";
import { isHttpConfigError } from "../errors/http-errors";
import { sameOriginRefreshTokenSource } from "./same-origin-refresh-token";

// Browser-only: without an origin option the source binds to the page the runner serves.

describe("sameOriginRefreshTokenSource page origin in the browser", () => {
  test("resolves a path against location.origin", async () => {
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

    expect(calls).toEqual([new URL("/auth/refresh", location.origin).href]);
  });

  test("rejects a URL on another origin than location.origin", () => {
    const other = location.protocol === "https:" ? "http:" : "https:";
    let error: unknown;
    try {
      sameOriginRefreshTokenSource({ url: `${other}//${location.host}/auth/refresh` });
    } catch (thrown) {
      error = thrown;
    }

    expect(isHttpConfigError(error)).toBe(true);
  });
});
