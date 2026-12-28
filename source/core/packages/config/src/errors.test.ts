import { VipengeleError } from "@vipengele/ts-core-common";
import { expect, test } from "vitest";
import { CONFIGURATION_ERROR_CODE, ConfigurationError, isConfigurationError } from "./index";

test("ConfigurationError is a VipengeleError joining its problems", () => {
  const problems = [
    { source: "a", message: "first" },
    { source: "b", message: "second" },
  ];
  const error = new ConfigurationError(problems);

  expect(error).toBeInstanceOf(VipengeleError);
  expect(error.code).toBe("config.invalid");
  expect(CONFIGURATION_ERROR_CODE).toBe("config.invalid");
  expect(error.message).toBe("first\nsecond");
  expect(error.problems).toEqual(problems);
});

test("isConfigurationError matches on the code of any Error", () => {
  expect(isConfigurationError(new ConfigurationError([]))).toBe(true);
  expect(isConfigurationError(Object.assign(new Error("foreign"), { code: "config.invalid" }))).toBe(true);
  expect(isConfigurationError(new Error("no code"))).toBe(false);
  expect(isConfigurationError({ code: "config.invalid" })).toBe(false);
  expect(isConfigurationError(null)).toBe(false);
});
