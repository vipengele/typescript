import { describe, expect, test } from "vitest";
import { isValidCorrelationId, isValidServiceName } from "./validation";

const HEX_32 = "0a1b2c3d".repeat(4);
const VALID = ["a", HEX_32, "AZaz09._-"];
const INVALID = ["", "a b", "a/b", "a:b", "é", "a\n", "\na", undefined, null, 42, ["a"]];

describe(isValidCorrelationId.name, () => {
  test.for([...VALID, "x".repeat(128)])("accepts %j", (value) => {
    expect(isValidCorrelationId(value)).toBe(true);
  });

  test.for([...INVALID, "x".repeat(129)])("refuses %j", (value) => {
    expect(isValidCorrelationId(value)).toBe(false);
  });
});

describe(isValidServiceName.name, () => {
  test.for([...VALID, "x".repeat(64)])("accepts %j", (value) => {
    expect(isValidServiceName(value)).toBe(true);
  });

  test.for([...INVALID, "x".repeat(65)])("refuses %j", (value) => {
    expect(isValidServiceName(value)).toBe(false);
  });
});
