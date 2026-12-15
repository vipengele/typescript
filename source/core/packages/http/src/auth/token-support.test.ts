import { describe, expect, test } from "vitest";
import { isOAuth2TokenError, type OAuth2TokenError } from "../errors/http-errors";
import { parseTokenPayload, readJson } from "./token-support";

const TOKEN_URL = "https://auth.test/oauth/token";
const NOW = 1_000;

function parse(payload: unknown, requireExpiry = false, status?: number) {
  return parseTokenPayload(payload, { tokenUrl: TOKEN_URL, now: NOW, requireExpiry, ...(status === undefined ? {} : { status }) });
}

function failureOf(payload: unknown, requireExpiry = false, status?: number): OAuth2TokenError {
  try {
    parse(payload, requireExpiry, status);
  } catch (error) {
    if (isOAuth2TokenError(error)) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a failure");
}

describe("readJson", () => {
  test("parses a JSON body", async () => {
    expect(await readJson(new Response('{"a":1}'))).toEqual({ a: 1 });
  });

  test("gives undefined for a body that is not JSON", async () => {
    expect(await readJson(new Response("<html>"))).toBeUndefined();
  });

  test("gives undefined for an empty body", async () => {
    expect(await readJson(new Response(""))).toBeUndefined();
  });
});

describe("parseTokenPayload", () => {
  test("reads a token with a lifetime", () => {
    expect(parse({ access_token: "abc", token_type: "bearer", expires_in: 60 })).toEqual({
      accessToken: "abc",
      expiresAt: NOW + 60_000,
    });
  });

  test("reads a numeric-string expires_in and an absent token_type", () => {
    expect(parse({ access_token: "abc", expires_in: " 5 " })).toEqual({ accessToken: "abc", expiresAt: NOW + 5_000 });
  });

  test("gives no expiresAt without expires_in unless expiry is required", () => {
    expect(parse({ access_token: "abc" })).toEqual({ accessToken: "abc" });
    expect(failureOf({ access_token: "abc" }, true).message).toContain("invalid expires_in");
  });

  test.each([undefined, null, "text", 3])("rejects the non-object payload %j", (payload) => {
    expect(failureOf(payload).message).toContain("the response is not a JSON object");
  });

  test.each([{}, { access_token: "" }, { access_token: 5 }])("rejects the payload %j without an access_token", (payload) => {
    expect(failureOf(payload).message).toContain("the response has no access_token");
  });

  test.each(["Basic", 7])("rejects the token_type %j", (tokenType) => {
    expect(failureOf({ access_token: "abc", token_type: tokenType }).message).toContain("the token_type is not Bearer");
  });

  test.each([0, -1, "", "  ", "abc", Number.POSITIVE_INFINITY, null, true])("rejects the expires_in %j", (expiresIn) => {
    expect(failureOf({ access_token: "abc", expires_in: expiresIn }).message).toContain("invalid expires_in");
  });

  test("carries the status when given and no cause", () => {
    const error = failureOf({}, false, 200);
    expect(error.status).toBe(200);
    expect(error.cause).toBeUndefined();
    expect(failureOf({}).status).toBeUndefined();
  });
});
