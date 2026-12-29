import { describe, expect, it } from "vitest";
import { readOperation } from "./parameters.test-support";

const schemaAt = "/paths/~1a/get/parameters/0/schema";
const problemsOf = (...args: Parameters<typeof readOperation>) =>
  readOperation(...args).problems.map(({ kind, pointer }) => `${kind} ${pointer}`);
const inQuery = (schema: unknown, schemas = {}) => problemsOf([{ name: "q", in: "query", schema }], schemas);

const arrayOf = (items: unknown) => ({ type: "array", items });
const times = <T>(count: number, make: (index: number) => T): T[] => Array.from({ length: count }, (_, index) => make(index));

describe("a serialisation", () => {
  it.each(["matrix", "label", "form", "spaceDelimited", "pipeDelimited", "deepObject", "constructor"])(
    "of the style %s is refused in a header",
    (style) => {
      expect(problemsOf([{ name: "X-A", in: "header", style, schema: {} }])).toEqual([
        "unsupported_style /paths/~1a/get/parameters/0/style",
      ]);
    },
  );

  it.each(["simple", "spaceDelimited", "pipeDelimited", "deepObject"])("of the style %s is refused in the query and a cookie", (style) => {
    expect(
      problemsOf([
        { name: "q", in: "query", style, schema: {} },
        { name: "c", in: "cookie", style, schema: {} },
      ]),
    ).toEqual(["unsupported_style /paths/~1a/get/parameters/0/style", "unsupported_style /paths/~1a/get/parameters/1/style"]);
  });

  it("by a media type is refused", () => {
    expect(problemsOf([{ name: "q", in: "query", content: { "application/json": {} } }])).toEqual([
      "unsupported_style /paths/~1a/get/parameters/0/content",
    ]);
  });

  it("of an array in a cookie is refused unless explode is false", () => {
    const cookie = { name: "c", in: "cookie", schema: arrayOf({}) };
    expect(problemsOf([cookie])).toEqual(["unsupported_style /paths/~1a/get/parameters/0"]);
    expect(problemsOf([{ ...cookie, explode: false }])).toEqual([]);
    expect(problemsOf([{ ...cookie, schema: {} }])).toEqual([]);
  });

  it("is judged in a document with a schema that does not compile", () => {
    expect(
      problemsOf([
        { name: "p", in: "query", schema: { type: "none" } },
        { name: "q", in: "query", style: "deepObject", schema: {} },
      ]),
    ).toEqual(["invalid_schema /paths/~1a/get/parameters/0/schema/type", "unsupported_style /paths/~1a/get/parameters/1/style"]);
  });
});

describe("a schema that no text converts to", () => {
  it.each<[string, unknown]>([
    ["an object by its type", { type: "object" }],
    ["an object or null", { type: ["object", "null"] }],
    ["an object by its enum", { enum: [{ a: 1 }] }],
    ["an object by its const", { const: {} }],
    ["an object through a reference and branches", { $ref: "#/components/schemas/O" }],
    ["an object by every branch", { anyOf: [{ type: "object" }, { type: "null" }] }],
    ["an object by what the type and the branches share", { type: ["string", "object"], oneOf: [{ type: ["object", "integer"] }] }],
  ])("is refused: %s", (_, schema) => {
    expect(inQuery(schema, { O: { allOf: [{ type: "object" }] } })).toEqual([`unsupported_style ${schemaAt}`]);
  });

  it.each<[string, unknown]>([
    ["a string beside an object", { type: ["object", "string"] }],
    ["an integer beside an object", { anyOf: [{ type: "object" }, { type: "integer" }] }],
    ["a boolean of an enum", { enum: [{}, true] }],
    ["nothing", false],
    ["anything", true],
    ["contradictory types", { allOf: [{ type: "object" }, { type: "string" }] }],
  ])("is not one that allows %s", (_, schema) => {
    expect(inQuery(schema)).toEqual([]);
  });
});

describe("the arrays to try", () => {
  const consts = (count: number) => times(count, (index) => arrayOf({ const: index }));

  it("are at most 16", () => {
    expect(inQuery({ anyOf: consts(16) })).toEqual([]);
    expect(inQuery({ anyOf: consts(17) })).toEqual([`unsupported_style ${schemaAt}`]);
    expect(inQuery({ oneOf: consts(17) })).toEqual([`unsupported_style ${schemaAt}`]);
    expect(inQuery({ anyOf: [{ anyOf: consts(17) }, {}], oneOf: [{}] })).toEqual([`unsupported_style ${schemaAt}`]);
  });

  it("are counted for each combination of the branches that apply together", () => {
    const [a, b, c, d, e] = consts(5);
    expect(inQuery({ anyOf: consts(4), oneOf: [a, b, c, d] })).toEqual([]);
    expect(inQuery({ anyOf: consts(4), oneOf: [{}, a, e] })).toEqual([]);
    const others = times(5, (index) => arrayOf({ const: index }));
    expect(inQuery({ anyOf: consts(4), oneOf: others })).toEqual([`unsupported_style ${schemaAt}`]);
  });

  it("are not counted twice where their items have the same schemas", () => {
    const item = { $ref: "#/components/schemas/I" };
    const schemas = { I: { type: "string" }, J: { $ref: "#/components/schemas/I" } };
    const same = [
      arrayOf(item),
      arrayOf({ $ref: "#/components/schemas/J", description: "d" }),
      { type: "array", prefixItems: [item], items: item },
      { allOf: [arrayOf(item), arrayOf(true)] },
    ];
    expect(inQuery({ anyOf: [...consts(15), ...same] }, schemas)).toEqual([]);
    expect(inQuery({ anyOf: [...consts(15), ...same, { type: "array", prefixItems: [item] }] }, schemas)).toEqual([
      `unsupported_style ${schemaAt}`,
    ]);
  });

  it("are not counted for branches that allow no array", () => {
    const others = [{ type: "string" }, { const: "all" }, { enum: [1, null] }, false];
    expect(inQuery({ anyOf: [...consts(16), ...others] })).toEqual([]);
    expect(inQuery({ allOf: [{ type: "string" }, { anyOf: consts(17) }] })).toEqual([]);
  });

  it("are not counted for a schema that names no array", () => {
    expect(inQuery({ anyOf: times(17, (index) => ({ items: { const: index } })) })).toEqual([]);
  });

  it("are counted without following every path through branches that lead to one schema", () => {
    const schemas: Record<string, unknown> = { S0: arrayOf({ type: "integer" }) };
    for (let level = 1; level <= 60; level++) {
      const below = { $ref: `#/components/schemas/S${level - 1}` };
      schemas[`S${level}`] = { allOf: [below, below], anyOf: [below, below], oneOf: [below, {}] };
    }
    expect(inQuery({ $ref: "#/components/schemas/S60" }, schemas)).toEqual([]);

    const doubling = { allOf: times(60, () => ({ anyOf: [arrayOf({ const: 1 }), arrayOf({ const: 2 })] })) };
    expect(inQuery(doubling)).toEqual([`unsupported_style ${schemaAt}`]);
  });

  it("are found in schemas nested deeper than the stack and in one that holds itself", () => {
    let nested: unknown = arrayOf({});
    for (let depth = 0; depth < 8_000; depth++) {
      nested = depth % 2 === 0 ? { anyOf: [nested] } : { allOf: [nested] };
    }
    expect(inQuery(nested)).toEqual([]);
    expect(inQuery({ $ref: "#/components/schemas/T" }, { T: arrayOf({ $ref: "#/components/schemas/T" }) })).toEqual([]);
  });
});
