import {
  ASSERTION,
  AT_BOUNDARY,
  AT_END,
  AT_START,
  CHARACTER,
  type CharSet,
  JUMP,
  MATCH,
  Matcher,
  NOT_AT_BOUNDARY,
  type Range,
  SPLIT,
  type Step,
} from "./matcher";
import type { Pattern } from "./schema";

/** A group while it is read. Like every part, it starts with a step that a repeat can replace by a split. */
interface Group {
  readonly start: number;
  /** The step before the current alternative, which leads to the next one too when there is one. */
  alternative: number;
  /** The last step of each alternative but the current one. */
  readonly ends: number[];
  /** The most copies that the repeats inside ask for. */
  copies: number;
}

const LAST_CODE_POINT = 0x10ffff;

/** The most copies of a part that counted repeats can ask for. */
const MAX_COPIES = 1_000;

const NOT_COMPILED = "must be a regular expression that compiles with the flag `u`";
const UNKNOWN = "must not use syntax of regular expressions that is not known here";
const LOOKAROUND = "must not use lookaround";
const BACKREFERENCE = "must not use a backreference";
const MODIFIERS = "must not use inline modifiers";
const TOO_MANY = "must not ask for more than 1,000 repeats of a part, the counts of nested repeats multiplied";

/** What can come after a backslash, except for assertions and references. Two escaped surrogates are one character. */
const ESCAPE =
  /u[dD][89abAB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}|u[\da-fA-F]{4}|u\{[\da-fA-F]+\}|x[\da-fA-F]{2}|c[a-zA-Z]|[0tnvfrdDwWsS]|[pP]\{[^}]+\}|[$^\\.*+?()[\]{}|/]/u
    .source;
const GROUP = /\((?:\?(?:<?[=!]|:|<[^>]+>)?)?/u.source;
const CLASS = /\[(?:\\.|[^\]\\])*\]/u.source;
const TOKEN = new RegExp(String.raw`${GROUP}|[)|^$.]|\\(?:[bBk1-9]|${ESCAPE})|${CLASS}|[^$^\\.*+?()[\]{}|]`, "uy");
const QUANTIFIER = /(?:[*+?]|\{(\d+)(?:(,)(\d*))?\})\??/uy;
const CLASS_TOKEN = new RegExp(String.raw`\\(?:[b-]|${ESCAPE})|[^\\]`, "uy");

const CONTROLS: Readonly<Record<string, number>> = { "0": 0, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

const ANY = complement([
  [10, 10],
  [13, 13],
  [0x2028, 0x2029],
]);
const DIGITS: readonly Range[] = [[48, 57]];
const WORD: readonly Range[] = [
  [48, 57],
  [65, 90],
  [95, 95],
  [97, 122],
];
const SPACE: readonly Range[] = [
  [9, 13],
  [32, 32],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff],
];
const SHORTHANDS = new Map<string, readonly Range[]>([
  ["\\d", DIGITS],
  ["\\D", complement(DIGITS)],
  ["\\w", WORD],
  ["\\W", complement(WORD)],
  ["\\s", SPACE],
  ["\\S", complement(SPACE)],
]);

const ASSERTIONS = new Map([
  ["^", AT_START],
  ["$", AT_END],
  ["\\b", AT_BOUNDARY],
  ["\\B", NOT_AT_BOUNDARY],
]);

const GO_ON: Step = { kind: JUMP, argument: 1 };

/**
 * Compiles a `pattern` with the flag `u`, or says which rule it breaks. The result matches the texts that a
 * `RegExp` does, in time that grows with the length of the text times the size of the pattern: whatever the
 * pattern, no crafted text makes it take longer.
 *
 * It refuses what does not compile, lookaround, backreferences, inline modifiers and syntax it does not know.
 * A counted repeat is written out as copies of what it repeats, so it also refuses more than 1,000 of them,
 * where the counts of repeats inside each other are multiplied: `a{1000}` and `(a{10}){100}` are accepted and
 * `(a{11}){100}` is not. `*`, `+` and `?` do not count. The limit is for each part, so `a{1000}b{1000}` is
 * accepted, with a size of 2,000.
 */
export function compilePattern(source: string): Pattern | string {
  try {
    expressionOf(source);
  } catch {
    return NOT_COMPILED;
  }
  return parse(source);
}

function expressionOf(source: string): RegExp {
  // `source` is a `pattern` the application author wrote, or a character class out of one, never untrusted
  // input. No expression made here is run over more than one character of a text that is judged.
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  return new RegExp(source, "u");
}

/** Turns a pattern that compiles into its matcher, or says what it holds that is refused. It does not use the stack for the nesting. */
function parse(source: string): Pattern | string {
  const program: Step[] = [];
  const sets: CharSet[] = [];
  /** Where the set of a token is in `sets`. */
  const indexes = new Map<string, number>();
  const outer: Group[] = [];
  let group = openGroup(program);
  let at = 0;
  const take = (expression: RegExp): RegExpExecArray | null => {
    expression.lastIndex = at;
    const taken = expression.exec(source);
    at += taken?.[0].length ?? 0;
    return taken;
  };

  while (at < source.length) {
    const token = take(TOKEN)?.[0];
    if (token === undefined) {
      return UNKNOWN;
    }
    if (/^\(\?<?[=!]/u.test(token)) {
      return LOOKAROUND;
    }
    if (token === "(?") {
      return MODIFIERS;
    }
    if (/^\\[k1-9]/u.test(token)) {
      return BACKREFERENCE;
    }
    if (token.startsWith("(")) {
      outer.push(group);
      group = openGroup(program);
      continue;
    }
    if (token === "|") {
      program[group.alternative] = { kind: SPLIT, argument: program.length + 1 - group.alternative };
      group.ends.push(program.length);
      program.push(GO_ON, GO_ON);
      group.alternative = program.length - 1;
      continue;
    }
    const assertion = ASSERTIONS.get(token);
    if (assertion !== undefined) {
      program.push({ kind: ASSERTION, argument: assertion });
      continue;
    }
    let start = program.length;
    let copies = 1;
    if (token === ")") {
      const around = outer.pop();
      if (around === undefined) {
        return UNKNOWN;
      }
      closeGroup(program, group);
      ({ start, copies } = group);
      group = around;
    } else {
      const index = indexes.get(token) ?? sets.length;
      if (index === sets.length) {
        const set = charSet(token);
        if (set === undefined) {
          return UNKNOWN;
        }
        sets.push(set);
        indexes.set(token, index);
      }
      program.push(GO_ON, { kind: CHARACTER, argument: index });
    }
    const quantifier = take(QUANTIFIER);
    if (quantifier !== null) {
      const [min, max] = countsOf(quantifier);
      copies *= writtenOut(min, max);
      if (copies > MAX_COPIES) {
        return TOO_MANY;
      }
      repeat(program, start, min, max);
    }
    group.copies = Math.max(group.copies, copies);
  }
  if (outer.length > 0) {
    return UNKNOWN;
  }
  closeGroup(program, group);
  program.push({ kind: MATCH, argument: 0 });
  return new Matcher(program, sets);
}

function openGroup(program: Step[]): Group {
  const start = program.length;
  program.push(GO_ON, GO_ON);
  return { start, alternative: start + 1, ends: [], copies: 1 };
}

function closeGroup(program: Step[], { ends }: Group): void {
  for (const end of ends) {
    program[end] = { kind: JUMP, argument: program.length - end };
  }
}

function countsOf([sign, least = "0", comma, most = ""]: RegExpExecArray): [min: number, max: number] {
  if (sign.startsWith("?")) {
    return [0, 1];
  }
  const min = sign.startsWith("+") ? 1 : Number(least);
  if (sign.startsWith("{") && comma === undefined) {
    return [min, min];
  }
  return [min, most === "" ? Number.POSITIVE_INFINITY : Number(most)];
}

/** How many copies of a part its repeat takes. The last one stands for all others of a repeat without a bound. */
function writtenOut(min: number, max: number): number {
  return max === Number.POSITIVE_INFINITY ? Math.max(min, 1) : max;
}

/** Repeats the part that the program ends with, in which every copy after the first `min` can be left out with all that follow. */
function repeat(program: Step[], start: number, min: number, max: number): void {
  if (max === 0) {
    program.length = start;
    return;
  }
  const copies = writtenOut(min, max);
  const loops = copies < max;
  const length = program.length - start;
  const end = start + copies * length;
  for (let step = program.length; step < end; step++) {
    program.push(program[step - length] as Step);
  }
  for (let copy = start + min * length; copy < end; copy += length) {
    program[copy] = { kind: SPLIT, argument: end + Number(loops) - copy };
  }
  if (loops) {
    // Back to the last copy, past its first step, which can lead around it.
    program.push({ kind: SPLIT, argument: 1 - length });
  }
}

/** The characters that `.`, a class, an escape or a character on its own matches, unless it is not known. */
function charSet(token: string): CharSet | undefined {
  const known = token === "." ? ANY : SHORTHANDS.get(token);
  if (known !== undefined) {
    return known;
  }
  if (/^\\p/iu.test(token)) {
    return propertySet(token);
  }
  return token.startsWith("[") ? classSet(token) : single(token);
}

function classSet(token: string): CharSet | undefined {
  const negated = token.startsWith("[^");
  const inside = token.slice(negated ? 2 : 1, -1);
  const tokens: string[] = [];
  for (let at = 0; at < inside.length; at += (tokens.at(-1) as string).length) {
    CLASS_TOKEN.lastIndex = at;
    const taken = CLASS_TOKEN.exec(inside);
    if (taken === null) {
      return undefined;
    }
    tokens.push(taken[0]);
  }
  const ranges: Range[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const [member, dash, end] = tokens.slice(index, index + 3) as [string, string?, string?];
    if (/^\\p/iu.test(member)) {
      return propertySet(token);
    }
    if (dash === "-" && end !== undefined) {
      ranges.push([codePoint(member), codePoint(end)]);
      index += 2;
    } else {
      ranges.push(...(SHORTHANDS.get(member) ?? single(member)));
    }
  }
  return negated ? complement(ranges) : ranges;
}

function propertySet(token: string): CharSet {
  return expressionOf(`^${token}$`);
}

function single(token: string): readonly Range[] {
  const code = codePoint(token);
  return [[code, code]];
}

/** The character that an escape, or a character on its own, stands for. */
function codePoint(token: string): number {
  if (!token.startsWith("\\")) {
    return token.codePointAt(0) as number;
  }
  const letter = token.charAt(1);
  if (letter === "u" || letter === "x") {
    const [high = 0, low] = Array.from(token.matchAll(/[\da-f]+/giu), ([digits]) => Number.parseInt(digits, 16));
    return low === undefined ? high : (String.fromCharCode(high, low).codePointAt(0) as number);
  }
  return letter === "c" ? token.charCodeAt(2) % 32 : (CONTROLS[letter] ?? token.charCodeAt(1));
}

/** Every character that is in none of the ranges. */
function complement(ranges: readonly Range[]): readonly Range[] {
  const others: Range[] = [];
  let first = 0;
  for (const [start, end] of [...ranges].sort(([a], [b]) => a - b)) {
    if (first < start) {
      others.push([first, start - 1]);
    }
    first = Math.max(first, end + 1);
  }
  return first > LAST_CODE_POINT ? others : [...others, [first, LAST_CODE_POINT]];
}
