import { describe, expect, it, vi } from "vitest";
import { readParameters } from "./index";
import { readerOf, readOperation } from "./parameters.test-support";

const REFUSED = Symbol("refused");

/** What the text of a query parameter `v` converts to by the schema. Several texts are given one after another. */
function valueBy(schema: unknown, ...texts: string[]): unknown {
  const query = texts.map((text) => `v=${encodeURIComponent(text)}`).join("&");
  const { values, failures } = readerOf([{ name: "v", in: "query", schema }])({ query });
  return failures.length > 0 ? REFUSED : values.query.v;
}

const type = (...types: string[]) => ({ type: types });
const arrayOf = (items: unknown) => ({ type: "array", items });

const LONG = `1.${"0".repeat(1000)}`;

describe("the reading of a text", () => {
  it.each<[string, unknown, string, unknown]>([
    ["is the number before the string where both are named", type("string", "integer"), "10", 10],
    ["is the boolean before the string where both are named", type("string", "boolean"), "true", true],
    ["is the named string before a number that is implied", { anyOf: [{ const: 10 }, { type: "string" }] }, "10", "10"],
    ["is the implied number before a string that is implied", { enum: ["10", 10] }, "10", 10],
    ["is the implied boolean before a string that is implied", { enum: ["false", false] }, "false", false],
    ["is the implied string where the implied number is refused", { anyOf: [{ const: "10" }, { minimum: 20 }] }, "10", "10"],
    ["is the string where another type is named", { anyOf: [{ type: "boolean" }, { maxLength: 3 }] }, "10", "10"],
    ["is the string where a type is named and the number is refused", { type: ["null", "integer", "string"], maximum: 5 }, "10", "10"],
    ["is the string where nothing is named or implied", {}, "10", "10"],
    ["is the string where the schema is true", true, "true", "true"],
    ["is not the string where an implied number is refused", { maximum: 5 }, "10", REFUSED],
    ["is the string that is no number under a numeric keyword", { maximum: 5 }, "ten", "ten"],
    ["is the string for null", type("null", "string"), "null", "null"],
    ["is never null", type("null", "boolean"), "null", REFUSED],
  ])("%s", (_, schema, text, value) => {
    expect(valueBy(schema, text)).toEqual(value);
  });

  it.each<[string, unknown]>([
    ["$ref", { $ref: "#/components/schemas/N" }],
    ["allOf", { allOf: [{}, { type: "integer" }] }],
    ["anyOf", { anyOf: [{ type: "integer" }, { type: "null" }] }],
    ["oneOf", { oneOf: [{ type: "null" }, { type: "integer" }] }],
    ["all of them nested", { allOf: [{ anyOf: [{ oneOf: [{ $ref: "#/components/schemas/N" }] }] }] }],
  ])("is by the types named through %s", (_, schema) => {
    const read = readerOf([{ name: "v", in: "query", schema }], { N: { type: "integer" } });
    expect(read({ query: "v=10" }).values.query).toEqual({ v: 10 });
  });

  it.each(["not", "if", "then", "else"])("is not by a type under %s", (keyword) => {
    const rest = keyword === "then" || keyword === "else" ? { if: {} } : {};
    expect(valueBy({ ...rest, [keyword]: { type: "null" }, enum: ["10"] }, "10")).toBe(keyword === "then" ? REFUSED : "10");
  });

  it.each([{ multipleOf: 5 }, { minimum: 1 }, { maximum: 20 }, { exclusiveMinimum: 1 }, { exclusiveMaximum: 20 }])(
    "is the number that %j implies",
    (schema) => {
      expect(valueBy(schema, "10")).toBe(10);
    },
  );

  it.each([" 10", "10 ", "010", "+10", ".5", "5.", "0x10", "1e", "NaN", "Infinity", ""])("is no number for %j", (text) => {
    expect(valueBy(type("number", "string"), text)).toBe(text);
  });

  it.each([" true", "True", "TRUE", "1"])("is no boolean for %j", (text) => {
    expect(valueBy(type("boolean", "string"), text)).toBe(text);
  });

  it.each([
    ["-1.5e1", -15],
    ["10.0", 10],
    ["1E2", 100],
  ])("is the integer for %s, which has no fraction", (text, value) => {
    expect(valueBy(type("integer"), text)).toBe(value);
  });
});

describe("an integer outside the signed 64-bit range", () => {
  const far = "1e19";

  it("is a number where number is named", () => {
    expect(valueBy(type("number"), far)).toBe(1e19);
    expect(valueBy(type("number", "integer"), far)).toBe(1e19);
  });

  it("is a number where number is implied and integer is not named", () => {
    expect(valueBy({ minimum: 5 }, far)).toBe(1e19);
    expect(valueBy({ anyOf: [{ minimum: 5 }, { const: 1 }] }, far)).toBe(1e19);
    expect(valueBy({ const: 1e19 }, far)).toBe(1e19);
  });

  it("is refused where integer is named, implied or neither", () => {
    expect(valueBy(type("integer"), far)).toBe(REFUSED);
    expect(valueBy({ type: "integer", minimum: 5 }, far)).toBe(REFUSED);
    expect(valueBy({ anyOf: [{ enum: [1, 2] }, { maxLength: 9 }] }, far)).toBe(REFUSED);
    expect(valueBy({ anyOf: [{ type: "integer" }, { minimum: 5 }, {}] }, far)).toBe(REFUSED);
    expect(valueBy({}, far)).toBe(REFUSED);
  });

  it("is a string where one is named or implied", () => {
    expect(valueBy(type("integer", "string"), far)).toBe(far);
    expect(valueBy({ anyOf: [{ type: "integer" }, { const: far }] }, far)).toBe(far);
  });

  it("starts right past the largest and the smallest integer", () => {
    const limit = 2n ** 63n;
    // With an exponent, as a number of digits alone that JavaScript would round is refused before its range counts.
    const written = (magnitude: bigint) => `${magnitude / 10n}.${magnitude % 10n}e1`;
    expect(valueBy(type("integer"), `-${limit}`)).toBe(-(2 ** 63));
    expect(valueBy(type("integer"), written(limit - 1n))).toBe(2 ** 63);
    expect(valueBy(type("integer"), written(limit))).toBe(REFUSED);
    expect(valueBy(type("integer"), `-${written(limit + 1n)}`)).toBe(REFUSED);
    expect(valueBy(type("number"), `${limit}`)).toBe(2 ** 63);
  });

  it("is what a number of more than 1000 characters counts as", () => {
    expect(valueBy(type("integer"), LONG.slice(0, 1000))).toBe(1);
    expect(valueBy(type("integer"), LONG)).toBe(REFUSED);
    expect(valueBy(type("number"), LONG)).toBe(1);
    expect(valueBy({ minimum: 0 }, LONG)).toBe(1);
  });

  it("is what a number with an exponent of more than three digits counts as", () => {
    expect(valueBy(type("integer"), "1e001")).toBe(10);
    expect(valueBy(type("integer"), "1e0001")).toBe(REFUSED);
    expect(valueBy({}, "1.5e+0000")).toBe(REFUSED);
    expect(valueBy({ maximum: 2 }, "1.5e+0000")).toBe(1.5);
  });
});

describe("a number that rounds to an integer", () => {
  const nearly = "10.00000000000000000001";
  const withInteger = [{ anyOf: [{ const: 7 }, { minimum: 5 }] }, { anyOf: [{ type: "integer", maximum: 7 }, { minimum: 5 }] }];

  it.each(withInteger)("is no implied number by %j", (schema) => {
    expect(valueBy(schema, "10.5")).toBe(10.5);
    // Without another reading it is the string.
    expect(valueBy(schema, nearly)).toBe(nearly);
  });

  it("is an implied number where no integer is named or implied", () => {
    expect(valueBy({ minimum: 5 }, nearly)).toBe(10);
  });

  it("is a named number", () => {
    expect(valueBy({ type: ["integer", "number"] }, nearly)).toBe(10);
  });

  it("is no implied number either when it is that long", () => {
    expect(valueBy({ anyOf: [{ const: 7 }, { minimum: 1 }] }, LONG)).toBe(REFUSED);
    expect(valueBy({ anyOf: [{ const: 7 }, { minimum: 1 }] }, "1.5e0000")).toBe(1.5);
  });
});

describe("a number with a fraction or an exponent that JavaScript rounds", () => {
  it("is refused where its rounded value no longer satisfies the schema", () => {
    expect(valueBy({ type: "number", exclusiveMinimum: 0 }, "1e-400")).toBe(REFUSED);
    expect(valueBy({ type: "number", exclusiveMaximum: 1 }, "0.99999999999999999999")).toBe(REFUSED);
    expect(valueBy({ exclusiveMinimum: 0 }, "1e-400")).toBe(REFUSED);
  });

  it("is the number where the schema accepts both", () => {
    expect(valueBy({ type: "number", minimum: 0 }, "1e-400")).toBe(0);
    expect(valueBy(arrayOf({ type: "number" }), "0.10000000000000000001", "2")).toEqual([0.1, 2]);
  });

  it("is the string where the schema refuses the rounded number and names a string", () => {
    const schema = { type: ["number", "string"], exclusiveMinimum: 0 };
    expect(valueBy(schema, "1e-400")).toBe("1e-400");
    expect(valueBy(arrayOf(schema), "1e-400", "2")).toEqual(["1e-400", 2]);
  });

  it("is a duplicate of an item that rounds to the same number", () => {
    expect(valueBy({ ...arrayOf({ type: "number" }), uniqueItems: true }, "0.1", "0.10000000000000000001")).toBe(REFUSED);
  });
});

describe("a whole number that JavaScript would round", () => {
  const inexact = "9007199254740993";

  it("is the string where the schema lets it be one", () => {
    expect(valueBy(type("integer", "string"), inexact)).toBe(inexact);
    expect(valueBy({ anyOf: [{ minimum: 5 }, { const: inexact }] }, inexact)).toBe(inexact);
    expect(valueBy({}, inexact)).toBe(inexact);
  });

  it("is refused elsewhere", () => {
    expect(valueBy(type("integer"), inexact)).toBe(REFUSED);
    expect(valueBy(type("number"), `${2n ** 64n + 1n}`)).toBe(REFUSED);
    expect(valueBy({ minimum: 5 }, inexact)).toBe(REFUSED);
  });

  it("is one too large to be finite too, however it is written", () => {
    expect(valueBy(type("number"), "1e400")).toBe(REFUSED);
    expect(valueBy({ minimum: 5 }, "1e400")).toBe(REFUSED);
    expect(valueBy({ minimum: 5 }, "1e300")).toBe(1e300);
    expect(valueBy(type("number", "string"), "1e400")).toBe("1e400");
  });

  it("is no number where it is an item either", () => {
    expect(valueBy(arrayOf({ minimum: 5 }), "6", inexact)).toBe(REFUSED);
    expect(valueBy(arrayOf(type("integer", "string")), "6", inexact)).toEqual([6, inexact]);
  });
});

describe("an array", () => {
  it("is what a schema that names one gives for a single text", () => {
    expect(valueBy(arrayOf({ type: "integer" }), "1")).toEqual([1]);
  });

  it("is not what a schema that only implies one gives", () => {
    expect(valueBy({ enum: [["a"]] }, "a")).toBe(REFUSED);
    expect(valueBy({ items: { type: "integer" } }, "1")).toBe("1");
  });

  it("is not tried where every choice of branches rules it out", () => {
    const schema = { anyOf: [{ type: "array" }, { type: "string" }], type: "string" };
    expect(valueBy(schema, "a,b")).toBe("a,b");
  });

  it("has each item read by every schema that applies at its position", () => {
    const schema = {
      type: "array",
      prefixItems: [{ type: "string" }],
      items: { type: "boolean" },
      allOf: [{ prefixItems: [true, { type: "boolean" }], items: { type: ["integer", "boolean"] } }],
    };
    expect(valueBy(schema, "1", "true", "false")).toEqual(["1", true, false]);
    expect(valueBy(schema, "1", "true", "2")).toBe(REFUSED);
  });

  it("has an item no schema applies to read as a string", () => {
    expect(valueBy({ type: "array", prefixItems: [{ type: "integer" }] }, "1", "2")).toEqual([1, "2"]);
  });

  it("has the first reading of an item that its position accepts", () => {
    expect(valueBy(arrayOf({ type: ["integer", "string"], maximum: 5 }), "5", "6")).toEqual([5, "6"]);
  });

  it("has the first reading of an item whose position accepts none, and is judged with it", () => {
    // The second branch gives no type for the item, and the first is refused with the number 10.
    const items = { type: ["integer", "string"], maximum: 5, maxLength: 1 };
    expect(valueBy({ type: "array", anyOf: [{ items }, { contains: { const: 10 } }] }, "10")).toEqual([10]);
  });

  it("is judged as a whole", () => {
    expect(valueBy({ ...arrayOf({ type: "integer" }), maxItems: 2 }, "1", "2", "3")).toBe(REFUSED);
  });

  it("is the first accepted, in the order of the branches", () => {
    const [integers, strings] = [arrayOf({ type: "integer" }), arrayOf({ type: "string" })];
    expect(valueBy({ anyOf: [integers, strings] }, "1", "2")).toEqual([1, 2]);
    expect(valueBy({ anyOf: [strings, integers] }, "1", "2")).toEqual(["1", "2"]);
    expect(valueBy({ anyOf: [integers, strings] }, "1", "a")).toEqual(["1", "a"]);
    expect(valueBy({ oneOf: [{ ...integers, maxItems: 1 }, strings] }, "1", "2")).toEqual(["1", "2"]);
  });

  it("is tried for each combination of branches that apply together", () => {
    const schema = {
      type: "array",
      anyOf: [{ prefixItems: [{ type: "integer" }] }, { prefixItems: [{ type: "boolean" }] }],
      oneOf: [{ prefixItems: [true, { type: "integer" }] }, { prefixItems: [true, { type: "boolean" }] }],
    };
    expect(valueBy(schema, "1", "true")).toEqual([1, true]);
    expect(valueBy(schema, "true", "1")).toEqual([true, 1]);
    expect(valueBy(schema, "a", "1")).toBe(REFUSED);
  });

  it("is passed over for a choice that an item has no reading for", () => {
    expect(valueBy({ anyOf: [arrayOf({ minimum: 5 }), arrayOf({ type: "string" })] }, "9007199254740993")).toEqual(["9007199254740993"]);
  });

  it("gives way to the text of a single item where none is accepted", () => {
    const schema = { anyOf: [{ ...arrayOf({}), minItems: 2 }, { type: "integer" }] };
    expect(valueBy(schema, "1")).toBe(1);
    expect(valueBy(schema, "1", "2")).toEqual(["1", "2"]);
  });

  it("does not give way to a text with a comma in it", () => {
    const schema = { anyOf: [arrayOf({ type: "integer" }), { type: "string" }] };
    expect(valueBy(schema, "ab")).toBe("ab");
    expect(valueBy(schema, "a,b")).toBe(REFUSED);
  });

  it("is refused where only another reading of an item than the first accepted would do", () => {
    const either = arrayOf({ type: ["integer", "string"] });
    expect(valueBy({ ...either, uniqueItems: true }, "1", "1.0")).toBe(REFUSED);
    expect(valueBy({ ...either, contains: { type: "string" } }, "1")).toBe(REFUSED);
    expect(valueBy({ ...either, not: { contains: { type: "integer" } } }, "1")).toBe(REFUSED);
    expect(valueBy({ ...either, enum: [["1"]] }, "1")).toBe(REFUSED);
  });

  it.each<[string, unknown]>([
    ["contains", { type: "array", contains: { type: "integer" } }],
    ["an enum of arrays", { type: "array", enum: [[1]] }],
    ["a const of an array", { type: "array", const: [1] }],
    // biome-ignore lint/suspicious/noThenProperty: "then" is a JSON Schema keyword
    ["then", { type: "array", if: true, then: { items: { type: "integer" } } }],
    ["else", { type: "array", if: false, else: { items: { type: "integer" } } }],
    ["not", { type: "array", not: { items: { type: "string" } } }],
    ["unevaluatedItems", { type: "array", unevaluatedItems: { type: "integer" } }],
  ])("is refused where the type of an item is given only by %s", (_, schema) => {
    expect(valueBy(schema, "1")).toBe(REFUSED);
  });
});

describe("an array over the maxItems of its choice of branches", () => {
  const item = { type: "string", maxLength: 40, pattern: "a" };
  const schemas = { Item: item, Few: { maxItems: 1 } };
  const items = { $ref: "#/components/schemas/Item" };
  const tooMany = 'does not satisfy "maxItems"';

  /** Why the texts are refused in a header of the schema, if they are, and how often one was matched by the pattern. */
  function readHeader(schema: unknown, ...texts: string[]) {
    const read = readOperation([{ name: "X-A", in: "header", schema }], schemas);
    const patterns = read.schemas.flatMap((compiled) => Array.from(compiled.values(), ({ pattern }) => pattern ?? []).flat());
    const spies = patterns.map((pattern) => vi.spyOn(pattern, "test"));
    const headers = new Headers({ "X-A": texts.join() });
    const { failures } = readParameters(read.operations[0]?.plans ?? [], { path: {}, query: "", headers });
    return { refusal: failures[0]?.message, matches: spies.reduce((count, { mock }) => count + mock.calls.length, 0) };
  }

  it.each<[string, unknown]>([
    ["beside its items", { type: "array", maxItems: 1, items }],
    ["under $ref", { type: "array", maxItems: 5, items, $ref: "#/components/schemas/Few" }],
    ["under allOf", { type: "array", maxItems: 5, items, allOf: [{ maxItems: 3 }, { maxItems: 1 }] }],
    ["of every branch", { type: "array", maxItems: 5, items, anyOf: [{ maxItems: 1 }, { maxItems: 1, items: { type: "integer" } }] }],
    ["around the items", { type: "array", maxItems: 1, allOf: [{ items }] }],
  ])("is refused without an item being judged: %s", (_, schema) => {
    expect(readHeader(schema, "a", "a")).toEqual({ refusal: tooMany, matches: 0 });
    expect(readHeader(schema, "a")).toEqual({ refusal: undefined, matches: expect.toSatisfy((count: number) => count > 0) });
  });

  it("is judged up to the larger maxItems of two choices with the same items", () => {
    const either = [
      { type: "array", maxItems: 1, items },
      { type: "array", maxItems: 2, items },
    ];

    for (const anyOf of [either, [...either].reverse()]) {
      expect(readHeader({ anyOf }, "a", "a").refusal).toBeUndefined();
      expect(readHeader({ anyOf }, "a", "a", "a")).toEqual({ refusal: tooMany, matches: 0 });
    }
  });

  it("is judged where a choice sets no maxItems", () => {
    expect(readHeader({ type: "array", items, anyOf: [{ maxItems: 1 }, {}] }, "a", "a").refusal).toBeUndefined();
  });

  it("gives way to the next choice, which gives the reason when it refuses too", () => {
    const schema = { type: "array", anyOf: [{ items: { type: "integer" }, maxItems: 1 }, { items: { type: "string", maxLength: 1 } }] };

    expect(valueBy(schema, "1", "2")).toEqual(["1", "2"]);
    expect(readHeader(schema, "1", "22").refusal).toBe('does not satisfy "anyOf"');
  });

  it("leaves a text with a comma an array", () => {
    expect(valueBy({ anyOf: [{ type: "array", maxItems: 0 }, { type: "string" }] }, "a,b")).toBe(REFUSED);
    expect(valueBy({ anyOf: [{ type: "array", maxItems: 0 }, { type: "string" }] }, "ab")).toBe("ab");
  });

  it.each<[string, unknown]>([
    ["an enum beside its items", { type: "array", items, enum: [[], ["a"], "a"] }],
    ["a const beside its items", { type: "array", items, const: ["a"] }],
    ["an enum under a larger maxItems", { type: "array", maxItems: 5, items, enum: [["a"]] }],
    ["a maxItems under an enum of longer arrays", { type: "array", maxItems: 1, items, enum: [["a"], ["a", "a"]] }],
    ["an enum under allOf", { type: "array", items, allOf: [{ enum: [["a"]] }] }],
    ["an enum of every branch", { type: "array", items, anyOf: [{ enum: [["a"]] }, { const: ["a"] }] }],
  ])("is refused without an item being judged, where the longest array is that of %s", (_, schema) => {
    expect(readHeader(schema, "a", "a")).toEqual({ refusal: expect.any(String), matches: 0 });
    expect(readHeader(schema, "a")).toEqual({ refusal: undefined, matches: expect.toSatisfy((count: number) => count > 0) });
  });

  it("is judged up to the longest array of an enum", () => {
    const schema = { type: "array", items, enum: [["a", "a"], ["a"]] };

    expect(readHeader(schema, "a").refusal).toBeUndefined();
    expect(readHeader(schema, "a", "a").refusal).toBeUndefined();
    expect(readHeader(schema, "a", "a", "a")).toEqual({ refusal: expect.any(String), matches: 0 });
  });
});

describe("a parameter of the query", () => {
  const strings = arrayOf({ type: "string" });

  it("is decoded with its name", () => {
    const read = readerOf([{ name: "a b&", in: "query", schema: {} }]);
    expect(read({ query: ["a+b%26", "1%202+3", "4"].join("=") }).values.query).toEqual({ "a b&": "1 2 3=4" });
  });

  it("is empty without a value, and no empty pair is a parameter", () => {
    const read = readerOf([{ name: "q", in: "query", schema: {} }]);
    expect(read({ query: "&q&" })).toMatchObject({ values: { query: { q: "" } }, failures: [] });
    expect(read({ query: "q=" }).values.query).toEqual({ q: "" });
  });

  it("is split at each comma that is not escaped, with explode set to false", () => {
    const read = readerOf([{ name: "q", in: "query", explode: false, schema: strings }]);
    expect(read({ query: "q=a%2Cb,,c" }).values.query).toEqual({ q: ["a,b", "", "c"] });
  });

  it("is repeated for each item by default, and a comma belongs to the item", () => {
    const read = readerOf([{ name: "q", in: "query", schema: strings }]);
    expect(read({ query: "q=a,b&q=c" }).values.query).toEqual({ q: ["a,b", "c"] });
  });

  it("is refused when it is given more than once and is not repeated for its items", () => {
    const read = readerOf([
      { name: "one", in: "query", schema: {} },
      { name: "list", in: "query", explode: false, schema: strings },
    ]);
    expect(read({ query: ["one=1", "one=1", "list=a", "list=b"].join("&") })).toEqual({
      values: { path: {}, query: {}, header: {}, cookie: {} },
      failures: [
        { in: "query", path: "one", message: "is given more than once" },
        { in: "query", path: "list", message: "is given more than once" },
      ],
    });
  });

  it.each(["%", "%zz", "%2", "%FF", "a%C3"])("is refused for the broken escape in %s", (text) => {
    const read = readerOf([{ name: "q", in: "query", schema: strings }]);
    expect(read({ query: `q=a&q=${text}` }).failures).toEqual([{ in: "query", path: "q", message: "has a broken percent-escape" }]);
  });

  it("is refused once by its name where it is not declared, a name that cannot be decoded as it is sent", () => {
    const read = readerOf([{ name: "q", in: "query", schema: {} }]);
    expect(read({ query: ["x%20y=1", "%zz=2", "x+y=3", "Q=4", "q=5", "__proto__=6"].join("&") }).failures).toEqual(
      ["x y", "%zz", "Q", "__proto__"].map((path) => ({ in: "query", path, message: "is not declared" })),
    );
  });
});

describe("a parameter of the path", () => {
  const read = readerOf(
    [
      { name: "id", in: "path", required: true, schema: {} },
      { name: "list", in: "path", required: true, schema: arrayOf({ type: ["integer", "string"] }) },
    ],
    {},
    "/{id}/{list}",
  );

  it("is decoded, and split at each comma that is not escaped", () => {
    expect(read({ path: { id: "a,b%2Fc+d", list: "1,a%2Cb" } }).values.path).toEqual({ id: "a,b/c+d", list: [1, "a,b"] });
  });

  it("is refused for an escape that is no UTF-8", () => {
    expect(read({ path: { id: "%FF", list: "1" } }).failures).toEqual([{ in: "path", path: "id", message: "has a broken percent-escape" }]);
  });
});

describe("a parameter of the headers", () => {
  const parameters = [
    { name: "X-One", in: "header", schema: {} },
    { name: "X-List", in: "header", schema: arrayOf({ type: ["integer", "string"] }) },
  ];

  it("is found in any case, given by its declared name and not decoded", () => {
    const headers = new Headers({ "x-one": "a%20b, c", "X-LIST": "1, a%2Cb ,2", "X-Other": "1" });
    expect(readerOf(parameters)({ headers })).toEqual({
      values: { path: {}, query: {}, header: { "X-One": "a%20b, c", "X-List": [1, "a%2Cb", 2] }, cookie: {} },
      failures: [],
    });
  });

  it("is absent under a name that no header can have", () => {
    const read = readerOf([{ name: "a b", in: "header", schema: {} }]);
    expect(read({ headers: new Headers({ a: "1" }) }).values.header).toEqual({});
  });
});

describe("a cookie", () => {
  const read = readerOf([
    { name: "one", in: "cookie", schema: {} },
    { name: "list", in: "cookie", explode: false, schema: arrayOf({ type: "integer" }) },
  ]);

  it("is found by its exact name and not decoded", () => {
    const headers = new Headers({ Cookie: "One=0; one=a%20b=+; list=1,2;other=%zz" });
    expect(read({ headers })).toMatchObject({ values: { cookie: { one: "a%20b=+", list: [1, 2] } }, failures: [] });
  });

  it("is refused when two have its name", () => {
    expect(read({ headers: new Headers({ Cookie: "one=1; one=2" }) }).failures).toEqual([
      { in: "cookie", path: "one", message: "is given more than once" },
    ]);
  });
});

describe("the parameters of a request", () => {
  const integer = { type: "integer" };
  const everywhere = [
    { name: "c", in: "cookie", required: true, schema: integer },
    { name: "X-H", in: "header", required: true, schema: integer },
    { name: "q", in: "query", required: true, schema: integer },
    { name: "p", in: "path", required: true, schema: integer },
  ];

  it("are refused by name where a required one is missing, in the order path, query, header and cookie", () => {
    const { failures } = readerOf(everywhere, {}, "/{p}")({ query: "extra=1" });
    expect(failures.map(({ in: place, path, message }) => `${place} ${path} ${message}`)).toEqual([
      "path p is required",
      "query q is required",
      "query extra is not declared",
      "header X-H is required",
      "cookie c is required",
    ]);
  });

  it("have no member for an optional one that is missing", () => {
    expect(readerOf(everywhere.slice(1, 3).map((parameter) => ({ ...parameter, required: false })))({})).toEqual({
      values: { path: {}, query: {}, header: {}, cookie: {} },
      failures: [],
    });
  });

  it("are refused without quoting what was sent", () => {
    const headers = new Headers({ "X-H": "1e99", Cookie: "c=secret" });
    const { failures } = readerOf(everywhere, {}, "/{p}")({ path: { p: "secret" }, query: "q=1.5", headers });
    expect(failures).toEqual([
      { in: "path", path: "p", message: 'does not satisfy "type"' },
      { in: "query", path: "q", message: 'does not satisfy "type"' },
      { in: "header", path: "X-H", message: "is a number out of the range that is read" },
      { in: "cookie", path: "c", message: 'does not satisfy "type"' },
    ]);
  });

  it("can have the names of a prototype's members", () => {
    const names = ["__proto__", "constructor"];
    const read = readerOf(
      [
        ...names.map((name) => ({ name, in: "path", required: true, schema: arrayOf({}) })),
        ...names.flatMap((name) => ["query", "cookie"].map((place) => ({ name, in: place, schema: {} }))),
      ],
      {},
      "/{__proto__}/{constructor}",
    );
    const path = Object.fromEntries(names.map((name) => [name, "a"]));
    const { values, failures } = read({ path, query: "__proto__=1", headers: new Headers({ Cookie: "__proto__=2" }) });
    expect(failures).toEqual([]);
    expect(Object.entries(values.path)).toEqual(names.map((name) => [name, ["a"]]));
    expect(Object.entries(values.query)).toEqual([["__proto__", "1"]]);
    expect(Object.entries(values.cookie)).toEqual([["__proto__", "2"]]);
    expect(Object.getPrototypeOf(values.path)).toBe(Object.prototype);
  });

  it("are read in time that grows with their length alone", () => {
    const branches = Array.from({ length: 16 }, (_, index) => arrayOf({ type: "integer", maximum: index }));
    const read = readerOf([{ name: "q", in: "query", schema: { anyOf: branches } }]);
    expect(read({ query: "q=20&".repeat(2_000) }).failures).toHaveLength(1);
    expect(read({ query: `q=${"1".repeat(1_000_000)}` }).failures).toHaveLength(1);
    expect(read({ query: `q=${",".repeat(100_000)}` }).failures).toHaveLength(1);
  });
});
