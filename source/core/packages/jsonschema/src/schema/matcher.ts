import type { Pattern } from "./schema";

/** The code points from the first to the last one. */
export type Range = readonly [first: number, last: number];

/** A set of characters: those in the ranges, or those that an expression for one character matches. */
export type CharSet = readonly Range[] | RegExp;

/** Matches the text. */
export const MATCH = 0;
/** Takes one character of the set at the index `argument`, and goes on with the next step. */
export const CHARACTER = 1;
/** Goes on with the next step where the assertion `argument` holds. */
export const ASSERTION = 2;
/** Goes on with the step `argument` further, which is never before this one. */
export const JUMP = 3;
/** Goes on both with the next step and with the step `argument` further, which can be before this one. */
export const SPLIT = 4;

/** A step of a program. Where it leads to is relative, so a run of steps can be copied. */
export interface Step {
  readonly kind: typeof MATCH | typeof CHARACTER | typeof ASSERTION | typeof JUMP | typeof SPLIT;
  readonly argument: number;
}

/** The assertions, each a bit of its own. */
export const AT_START = 1;
export const AT_END = 2;
export const AT_BOUNDARY = 4;
export const NOT_AT_BOUNDARY = 8;

const ASCII = 128;
/** Stands for the character before the first and after the last one. */
const NO_CHARACTER = -1;

/**
 * Matches texts by a program, whose last step is the one `MATCH`. All ways through the program are followed at
 * once, a character at a time, and each step is taken at most once per character. So the time grows with the
 * length of the text times that of the program, and the memory with the program alone.
 *
 * The buffers belong to the matcher, which works since `test` never lets other code run before it is done.
 */
export class Matcher implements Pattern {
  readonly #kinds: Uint8Array;
  readonly #arguments: Int32Array;
  /** Where each step leads to, past all jumps. The second way is that of a split. */
  readonly #next: Int32Array;
  readonly #second: Int32Array;

  readonly #sets: readonly CharSet[];
  /** For each set, whether it has each character of ASCII. */
  readonly #ascii: Uint8Array;

  /** The round in which each step was last reached, and in which each set was last asked for a character. */
  readonly #reached: Int32Array;
  readonly #asked: Int32Array;
  readonly #answers: Uint8Array;
  #round = 0;

  readonly #pending: Int32Array;
  /** The steps that wait for the next character, `#count` of them. */
  #waiting: Int32Array;
  #count = 0;
  /** Those that waited for the current one. */
  #taking: Int32Array;

  readonly #start: number;
  /** Whether a match can start nowhere but at the start of the text. */
  readonly #anchored: boolean;

  constructor(program: readonly Step[], sets: readonly CharSet[]) {
    const size = program.length;
    this.#kinds = Uint8Array.from(program, ({ kind }) => kind);
    this.#arguments = Int32Array.from(program, ({ argument }) => argument);
    const landing = new Int32Array(size);
    for (let step = size - 1; step >= 0; step--) {
      landing[step] = this.#kinds[step] === JUMP ? (landing[step + (this.#arguments[step] as number)] as number) : step;
    }
    this.#next = landing.map((_, step) => landing[step + 1] as number);
    this.#second = landing.map((_, step) => landing[step + (this.#arguments[step] as number)] as number);

    this.#sets = sets;
    this.#ascii = Uint8Array.from({ length: sets.length * ASCII }, (_, index) =>
      Number(contains(sets[Math.floor(index / ASCII)] as CharSet, index % ASCII)),
    );
    this.#reached = new Int32Array(size);
    this.#asked = new Int32Array(sets.length);
    this.#answers = new Uint8Array(sets.length);
    this.#pending = new Int32Array(size);
    this.#waiting = new Int32Array(size);
    this.#taking = new Int32Array(size);

    this.#start = landing[0] as number;
    this.#begin();
    this.#anchored = !this.#follow(this.#start, ~AT_START) && this.#count === 0;
  }

  /** Whether the text, or a part of it, matches. */
  test(text: string): boolean {
    this.#begin();
    let taken = NO_CHARACTER;
    for (let at = 0; ; ) {
      const upcoming = text.codePointAt(at) ?? NO_CHARACTER;
      const holds =
        (at === 0 ? AT_START : 0) |
        (upcoming === NO_CHARACTER ? AT_END : 0) |
        (isWord(taken) === isWord(upcoming) ? NOT_AT_BOUNDARY : AT_BOUNDARY);

      const steps = this.#waiting;
      const count = this.#count;
      this.#waiting = this.#taking;
      this.#taking = steps;
      this.#count = 0;
      this.#round++;
      if ((at === 0 || !this.#anchored) && this.#follow(this.#start, holds)) {
        return true;
      }
      for (let index = 0; index < count; index++) {
        const step = steps[index] as number;
        if (this.#has(this.#arguments[step] as number, taken) && this.#follow(this.#next[step] as number, holds)) {
          return true;
        }
      }
      if (upcoming === NO_CHARACTER || (this.#anchored && this.#count === 0)) {
        return false;
      }
      taken = upcoming;
      at += upcoming > 0xffff ? 2 : 1;
    }
  }

  #begin(): void {
    this.#reached.fill(0);
    this.#asked.fill(0);
    this.#round = 1;
    this.#count = 0;
  }

  /** Goes on from a step up to all that wait for a character, unless it was done in this round. Says whether the text matches. */
  #follow(from: number, holds: number): boolean {
    const reached = this.#reached;
    const pending = this.#pending;
    const round = this.#round;
    if (reached[from] === round) {
      return false;
    }
    reached[from] = round;
    pending[0] = from;
    for (let depth = 1; depth > 0; ) {
      const step = pending[--depth] as number;
      const kind = this.#kinds[step];
      if (kind === CHARACTER) {
        this.#waiting[this.#count++] = step;
        continue;
      }
      if (kind === MATCH) {
        return true;
      }
      if (kind === SPLIT) {
        const second = this.#second[step] as number;
        if (reached[second] !== round) {
          reached[second] = round;
          pending[depth++] = second;
        }
      } else if (((this.#arguments[step] as number) & holds) === 0) {
        continue;
      }
      const next = this.#next[step] as number;
      if (reached[next] !== round) {
        reached[next] = round;
        pending[depth++] = next;
      }
    }
    return false;
  }

  /** Whether a set has a character. Many steps can ask for the same set, which is gone through once per round. */
  #has(set: number, character: number): boolean {
    if (character < ASCII) {
      return this.#ascii[set * ASCII + character] === 1;
    }
    if (this.#asked[set] !== this.#round) {
      this.#asked[set] = this.#round;
      this.#answers[set] = Number(contains(this.#sets[set] as CharSet, character));
    }
    return this.#answers[set] === 1;
  }
}

function contains(set: CharSet, character: number): boolean {
  return "test" in set ? set.test(String.fromCodePoint(character)) : set.some(([first, last]) => first <= character && character <= last);
}

/** Whether `\w` matches the character. */
function isWord(character: number): boolean {
  return (
    (character >= 97 && character <= 122) ||
    (character >= 65 && character <= 90) ||
    (character >= 48 && character <= 57) ||
    character === 95
  );
}
