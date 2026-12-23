import { describe, expect, test } from "vitest";
import { VipengeleError } from "../errors/vipengele-error";
import {
  InvalidContextKeyError,
  InvalidEntryPointError,
  InvalidPrincipalError,
  isInvalidContextKeyError,
  isInvalidEntryPointError,
  isInvalidPrincipalError,
  isRootContextStartedError,
  isSecurityContextError,
  RootContextStartedError,
  SecurityContextError,
} from "./errors";

describe.for([
  { ErrorClass: RootContextStartedError, guard: isRootContextStartedError, code: "common.execution-context.root-started" },
  { ErrorClass: InvalidContextKeyError, guard: isInvalidContextKeyError, code: "common.execution-context.invalid-key" },
  { ErrorClass: InvalidEntryPointError, guard: isInvalidEntryPointError, code: "common.execution-context.invalid-entry-point" },
  { ErrorClass: InvalidPrincipalError, guard: isInvalidPrincipalError, code: "common.execution-context.invalid-principal" },
  { ErrorClass: SecurityContextError, guard: isSecurityContextError, code: "common.execution-context.security-context" },
])("$ErrorClass.name", ({ ErrorClass, guard, code }) => {
  test("is a VipengeleError with its code", () => {
    const error = new ErrorClass("message");

    expect(error).toBeInstanceOf(VipengeleError);
    expect(error.code).toBe(code);
    expect(guard(error)).toBe(true);
  });

  test("is recognised by its code when another copy of the package raised it", () => {
    expect(guard(Object.assign(new Error("message"), { code }))).toBe(true);
  });

  test("its guard refuses anything else", () => {
    expect(guard(Object.assign(new Error("message"), { code: "other" }))).toBe(false);
    expect(guard({ code })).toBe(false);
    expect(guard(undefined)).toBe(false);
  });
});
