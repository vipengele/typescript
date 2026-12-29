/**
 * Exact arithmetic on JSON numbers by the text they are written as, which a JavaScript number can round.
 *
 * A caller chooses the text, so a number is held as its significant digits and a power of ten, and is
 * never written out in full. A **long** number is one written with more than 1000 characters, or with an
 * exponent of more than three digits, leading zeros counted. Parsing, comparing, keys and the integer
 * check are exact for long numbers too, and linear in the length of the text. `isMultipleOf` alone needs
 * big-integer arithmetic, which it does not do on a long number.
 */

/** The value is `0.digits × 10^point`, negated when `negative`. */
export type Decimal = {
  readonly negative: boolean;
  /** Without leading or trailing zeros. Empty for zero, which is never negative. */
  readonly digits: string;
  /** A whole number in decimal, without leading zeros, as long as the exponent it comes from. */
  readonly point: string;
  readonly long: boolean;
};

const MAX_LENGTH = 1000;
const MAX_EXPONENT_DIGITS = 3;
/** A whole number of this many digits, plus the length of any string, is exact as a JavaScript number. */
const SAFE_DIGITS = 15;

const WHOLE = /^-?(?:0|[1-9]\d*)$/;

/** The index of the first character from `from` that is not `0`. */
function skipZeros(text: string, from: number): number {
  let at = from;
  while (text[at] === "0") {
    at++;
  }
  return at;
}

/** `±magnitude + offset` in decimal. `magnitude` has no leading zeros; `offset` is at most a string's length. */
function shift(negative: boolean, magnitude: string, offset: number): string {
  if (magnitude.length <= SAFE_DIGITS) {
    return String((negative ? -Number(magnitude) : Number(magnitude)) + offset);
  }
  // The magnitude is far larger than the offset, so the sum keeps its sign.
  let carry = negative ? -offset : offset;
  let at = magnitude.length;
  const tail: number[] = [];
  while (carry !== 0 && at > 0) {
    at--;
    const sum = Number(magnitude[at]) + carry;
    const digit = ((sum % 10) + 10) % 10;
    tail.push(digit);
    carry = (sum - digit) / 10;
  }
  const result = `${carry === 0 ? "" : carry}${magnitude.slice(0, at)}${tail.reverse().join("")}`;
  return `${negative ? "-" : ""}${result.slice(skipZeros(result, 0))}`;
}

/** `text` is a JSON number, which every finite JavaScript number's `String` is too. */
export function parseNumber(text: string): Decimal {
  const start = text.startsWith("-") ? 1 : 0;
  const marker = text.search(/[eE]/);
  const mantissa = text.slice(start, marker < 0 ? text.length : marker);
  const exponent = marker < 0 ? "" : text.slice(marker + 1);
  const signed = exponent.startsWith("-") || exponent.startsWith("+") ? 1 : 0;
  const long = text.length > MAX_LENGTH || exponent.length - signed > MAX_EXPONENT_DIGITS;

  const dot = mantissa.indexOf(".");
  const whole = dot < 0 ? mantissa.length : dot;
  const all = dot < 0 ? mantissa : mantissa.slice(0, dot) + mantissa.slice(dot + 1);
  const first = skipZeros(all, 0);
  if (first === all.length) {
    return { negative: false, digits: "", point: "0", long };
  }
  let end = all.length;
  while (all[end - 1] === "0") {
    end--;
  }
  const point = shift(exponent.startsWith("-"), exponent.slice(skipZeros(exponent, signed)), whole - first);
  return { negative: start === 1, digits: all.slice(first, end), point, long };
}

function order(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

/** The order of two whole numbers written as `Decimal.point` is. */
function compareWhole(a: string, b: string): number {
  const negative = a.startsWith("-");
  if (negative !== b.startsWith("-")) {
    return negative ? -1 : 1;
  }
  const [low, high] = negative ? [b, a] : [a, b];
  return Math.sign(low.length - high.length) || order(low, high);
}

function signOf(number: Decimal): number {
  if (number.digits === "") {
    return 0;
  }
  return number.negative ? -1 : 1;
}

/** Negative when `a` is less than `b`, zero when they are equal, positive when it is greater. */
export function compare(a: Decimal, b: Decimal): number {
  const sign = signOf(a);
  if (sign !== signOf(b)) {
    return sign - signOf(b);
  }
  // Digits without trailing zeros, at one power of ten, order as their strings do. Zeros give 0 either way.
  const [low, high] = sign < 0 ? [b, a] : [a, b];
  return compareWhole(low.point, high.point) || order(low.digits, high.digits);
}

/** Equal exactly for equal numbers, and no longer than a constant more than the text of the number. */
export function keyOf(number: Decimal): string {
  return `${number.negative ? "-" : ""}${number.digits}e${number.point}`;
}

export function isInteger(number: Decimal): boolean {
  return number.digits === "" || compareWhole(number.point, String(number.digits.length)) >= 0;
}

/**
 * Whether `value` is a whole multiple of `divisor`, which is not zero. Zero is a multiple of every divisor.
 * Where `value` or `divisor` is long, nothing but zero is a multiple.
 */
export function isMultipleOf(value: Decimal, divisor: Decimal): boolean {
  if (value.digits === "") {
    return true;
  }
  if (value.long || divisor.long) {
    return false;
  }
  // The power of ten of `value`'s last digit over that of `divisor`'s. Below zero, the quotient has a
  // fraction, as `value.digits` does not end in zero.
  const power = Number(value.point) - value.digits.length - (Number(divisor.point) - divisor.digits.length);
  return power >= 0 && (BigInt(value.digits) * 10n ** BigInt(power)) % BigInt(divisor.digits) === 0n;
}

/**
 * Whether a JavaScript number holds the JSON number `text` as a whole number that is not the one written: it is
 * rounded, which counts only where the text is digits after an optional minus sign, or it is too large to be
 * finite, however it is written.
 */
export function isInexactWholeNumber(text: string): boolean {
  const value = Number(text);
  // A finite value has at most 309 digits, as JSON has no leading zeros, so `BigInt` never reads a long text.
  return !Number.isFinite(value) || (WHOLE.test(text) && BigInt(value) !== BigInt(text));
}
