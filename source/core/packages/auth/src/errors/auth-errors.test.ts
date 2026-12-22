import { VipengeleError } from "@vipengele/ts-core-common";
import { expect, test } from "vitest";
import { AUTH_CONFIG_ERROR_CODE, AuthConfigError, isAuthConfigError } from "../index";

test("AuthConfigError is a VipengeleError with the auth.config code", () => {
  const error = new AuthConfigError("bad");

  expect(error).toBeInstanceOf(VipengeleError);
  expect(error.message).toBe("bad");
  expect(error.code).toBe("auth.config");
  expect(AUTH_CONFIG_ERROR_CODE).toBe("auth.config");
});

test("isAuthConfigError accepts an instance and an error from another copy of the package", () => {
  expect(isAuthConfigError(new AuthConfigError("bad"))).toBe(true);
  expect(isAuthConfigError(Object.assign(new Error("foreign"), { code: "auth.config" }))).toBe(true);
});

test("isAuthConfigError rejects another code and non-errors", () => {
  expect(isAuthConfigError(new Error("no code"))).toBe(false);
  expect(isAuthConfigError(Object.assign(new Error("other"), { code: "http.config" }))).toBe(false);
  expect(isAuthConfigError({ code: "auth.config" })).toBe(false);
  expect(isAuthConfigError(null)).toBe(false);
});
