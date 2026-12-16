import { describe, expect, test } from "vitest";
import { isResilienceConfigError } from "../errors";
import { MAX_TIMEOUT_DURATION_MS } from "../timeout";
import { describe as describeValue, parseDuration } from "./duration";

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
    expect((error as Error).message).toContain("Invalid retry.api.backoff: expected ");
  });

  test.each([
    ["a malformed value", "soon", 'Invalid retry.api.backoff: expected a duration such as "500ms", "1.5s", "2m" or "1h", got "soon"'],
    ["a fractional millisecond", "0.5ms", 'Invalid retry.api.backoff: expected a whole number of milliseconds, got "0.5ms"'],
    [
      "a value over the ceiling",
      `${MAX_TIMEOUT_DURATION_MS + 1}ms`,
      `Invalid retry.api.backoff: expected at most ${MAX_TIMEOUT_DURATION_MS} milliseconds, got "${MAX_TIMEOUT_DURATION_MS + 1}ms"`,
    ],
  ])("words the error for %s", (_label, input, message) => {
    expect((errorOf(() => parseDuration(input, PATH)) as Error).message).toBe(message);
  });
});

describe("describe", () => {
  test.each([
    ["a string", "soon", '"soon"'],
    ["a number", 5, "5"],
    ["undefined", undefined, "undefined"],
    ["null", null, "null"],
    ["an object", {}, "[object Object]"],
    ["a null-prototype object", Object.create(null), "[object Object]"],
    ["an array holding a null-prototype object", [Object.create(null)], "[object Array]"],
  ])("words %s without throwing", (_label, value, expected) => {
    expect(describeValue(value)).toBe(expected);
  });
});
