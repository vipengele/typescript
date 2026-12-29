import { describe, expect, it } from "vitest";
import type { Matcher } from "./matcher";
import { compilePattern } from "./pattern";

const matcher = (source: string) => compilePattern(source) as Matcher;

describe("the time of a match", () => {
  const LENGTH = 2 ** 18;

  // In time that grew with the square of the length each of these would pass the time limit of a test many
  // times over, and exponential time never ends.
  it.each([
    ["a+b", "a"],
    ["\\s+$", " "],
    ["(a+)+$", "a"],
    ["^(a|aa)*$", "a"],
    ["^(a*)*$", "a"],
    [".*x.*x.*y", "x"],
    ["(\\p{L}+-?)+$", "é"],
  ])("grows no faster than the text for %s", (source, character) => {
    expect(matcher(source).test(`${character.repeat(LENGTH)}!`)).toBe(false);
  });

  it("does not multiply with the ways through the pattern", () => {
    expect(matcher(`^${"(a|a)".repeat(100)}$`).test("a".repeat(101))).toBe(false);
    expect(matcher(`^${"a?".repeat(100)}${"a".repeat(100)}$`).test("a".repeat(99))).toBe(false);
  });

  it("ends with the first match, or once none can start", () => {
    const visited = (source: string) => {
      let characters = 0;
      const text = {
        codePointAt: (at: number) => {
          characters = Math.max(characters, at + 1);
          return "ab".codePointAt(at % 2);
        },
      };
      // A text without an end, which only a match that stops early gets through.
      return [matcher(source).test(text as unknown as string), characters];
    };
    expect(visited("ab")).toEqual([true, 3]);
    expect(visited("^b")).toEqual([false, 2]);
    expect(visited("^abb|^aba+a")).toEqual([false, 5]);
  });
});

describe("the nesting of a pattern", () => {
  const nested = (depth: number, sign: string) => matcher(`^${"(".repeat(depth)}a${`)${sign}`.repeat(depth)}$`);

  it.each(["", "?", "*", "+", "{1}", "{0,1}", "|b"])("of 2,000 groups takes no stack, each followed by '%s'", (sign) => {
    const pattern = nested(2_000, sign);
    expect(pattern.test("a")).toBe(true);
    expect(pattern.test("!")).toBe(false);
  });
});

it("a match does not depend on those before it", () => {
  const pattern = matcher("^(é|b)+$");
  const texts = ["éb", "é", "ê", "bé", "b", "", "ê", "é"];
  expect(texts.map((text) => pattern.test(text))).toEqual([true, true, false, true, true, false, false, true]);
});
