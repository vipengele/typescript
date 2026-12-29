import { type JsonArray, type JsonNode, type Judgement, judge, plainValue, type Schema } from "@vipengele/ts-core-jsonschema";
import { own } from "../document/json";
import type { ParameterLocation } from "../document/walk";
import type { FieldError } from "../errors";
import { judgeRounded } from "../rounding";
import type { ArrayPlan, ParameterPlan } from "./plan";
import { readingsOf, type TextPlan } from "./readings";

/** The parts of a request that hold its parameters, as sent. */
export type SentParameters = {
  /** The path parameters by name, percent-encoded. */
  readonly path: Readonly<Record<string, string>>;
  /** The query without its `?`, percent-encoded. Empty when there is none. */
  readonly query: string;
  /** The headers, with the cookies among them. */
  readonly headers: Headers;
};

export type ReadParameters = {
  /** The converted parameters by the names the document gives them. One that is absent or refused has no member. */
  readonly values: { readonly [location in ParameterLocation]: Readonly<Record<string, unknown>> };
  /**
   * Every failure: those of the path, the query, the headers, then the cookies. A message quotes nothing
   * the request sends. The `path` of an undeclared query parameter is the name the request gives it.
   */
  readonly failures: readonly FieldError[];
};

/**
 * Converts the parameters a request sends and judges each by its schema.
 *
 * `queryKeys` names the query parameters that carry a credential. Each is declared, whether or not a plan
 * names it too, and is neither judged nor among the values.
 */
export function readParameters(
  plans: readonly ParameterPlan[],
  { path, query, headers }: SentParameters,
  queryKeys: ReadonlySet<string> = new Set(),
): ReadParameters {
  const headerValues = new Map(headers);
  const queryValues = valuesByName(query.split("&"), (name) => decodeQuery(name) ?? name);
  const cookieValues = valuesByName(
    (headers.get("cookie") ?? "").split(";").map((pair) => pair.trim()),
    (name) => name,
  );
  // The own members alone: a parameter can have the name of a prototype's.
  const sentAs: { readonly [location in ParameterLocation]: (name: string) => readonly unknown[] | undefined } = {
    path: (name) => [own(path, name)],
    query: (name) => queryValues.get(name),
    header: (name) => [headerValues.get(name.toLowerCase())],
    cookie: (name) => cookieValues.get(name),
  };

  const inLocation = (location: ParameterLocation) => {
    const failures: FieldError[] = [];
    const values: [name: string, value: unknown][] = [];
    for (const plan of plans.filter((candidate) => candidate.in === location && !(location === "query" && queryKeys.has(candidate.name)))) {
      const sent = (sentAs[location](plan.name) ?? []).filter((text) => typeof text === "string");
      const read = sent.length === 0 && !plan.required ? undefined : convert(plan, sent);
      if (typeof read === "string") {
        failures.push({ in: location, path: plan.name, message: read });
      } else if (read !== undefined) {
        values.push([plan.name, plainValue(read)]);
      }
    }
    // `fromEntries` defines own properties, so a parameter may be named `__proto__`.
    return { failures, values: Object.fromEntries(values) };
  };

  const [inPath, inQuery, inHeader, inCookie] = [inLocation("path"), inLocation("query"), inLocation("header"), inLocation("cookie")];
  const declared = new Set([...queryKeys, ...plans.filter((plan) => plan.in === "query").map(({ name }) => name)]);
  const undeclared = [...queryValues.keys()]
    .filter((name) => !declared.has(name))
    .map((name) => ({ in: "query", path: name, message: "is not declared" }) as const);
  return {
    values: { path: inPath.values, query: inQuery.values, header: inHeader.values, cookie: inCookie.values },
    failures: [...inPath.failures, ...inQuery.failures, ...undeclared, ...inHeader.failures, ...inCookie.failures],
  };
}

/** The values of `name=value` pairs by name, each in the order sent. A pair without `=` has an empty value. */
function valuesByName(pairs: readonly string[], nameOf: (text: string) => string): ReadonlyMap<string, readonly string[]> {
  const values = new Map<string, string[]>();
  for (const pair of pairs.filter((text) => text !== "")) {
    const equals = pair.indexOf("=");
    const end = equals < 0 ? pair.length : equals;
    const name = nameOf(pair.slice(0, end));
    const value = pair.slice(end + 1);
    const others = values.get(name);
    if (others === undefined) {
      values.set(name, [value]);
    } else {
      others.push(value);
    }
  }
  return values;
}

/** The text of a percent-encoded value, or `undefined` when an escape is broken or is no UTF-8. */
function decodeEscapes(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

/** Form encoding writes a space as `+`. */
function decodeQuery(text: string): string | undefined {
  return decodeEscapes(text.replaceAll("+", " "));
}

/** The text of each item in the way its location writes it. A header and a cookie have no escapes. */
const DECODERS: { readonly [location in ParameterLocation]: (text: string) => string | undefined } = {
  path: decodeEscapes,
  query: decodeQuery,
  header: (text) => text.trim(),
  cookie: (text) => text,
};

/** The value that `sent` holds of the parameter, or why it is refused. */
function convert(plan: ParameterPlan, sent: readonly string[]): JsonNode | string {
  const { value, arrays, repeated } = plan;
  const isList = arrays.length > 0;
  const [first] = sent;
  if (first === undefined) {
    return "is required";
  }
  if (sent.length > 1 && !(isList && repeated)) {
    return "is given more than once";
  }
  // Split before it is decoded, so that an escaped comma belongs to its item.
  const texts = (isList && !repeated ? first.split(",") : sent).map(DECODERS[plan.in]);
  if (!texts.every((text) => text !== undefined)) {
    return "has a broken percent-escape";
  }

  let refusal: string | undefined;
  for (const candidate of candidatesOf(value, arrays, texts)) {
    const judgement = judgeReading(value.schema, candidate);
    if (judgement.valid) {
      return candidate;
    }
    refusal ??= judgement.failures[0]?.message;
  }
  const crowded = arrays.some(({ maxItems }) => texts.length > maxItems);
  return refusal ?? (crowded ? 'does not satisfy "maxItems"' : "is a number out of the range that is read");
}

/** Judges a reading as written, then with the numbers a handler gets. */
function judgeReading(schema: Schema, reading: JsonNode): Judgement {
  const judgement = judge(schema, reading);
  return judgement.valid ? judgeRounded(schema, reading) : judgement;
}

/** The values to judge, in their order: the arrays, then what a single text is by itself. */
function* candidatesOf(value: TextPlan, arrays: readonly ArrayPlan[], texts: readonly string[]): Iterable<JsonNode> {
  for (const plan of arrays) {
    // Ahead of its items, each of which costs the time its patterns take.
    const array = texts.length > plan.maxItems ? undefined : readArray(plan, texts);
    if (array !== undefined) {
      yield array;
    }
  }
  const [text, ...others] = texts as [string, ...string[]];
  // A comma in what can be an array always separates items, even an escaped one in a value of its own.
  if (others.length === 0 && (arrays.length === 0 || !text.includes(","))) {
    yield* readingsOf(text, value);
  }
}

/** The array of the first reading of each text that its position accepts, or `undefined` when a text has no reading. */
function readArray({ prefix, rest }: ArrayPlan, texts: readonly string[]): JsonNode | undefined {
  const array: JsonArray = { kind: "array", items: [], parent: undefined, token: undefined };
  for (const [token, text] of texts.entries()) {
    const plan = prefix[token] ?? rest;
    const readings = readingsOf(text, plan);
    const item = readings.find((reading) => judgeReading(plan.schema, reading).valid) ?? readings[0];
    if (item === undefined) {
      return undefined;
    }
    array.items.push({ ...item, parent: array, token });
  }
  return array;
}
