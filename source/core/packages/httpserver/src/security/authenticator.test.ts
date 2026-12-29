import { ExecutionContext, userPrincipal } from "@vipengele/ts-core-common/execution-context";
import { describe, expect, it, vi } from "vitest";
import { bearerAuthenticator, isHttpServerConfigError } from "../index";

const context = ExecutionContext.root().newUnitOfWork("test");

describe("bearerAuthenticator", () => {
  const { signal } = new AbortController();
  const ask = async (headers: Headers) => {
    const verify = vi.fn(async (_: ExecutionContext, token: string) => userPrincipal(token));
    const principal = await bearerAuthenticator(verify).authenticate(context, { method: "GET", target: "/", headers, signal });
    return { principal, calls: verify.mock.calls };
  };

  it.each([
    ["Bearer abc", "abc"],
    ["bearer   a-Z_0.9~+/==", "a-Z_0.9~+/=="],
  ])("hands the token of %j to verify, with the context and the signal", async (value, token) => {
    expect(await ask(new Headers({ Authorization: value }))).toEqual({
      principal: userPrincipal(token),
      calls: [[context, token, signal]],
    });
  });

  it.each(["", "Bearer", "Bearer ", "Bearerabc", "Basic abc", "Bearer a b", "Bearer a=b", "Bearer abc, Bearer def", "x Bearer abc"])(
    "has no credentials for %j, and does not call verify",
    async (value) => {
      expect(await ask(new Headers({ Authorization: value }))).toEqual({ principal: undefined, calls: [] });
    },
  );

  it("has no credentials without the header", async () => {
    expect(await ask(new Headers())).toEqual({ principal: undefined, calls: [] });
  });

  it("challenges for a bearer token", () => {
    expect(bearerAuthenticator(async () => undefined).challenge).toBe("Bearer");
  });

  it("refuses a verify that is no function", () => {
    expect(() => bearerAuthenticator(undefined as never)).toThrow(expect.toSatisfy(isHttpServerConfigError));
  });
});
