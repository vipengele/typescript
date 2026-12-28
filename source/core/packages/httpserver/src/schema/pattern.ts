/** The code points from the first to the last one. */
type Range = readonly [first: number, last: number];

/** A set of characters: those of the ranges, which are in order and apart, and those that one of the expressions matches. */
interface CharSet {
  readonly ranges: readonly Range[];
  /** The atoms with a `\p{…}`, whose characters are too many to list at start-up. */
  readonly properties: readonly RegExp[];
}

/** A part of a pattern. A group is the part inside it. */
interface Part {
  /** A `leaf` is one character, or an assertion or something else that matches nothing. */
  readonly kind: "leaf" | "sequence" | "choice" | "repeat";
  readonly children: readonly Part[];
  /** The characters it can start with. */
  readonly first: CharSet;
  /** Whether two ways into it start with the same character. */
  readonly forked: boolean;
  /** In how many ways it can match nothing: none, one or, as 2, several. */
  readonly empty: number;
  readonly min: number;
  readonly max: number;
}

const LAST_CODE_POINT = 0x10ffff;

/** The most code points that are tried one by one against a `\p{…}`. */
const MAX_TRIED = 1_000;

const NOT_COMPILED = "must be a regular expression that compiles with the flag `u`";
const UNKNOWN = "must not use syntax of regular expressions that is not known here";
const LOOKAROUND = "must not use lookaround";
const BACKREFERENCE = "must not use a backreference";
const MODIFIERS = "must not use inline modifiers";
const REPEATS_NOTHING = "must not repeat a group that can match nothing";
const AMBIGUOUS = "must not repeat a group in which the next character can be matched in more than one way";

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

const NO_CHARACTER: CharSet = { ranges: [], properties: [] };
const ANY = complement(setOf([10, 10], [13, 13], [0x2028, 0x2029]));
const DIGITS = setOf([48, 57]);
const WORD = setOf([48, 57], [65, 90], [95, 95], [97, 122]);
const SPACE = setOf(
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
);
const SHORTHANDS = new Map<string, CharSet>([
  ["\\d", DIGITS],
  ["\\D", complement(DIGITS)],
  ["\\w", WORD],
  ["\\W", complement(WORD)],
  ["\\s", SPACE],
  ["\\S", complement(SPACE)],
]);

const NOTHING: Part = { kind: "leaf", children: [], first: NO_CHARACTER, forked: false, empty: 1, min: 1, max: 1 };

/**
 * Compiles a `pattern` with the flag `u`, or says which rule it breaks. The author of a pattern is trusted and
 * the text it is matched against is not, so what is refused is a pattern that a crafted text can make run for a
 * time exponential in the text's length.
 *
 * It refuses what does not compile, lookaround, backreferences, inline modifiers and syntax it does not know. It
 * also refuses a group that may run more than once and either can match nothing, or in which some character can
 * be followed by the same character in two ways. The ways on from a character are each next position in the
 * group, counted once for every path to it, one more round of a repeat inside the group and one more round of
 * the group. `{2}` counts as the group written twice. A repeated single character or class is always accepted.
 *
 * The rule has limits on both sides:
 *
 * - An accepted pattern can be slower than linear. `.*x.*x.*y` takes time that grows with a power of the text's
 *   length, one higher for each repeat in the row. Outside of repeated groups the ways multiply with the
 *   pattern's own length, as in `a?a?a?…aaa…` or `(a|a)(a|a)…`.
 * - Some harmless patterns are refused and have to be rewritten, such as `(ab|ac)*` as `(a[bc])*`. The harmful
 *   `(\w+\s?)*` can be written `(\w+(\s\w+)*\s?)?`. An assertion is not taken into account, so the `\b` in `(\w+\b\W*)*` does not help. Two
 *   classes with a `\p{…}` count as overlapping, as do one of them and a class of more than 1,000 characters.
 */
export function compilePattern(source: string): RegExp | string {
  let expression: RegExp;
  try {
    expression = expressionOf(source);
  } catch {
    return NOT_COMPILED;
  }
  const parsed = parse(source);
  const broken = typeof parsed === "string" ? parsed : brokenRule(parsed);
  if (broken !== undefined) {
    return broken;
  }
  try {
    // An engine can put off compiling until the first match, and only then find the pattern too large.
    expression.test("");
  } catch {
    return NOT_COMPILED;
  }
  return expression;
}

function expressionOf(source: string): RegExp {
  // `source` is a `pattern` the application author wrote, or a character class out of one, never untrusted
  // input. `compilePattern` returns no expression that a crafted text can make run for an exponential time.
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  return new RegExp(source, "u");
}

/** Reads a pattern that compiles, or says what it holds that is refused. It does not use the stack for the nesting. */
function parse(source: string): Part | string {
  let group: { readonly choices: Part[]; items: Part[] } = { choices: [], items: [] };
  const outer: (typeof group)[] = [];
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
      group = { choices: [], items: [] };
      continue;
    }
    if (token === "|") {
      group.choices.push(sequence(group.items));
      group.items = [];
      continue;
    }
    if (["^", "$", "\\b", "\\B"].includes(token)) {
      group.items.push(NOTHING);
      continue;
    }
    let part: Part;
    if (token === ")") {
      const around = outer.pop();
      if (around === undefined) {
        return UNKNOWN;
      }
      part = choice([...group.choices, sequence(group.items)]);
      group = around;
    } else {
      const first = charSet(token);
      if (first === undefined) {
        return UNKNOWN;
      }
      part = { ...NOTHING, first, empty: 0 };
    }
    const quantifier = take(QUANTIFIER);
    group.items.push(quantifier === null ? part : repeat(part, quantifier));
  }
  return outer.length > 0 ? UNKNOWN : choice([...group.choices, sequence(group.items)]);
}

function sequence(children: readonly Part[]): Part {
  if (children.length === 1) {
    return children[0] as Part;
  }
  const required = children.findIndex(({ empty }) => empty === 0);
  const { set, overlaps } = join((required < 0 ? children : children.slice(0, required + 1)).map(({ first }) => first));
  const empty = children.reduce((ways, child) => Math.min(ways * child.empty, 2), 1);
  return { ...NOTHING, kind: "sequence", children, first: set, forked: overlaps, empty };
}

function choice(children: readonly Part[]): Part {
  if (children.length === 1) {
    return children[0] as Part;
  }
  const { set, overlaps } = join(children.map(({ first }) => first));
  const empty = children.reduce((ways, child) => Math.min(ways + child.empty, 2), 0);
  return { ...NOTHING, kind: "choice", children, first: set, forked: overlaps, empty };
}

function repeat(part: Part, [sign, least = "0", comma, most = ""]: RegExpExecArray): Part {
  const min = sign.startsWith("+") ? 1 : Number(least);
  let max = most === "" ? Number.POSITIVE_INFINITY : Number(most);
  if (sign.startsWith("?")) {
    max = 1;
  } else if (sign.startsWith("{") && comma === undefined) {
    max = min;
  }
  if (max === 0) {
    return NOTHING;
  }
  const empty = min === 0 ? Math.min(part.empty + 1, 2) : part.empty;
  return { kind: "repeat", children: [part], first: part.first, forked: false, empty, min, max };
}

/**
 * Says what is wrong with a group that may run more than once. The outermost of such groups are gone through
 * with the characters that can come after each part. Every way through a group inside one of them is a way
 * through the outer one too, so each part is looked at once.
 */
function brokenRule(pattern: Part): string | undefined {
  // Outside of repeated groups nothing is known, or asked, of what comes after a part.
  const pending: [part: Part, after: CharSet | undefined][] = [[pattern, undefined]];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [{ kind, children, forked, empty, min, max }, after] = next;
    if (after !== undefined && (forked || empty > 1)) {
      return AMBIGUOUS;
    }
    if (kind !== "repeat" || max === 1) {
      let following = after;
      for (const child of [...children].reverse()) {
        pending.push([child, following]);
        if (kind === "sequence" && following !== undefined) {
          const { set, overlaps } = child.empty === 0 ? { set: child.first, overlaps: false } : join([child.first, following]);
          if (overlaps) {
            return AMBIGUOUS;
          }
          following = set;
        }
      }
      continue;
    }
    const body = children[0] as Part;
    if (body.empty > 0) {
      return REPEATS_NOTHING;
    }
    if (after !== undefined) {
      // With a fixed count each copy but the last only goes on and the last only leaves, so no copy has both
      // ways on. One set can still stand for both, since a part before them has to be apart from either.
      const { set, overlaps } = join([body.first, after]);
      if (overlaps && min < max) {
        return AMBIGUOUS;
      }
      pending.push([body, set]);
    } else if (body.kind !== "leaf") {
      pending.push([body, body.first]);
    }
  }
  return undefined;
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
  const sets: CharSet[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const [member, dash, end] = tokens.slice(index, index + 3) as [string, string?, string?];
    if (/^\\p/iu.test(member)) {
      return propertySet(token);
    }
    if (dash === "-" && end !== undefined) {
      sets.push(setOf([codePoint(member), codePoint(end)]));
      index += 2;
    } else {
      sets.push(SHORTHANDS.get(member) ?? single(member));
    }
  }
  const { set } = join(sets);
  return negated ? complement(set) : set;
}

function propertySet(token: string): CharSet {
  return { ranges: [], properties: [expressionOf(`^${token}$`)] };
}

function single(token: string): CharSet {
  const code = codePoint(token);
  return setOf([code, code]);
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

function setOf(...ranges: Range[]): CharSet {
  return { ranges, properties: [] };
}

/** Everything that is not in a set without properties. */
function complement({ ranges }: CharSet): CharSet {
  const starts = [0, ...ranges.map(([, last]) => last + 1)];
  const ends = [...ranges.map(([first]) => first - 1), LAST_CODE_POINT];
  return setOf(...starts.map((start, index): Range => [start, ends[index] as number]).filter(([first, last]) => first <= last));
}

/** The characters of all sets, and whether one of them is, or cannot be ruled out to be, in two of the sets. */
function join(sets: readonly CharSet[]): { set: CharSet; overlaps: boolean } {
  const held = sets.filter(({ ranges, properties }) => ranges.length + properties.length > 0);
  if (held.length < 2) {
    return { set: held[0] ?? NO_CHARACTER, overlaps: false };
  }
  let overlaps = false;
  const ranges: Range[] = [];
  for (const range of held.flatMap((set) => set.ranges).sort(([a], [b]) => a - b)) {
    const [first, last] = ranges.at(-1) ?? [0, -1];
    if (range[0] <= last) {
      overlaps = true;
      ranges[ranges.length - 1] = [first, Math.max(last, range[1])];
    } else {
      ranges.push(range);
    }
  }
  const [open, another] = held.filter(({ properties }) => properties.length > 0);
  overlaps ||= another !== undefined || (open !== undefined && held.some((set) => set !== open && meets(open, set)));
  return { set: { ranges, properties: [...new Set(held.flatMap(({ properties }) => properties))] }, overlaps };
}

/** Whether a property of the first set can match a character in the ranges of the second. */
function meets({ properties }: CharSet, { ranges }: CharSet): boolean {
  if (ranges.reduce((count, [first, last]) => count + last - first + 1, 0) > MAX_TRIED) {
    return true;
  }
  return ranges.some(([first, last]) =>
    Array.from({ length: last - first + 1 }, (_, index) => String.fromCodePoint(first + index)).some((character) =>
      properties.some((property) => property.test(character)),
    ),
  );
}
