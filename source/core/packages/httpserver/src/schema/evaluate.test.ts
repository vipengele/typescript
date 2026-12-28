import { describe, expect, it, vi } from "vitest";
import { pointerOf } from "../json/pointer";
import type { JsonNode } from "../json/reader";
import { judge } from "./evaluate";
import type { Schema, SchemaObject } from "./schema";
import {
  branchingTree,
  chain,
  DEEP_JUDGEMENTS,
  decimal,
  deepJudgement,
  named,
  nestedArrays,
  nestedObjects,
  oneOfTypes,
  read,
  values,
} from "./schema.test-support";

const accepts = (schema: Schema, text: string): boolean => judge(schema, read(text)).valid;

/** The locations refused, sorted, and none for an accepted value. */
function locations(schema: Schema, text: string | JsonNode): string[] {
  const judgement = judge(schema, typeof text === "string" ? read(text) : text);
  return judgement.valid ? [] : judgement.failures.map((failure) => failure.pointer).sort();
}

const integer = oneOfTypes("integer");
const string = oneOfTypes("string");

describe("assertions", () => {
  it.each<[string, SchemaObject, string[], string[]]>([
    ["type", oneOfTypes("integer", "null"), ["1", "1.0", "10e-1", "null"], ["1.5", "true", '"1"', "[]", "{}"]],
    ["type number", oneOfTypes("number"), ["1", "1.5"], ["null"]],
    ["enum", { enum: values("1", '{"a":[]}') }, ["1.0", '{"a":[]}'], ["2", '{"a":{}}']],
    ["const", { const: values("null") }, ["null"], ["0", "false"]],
    ["multipleOf", { multipleOf: decimal("0.01") }, ["19.99", '"x"'], ["0.001"]],
    ["minimum", { minimum: decimal("1") }, ["1", '"x"'], ["0.99"]],
    ["maximum", { maximum: decimal("9007199254740993") }, ["9007199254740993"], ["9007199254740994"]],
    ["exclusiveMinimum", { exclusiveMinimum: decimal("1") }, ["1.1"], ["1"]],
    ["exclusiveMaximum", { exclusiveMaximum: decimal("1") }, ["0.9"], ["1.0"]],
    ["minLength", { minLength: 2 }, ['"ab"', "1"], ['"\u{1f600}"']],
    ["maxLength", { maxLength: 1 }, ['"\u{1f600}"', '""'], ['"ab"']],
    ["pattern", { pattern: /^a/u }, ['"ab"', "1"], ['"b"']],
    ["format", { format: (text) => text === "x" }, ['"x"', "1"], ['"y"']],
    ["minItems", { minItems: 1 }, ["[1]", "{}"], ["[]"]],
    ["maxItems", { maxItems: 1 }, ["[1]"], ["[1,2]"]],
    ["uniqueItems", { uniqueItems: true }, ['[1,"1",true,[1],[-1]]', "[]"], ["[1,1.0]", '[{"a":1,"b":2},{"b":2,"a":1}]']],
    ["uniqueItems false", { uniqueItems: false }, ["[1,1]"], []],
    ["minProperties", { minProperties: 1 }, ['{"a":1}', "[]"], ["{}"]],
    ["maxProperties", { maxProperties: 1 }, ['{"a":1}'], ['{"a":1,"b":1}']],
    ["required", { required: ["toString", "__proto__"] }, ['{"toString":1,"__proto__":1}', "[]"], ["{}", '{"toString":1}']],
    ["dependentRequired", { dependentRequired: named({ a: ["b"] }) }, ["{}", '{"b":1}', '{"a":1,"b":1}'], ['{"a":1}']],
  ])("%s", (_keyword, schema, accepted, refused) => {
    expect(accepted.filter((text) => !accepts(schema, text))).toEqual([]);
    expect(refused.map((text) => locations(schema, text))).toEqual(refused.map(() => [""]));
  });

  it("accepts every value by true and by no keyword, and none by false", () => {
    expect([accepts(true, "1"), accepts({}, "1"), accepts(false, "1")]).toEqual([true, true, false]);
  });
});

describe("applicators", () => {
  it.each<[string, SchemaObject, string[], string[]]>([
    ["$ref beside other keywords", { $ref: integer, minimum: decimal("2") }, ["2"], ["1", "2.5"]],
    ["allOf", { allOf: [integer, { minimum: decimal("2") }] }, ["2"], ["1", '"x"']],
    ["anyOf", { anyOf: [integer, string] }, ["1", '"x"'], ["null"]],
    ["oneOf", { oneOf: [integer, { minimum: decimal("2") }] }, ["1", "2.5"], ["2", "1.5"]],
    ["not", { not: integer }, ["1.5"], ["1"]],
    ["if and then", { conditional: { test: integer, whenValid: { minimum: decimal("2") } } }, ["2", "1.5"], ["1"]],
    ["if and else", { conditional: { test: integer, whenInvalid: string } }, ["2", '"x"'], ["1.5"]],
    ["contains", { contains: { schema: integer, min: 1, max: Number.POSITIVE_INFINITY } }, ['["x",1]', "{}"], ["[]", '["x"]']],
    ["minContains and maxContains", { contains: { schema: integer, min: 2, max: 3 } }, ["[1,2]", "[1,2,3]"], ["[1]", "[1,2,3,4]"]],
    ["minContains 0", { contains: { schema: integer, min: 0, max: 1 } }, ["[]", '["x"]'], ["[1,2]"]],
    ["dependentSchemas", { dependentSchemas: named({ a: { required: ["b"] } }) }, ["{}", '{"a":1,"b":1}'], ['{"a":1}']],
  ])("%s", (_keyword, schema, accepted, refused) => {
    expect(accepted.filter((text) => !accepts(schema, text))).toEqual([]);
    expect(refused.map((text) => locations(schema, text))).toEqual(refused.map(() => [""]));
  });

  it("applies prefixItems by position and items to the rest", () => {
    const schema: Schema = { prefixItems: [string, integer], items: false };

    expect(locations(schema, '["a"]')).toEqual([]);
    expect(locations(schema, '[1,"a",1]')).toEqual(["/0", "/1", "/2"]);
  });

  it("applies additionalProperties to what neither properties nor patternProperties name", () => {
    const schema: Schema = {
      properties: named({ a: integer, ax: integer }),
      patternProperties: [{ pattern: /x$/u, schema: string }],
      additionalProperties: false,
    };

    expect(locations(schema, '{"a":1,"x":"s"}')).toEqual([]);
    expect(locations(schema, '{"a":"s","ax":1,"x":1,"b":1}')).toEqual(["/a", "/ax", "/b", "/x"]);
  });

  it("does not take the name of a prototype's member for a declared one", () => {
    const schema: Schema = { properties: named({ a: true }), additionalProperties: false };

    expect(locations(schema, '{"a":1,"__proto__":1,"constructor":1,"toString":1}')).toEqual(["/__proto__", "/constructor", "/toString"]);
  });

  it("reports a name that propertyNames refuses at the property, once with its value", () => {
    const names: SchemaObject = { maxLength: 1 };

    expect(locations({ propertyNames: names }, '{"a":1,"bb":1}')).toEqual(["/bb"]);
    expect(locations({ propertyNames: names, properties: named({ bb: false }) }, '{"bb":1}')).toEqual(["/bb"]);
    expect(locations({ allOf: [{ propertyNames: names }, { propertyNames: names }] }, '{"bb":1}')).toEqual(["/bb"]);
  });
});

describe("unevaluated properties and items", () => {
  const a: SchemaObject = { properties: named({ a: integer }) };
  const b: SchemaObject = { properties: named({ b: integer }) };
  const closed = (schema: SchemaObject): SchemaObject => ({ ...schema, unevaluatedProperties: false });
  const closedList = (schema: SchemaObject): SchemaObject => ({ ...schema, unevaluatedItems: false });

  it.each<[string, SchemaObject, string, string[]]>([
    ["own properties", closed(a), '{"a":1,"b":1}', ["/b"]],
    ["a pattern", closed({ patternProperties: [{ pattern: /^a/u, schema: true }] }), '{"a":1,"b":1}', ["/b"]],
    ["additionalProperties", closed({ additionalProperties: true }), '{"a":1}', []],
    [
      "every in-place subschema",
      closed({ $ref: a, allOf: [b], dependentSchemas: named({ a: { properties: named({ c: true }) } }) }),
      '{"a":1,"b":1,"c":1,"d":1}',
      ["/d"],
    ],
    ["each branch of anyOf that accepts", closed({ anyOf: [a, b, { ...b, required: ["z"] }] }), '{"a":1,"b":1,"c":1}', ["/c"]],
    ["no branch of anyOf that refuses", closed({ anyOf: [a, { ...b, required: ["z"] }] }), '{"a":1,"b":1}', ["/b"]],
    ["the branch of oneOf that accepts", closed({ oneOf: [a, { ...b, required: ["z"] }] }), '{"a":1,"b":1}', ["/b"]],
    ["nothing below not", closed({ not: { not: a } }), '{"a":1}', ["/a"]],
    ["if without then and else", closed({ conditional: { test: a } }), '{"a":1,"b":1}', ["/b"]],
    ["if and then", closed({ conditional: { test: a, whenValid: b } }), '{"a":1,"b":1}', []],
    ["else without if", closed({ conditional: { test: { ...a, required: ["z"] }, whenInvalid: b } }), '{"a":1,"b":1}', ["/a"]],
    ["a subschema that evaluated the rest", closed({ allOf: [{ unevaluatedProperties: true }] }), '{"a":1}', []],
    ["no cousin", { allOf: [a, closed({})] }, '{"a":1}', ["/a"]],
    ["no nested value", closed({ properties: named({ n: a }) }), '{"n":{"a":1},"a":1}', ["/a"]],
    ["prefixItems", closedList({ prefixItems: [true] }), "[1,2]", ["/1"]],
    ["items", closedList({ allOf: [{ items: true }] }), "[1,2]", []],
    ["the items that contains matches", closedList({ contains: { schema: string, min: 0, max: 9 } }), '["x",2]', ["/1"]],
    [
      "the items of several subschemas",
      closedList({ allOf: [{ prefixItems: [true] }, { contains: { schema: string, min: 1, max: 9 } }] }),
      '[1,2,"x"]',
      ["/1"],
    ],
  ])("sees %s", (_name, schema, text, expected) => {
    expect(locations(schema, text)).toEqual(expected);
  });

  it("applies a schema to what is left", () => {
    expect(locations({ ...a, unevaluatedProperties: string }, '{"a":1,"b":"s","c":1}')).toEqual(["/c"]);
    expect(locations({ prefixItems: [true], unevaluatedItems: string }, '[1,"s",1]')).toEqual(["/2"]);
  });

  it("does not report as undeclared what a refusing subschema declares", () => {
    const schema = closed({ allOf: [{ properties: named({ a: integer, b: integer }) }] });

    expect(locations(schema, '{"a":"s","b":1}')).toEqual(["/a"]);
    expect(locations(closed({ anyOf: [{ ...a, required: ["z"] }] }), '{"a":1}')).toEqual([""]);
    expect(locations(closed({ oneOf: [{ ...a, required: ["z"] }] }), '{"a":1}')).toEqual([""]);
  });

  it("judges a schema shared by two parents apart from what each parent evaluates beside it", () => {
    const shared = closed({ $ref: a });
    const sharedList = closedList({ prefixItems: [true] });

    // `b` is evaluated beside the shared schema, and by the parent of the reference alone.
    expect(locations({ allOf: [{ allOf: [b, shared] }, { $ref: shared }] }, '{"a":1,"b":1}')).toEqual(["/b"]);
    expect(locations({ allOf: [{ allOf: [{ items: true }, sharedList] }, sharedList] }, "[1,2]")).toEqual(["/1"]);
    expect(locations({ anyOf: [closed({ allOf: [a, b] }), closed({ $ref: a })] }, '{"a":1,"b":1}')).toEqual([]);
    expect(locations({ allOf: [closed({ allOf: [a, b] }), closed({ $ref: a })] }, '{"a":1,"b":1}')).toEqual(["/b"]);
  });
});

describe("failures", () => {
  it("lists several at once, a missing property at its object and an undeclared one at itself", () => {
    const owner: Schema = { required: ["id"], properties: named({ id: integer }), additionalProperties: false };
    const pet: Schema = { required: ["name"], properties: named({ name: string, owner, "a/b": integer }), additionalProperties: false };

    expect(locations(pet, '{"owner":{"id":"one"},"nick":"n","a/b":"x"}')).toEqual(["", "/a~1b", "/nick", "/owner/id"]);
    expect(locations(pet, '{"name":"Rex","owner":{"nick":"n"}}')).toEqual(["/owner", "/owner/nick"]);
  });

  it("reports anyOf, oneOf, not and contains at the value itself alone", () => {
    const inner: Schema = { properties: named({ a: string }) };

    expect(locations({ anyOf: [inner, inner] }, '{"a":1}')).toEqual([""]);
    expect(locations({ oneOf: [inner, inner] }, '{"a":1}')).toEqual([""]);
    expect(locations({ not: { not: inner } }, '{"a":1}')).toEqual([""]);
    expect(locations({ contains: { schema: inner, min: 1, max: 1 } }, '[{"a":1}]')).toEqual([""]);
  });

  it("quotes the schema and nothing of the value", () => {
    const schema: Schema = { required: ["id"], additionalProperties: false, propertyNames: { enum: values('"id"') } };

    expect(judge(schema, read('{"secret name":"secret value"}'))).toEqual({
      valid: false,
      failures: [
        { pointer: "", message: 'lacks the property "id"' },
        { pointer: "/secret name", message: "is not allowed" },
      ],
    });
  });

  it("lists 100 at most", () => {
    const text = `[${Array(5000).fill('"x"').join()}]`;

    expect(new Set(locations({ items: integer }, text)).size).toBe(100);
  });

  it("lists locations that shorten to one pointer once", () => {
    const list: SchemaObject = {};
    list.items = { conditional: { test: oneOfTypes("array"), whenValid: list, whenInvalid: string } };
    // With a pointer of 1022 bytes to the array, that of an item fits up to the index 9.
    const name = "n".repeat(1021);
    const text = `{"${name}":[${Array(50).fill("1").join()},[[1]]]}`;

    expect(locations({ properties: named({ [name]: list }) }, text)).toEqual([
      `/${name}`,
      ...Array.from({ length: 10 }, (_, index) => `/${name}/${index}`),
    ]);
  });

  it("names the locations that pointerOf does", () => {
    const names = ["a", "/~", "\u{1f600}é", "n".repeat(300), "\ud800"];
    let text = "1";
    for (let level = 0; level < 12; level++) {
      text = `{${names.map((name, index) => `${JSON.stringify(name)}:${index === level % names.length ? text : `[${level}]`}`).join()}}`;
    }
    const root = read(text);
    const numbers: JsonNode[] = [];
    const nodes: JsonNode[] = [root];
    for (const node of nodes) {
      if (node.kind === "object") {
        nodes.push(...node.members.values());
      } else if (node.kind === "array") {
        nodes.push(...node.items);
      } else {
        numbers.push(node);
      }
    }
    const any: SchemaObject = { not: oneOfTypes("number") };
    any.additionalProperties = any;
    any.items = any;

    expect(locations(any, root)).toEqual([...new Set(numbers.map(pointerOf))].sort());
  });
});

describe("the bound on work", () => {
  it("lists only the outermost value when both branches of anyOf refuse at every level", () => {
    const any: SchemaObject = {};
    const branch = (name: string): Schema => ({ required: [name], properties: named({ child: any }) });
    any.type = new Set(["object"]);
    any.anyOf = [branch("a"), branch("b")];
    const level = '{"a":1,"b":1,"child":';

    expect(locations(any, `${level.repeat(1000)}5${"}".repeat(1000)}`)).toEqual([""]);
    expect(locations(any, `${level.repeat(1000)}{"b":1}${"}".repeat(1000)}`)).toEqual([]);
  });

  it("lists the innermost value that two branches of allOf lead to at every level", () => {
    const all: SchemaObject = { type: new Set(["object"]) };
    all.allOf = [{ properties: named({ child: all }) }, { properties: named({ child: all }) }];

    expect(locations(all, nestedObjects("5", 99))).toEqual(["/child".repeat(99)]);
    // 170 names of 6 bytes fit in 1024.
    expect(locations(all, nestedObjects("5"))).toEqual(["/child".repeat(170)]);
  });

  it("judges a value by a schema once, however many branches lead there", () => {
    const calls = (levels: number): number => {
      let count = 0;
      const leaf: SchemaObject = {
        format: () => {
          count++;
          return true;
        },
      };
      const tree: SchemaObject = {};
      const step = (): Schema => ({ properties: named({ child: tree, name: leaf }) });
      tree.allOf = [step(), step(), { anyOf: [step(), step()] }];
      tree.unevaluatedProperties = false;
      expect(accepts(tree, `${'{"name":"x","child":'.repeat(levels)}{}${"}".repeat(levels)}`)).toBe(true);
      return count;
    };

    expect([calls(10), calls(1000)]).toEqual([10, 1000]);
  });

  it("gives a string over maxLength to neither the pattern nor the format", () => {
    const pattern = /.*x.*x.*y/u;
    const test = vi.spyOn(pattern, "test");
    const format = vi.fn(() => true);

    expect(judge({ maxLength: 64, pattern, format }, read(`"${"x".repeat(100)}"`))).toEqual({
      valid: false,
      failures: [{ pointer: "", message: 'does not satisfy "maxLength"' }],
    });
    expect(test).not.toHaveBeenCalled();
    expect(format).not.toHaveBeenCalled();
  });

  it("does not go through the properties of a schema for each small object", () => {
    let reads = 0;
    class Counted extends Map<string, Schema> {
      override get(name: string): Schema | undefined {
        reads++;
        return super.get(name);
      }
      override [Symbol.iterator](): never {
        throw new Error("the properties of the schema are gone through");
      }
    }
    const properties = new Counted();
    properties.set("a", integer);

    expect(accepts({ items: { properties } }, `[${Array(100).fill('{"a":1}').join()}]`)).toBe(true);
    // Once to ask for the verdict on the member, and once to use it.
    expect(reads).toBe(200);
  });

  it.each(Object.entries(DEEP_JUDGEMENTS))(
    "judges values nested 1000 levels without a stack that grows with them: %s",
    (name, expected) => {
      expect(deepJudgement(name)).toEqual(expected);
    },
  );

  it("finds one location for many failures past the length of a pointer", () => {
    const list: SchemaObject = {};
    list.items = { conditional: { test: oneOfTypes("array"), whenValid: list, whenInvalid: string } };

    const value = read(nestedArrays(Array(10_000).fill("1").join()));
    const encode = vi.spyOn(TextEncoder.prototype, "encode");

    expect(locations(list, value)).toEqual(["/0".repeat(512)]);
    // The tokens of the one location are encoded to find it and to write it, not once for each failure.
    expect(encode.mock.calls.length).toBeLessThan(2_000);
    encode.mockRestore();
  });

  it("judges a long chain of subschemas on a value with many members", () => {
    // Copying at each member what is evaluated so far takes the square of the members, times the links.
    const text = `{${Array.from({ length: 4000 }, (_, index) => `"m${index}":1`).join()}}`;
    const every: Schema = { patternProperties: [{ pattern: /^m/u, schema: integer }] };

    expect(accepts({ $ref: chain(every, 40), unevaluatedProperties: false }, text)).toBe(true);
    expect(accepts(branchingTree(integer), nestedObjects("1.5", 50))).toBe(false);
  });
});
