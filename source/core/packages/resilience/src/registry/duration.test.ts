import { describe, expect, test } from "vitest";
import { isResilienceConfigError } from "../errors";
import { MAX_TIMEOUT_DURATION_MS } from "../timeout";
import { parseDuration } from "./duration";

const PATH = ["retry", "api", "backoff"] as const;

function errorOf(run: () => unknown): unknown {
  try {
    run();
  } catch (caught) {
    return caught;
  }
  return undefined;
}

describe("parseDuration", () => {
  test.each([
    ["500ms", 500],
    ["1s", 1_000],
    ["2m", 120_000],
    ["1h", 3_600_000],
    ["1.5s", 1_500],
    ["1.1s", 1_100],
    ["0.001s", 1],
    ["2.5m", 150_000],
    ["0.1h", 360_000],
    ["1.0ms", 1],
    ["0s", 0],
    ["0ms", 0],
    [`${MAX_TIMEOUT_DURATION_MS}ms`, MAX_TIMEOUT_DURATION_MS],
  ])("parses %s as %d ms", (input, expected) => {
    expect(parseDuration(input, PATH)).toBe(expected);
  });

  test.each([
    ["a bare number string", "500"],
    ["a number", 500],
    ["undefined", undefined],
    ["null", null],
    ["an object", {}],
    ["an unknown unit", "5d"],
    ["an upper-case unit", "5S"],
    ["a negative", "-1s"],
    ["a non-finite value", "Infinitys"],
    ["a huge exponent", "1e400s"],
    ["whitespace", "1 s"],
    ["a compound form", "1m30s"],
    ["an empty string", ""],
    ["a fractional millisecond", "0.5ms"],
    ["a fractional millisecond of a second", "0.0015s"],
    ["one over the ceiling", `${MAX_TIMEOUT_DURATION_MS + 1}ms`],
    ["a value that overflows to infinity", `${"9".repeat(400)}h`],
  ])("rejects %s with its path", (_label, input) => {
    const error = errorOf(() => parseDuration(input, PATH));
    expect(isResilienceConfigError(error)).toBe(true);
    expect((error as { path?: readonly string[] }).path).toEqual(PATH);
    expect((error as Error).message).toContain("retry.api.backoff");
  });
});
