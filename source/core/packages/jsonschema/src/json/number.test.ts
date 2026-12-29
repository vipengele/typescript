import { describe, expect, it } from "vitest";
import { compare, type Decimal, isInexactWholeNumber, isInteger, isMultipleOf, keyOf, parseNumber } from "./number";

const sign = (a: string, b: string): number => Math.sign(compare(parseNumber(a), parseNumber(b)));
const integer = (text: string): boolean => isInteger(parseNumber(text));
const multiple = (value: string, divisor: string): boolean => isMultipleOf(parseNumber(value), parseNumber(divisor));
const key = (text: string): string => keyOf(parseNumber(text));

/** `numerator / denominator`, the denominator positive. */
type Rational = readonly [bigint, bigint];

function rational(text: string): Rational {
  const [mantissa = "", exponent = "0"] = text.split(/[eE]/);
  const [whole = "", fraction = ""] = mantissa.split(".");
  const power = Number(exponent) - fraction.length;
  const digits = BigInt(whole + fraction);
  return power >= 0 ? [digits * 10n ** BigInt(power), 1n] : [digits, 10n ** BigInt(-power)];
}

/** A repeatable stream of whole numbers below `bound`. */
function generator(seed: number): (bound: number) => number {
  let state = seed;
  return (bound) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * bound);
  };
}

/** A JSON number of few distinct digits, so that equal values and multiples come up often. */
function randomText(random: (bound: number) => number): string {
  const digits = (count: number): string => Array.from({ length: count }, () => "0012505"[random(7)]).join("");
  const minus = random(2) === 0 ? "-" : "";
  const whole = random(3) === 0 ? "0" : `${1 + random(5)}${digits(random(4))}`;
  const fraction = random(2) === 0 ? "" : `.${digits(1 + random(4))}`;
  const exponent =
    random(2) === 0 ? "" : `${random(2) === 0 ? "e" : "E"}${["", "+", "-"][random(3)]}${random(2) === 0 ? "0" : ""}${random(7)}`;
  return `${minus}${whole}${fraction}${exponent}`;
}

describe("small numbers", () => {
  it("agree with rational arithmetic", () => {
    const random = generator(20260101);
    for (let round = 0; round < 5000; round++) {
      const [a, b] = [randomText(random), randomText(random)];
      const [an, ad] = rational(a);
      const [bn, bd] = rational(b);
      const difference = an * bd - bn * ad;
      const expected = difference === 0n ? 0 : difference < 0n ? -1 : 1;
      expect([a, b, sign(a, b)]).toEqual([a, b, expected]);
      expect([a, b, key(a) === key(b)]).toEqual([a, b, expected === 0]);
      expect([a, integer(a)]).toEqual([a, an % ad === 0n]);
      if (bn !== 0n) {
        expect([a, b, multiple(a, b)]).toEqual([a, b, (an * bd) % (ad * bn) === 0n]);
      }
    }
  });

  it.each([
    ["10.00000000000000000001", false],
    ["1.0", true],
    ["10e-1", true],
    ["-0.0e-5", true],
    ["1.5", false],
    ["1e+21", true],
    ["5e-324", false],
  ])("tells whether %s is an integer", (text, expected) => {
    expect(integer(text)).toBe(expected);
  });

  it.each([
    ["-2", "-1", -1],
    ["-10", "-9", -1],
    ["-1", "0", -1],
    ["0.12", "0.123", -1],
  ])("orders %s against %s", (a, b, expected) => {
    expect(sign(a, b)).toBe(expected);
    expect(sign(b, a)).toBe(-expected);
  });

  it.each([
    ["1", "10e-1"],
    ["-0", "0"],
    ["0e999999999999999999999", "0.000"],
    ["100", "1E+2"],
    ["-1.50", "-15e-1"],
  ])("equates %s with %s", (a, b) => {
    expect(sign(a, b)).toBe(0);
    expect(key(a)).toBe(key(b));
  });

  it.each([
    ["0.3", "0.1", true],
    ["0.35", "0.1", false],
    ["-9", "3", true],
    ["1e308", "0.123456789", false],
    ["1e308", String(1e-8), true],
    [String(1e21), String(5e-324), true],
    ["0", "7", true],
  ])("tells whether %s is a multiple of %s", (value, divisor, expected) => {
    expect(multiple(value, divisor)).toBe(expected);
  });
});

describe("long numbers", () => {
  const zeros = "0".repeat(1000);
  const huge = "9".repeat(30);

  it.each([
    [`1.${zeros.slice(2)}`, false],
    [`1.${zeros.slice(1)}`, true],
    ["1".repeat(1000), false],
    ["1".repeat(1001), true],
    ["1e999", false],
    ["1e-999", false],
    ["1e1000", true],
    ["1E+0005", true],
  ])("are those written with over 1000 characters or three exponent digits (%#)", (text, expected) => {
    expect(parseNumber(text).long).toBe(expected);
  });

  it("are compared by value", () => {
    expect(sign(`1.${zeros}`, "1")).toBe(0);
    expect(sign(`1.${zeros}1`, "1")).toBe(1);
    expect(sign("1e0005", "100000")).toBe(0);
    expect(key("1e0005")).toBe(key("100000"));
  });

  it("keep every digit of an exponent", () => {
    // Two exponents that round to one JavaScript number.
    const [above, below] = [`${2n ** 53n + 1n}`, `${2n ** 53n}`];
    expect(sign(`1e${above}`, `1e${below}`)).toBe(1);
    expect(sign(`1e-${above}`, `1e-${below}`)).toBe(-1);
    expect(sign(`-1e${above}`, `-1e${below}`)).toBe(-1);
    expect(sign(`1e-${huge}`, "1e-999")).toBe(-1);
    expect(sign(`1e-${huge}`, "0")).toBe(1);
    expect(sign(`1e${huge}`, "1e999")).toBe(1);
    expect(sign(`1e${huge}`, `1e-${huge}`)).toBe(1);
    expect(sign(`1e-${huge}`, `1e${huge}`)).toBe(-1);
  });

  it.each([
    // The mantissa moves the point across a carry, a borrow and a change of length.
    [`100e${huge}`, `1e1${"0".repeat(29)}1`],
    ["0.01e10000000000000000", "1e9999999999999998"],
    ["100e-10000000000000000", "1e-9999999999999998"],
    ["0.01e-9999999999999999", "1e-10000000000000001"],
    [`12300e${"1".repeat(25)}`, `1.23e${"1".repeat(24)}5`],
    ["1e0000000000000000000001", "10"],
    ["100e-0000000000000000000002", "1"],
  ])("equate %s with %s", (a, b) => {
    expect(key(a)).toBe(key(b));
    expect(sign(a, b)).toBe(0);
  });

  it("are integers by value", () => {
    expect(integer(`1e${huge}`)).toBe(true);
    expect(integer(`1e-${huge}`)).toBe(false);
    expect(integer(`1.${zeros}`)).toBe(true);
    expect(integer(`1.${zeros}1`)).toBe(false);
  });

  it("are no multiples, and divide nothing, unless the value is zero", () => {
    expect(multiple("1e1000", "1")).toBe(false);
    expect(multiple("1", "1e-1000")).toBe(false);
    expect(multiple(`0.${zeros}`, "3")).toBe(true);
  });

  it("are judged at 100,000 characters without being written out", () => {
    const many = "0".repeat(100_000);
    const nines = "9".repeat(100_000);
    const texts = [`1${many}`, `0.${many}1`, `1.${many}1`, `1e${nines}`, `100e-${nines}`, `1e${many}1`];
    for (const text of texts) {
      const number: Decimal = parseNumber(text);
      expect(compare(number, number)).toBe(0);
      expect(keyOf(number).length).toBeLessThan(text.length + 10);
      expect(isMultipleOf(number, parseNumber("1"))).toBe(false);
      isInteger(number);
      expect(isInexactWholeNumber(text)).toBe(!Number.isFinite(Number(text)));
    }
    expect(isInexactWholeNumber(`1${many}`)).toBe(true);
  });
});

describe("whole numbers a JavaScript number cannot hold", () => {
  it.each([
    ["9007199254740993", true],
    ["-9007199254740993", true],
    ["9007199254740994", false],
    ["-0", false],
    ["1e23", false],
    ["9.0", false],
    ["9007199254740993.0", false],
    [`${2n ** 1023n}`, false],
    [`${"9".repeat(309)}`, true],
    [`1${"0".repeat(309)}`, true],
    ["1.7e308", false],
    ["1.8e308", true],
    ["-1e400", true],
    [`${"9".repeat(309)}.5`, true],
    ["1e-400", false],
    ["0e400", false],
  ])("are told by their digits, or by being too large to be finite (%#)", (text, expected) => {
    expect(isInexactWholeNumber(text)).toBe(expected);
  });
});
