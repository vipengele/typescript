// biome-ignore-all lint/security/noSecrets: patterns, flagged only for their entropy
import { afterEach, describe, expect, it, vi } from "vitest";
import { compilePattern } from "./pattern";

const AMBIGUOUS = "must not repeat a group in which the next character can be matched in more than one way";
const REPEATS_NOTHING = "must not repeat a group that can match nothing";
const NOT_COMPILED = "must be a regular expression that compiles with the flag `u`";
const LOOKAROUND = "must not use lookaround";
const BACKREFERENCE = "must not use a backreference";
const UNKNOWN = "must not use syntax of regular expressions that is not known here";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a pattern is refused", () => {
  it.each<[string, string[]]>([
    [NOT_COMPILED, ["(", "\\a", "a**", "a{2,1}", "[b-a]", "\\-", "(?i:a", "(".repeat(1_000_000) + ")".repeat(1_000_000)]],
    [LOOKAROUND, ["(?=a)", "(?!a)", "(?<=a)", "(?<!a)", "a(b(?!c))"]],
    [BACKREFERENCE, ["(a)\\1", "(?<n>a)\\k<n>", "\\1(a)"]],
    [
      REPEATS_NOTHING,
      ["(a*)*", "(a?){30}", "(a?)+", "()*", "(a|)*", "(a|b*){2,}", "(\\b)*", "(^|a)+", "((b?)*a?)*", "x((a{0})+)", "(a*?b?)*"],
    ],
    [
      AMBIGUOUS,
      [
        ...["^(a+)+$", "(a|aa)*", "(ab|a)*", "(\\w+\\s?)*", "(a+)*", "(?:a+)+?", "(?<name>a+)*", "(a|a){2}", "([ab]|b)*", "x(y(a+)+)?"],
        // Two ways to match nothing between two characters.
        ...["(a(|)b)*", "(a(b?|c?)d)*", "(a(b?)?c)*", "(a(b?|)c?d)*", "(a(^|\\b)b)*", "(a(b{0}|)c)*"],
        // Assertions do not take a character.
        ...["(a+$)*", "(a+\\b)*", "(a\\Ba|a)*", "(^a|a)*", "(a+^$\\b\\Ba)*"],
        // Counted repeats.
        ...[
          "(a{1,3})*",
          "(a{2,})*",
          "(a{2,3}){2}",
          "(a{2}a?)*",
          "((ab?){2}b)*",
          "((ab?b){2}c)*",
          "((ab?a?){2}c)*",
          "((ab?){2,}c?a)*",
          "((((a{1000}){1000}){1000}){1000}a?)*",
        ],
        // Repeated groups in others, and groups that run once in them.
        ...["((a+b)*c?a)*", "(x(a|b)*b)*", "((ab)*c?)?(d(a+)*)", "(b(a*(c)?)a)*", "((a+)?b?a)*"],
      ],
    ],
  ])("because it %s", (reason, sources) => {
    expect(sources.map((source) => [source, compilePattern(source)])).toEqual(sources.map((source) => [source, reason]));
  });

  it("because of an inline modifier, or because the engine does not know it", () => {
    for (const source of ["(?i:a)", "(?s-m:.)", "a(?-i:b)*"]) {
      expect(["must not use inline modifiers", NOT_COMPILED]).toContain(compilePattern(source));
    }
    engine({ test: () => true });
    expect(compilePattern("(?i:a)")).toBe("must not use inline modifiers");
  });

  it.each(["a**", "a{2}{3}", "(a", "a)", "*", "a\\q", "[\\q]", "[a", "]", "\\p", "\\u12", "\\"])(
    "when only the engine knows its syntax: %s",
    (source) => {
      engine({ test: () => true });
      expect(compilePattern(source)).toBe(UNKNOWN);
    },
  );

  it("when the engine cannot match by it", () => {
    engine({
      test: () => {
        throw new RangeError("too large");
      },
    });
    expect(compilePattern("a")).toBe(NOT_COMPILED);
  });

  function engine(expression: Pick<RegExp, "test">): void {
    vi.stubGlobal("RegExp", function construct() {
      return expression;
    });
  }
});

describe("a pattern is accepted", () => {
  it.each([
    ...[
      "",
      "|",
      "^[a-z]+(-[a-z]+)*$",
      "([0-9]{2}:){3}",
      "(a|b)*",
      "(\\w+(\\s\\w+)*\\s?)?",
      ".*x.*",
      ".*x.*x.*y",
      "a?a?a?aaa",
      "(a+)",
      "(a+)?",
      "(a+){1}",
      "(a|a)",
    ],
    ...["(a)*", "((?:a))+", "(?:a)*", "(?<name>-[a-z]+)*", "(?<a>x)|(?<b>y)", "(a|b)+?", "^(?:[a-z]+\\.)*[a-z]+$", "(\\w+-)*(\\w+-)*"],
    // What runs not at all or once is no repeated group.
    ...["((a+)+){0}", "(a?){0,1}", "((a+)?b)*", "(a{0}b)*", "(a(b{0})c)*"],
    ...["(a{2,}b)*", "(a{2})*", "(a{2}b){3}", "(a{1000}b){1000}", "((((a{1000}){1000}){1000}){1000})*", "((ab?){2}c)*", "((ab?){2,3}c?d)*"],
    ...["(a(b*)c)*", "(a(b?|c)d)*", "((a+b)*c)*", "((a|b)*c)*", "(\\bab$)*", "(a\\Bb?)*", "([]a)*", "([^]a)*", "(a|[])*"],
  ])("%s", (source) => {
    const expression = compilePattern(source) as RegExp;
    expect([expression.source, expression.flags]).toEqual([source === "" ? "(?:)" : source, "u"]);
  });

  it("whatever its size, in time that does not multiply with its nesting", () => {
    const words = Array.from({ length: 2_000 }, (_, index) => `${String.fromCodePoint(0x4e00 + index)}bcdef`);
    expect(compilePattern(`(${words.join("|")})*`)).toBeInstanceOf(RegExp);
    expect(compilePattern(`(${words.join("|")}|${words[7]})*`)).toBe(AMBIGUOUS);
    expect(compilePattern(`${"(".repeat(500)}a${")".repeat(500)}`)).toBeInstanceOf(RegExp);
    expect(compilePattern(`(${"(".repeat(60)}a${"{1000})".repeat(60)}b)*`)).toBeInstanceOf(RegExp);
  });
});

describe("a pattern for DNS names", () => {
  const usual = String.raw`^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$`;
  const rewritten = String.raw`^[a-z0-9]+(-+[a-z0-9]+)*(\.[a-z0-9]+(-+[a-z0-9]+)*)*$`;

  it("is refused in its usual form", () => {
    expect(compilePattern(usual)).toBe(AMBIGUOUS);
  });

  it("matches the same names when rewritten", () => {
    let longest = [""];
    const names = [...longest];
    for (let length = 1; length <= 5; length++) {
      longest = longest.flatMap((name) => ["a", "-", "."].map((character) => name + character));
      names.push(...longest);
    }
    const expected = new RegExp(usual, "u");
    const expression = compilePattern(rewritten) as RegExp;
    expect(names.map((name) => [name, expression.test(name)])).toEqual(names.map((name) => [name, expected.test(name)]));
  });
});

describe("the characters of a repeated group", () => {
  /** Whether a run of `x` and then `y`, repeated, is one in which `x` and `y` are known to have no character in common. */
  const apart = (x: string, y: string): boolean => {
    const result = compilePattern(`(?:${x}+${y})*`);
    expect([true, AMBIGUOUS]).toContain(typeof result === "string" ? result : true);
    return typeof result !== "string";
  };

  it.each([
    ["a", "b"],
    ["\\w", "-"],
    ["\\w", "\\W"],
    ["\\d", "\\D"],
    ["\\s", "\\S"],
    [".", "[\\n\\r\\u2028\\u2029]"],
    ["[^a-c]", "[abc]"],
    ["[^]", "[]"],
    ["[a-]", "b"],
    ["[+--]", "[.*]"],
    ["[\\w-]", "[^\\w\\-]"],
    ["[*--/]", "[.0)]"],
    // Beyond the first plane a character is one, and none of its halves.
    ["\u{1f600}", "\u{1f601}"],
    ["\\ud83d\\ude00", "\\ud83d\\ude01"],
    ["\\ud83d\\ude00", "[\\ud83d\\ude02\\ude00]"],
    ["[\u{1f600}-\u{1f602}]", "\\u{1f603}"],
    ["\\ud83d", "\\u{1f600}"],
    ["\\ud83d", "\\ud83e"],
    // No case folding.
    ["a", "A"],
    ["[a-z]", "[A-Z\u017f\u212a]"],
    ["\\p{L}", "-"],
    ["-", "\\p{L}"],
    ["[\\p{L}\\d_]", "[-., ]"],
    ["\\P{L}", "[a-z\\u00c0-\\u00d6]"],
    ["[^\\p{L}]", "x"],
    ["\\p{Script=Greek}", "[a-z]"],
  ])("%s and %s are apart", (x, y) => {
    expect(apart(x, y)).toBe(true);
  });

  it.each([
    ["\\x61", "a"],
    ["\\u0061", "[a]"],
    ["\\u{61}", "a"],
    ["\\u{000061}", "\\u0061"],
    ["\\cA", "\\x01"],
    ["\\cj", "\\n"],
    ["\\0", "\\x00"],
    ["\\t", "\\x09"],
    ["\\n", "\\x0a"],
    ["\\v", "\\x0b"],
    ["\\f", "\\x0c"],
    ["\\r", "\\x0d"],
    ["[\\b]", "\\x08"],
    ["\\.", "[.]"],
    ["\\/", "/"],
    ["\\[", "[\\[]"],
    ["\\]", "[\\]]"],
    ["\\\\", "\\x5c"],
    ["[\\-]", "-"],
    ["[a-]", "-"],
    ["[-a]", "-"],
    ["[+--]", ","],
    ["[^a]", "\\u{10ffff}"],
    ["[a-cb-e]", "d"],
    ["[a-z\\d]", "5"],
    ["\u{1f600}", "\\ud83d\\ude00"],
    ["\\ud83d\\ude00", "\\u{1f600}"],
    ["\\uD83D\\uDE00", "."],
    ["[\\ud83d\\ude00-\\ud83d\\ude02]", "\u{1f601}"],
    ["\\ud83d", "[\\ud83d]"],
    ["\\ud83d", "\ud83d"],
    ["\\ud83d", "."],
    ["\\p{L}", "a"],
    ["\\p{L}", "[-é]"],
    ["\\P{L}", "-"],
    ["[^\\p{L}]", "[a-z.]"],
    ["[-\\p{L}]", "-"],
    // Not decided, so taken for an overlap.
    ["\\p{L}", "\\p{Zs}"],
    ["\\p{Lu}", "[\\u{4e00}-\\u{6000}]"],
  ])("%s and %s overlap", (x, y) => {
    expect(apart(x, y)).toBe(false);
  });

  it("keep a property apart from all that can come next", () => {
    expect(compilePattern("(\\p{L}+-)*")).toBeInstanceOf(RegExp);
    expect(compilePattern("(\\p{L}{2}-)*")).toBeInstanceOf(RegExp);
    expect(compilePattern("(\\p{L}{2}\\p{N}{2}-)*")).toBeInstanceOf(RegExp);
    expect(compilePattern("((-\\p{L}?){2}\\d?_)*")).toBeInstanceOf(RegExp);
    expect(compilePattern("((-\\p{L}?){2}a)*")).toBe(AMBIGUOUS);
    expect(compilePattern("(-|\\p{L}|[a-z])*")).toBe(AMBIGUOUS);
  });

  it.each([
    [".", /^.$/u],
    ["\\d", /^\d$/u],
    ["\\D", /^\D$/u],
    ["\\w", /^\w$/u],
    ["\\W", /^\W$/u],
    ["\\s", /^\s$/u],
    ["\\S", /^\S$/u],
  ])("are those the engine matches by %s", (shorthand, matched) => {
    const matches = (code: number) => matched.test(String.fromCodePoint(code));
    const edges = [0, 0xd800, 0xdfff, 0xffff, 0x10000, 0x10ffff];
    for (let code = 1; code <= 0xffff; code++) {
      if (matches(code) !== matches(code - 1)) {
        edges.push(code - 1, code);
      }
    }
    const wrong = edges.filter((code) => apart(shorthand, `\\u{${code.toString(16)}}`) === matches(code));
    expect(wrong).toEqual([]);
  });
});

/** A pattern as a tree of its own, so that nothing here rests on how the tested code reads one. */
type Tree =
  | { readonly kind: "text"; readonly source: string; readonly characters: string }
  | { readonly kind: "assertion"; readonly source: string }
  | { readonly kind: "sequence" | "choice"; readonly parts: readonly Tree[] }
  | { readonly kind: "repeat"; readonly part: Tree; readonly min: number; readonly max: number; readonly lazy: boolean };

const text = (source: string, characters = source): Tree => ({ kind: "text", source, characters });
const sequence = (...parts: Tree[]): Tree => ({ kind: "sequence", parts });
const choice = (...parts: Tree[]): Tree => ({ kind: "choice", parts });
const repeat = (part: Tree, min = 0, max = Number.POSITIVE_INFINITY, lazy = false): Tree => ({ kind: "repeat", part, min, max, lazy });
const [a, b] = [text("a"), text("b")];

function sourceOf(tree: Tree): string {
  switch (tree.kind) {
    case "text":
    case "assertion":
      return tree.source;
    case "sequence":
      return tree.parts.map((part) => (part.kind === "choice" ? `(${sourceOf(part)})` : sourceOf(part))).join("");
    case "choice":
      return tree.parts.map(sourceOf).join("|");
    case "repeat": {
      const { part, min, max, lazy } = tree;
      const count = min === max ? `{${min}}` : `{${min},${max === Number.POSITIVE_INFINITY ? "" : max}}`;
      const sign = { "{0,}": "*", "{1,}": "+", "{0,1}": "?" }[count] ?? count;
      return `${part.kind === "text" ? part.source : `(${sourceOf(part)})`}${sign}${lazy ? "?" : ""}`;
    }
  }
}

/**
 * Matches the whole of a text as an engine does, by trying one way after the other, and counts the steps it
 * takes. It gives up at the limit, for which `steps` is infinite.
 */
function backtrack(pattern: Tree, subject: string, limit: number): { steps: number; matches: boolean } {
  let steps = 0;
  const word = (at: number) => /[a-c]/u.test(subject.charAt(at));
  const match = (tree: Tree, at: number, next: (end: number) => boolean): boolean => {
    if (++steps > limit) {
      throw new RangeError("too many steps");
    }
    switch (tree.kind) {
      case "text":
        return at < subject.length && tree.characters.includes(subject.charAt(at)) && next(at + 1);
      case "assertion": {
        const holds = {
          "^": at === 0,
          $: at === subject.length,
          "\\b": word(at - 1) !== word(at),
          "\\B": word(at - 1) === word(at),
        }[tree.source];
        return holds === true && next(at);
      }
      case "sequence": {
        const from = (index: number, start: number): boolean => {
          const part = tree.parts[index];
          return part === undefined ? next(start) : match(part, start, (end) => from(index + 1, end));
        };
        return from(0, at);
      }
      case "choice":
        return tree.parts.some((part) => match(part, at, next));
      case "repeat": {
        const { part, min, max, lazy } = tree;
        const round = (count: number, start: number): boolean => {
          const again = () => count < max && match(part, start, (end) => (end > start || count < min) && round(count + 1, end));
          const leave = () => count >= min && next(start);
          return lazy ? leave() || again() : again() || leave();
        };
        return round(0, at);
      }
    }
  };
  try {
    return { matches: match(pattern, 0, (end) => end === subject.length), steps };
  } catch (error) {
    expect(error).toBeInstanceOf(RangeError);
    return { matches: false, steps: Number.POSITIVE_INFINITY };
  }
}

describe("the steps of backtracking", () => {
  const LIMIT = 300_000;

  it.each<[string, Tree, string]>([
    ["(a+)+", repeat(repeat(a, 1), 1), "a"],
    ["(a|aa)*", repeat(choice(a, sequence(a, a))), "a"],
    ["(a*)*", repeat(repeat(a)), "a"],
    ["(a?){30}", repeat(repeat(a, 0, 1), 30, 30), "a"],
    ["([ab]+c?)*", repeat(sequence(repeat(text("[ab]", "ab"), 1), repeat(text("c"), 0, 1))), "a"],
    ["(a(|)b)*", repeat(sequence(a, choice(sequence(), sequence()), b)), "ab"],
    ["(a(b?|c?)a)*", repeat(sequence(a, choice(repeat(b, 0, 1), repeat(text("c"), 0, 1)), a)), "a"],
    ["(a{1,3})*", repeat(repeat(a, 1, 3)), "a"],
    ["(a{2}a?)*", repeat(sequence(repeat(a, 2, 2), repeat(a, 0, 1))), "a"],
    ["((ab?){2}b?)*", repeat(sequence(repeat(sequence(a, repeat(b, 0, 1)), 2, 2), repeat(b, 0, 1))), "ab"],
  ])("explode with %s, which is refused", (source, tree, word) => {
    expect(sourceOf(tree)).toBe(source);
    expect(compilePattern(source)).toBeTypeOf("string");
    expect(backtrack(tree, `${word.repeat(60)}!`, LIMIT).steps).toBe(Number.POSITIVE_INFINITY);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])("grow with no more than a power of the text's length for accepted patterns, seed %i", (seed) => {
    const random = randomNumbers(seed);
    const words = ["a", "b", "ab", "aab", "abb"];
    const texts = (length: number) => words.map((word) => `${word.repeat(length / word.length)}c`);
    const [short, long] = [texts(36), texts(108)];
    const met = { accepted: 0, exploding: 0 };
    for (let round = 0; round < 750; round++) {
      const inner = randomTree(random, 3);
      const pattern = sequence(random(2) === 0 ? inner : repeat(inner, 1));
      const source = `^${sourceOf(pattern)}$`;
      const runs = unboundedRuns(pattern);
      // A repeated group is the subject, and every further run in the row adds a power to the steps.
      if (!/\)(?:[*+]|\{(?![01]\}|0,1\}))/u.test(source) || runs > 2) {
        continue;
      }
      const expression = compilePattern(source);
      if (typeof expression === "string") {
        // The limit is above the square of the length, 1,296, so a pattern of quadratic time seldom counts.
        met.exploding += short.some((subject) => backtrack(pattern, subject, 2_000).steps > 2_000) ? 1 : 0;
        continue;
      }
      met.accepted++;
      for (const [index, subject] of long.entries()) {
        const before = backtrack(pattern, short[index] as string, LIMIT).steps;
        const { steps, matches } = backtrack(pattern, subject, LIMIT);
        // The engine cannot be interrupted, so it runs only what is known to end soon.
        expect(steps, `${source} on ${subject}`).toBeLessThanOrEqual(LIMIT);
        expect(steps, `${source} on ${subject}`).toBeLessThanOrEqual(2 * before * 3 ** (runs + 1));
        expect(expression.test(subject), `${source} on ${subject}`).toBe(matches);
      }
    }
    expect(met.accepted).toBeGreaterThan(20);
    expect(met.exploding).toBeGreaterThan(20);
  });

  /** Numbers below a bound, the same ones in every run with the same seed. */
  function randomNumbers(seed: number): (below: number) => number {
    let state = seed;
    return (below) => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return Math.floor((state / 2 ** 32) * below);
    };
  }

  function randomTree(random: (below: number) => number, depth: number): Tree {
    const inner = () => randomTree(random, depth - 1);
    switch (random(depth === 0 ? 4 : 10)) {
      case 0:
        return a;
      case 1:
        return b;
      case 2:
        return [text("[ab]", "ab"), text(".", "abc"), text("[^a]", "bc")][random(3)] as Tree;
      case 3:
        return { kind: "assertion", source: ["^", "$", "\\b", "\\B"][random(4)] as string };
      case 4:
      case 5:
      case 6:
        return sequence(...Array.from({ length: 2 + random(2) }, inner));
      case 7:
        return choice(inner(), random(4) === 0 ? sequence() : inner());
      default: {
        const counts = [[0], [1], [0, 1], [2, 2], [3, 3], [1, 2], [0, 3], [2], [0, 0], [1, 1]] as const;
        const [min, max] = counts[random(counts.length)] as readonly [number, number?];
        return repeat(inner(), min, max, random(4) === 0);
      }
    }
  }

  /** How many repeats without a bound a match can go through one after the other, each inside of no other. */
  function unboundedRuns(tree: Tree): number {
    switch (tree.kind) {
      case "text":
      case "assertion":
        return 0;
      case "sequence":
        return tree.parts.reduce((runs, part) => runs + unboundedRuns(part), 0);
      case "choice":
        return Math.max(...tree.parts.map(unboundedRuns));
      case "repeat":
        return tree.max === Number.POSITIVE_INFINITY ? 1 : tree.max * unboundedRuns(tree.part);
    }
  }
});
