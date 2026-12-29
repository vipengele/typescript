import {
  compareNumbers,
  isInexactWholeNumber,
  isWholeNumber,
  type JsonNode,
  type JsonType,
  parseNumber,
  readJson,
  type Schema,
} from "@vipengele/ts-core-jsonschema";

/** How a text is read as a value that is no array. */
export type TextPlan = {
  readonly schema: Schema;
  /** The types of `type`, in the schema and those its `$ref`, `allOf`, `anyOf` and `oneOf` lead to. */
  readonly named: ReadonlySet<JsonType>;
  /** The types that the values of `enum` and `const` have there, and a number for a numeric keyword. */
  readonly implied: ReadonlySet<JsonType>;
};

const ROOT = { parent: undefined, token: undefined };
const SMALLEST = parseNumber(String(-(2n ** 63n)));
const LARGEST = parseNumber(String(2n ** 63n - 1n));

type NumberTraits = {
  /** Whether it is an integer in the signed 64-bit range. */
  readonly integer: boolean;
  /** Whether it is an integer outside that range, or so long that it counts as one. */
  readonly oversized: boolean;
  /** Whether it has a fraction, or is so long that it is taken to, and 64-bit floating point rounds that away. */
  readonly rounded: boolean;
};

function traitsOf(text: string): NumberTraits {
  const number = parseNumber(text);
  const whole = !number.long && isWholeNumber(number);
  const integer = whole && compareNumbers(number, SMALLEST) >= 0 && compareNumbers(number, LARGEST) <= 0;
  return { integer, oversized: number.long || (whole && !integer), rounded: !whole && Number.isInteger(Number(text)) };
}

/** The type that a value of an `enum` or `const` implies. */
export function typeOfValue(value: unknown): JsonType {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  if (typeof value === "number") {
    return traitsOf(String(value)).integer ? "integer" : "number";
  }
  return typeof value as "boolean" | "string" | "object";
}

/** The number or boolean that the whole of `text` is in JSON. */
function literalOf(text: string): JsonNode | undefined {
  const read = readJson(text, 0);
  if (!read.ok) {
    return undefined;
  }
  // The reader passes over white space, which is no part of a number.
  const { root } = read;
  return (root.kind === "number" && root.text === text) || (root.kind === "boolean" && String(root.value) === text) ? root : undefined;
}

/**
 * The values `text` can be read as, in the order they are tried. There is none for a number that is too large
 * to be one here and that the schema does not let be a string.
 *
 * A whole number written in digits that a JavaScript number would round is never read as a number, nor is one too
 * large to be finite.
 */
export function readingsOf(text: string, { named, implied }: TextPlan): JsonNode[] {
  const string: JsonNode = { kind: "string", value: text, ...ROOT };
  const literal = literalOf(text);
  let isNamed = false;
  let isImplied = false;
  let stringOnlyIfAsked = false;
  if (literal?.kind === "boolean") {
    isNamed = named.has("boolean");
    isImplied = implied.has("boolean");
  } else if (literal?.kind === "number") {
    const { integer, oversized, rounded } = traitsOf(text);
    const blocked = (oversized && named.has("integer")) || (rounded && (named.has("integer") || implied.has("integer")));
    isNamed = named.has("number") || (integer && named.has("integer"));
    isImplied = (integer && implied.has("integer")) || (implied.has("number") && !blocked);
    stringOnlyIfAsked = oversized && !isNamed && !isImplied;
  }

  const readings: JsonNode[] = [];
  const addLiteral = (): void => {
    if (literal !== undefined && !(literal.kind === "number" && isInexactWholeNumber(text))) {
      readings.push(literal);
    }
  };
  if (isNamed) {
    addLiteral();
  }
  if (named.has("string")) {
    readings.push(string);
  }
  if (isImplied && !isNamed) {
    addLiteral();
  }
  const isLeft = !stringOnlyIfAsked && (named.size > 0 || !(isNamed || isImplied));
  if (!named.has("string") && (implied.has("string") || isLeft)) {
    readings.push(string);
  }
  return readings;
}
