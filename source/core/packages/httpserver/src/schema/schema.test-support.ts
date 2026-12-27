import { parseNumber } from "../json/number";
import { type JsonNode, readJson } from "../json/reader";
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

/** Judgements of values nested 1000 levels, by what each shows. A stack that grew with the nesting would overflow. */
export function deepJudgements(): Record<string, Judgement> {
  const tree = branchingTree({ minimum: decimal("0") });
  const list: SchemaObject = { uniqueItems: true };
  list.items = chain(list, 20);
  const deep = nestedArrays("1");
  return {
    accepted: judge(tree, read(nestedObjects("1"))),
    refused: judge(tree, read(nestedObjects("-1"))),
    chained: judge(chain({ not: true }, 100_000), read("1")),
    distinct: judge(list, read(`[${deep},${nestedArrays("2")}]`)),
    repeated: judge(list, read(`[${deep},${nestedArrays("1.0")}]`)),
    constant: judge({ const: values(deep) }, read(deep)),
  };
}

export const DEEP_JUDGEMENTS: Record<string, Judgement> = {
  accepted: { valid: true },
  // `allOf` leads from each level to the next, where `anyOf` refuses again, up to the most that is listed.
  refused: {
    valid: false,
    failures: [
      { pointer: "", message: 'does not satisfy "anyOf"' },
      ...Array.from({ length: 99 }, (_, index) => ({ pointer: "/child".repeat(index + 1), message: 'does not satisfy "anyOf"' })),
    ],
  },
  chained: { valid: false, failures: [{ pointer: "", message: 'does not satisfy "not"' }] },
  distinct: { valid: true },
  repeated: { valid: false, failures: [{ pointer: "", message: 'does not satisfy "uniqueItems"' }] },
  constant: { valid: true },
};
