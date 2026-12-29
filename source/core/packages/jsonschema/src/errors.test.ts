import { VipengeleError } from "@vipengele/ts-core-common";
import { expect, test } from "vitest";
import { isJsonSchemaError, JSON_SCHEMA_ERROR_CODE, JsonSchemaError } from "./index";

test("JsonSchemaError is a VipengeleError with a line for each problem", () => {
  const problems = [
    { kind: "invalid_schema", pointer: "", message: "first" },
    { kind: "external_ref", pointer: "/a/$ref", message: "second" },
  ] as const;
  const error = new JsonSchemaError(problems);

  expect(error).toBeInstanceOf(VipengeleError);
  expect(error.code).toBe("jsonschema.invalid");
  expect(JSON_SCHEMA_ERROR_CODE).toBe("jsonschema.invalid");
  expect(error.message).toBe("the schema does not compile: 2 problem(s)\n- invalid_schema: first\n- external_ref at /a/$ref: second");
  expect(error.problems).toEqual(problems);
});

test("isJsonSchemaError matches on the code of any Error", () => {
  expect(isJsonSchemaError(new JsonSchemaError([]))).toBe(true);
  expect(isJsonSchemaError(Object.assign(new Error("foreign"), { code: "jsonschema.invalid" }))).toBe(true);
  expect(isJsonSchemaError(new Error("no code"))).toBe(false);
  expect(isJsonSchemaError({ code: "jsonschema.invalid" })).toBe(false);
  expect(isJsonSchemaError(null)).toBe(false);
});
