import { describe, expect, it } from "vitest";
import { readDocuments } from "../document";
import { judge } from "./evaluate";
import { read } from "./schema.test-support";

type Json = { [name: string]: unknown };

const doc = (schemas: Json) => ({ openapi: "3.1.0", info: { title: "t", version: "1" }, components: { schemas } });

/** Where the problems of a document whose schema `S` is `schema` are, from `S`. All have to be of its schemas. */
function problemsOf(schema: unknown, others: Json = {}): string[] {
  const { problems } = readDocuments([doc({ S: schema, ...others })]);
  expect(problems.filter(({ kind }) => kind !== "invalid_schema")).toEqual([]);
  return problems.map(({ pointer }) => pointer.replace("/components/schemas/S", ""));
}

/** Whether `schema`, in a document without a problem, accepts the value of a JSON text. */
function accepts(schema: Json, text: string): boolean {
  const { problems, schemas } = readDocuments([doc({ S: schema, Integer: { type: "integer" } })]);
  expect(problems).toEqual([]);
  return judge(schemas[0]?.get(schema) as object, read(text)).valid;
}

const integer = { type: "integer" };

describe("a keyword", () => {
  it.each<[Json, string, string]>([
    [{ $ref: "#/components/schemas/Integer" }, "1", '"a"'],
    [{ type: "null" }, "null", "0"],
    [{ type: ["string", "null"] }, '"a"', "1"],
    [{ allOf: [integer, { minimum: 1 }] }, "1", "0"],
    [{ anyOf: [integer, { type: "null" }] }, "null", '"a"'],
    [{ oneOf: [integer, { minimum: 1 }] }, "0", "1"],
    [{ not: integer }, '"a"', "1"],
    // biome-ignore lint/suspicious/noThenProperty: "then" is a JSON Schema keyword
    [{ if: integer, then: { minimum: 1 }, else: { type: "null" } }, "null", "0"],
    [{ dependentSchemas: { a: { required: ["b"] } } }, '{"a":1,"b":1}', '{"a":1}'],
    [{ prefixItems: [integer], items: false }, "[1]", "[1,1]"],
    [{ contains: integer }, '["a",1]', "[]"],
    [{ contains: integer, minContains: 2 }, "[1,1]", "[1]"],
    [{ contains: integer, minContains: 0, maxContains: 1 }, "[]", "[1,1]"],
    [{ properties: { a: integer } }, '{"a":1}', '{"a":"b"}'],
    [{ patternProperties: { "^\\p{L}$": integer } }, '{"ab":"b","a":1}', '{"a":"b"}'],
    [{ additionalProperties: integer }, '{"a":1}', '{"a":"b"}'],
    [{ propertyNames: { maxLength: 1 } }, '{"a":1}', '{"ab":1}'],
    [{ allOf: [{ prefixItems: [true] }], unevaluatedItems: false }, "[1]", "[1,1]"],
    [{ allOf: [{ properties: { a: true } }], unevaluatedProperties: false }, '{"a":1}', '{"b":1}'],
    [{ enum: ["a", { b: [null, 1.5, true] }] }, '{"b":[null,15e-1,true]}', '{"b":[null,1.5]}'],
    [{ const: 0 }, "-0.0", "null"],
    [{ const: null }, "null", "0"],
    [{ multipleOf: 0.01 }, "0.07", "0.075"],
    [{ minimum: 1 }, "1", "0.9"],
    [{ maximum: 1e21 }, "1e21", "1.1e21"],
    [{ exclusiveMinimum: 1 }, "1.1", "1"],
    [{ exclusiveMaximum: 1 }, "0.9", "1"],
    [{ minLength: 1 }, '"a"', '""'],
    [{ maxLength: 1 }, '"\u{1f600}"', '"ab"'],
    [{ pattern: "^.$" }, '"\u{1f600}"', '"ab"'],
    [{ format: "date" }, '"2024-02-29"', '"2023-02-29"'],
    [{ minItems: 1 }, "[1]", "[]"],
    [{ maxItems: 1 }, "[1]", "[1,1]"],
    [{ uniqueItems: true }, "[1,2]", "[1,1.0]"],
    [{ minProperties: 1 }, '{"a":1}', "{}"],
    [{ maxProperties: 0 }, "{}", '{"a":1}'],
    [{ required: ["a"] }, '{"a":1}', "{}"],
    [{ dependentRequired: { a: ["b"] } }, '{"b":1}', '{"a":1}'],
  ])("%j accepts %s and refuses %s", (schema, accepted, refused) => {
    expect([accepts(schema, accepted), accepts(schema, refused)]).toEqual([true, false]);
  });

  it.each<[string, Json]>([
    ["an unknown format", { format: "duration" }],
    ["an unknown keyword", { kind: 7, dependencies: 7 }],
    ["an annotation, whatever it holds", { title: 7, examples: 7, $comment: 7, $schema: 7, xml: 7, discriminator: 7, contentEncoding: 7 }],
    ["a schema of what a string holds", { contentMediaType: "application/json", contentSchema: false }],
    ["a definition", { $defs: { a: false } }],
    ["a branch without its condition", { else: false }],
    ["a bound without contains", { minContains: 2 }],
    ["a name that a prototype has", { properties: JSON.parse('{"__proto__":false,"constructor":false}') }],
    ["a keyword that is undefined", { type: undefined, properties: { a: undefined } }],
  ])("%s refuses nothing", (_, schema) => {
    expect(["1", '"{}"', "{}", "[]"].map((text) => accepts(schema, text))).toEqual([true, true, true, true]);
  });
});

describe("a value of the wrong kind is reported at its place", () => {
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  let nested: unknown[] = [];
  for (let level = 0; level < 60; level++) {
    nested = [nested, nested];
  }
  it.each<[string, unknown[]]>([
    ["type", ["text", 7, null, [], ["string", "string"], ["string", 7], {}]],
    [
      "enum",
      [7, null, {}, [undefined], [Number.NaN], [{ a: [() => 1] }], [new Date(0)], [{ a: undefined }], [new Map()], [1n], cyclic, [nested]],
    ],
    ["const", [Number.POSITIVE_INFINITY, () => 1, new Date(0), [undefined], cyclic, nested]],
    ["multipleOf", [0, -1, "1", Number.NaN, Number.POSITIVE_INFINITY, null]],
    ...["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"].map(
      (name) => [name, ["1", Number.NaN, true, null]] as [string, unknown[]],
    ),
    ...["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties", "minContains", "maxContains"].map(
      (name) => [name, [-1, 1.5, "1", Number.POSITIVE_INFINITY, null]] as [string, unknown[]],
    ),
    ["uniqueItems", [1, null]],
    ["pattern", ["(", "\\a", "(a+)+", 7, null]],
    ["format", [7, null]],
    ["required", ["a", [1], ["a", "a"], new Array(1), {}, null]],
    ["dependentRequired", [7, [], null]],
    ...["properties", "patternProperties", "dependentSchemas", "$defs"].map((name) => [name, [7, [], null]] as [string, unknown[]]),
    ...["allOf", "anyOf", "oneOf", "prefixItems"].map((name) => [name, [[], {}, true, null]] as [string, unknown[]]),
    ...["not", "if", "then", "else", "contains", "additionalProperties", "propertyNames", "unevaluatedItems", "unevaluatedProperties"].map(
      (name) => [name, [7, "a", null, [{}]]] as [string, unknown[]],
    ),
    ["items", [7, null]],
    ["contentSchema", [7, null]],
  ])("%s", (name, values) => {
    for (const value of values) {
      expect(problemsOf({ [name]: value })).toEqual([`/${name}`]);
    }
  });

  it.each<[Json, string]>([
    [{ properties: { "a/b": 7 } }, "/properties/a~1b"],
    [{ properties: { a: new Date(0) } }, "/properties/a"],
    [{ patternProperties: { "(": {} } }, "/patternProperties/("],
    [{ patternProperties: { "(a|aa)*": {} } }, "/patternProperties/(a|aa)*"],
    [{ patternProperties: { a: 7 } }, "/patternProperties/a"],
    [{ dependentRequired: { a: ["b", "b"] } }, "/dependentRequired/a"],
    [{ $defs: { a: 7 } }, "/$defs/a"],
    [{ allOf: [{}, null] }, "/allOf/1"],
    [{ prefixItems: new Array(1) }, "/prefixItems/0"],
    [{ contentSchema: { type: 7 } }, "/contentSchema/type"],
  ])("%j", (schema, pointer) => {
    expect(problemsOf(schema)).toEqual([pointer]);
  });

  it("with every other problem, none of which quotes the value", () => {
    const schema = {
      type: "secret",
      minLength: -1,
      enum: "secret",
      properties: { a: { pattern: "(secret" }, b: { pattern: "(secret|s)+" }, c: { pattern: "(secret)\\1" } },
      $dynamicRef: "#secret",
    };
    const { problems } = readDocuments([doc({ S: schema })]);
    expect(problems.map(({ kind, pointer }) => `${kind} ${pointer}`).sort()).toEqual([
      "dynamic_ref /components/schemas/S/$dynamicRef",
      "invalid_schema /components/schemas/S/enum",
      "invalid_schema /components/schemas/S/minLength",
      "invalid_schema /components/schemas/S/properties/a/pattern",
      "invalid_schema /components/schemas/S/properties/b/pattern",
      "invalid_schema /components/schemas/S/properties/c/pattern",
      "invalid_schema /components/schemas/S/type",
    ]);
    expect(JSON.stringify(problems)).not.toContain("secret");
  });
});

describe("the values of an enum", () => {
  it("can be one parsed object in several places", () => {
    const pair = [1, 2];
    const listed = [pair, { pair }];
    expect(accepts({ allOf: [{ enum: listed }, { enum: listed }, { const: pair }] }, "[1,2]")).toBe(true);
    expect(accepts({ enum: listed }, '{"pair":[1,2]}')).toBe(true);
  });

  it("can be nested deeper than the stack", () => {
    let deep: unknown = 1;
    for (let level = 0; level < 20_000; level++) {
      deep = [deep];
    }
    expect(problemsOf({ const: deep })).toEqual([]);
  });
});

describe("a schema that leads back to itself", () => {
  const self = { $ref: "#/components/schemas/S" };
  it.each<[string, Json, Json?]>([
    ["$ref", self],
    ["allOf", { allOf: [{}, self] }],
    ["anyOf", { anyOf: [self] }],
    ["oneOf", { oneOf: [self] }],
    ["not", { not: self }],
    ["if", { if: self }],
    // biome-ignore lint/suspicious/noThenProperty: "then" is a JSON Schema keyword
    ["then", { if: true, then: self }],
    ["else", { if: true, else: self }],
    ["dependentSchemas", { dependentSchemas: { a: self } }],
    ["another schema", { not: { $ref: "#/components/schemas/T" } }, { T: { allOf: [self, self] } }],
  ])("at the same value is reported once, by %s", (_, schema, others) => {
    expect(problemsOf(schema, others)).toEqual([""]);
  });

  it("is reported once for each cycle, and not where one only leads to a cycle", () => {
    const to = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const { problems } = readDocuments([doc({ A: { allOf: [to("B"), to("C")] }, B: { not: to("B") }, C: to("D"), D: to("C") })]);
    expect(problems.map(({ kind, pointer }) => `${kind} ${pointer}`).sort()).toEqual([
      "invalid_schema /components/schemas/B",
      "invalid_schema /components/schemas/C",
    ]);
  });

  it.each<[string, Json, string]>([
    ["properties", { type: "object", properties: { a: self } }, '{"a":{"a":{}}}'],
    ["items", { type: "array", items: self }, "[[[]]]"],
    ["contains", { anyOf: [{ const: 1 }, { contains: self }] }, "[[1]]"],
    ["propertyNames", { propertyNames: self }, '{"a":1}'],
    ["a branch without its condition", { else: self }, "1"],
  ])("inside the value is one to judge by, through %s", (_, schema, text) => {
    expect(accepts(schema, text)).toBe(true);
  });
});

describe("the work", () => {
  it("grows with the document and not with the paths through it", () => {
    const schemas: Json = { L0: { type: "integer" } };
    for (let level = 1; level < 2_000; level++) {
      const below = { $ref: `#/components/schemas/L${level - 1}` };
      schemas[`L${level}`] = { allOf: [below, { ...below }], properties: { a: { ...below }, b: { ...below } } };
    }
    const { problems, schemas: compiled } = readDocuments([doc(schemas)]);
    expect(problems).toEqual([]);
    expect(judge(compiled[0]?.get(schemas.L1999 as Json) as object, read("1")).valid).toBe(true);
  });

  it("does not use the stack for the nesting of schemas", () => {
    let nested: Json = { type: "string" };
    for (let level = 0; level < 20_000; level++) {
      nested = { not: nested };
    }
    expect(accepts(nested, '"a"')).toBe(true);
  });

  it("ends on parsed objects that hold themselves", () => {
    const list: Json = { type: "array" };
    list.items = list;
    expect(accepts(list, "[[]]")).toBe(true);
    const endless: Json = {};
    endless.not = endless;
    expect(problemsOf(endless)).toEqual([""]);
  });
});
