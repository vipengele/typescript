import type { JsonObject } from "../document/json";
import { resolveSchemas } from "../document/resolve-schemas";
import type { SchemaProblem, SchemaReport } from "../errors";
import { parseNumber } from "../json/number";
import { type JsonNode, readJson } from "../json/reader";
import { compileSchemas } from "./compile";
import { ValueSet } from "./equality";
import { type Judgement, judge } from "./evaluate";
import type { JsonType, Schema, SchemaObject } from "./schema";

/** The value a JSON text holds. */
export function read(text: string): JsonNode {
  const result = readJson(text, Number.POSITIVE_INFINITY);
  if (!result.ok) {
    throw new Error(`the text of a test is ${result.reason}`);
  }
  return result.root;
}

/**
 * Compiles a document that holds `schemas` at `/components/schemas` and `unread` ones at `/unread`, whatever is
 * wrong with them, and lists every problem.
 */
export function compileDocument(
  schemas: JsonObject,
  unread: JsonObject = {},
): { readonly problems: readonly SchemaProblem[]; readonly compiled: ReadonlyMap<JsonObject, SchemaObject> } {
  const problems: SchemaProblem[] = [];
  const report: SchemaReport = (kind, pointer, message) => problems.push({ kind, pointer, message });
  const places = [
    ...Object.entries(schemas).map(([name, value]) => ({ value, pointer: `/components/schemas/${name}` })),
    ...Object.entries(unread).map(([name, value]) => ({ value, pointer: `/unread/${name}`, unread: true })),
  ];
  const found = resolveSchemas({ components: { schemas }, unread }, places, report);
  return { compiled: compileSchemas(found, report), problems };
}

export const named = <T>(members: Record<string, T>): ReadonlyMap<string, T> => new Map(Object.entries(members));
export const oneOfTypes = (...types: JsonType[]): SchemaObject => ({ type: new Set(types) });
export const values = (...texts: string[]): ValueSet => new ValueSet(texts.map(read));
export const decimal = parseNumber;

const LEVELS = 1000;

/** `core` within `LEVELS` objects, each holding the next as `child`. */
export const nestedObjects = (core: string, levels = LEVELS): string => `${'{"child":'.repeat(levels)}${core}${"}".repeat(levels)}`;
export const nestedArrays = (core: string, levels = LEVELS): string => `${"[".repeat(levels)}${core}${"]".repeat(levels)}`;

/** A schema that applies `schema` to its own value through `length` references. */
export function chain(schema: Schema, length: number): Schema {
  let outer = schema;
  for (let link = 0; link < length; link++) {
    outer = link % 2 === 0 ? { $ref: outer } : { allOf: [outer] };
  }
  return outer;
}

/** A tree of numbers whose every level leads to the next through two branches of each of three in-place applicators. */
export function branchingTree(leaf: Schema): Schema {
  const tree: SchemaObject = {};
  const step = (): Schema => chain({ properties: named({ child: tree }) }, 4);
  const node: SchemaObject = {
    type: new Set(["object"]),
    allOf: [{ anyOf: [step(), step()] }, { allOf: [step(), step()] }],
    conditional: { test: step(), whenValid: step(), whenInvalid: step() },
    unevaluatedProperties: false,
  };
  tree.conditional = { test: oneOfTypes("number"), whenValid: leaf, whenInvalid: node };
  return tree;
}

/** A judgement of its own for each thing that values nested 1000 levels show. A stack that grew with the nesting would overflow. */
const DEEP_CASES: Record<string, () => Judgement> = {
  accepted: () => judge(branchingTree({ minimum: decimal("0") }), read(nestedObjects("1"))),
  refused: () => judge(branchingTree({ minimum: decimal("0") }), read(nestedObjects("-1"))),
  refusedForAll: () => judge(branchingTree({ minimum: decimal("0") }), read(nestedObjects("-1")), { allErrors: true }),
  chained: () => judge(chain({ not: true }, 30_000), read("1")),
  distinct: () => judge(uniqueLists(), read(`[${nestedArrays("1")},${nestedArrays("2")}]`)),
  repeated: () => judge(uniqueLists(), read(`[${nestedArrays("1")},${nestedArrays("1.0")}]`)),
  constant: () => judge({ const: values(nestedArrays("1")) }, read(nestedArrays("1"))),
};

/** Lists of different items at every level, each level reached through a chain of references. */
function uniqueLists(): Schema {
  const list: SchemaObject = { uniqueItems: true };
  list.items = chain(list, 20);
  return list;
}

export const deepJudgement = (name: string): Judgement => (DEEP_CASES[name] as () => Judgement)();

export const deepJudgements = (): Record<string, Judgement> =>
  Object.fromEntries(Object.keys(DEEP_CASES).map((name) => [name, deepJudgement(name)]));

export const DEEP_JUDGEMENTS: Record<string, Judgement> = {
  accepted: { valid: true },
  refused: { valid: false, failures: [{ pointer: "", keyword: "anyOf", message: 'does not satisfy "anyOf"' }] },
  // `allOf` leads from each level to the next, where `anyOf` refuses again, up to the most that is listed.
  refusedForAll: {
    valid: false,
    failures: [
      { pointer: "", keyword: "anyOf", message: 'does not satisfy "anyOf"' },
      ...Array.from({ length: 99 }, (_, index) => ({
        pointer: "/child".repeat(index + 1),
        keyword: "anyOf",
        message: 'does not satisfy "anyOf"',
      })),
    ],
  },
  chained: { valid: false, failures: [{ pointer: "", keyword: "not", message: 'does not satisfy "not"' }] },
  distinct: { valid: true },
  repeated: { valid: false, failures: [{ pointer: "", keyword: "uniqueItems", message: 'does not satisfy "uniqueItems"' }] },
  constant: { valid: true },
};
