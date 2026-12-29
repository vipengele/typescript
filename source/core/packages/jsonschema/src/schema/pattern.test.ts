// biome-ignore-all lint/security/noSecrets: patterns, flagged only for their entropy
import { afterEach, describe, expect, it, vi } from "vitest";
import { compilePattern } from "./pattern";
import type { Pattern } from "./schema";

const NOT_COMPILED = "must be a regular expression that compiles with the flag `u`";
const LOOKAROUND = "must not use lookaround";
const BACKREFERENCE = "must not use a backreference";
const TOO_MANY = "must not ask for more than 1,000 repeats of a part, the counts of nested repeats multiplied";
const UNKNOWN = "must not use syntax of regular expressions that is not known here";

afterEach(() => {
  vi.unstubAllGlobals();
});

function compiled(source: string): Pattern {
  const pattern = compilePattern(source);
  if (typeof pattern === "string") {
    throw new Error(`${source} ${pattern}`);
  }
  return pattern;
}

describe("a pattern is refused", () => {
  it.each<[string, string[]]>([
    [NOT_COMPILED, ["(", "\\a", "a**", "^*", "\\b+", "a{2,1}", "[b-a]", "\\-", "(?i:a", "(".repeat(1_000_000) + ")".repeat(1_000_000)]],
    [LOOKAROUND, ["(?=a)", "(?!a)", "(?<=a)", "(?<!a)", "a(b(?!c))"]],
    [BACKREFERENCE, ["(a)\\1", "(?<n>a)\\k<n>", "\\1(a)"]],
    [
      TOO_MANY,
      [
        ...["a{1001}", "a{0,1001}", "a{1001,}", "(a{11}){100}", "((a{2}){501})+", "(b|a{101}c){10}", "((a{101})?b){0,10}", "(a{1001}){0}"],
        ...["(a{500,}){3}", `a{${"9".repeat(400)}}`, `${"(".repeat(60)}a${"{1000})".repeat(60)}`],
      ],
    ],
  ])("because it %s", (reason, sources) => {
    expect(sources.map((source) => [source, compilePattern(source)])).toEqual(sources.map((source) => [source, reason]));
  });

  it("because of an inline modifier, or because the engine does not know it", () => {
    for (const source of ["(?i:a)", "(?s-m:.)", "a(?-i:b)*"]) {
      expect(["must not use inline modifiers", NOT_COMPILED]).toContain(compilePattern(source));
    }
    acceptEverySource();
    expect(compilePattern("(?i:a)")).toBe("must not use inline modifiers");
  });

  it.each(["a**", "a{2}{3}", "^*", "(a", "a)", "*", "a\\q", "[\\q]", "[a", "]", "\\p", "\\u12", "\\"])(
    "when only the engine knows its syntax: %s",
    (source) => {
      acceptEverySource();
      expect(compilePattern(source)).toBe(UNKNOWN);
    },
  );

  function acceptEverySource(): void {
    vi.stubGlobal("RegExp", function construct() {
      return { test: () => true };
    });
  }
});

describe("counted repeats", () => {
  it.each([
    "a{1000}",
    "a{1000,}",
    "(a{10}){100}",
    "((a{10})+){100}",
    "a{1000}b{1000}",
    "(a{1000}|b{1000})*",
    "(a{1000}){0}b{1000}",
    "(a{0}){1000}",
  ])("are accepted up to 1,000 of a part: %s", (source) => {
    expect(compilePattern(source)).toBeTypeOf("object");
  });

  it.each<[string, number[]]>([
    ["^a{1000}$", [1000]],
    ["^(a{10}){99,100}$", [990, 1000]],
    ["^a{999,}$", [999, 1000, 1001, 5000]],
    ["^a{0,998}$", [0, 1, 989, 990, 991, 998]],
  ])("match as many as %s says", (source, counts) => {
    const pattern = compiled(source);
    const matched = [0, 1, 989, 990, 991, 998, 999, 1000, 1001, 5000].filter((count) => pattern.test("a".repeat(count)));
    expect(matched).toEqual(counts);
  });
});

/** Compares the results for each text with those of the engine, and says how many of them matched. */
function compareWithEngine(sources: readonly string[], texts: readonly string[]): number {
  let matched = 0;
  for (const source of sources) {
    const pattern = compiled(source);
    // The engine is the oracle, so it compiles the same source. Every source is written or seeded in this file.
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
    const engine = new RegExp(source, "u");
    const wrong = texts.filter((text) => pattern.test(text) !== engine.test(text));
    expect(
      wrong.map((text) => JSON.stringify(text)),
      source,
    ).toEqual([]);
    matched += texts.filter((text) => engine.test(text)).length;
  }
  return matched;
}

describe("a pattern matches the texts the engine does", () => {
  const TEXTS = [
    ...[
      "",
      "a",
      "b",
      "ab",
      "ba",
      "aa",
      "aaa",
      "aaaa",
      "aab",
      "abab",
      "abcabc",
      "xay",
      "x a y",
      "a b",
      "a-b",
      "-a-",
      "--",
      "A",
      "Ab_9",
      "_",
      "12",
      "2024-01-31",
    ],
    ...["\n", "a\n", "\na", "a\nb", "\r", "\u2028", "\u2029", " ", "\t", "\u00a0", "\ufeff", "a ", " a"],
    ...["é", "éa", "ß", "\u017f", "\u212a", "λ", "語", "\u{1f600}", "\u{1f600}\u{1f601}", "a\u{1f600}b", "\u{1f601}", "\u{10ffff}"],
    ...[
      "\ud83d",
      "\ude00",
      "\ud83da",
      "\ude00\ud83d",
      "\ud83d\u{1f600}",
      "a.example.com",
      "-a.com",
      "a-.com",
      "a..b",
      "\0",
      "\b",
      "]",
      "^",
      "\\",
      "/",
      "{}",
    ],
  ];

  it.each<[string, string[]]>([
    ["characters and sequences", ["", "a", "ab", "abc", "λ", "\u{1f600}", "\u{1f600}\u{1f601}"]],
    ["choices", ["|", "a|b", "a|", "|a", "^(|a)$", "^(a||b)$", "a|b|^$", "^a|b$", "^(a|ab)(c|bcabc)$", "^(?:)$", "()"]],
    ["groups", ["(a)(b)", "(?:ab)+", "(?<name>ab)+", "(?<a>x)|(?<b>y)", "^((a)(b))*$", "^(((a)))$"]],
    [
      "the start and the end",
      ["^", "$", "^$", "^a", "a$", "^a$", "a^", "$a", "a$b", "(^|a)b", "(a|$)$", "^^a$$", "\n$", "^\n", "a$|b", "(^a|b)a"],
    ],
    [
      "the edges of words",
      ["\\b", "\\B.", "\\ba", "a\\b", "\\Ba", "a\\B", "^\\B$", "\\b\\B", "a\\b.\\bb", "\\b\\u{1f600}\\b", "\\Bé", "é\\b", "(\\b|a)+b"],
    ],
    [
      "repeats",
      [
        "^a*$",
        "^a+$",
        "^a?$",
        "a+b",
        "^a{2}$",
        "^a{2,}$",
        "^a{1,3}$",
        "^a{0}$",
        "^a{0,0}b$",
        "^a{0,}$",
        "^a{1}$",
        "^a{0,1}$",
        "^(ab){2}$",
        "^(ab|c)+$",
      ],
    ],
    ["lazy repeats", ["^a*?$", "^a+?b", "a??", "^a{2,3}?$", "^(ab)+?$", "^a{2,}?$"]],
    [
      "repeats of repeats",
      ["^(a+)+$", "^(a|aa)*$", "^(a*)*$", "^((a?)?)?$", "^(a{2}){1,2}$", "^((a{2})?b?){2}$", "^(a+b?)*$", "^(\\w+\\s?)*$"],
    ],
    [
      "repeats of nothing",
      [
        "^()*$",
        "^(a|)*$",
        "^(a?){3}$",
        "^(a?){2,}$",
        "(^)*a",
        "^(\\b)+a",
        "^(a*?b?)*$",
        "^(|a)+$",
        "^(a|\\b)*$",
        "^(a|$)+$",
        "x((a{0})+)a",
        "(\\b|a){3}",
      ],
    ],
    [
      "usual patterns",
      [
        "^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$",
        ...["^\\d{4}-\\d{2}-\\d{2}$", "^\\S+$", "\\s+$", "^\\s|\\s$", "^[A-Z][a-z]*(_\\d)?$", "^x-?|^-"],
      ],
    ],
    ["shorthands", [".", "^.$", "^..$", "\\d", "\\D", "\\w", "\\W", "\\s", "\\S", "^\\S$", "^\\W$", "^\\D$", "^\\w+$"]],
    [
      "classes",
      [
        ...[
          "[ab]",
          "[^ab]",
          "^[^a]$",
          "[]",
          "[^]",
          "^[^]$",
          "[a-c]",
          "[^a-c]",
          "[-a]",
          "^[a-]$",
          "[a\\-z]",
          "[+--]",
          "[\\w-]",
          "[^\\w\\-]",
          "[a-cb-e]",
        ],
        ...[
          "^[\\d_]+$",
          "[\\D\\d]",
          "[^\\D\\d]",
          "[^\\s\\S]",
          "^[^\\W]$",
          "[\\b]",
          "[\\]]",
          "[\\^]",
          "[.]",
          "[^.]",
          "[\\\\]",
          "[\\0-\\x20]",
          "[\\n\\r]",
          "[^\\n]",
        ],
        ...[
          "[\u{1f600}-\u{1f602}]",
          "^[^\u{1f600}]$",
          "[\\ud83d\\ude00-\\ud83d\\ude02]",
          "[\\u{1f601}]",
          "[\\ud83d]",
          "[^\\ud83d]",
          "[\\ud83d\\ude02\\ude00]",
        ],
        ...["[\\ud800-\\udfff]", "[A-Z\\u017f\\u212a]", "[^\\0-\\u{10ffff}]", "[\\u{10ffff}]", "[^\\u{10ffff}]"],
      ],
    ],
    [
      "escapes",
      [
        ...[
          "\\x61",
          "\\u0061",
          "\\u{61}",
          "\\u{000061}",
          "\\cJ",
          "\\cj",
          "\\t",
          "\\n",
          "\\v",
          "\\f",
          "\\r",
          "\\0",
          "\\.",
          "\\/",
          "\\^",
          "\\\\",
          "\\]",
          "\\{\\}",
        ],
        ...[
          "\\ud83d\\ude00",
          "\\uD83D\\uDE00",
          "\\u{1f600}",
          "\\ud83d",
          "\ud83d",
          "\\ude00",
          "^\\ud83d",
          "^.\\ude00",
          "\ud83d\\ude00",
          "^\\ud83d.$",
        ],
      ],
    ],
    [
      "properties of characters",
      [
        ...["\\p{L}", "\\P{L}", "^\\p{L}+$", "\\p{Lu}", "\\p{Script=Greek}", "\\p{Zs}", "\\p{Cs}", "\\p{Emoji_Presentation}"],
        ...["[\\p{L}\\d_]", "^[\\p{L}\\d_]+$", "[^\\p{L}]", "[-\\p{L}]", "[^\\p{L}\\P{L}]", "(\\p{L}+-)+", "^\\p{L}{1,3}$"],
      ],
    ],
  ])("with %s", (_, sources) => {
    expect(compareWithEngine(sources, TEXTS)).toBeGreaterThan(0);
  });

  // Not compared: some versions of V8 look for a match between the halves of a character too, against ECMA-262.
  it("with no position inside of a character", () => {
    expect(compiled("\\B").test("a\u{1f600}b")).toBe(false);
  });

  it.each([".", "\\d", "\\D", "\\w", "\\W", "\\s", "\\S", "[^\\s\\d]", "[\\W_]"])(
    "for each character of the first plane, with %s",
    (source) => {
      const characters = Array.from({ length: 0x10000 }, (_, code) => String.fromCodePoint(code));
      compareWithEngine([source], characters);
    },
  );

  it.each([1, 2, 3, 4])(
    "with patterns and texts made up from the seed %i",
    (seed) => {
      const random = randomNumbers(seed);
      const pick = <T>(choices: readonly T[]): T => choices[random(choices.length)] as T;
      const characters = ["a", "a", "b", "-", " ", "\n", "é", "\u{1f600}", "\ud83d"];
      const atoms = [...characters, ".", "\\w", "\\W", "[^a]", "[ab]", "[-\u{1f600}]", "\\p{L}", "\\ud83d"];
      const signs = ["*", "+", "?", "*?", "+?", "??", "{0}", "{2}", "{1,2}", "{2,}", "{0,2}?"];
      const madeUp = (depth: number): string => {
        const inner = () => madeUp(depth - 1);
        switch (random(depth === 0 ? 4 : 10)) {
          case 0:
            return pick(["^", "$", "\\b", "\\B"]);
          case 1:
          case 2:
          case 3:
            return pick(atoms);
          case 4:
            return `(${inner()}|${pick(["", inner()])})`;
          case 5:
            return `(?:${inner()}${inner()})${pick(signs)}`;
          case 6:
            return `(${inner()})${pick(signs)}`;
          default:
            return inner() + inner();
        }
      };
      const texts = ["", ...Array.from({ length: 60 }, () => Array.from({ length: 1 + random(7) }, () => pick(characters)).join(""))];
      const sources = Array.from({ length: 1_500 }, () => pick(["", "^"]) + madeUp(3) + pick(["", "$"]));

      const matched = compareWithEngine(sources, texts) / (sources.length * texts.length);

      expect(matched).toBeGreaterThan(0.1);
      expect(matched).toBeLessThan(0.9);
    },
    30_000,
  );

  /** Numbers below a bound, the same ones in every run with the same seed. */
  function randomNumbers(seed: number): (below: number) => number {
    let state = seed;
    return (below) => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return Math.floor((state / 2 ** 32) * below);
    };
  }
});
