import { child, isObject, type JsonObject, type Located, named, own } from "../document/json";
import type { DocumentSchemas } from "../document/resolve-schemas";
import type { SchemaReport } from "../errors";
import { type Decimal, parseNumber } from "../json/number";
import type { JsonContainer, JsonNode } from "../json/reader";
import { ValueSet } from "./equality";
import { formats } from "./formats";
import { compilePattern } from "./pattern";
import type { JsonType, Pattern, Schema, SchemaObject } from "./schema";

const TYPES: readonly unknown[] = ["null", "boolean", "number", "integer", "string", "array", "object"] satisfies JsonType[];

/** Turns the value of a keyword into its compiled form. It reports a value of the wrong kind and returns `undefined` or a part of it. */
type Read<T> = (held: unknown, at: string) => T | undefined;

/**
 * Compiles the schemas of a document, each of which is an own object of the result, and reports everything
 * that keeps one from compiling as an `invalid_schema`. After such a problem the result is not one to judge by.
 *
 * Each schema is read once, without its subschemas, so the work grows with the size of the document alone and
 * the call stack not at all.
 */
export function compileSchemas(
  { schemas, references }: DocumentSchemas,
  report: SchemaReport<"invalid_schema">,
): ReadonlyMap<JsonObject, SchemaObject> {
  const compiled = new Map<JsonObject, SchemaObject>(schemas.map(({ value }) => [value, {}]));
  const valueSets = new Map<unknown, ValueSet>();
  const invalid = (at: string, message: string): undefined => {
    report("invalid_schema", at, message);
  };

  const schema: Read<Schema> = (held, at) => {
    if (typeof held === "boolean") {
      return held;
    }
    return isObject(held) ? compiled.get(held) : invalid(at, "must be an object or a boolean");
  };
  const itemSchema: Read<Schema> = (held, at) =>
    Array.isArray(held) ? invalid(at, "a list of items is draft 7: use prefixItems") : schema(held, at);
  const schemaList: Read<Schema[]> = (held, at) => {
    if (!Array.isArray(held) || held.length === 0) {
      return invalid(at, "must be an array of at least one schema");
    }
    return Array.from(held, (element, index) => schema(element, child(at, index))).filter(isPresent);
  };
  const mapOf =
    <T>(read: Read<T>): Read<Map<string, T>> =>
    (held, at) => {
      if (!isObject(held)) {
        return invalid(at, "must be an object");
      }
      const entries = named(held).map(([name, member]) => [name, read(member, child(at, name))] as const);
      return new Map(entries.filter((entry): entry is [string, T & {}] => isPresent(entry[1])));
    };
  const pattern: Read<Pattern> = (held, at) => {
    const expression = typeof held === "string" ? compilePattern(held) : "must be a regular expression";
    return typeof expression === "string" ? invalid(at, expression) : expression;
  };
  const patternMap: Read<NonNullable<SchemaObject["patternProperties"]>> = (held, at) =>
    Array.from(mapOf(schema)(held, at) ?? [], ([name, subschema]) => {
      const expression = pattern(name, child(at, name));
      return expression && { pattern: expression, schema: subschema };
    }).filter(isPresent);
  const names: Read<string[]> = (held, at) =>
    Array.isArray(held) && Array.from(held).every((name) => typeof name === "string") && new Set(held).size === held.length
      ? held
      : invalid(at, "must be an array of different strings");
  const count: Read<number> = (held, at) =>
    Number.isInteger(held) && (held as number) >= 0 ? (held as number) : invalid(at, "must be a whole number that is not negative");
  const number: Read<Decimal> = (held, at) => (Number.isFinite(held) ? parseNumber(String(held)) : invalid(at, "must be a number"));
  const divisor: Read<Decimal> = (held, at) =>
    Number.isFinite(held) && (held as number) > 0 ? number(held, at) : invalid(at, "must be a number greater than zero");
  const flag: Read<boolean> = (held, at) => (typeof held === "boolean" ? held : invalid(at, "must be a boolean"));
  const types: Read<ReadonlySet<JsonType>> = (held, at) => {
    const listed = new Set(Array.isArray(held) ? held : [held]);
    const repeated = Array.isArray(held) && listed.size < held.length;
    return listed.size > 0 && !repeated && [...listed].every((type) => TYPES.includes(type))
      ? listed
      : invalid(at, "must be a type of JSON Schema or an array of different ones");
  };
  const format: Read<(text: string) => boolean> = (held, at) =>
    typeof held === "string" ? formats.get(held) : invalid(at, "must be a string");
  const constant: Read<ValueSet> = (held, at) => valueSet([held], at);
  const enumeration: Read<ValueSet> = (held, at) => {
    if (!Array.isArray(held)) {
      return invalid(at, "must be an array");
    }
    // One list can stand in many places of a YAML document.
    const set = valueSets.get(held) ?? valueSet(held, at);
    if (set !== undefined) {
      valueSets.set(held, set);
    }
    return set;
  };
  const valueSet = (values: readonly unknown[], at: string): ValueSet | undefined => {
    const list = jsonOf(values);
    return typeof list === "string" ? invalid(at, list) : new ValueSet(list);
  };

  for (const { value, pointer } of schemas) {
    // YAML has dates and other values that are objects to JavaScript only.
    if (!isPlainObject(value)) {
      invalid(pointer, "must be an object or a boolean");
      continue;
    }
    const keyword = <T>(name: string, read: Read<T>): T | undefined => {
      const held = own(value, name);
      return held === undefined ? undefined : read(held, child(pointer, name));
    };
    // These have no effect on a verdict of their own, and are still schemas.
    keyword("$defs", mapOf(schema));
    keyword("contentSchema", schema);
    const [test, whenValid, whenInvalid] = ["if", "then", "else"].map((name) => keyword(name, schema));
    const [contained, min = 1, max = Number.POSITIVE_INFINITY] = [
      keyword("contains", schema),
      keyword("minContains", count),
      keyword("maxContains", count),
    ];
    Object.assign(compiled.get(value) as SchemaObject, {
      $ref: references.get(value) === undefined ? undefined : schema(references.get(value), pointer),
      allOf: keyword("allOf", schemaList),
      anyOf: keyword("anyOf", schemaList),
      oneOf: keyword("oneOf", schemaList),
      not: keyword("not", schema),
      conditional: test === undefined ? undefined : { test, whenValid, whenInvalid },
      dependentSchemas: keyword("dependentSchemas", mapOf(schema)),
      prefixItems: keyword("prefixItems", schemaList),
      items: keyword("items", itemSchema),
      contains: contained === undefined ? undefined : { schema: contained, min, max },
      properties: keyword("properties", mapOf(schema)),
      patternProperties: keyword("patternProperties", patternMap),
      additionalProperties: keyword("additionalProperties", schema),
      propertyNames: keyword("propertyNames", schema),
      unevaluatedItems: keyword("unevaluatedItems", schema),
      unevaluatedProperties: keyword("unevaluatedProperties", schema),
      type: keyword("type", types),
      enum: keyword("enum", enumeration),
      const: keyword("const", constant),
      multipleOf: keyword("multipleOf", divisor),
      minimum: keyword("minimum", number),
      maximum: keyword("maximum", number),
      exclusiveMinimum: keyword("exclusiveMinimum", number),
      exclusiveMaximum: keyword("exclusiveMaximum", number),
      minLength: keyword("minLength", count),
      maxLength: keyword("maxLength", count),
      pattern: keyword("pattern", pattern),
      format: keyword("format", format),
      minItems: keyword("minItems", count),
      maxItems: keyword("maxItems", count),
      uniqueItems: keyword("uniqueItems", flag),
      minProperties: keyword("minProperties", count),
      maxProperties: keyword("maxProperties", count),
      required: keyword("required", names),
      dependentRequired: keyword("dependentRequired", mapOf(names)),
    } satisfies SchemaObject);
  }

  reportCycles(schemas, compiled, invalid);
  return compiled;
}

function isPresent<T>(value: T | undefined): value is T & {} {
  return value !== undefined;
}

/** Tells a plain object, a module's included, from a `Date`, a `Map` and the like, whatever realm it is of. */
function isPlainObject(value: unknown): value is JsonObject {
  return ["[object Object]", "[object Module]"].includes(Object.prototype.toString.call(value));
}

/** The subschemas that judge the same value as the schema does. */
function inPlace({ $ref, allOf = [], anyOf = [], oneOf = [], not, conditional, dependentSchemas }: SchemaObject): SchemaObject[] {
  const { test, whenValid, whenInvalid } = conditional ?? {};
  return [$ref, ...allOf, ...anyOf, ...oneOf, not, test, whenValid, whenInvalid, ...(dependentSchemas?.values() ?? [])].filter(
    (schema) => typeof schema === "object",
  );
}

/**
 * Reports each schema that leads back to itself at the same value, by which judging never ends. Every schema is
 * entered once, and a cycle is reported at the schema of it that is entered first.
 */
function reportCycles(
  schemas: readonly Located<JsonObject>[],
  compiled: ReadonlyMap<JsonObject, SchemaObject>,
  invalid: (at: string, message: string) => void,
): void {
  const pointers = new Map(schemas.map(({ value, pointer }) => [compiled.get(value) as SchemaObject, pointer]));
  const finished = new Set<SchemaObject>();
  for (const start of pointers.keys()) {
    // The schemas from the start to the one looked at, each with those it has still to lead to.
    const path = new Map([[start, inPlace(start)]]);
    const open = [start];
    for (let schema = open.at(-1); schema !== undefined; schema = open.at(-1)) {
      const next = finished.has(schema) ? undefined : path.get(schema)?.pop();
      if (next === undefined) {
        finished.add(schema);
        path.delete(schema);
        open.pop();
      } else if (path.has(next)) {
        invalid(pointers.get(next) as string, "the schema refers back to itself at the same value, so judging by it never ends");
      } else if (!finished.has(next)) {
        path.set(next, inPlace(next));
        open.push(next);
      }
    }
  }
}

/** The most values that are built of parts met before. */
const MAX_REPEATED_VALUES = 10_000;

/**
 * The JSON values that parsed ones are, or why one of them is none. An object that a YAML document repeats
 * under an alias is built at each place. Nested aliases can stand for exponentially many values and an object
 * can hold itself, so their number is limited.
 */
function jsonOf(values: readonly unknown[]): JsonNode[] | string {
  type Pending = { readonly value: unknown; readonly parent: JsonContainer; readonly token: string | number; readonly repeated: boolean };
  const root: JsonContainer = { kind: "array", items: [], parent: undefined, token: undefined };
  const pending: Pending[] = Array.from(values, (value, token) => ({ value, parent: root, token, repeated: false }));
  const met = new Set<unknown>();
  let repetitions = 0;
  // The list grows while it is gone through, with the values in one container in their order.
  for (const { value, parent, token, repeated } of pending) {
    const place = { parent, token };
    let node: JsonNode;
    if (value === null) {
      node = { kind: "null", ...place };
    } else if (typeof value === "boolean") {
      node = { kind: "boolean", value, ...place };
    } else if (typeof value === "string") {
      node = { kind: "string", value, ...place };
    } else if (Number.isFinite(value)) {
      node = { kind: "number", text: String(value), ...place };
    } else if (Array.isArray(value) || isPlainObject(value)) {
      node = Array.isArray(value) ? { kind: "array", items: [], ...place } : { kind: "object", members: new Map(), ...place };
      const again = repeated || met.has(value);
      met.add(value);
      for (const [name, held] of Array.isArray(value) ? value.entries() : Object.entries(value)) {
        if (again && ++repetitions > MAX_REPEATED_VALUES) {
          return "holds itself, or repeats the same parts too many times";
        }
        pending.push({ value: held, parent: node, token: name, repeated: again });
      }
    } else {
      return "holds something that is no JSON value";
    }
    if (parent.kind === "array") {
      parent.items.push(node);
    } else {
      parent.members.set(token as string, node);
    }
  }
  return root.items;
}
