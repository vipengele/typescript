import { describe, expect, it } from "vitest";
import { readDocuments } from "./index";

type Json = { [name: string]: unknown };

const string = { type: "string" };
const array = { type: "array" };

/** The unbounded schemas of a document as "pointer: the keyword that would bound it", those of `at` without its pointer. */
function unbounded(members: Json, at = ""): string[] {
  const document = { openapi: "3.1.0", info: { title: "t", version: "1" }, ...members };
  return readDocuments([document], { requireBounds: true })
    .problems.filter(({ kind }) => kind === "unbounded_schema")
    .map(({ pointer, message }) => `${pointer.replace(at, "")}: ${/propertyNames|maxLength|maxItems/.exec(message)?.[0]}`);
}

const operation = (post: Json, components: Json = {}) => ({ paths: { "/a": { post } }, components });
const bodyOf = (mediaType: string, schema: unknown, schemas: Json = {}) =>
  unbounded(operation({ requestBody: { content: { [mediaType]: { schema } } } }, { schemas }), "/paths/~1a/post/requestBody/content");
const body = (schema: unknown, schemas?: Json) =>
  bodyOf("application/json", schema, schemas).map((problem) => problem.replace("/application~1json/schema", ""));

describe("a schema of what a caller sends", () => {
  it.each<[string, unknown, string[]]>([
    ["a string without a bound", string, [": maxLength"]],
    ["an array without a bound", array, [": maxItems"]],
    ["both among several types", { type: ["string", "array", "null"] }, [": maxLength", ": maxItems"]],
    ["the bound of the other type", { ...string, maxItems: 1 }, [": maxLength"]],
    ["a pattern, a format and a minLength", { ...string, pattern: "^a$", format: "uuid", minLength: 1 }, [": maxLength"]],
    ["a list of first items with others allowed", { ...array, prefixItems: [true] }, [": maxItems"]],
    ["a bounded string", { ...string, maxLength: 0 }, []],
    ["a bounded array", { ...array, maxItems: 0 }, []],
    ["an enum", { type: ["string", "array"], enum: ["a"] }, []],
    ["a const, null too", { type: ["string", "null"], const: null }, []],
    ["a list of first items with no others", { ...array, prefixItems: [true], items: false }, []],
    ["other types", { type: ["object", "integer", "null"] }, []],
    ["no type nor a keyword that costs with the size", { minLength: 1, minItems: 1, format: "uuid" }, []],
    ["a pattern without a type", { pattern: "a" }, [": maxLength"]],
    ["a pattern beside another type", { type: "integer", pattern: "a" }, [": maxLength"]],
    ["a bounded pattern without a type", { pattern: "a", maxLength: 5 }, []],
    ["a pattern beside an enum", { pattern: "a", enum: ["a"] }, []],
    ["a pattern beside a const", { pattern: "a", const: "a" }, []],
    ["items without a type", { items: {} }, [": maxItems"]],
    ["first items without a type", { prefixItems: [true] }, [": maxItems"]],
    ["contains without a type", { contains: true }, [": maxItems"]],
    ["uniqueItems without a type", { uniqueItems: true }, [": maxItems"]],
    ["unevaluatedItems without a type", { unevaluatedItems: false }, [": maxItems"]],
    ["bounded items without a type", { items: {}, maxItems: 5 }, []],
    ["items beside an enum", { items: {}, enum: [[1]] }, []],
    ["first items with no others, without a type", { prefixItems: [true], items: false }, []],
    ["items beside a type that is no array", { type: "integer", items: {} }, []],
    ["names matched by a pattern", { type: "object", patternProperties: { a: true } }, [": propertyNames"]],
    ["names matched before nothing bounds them", { patternProperties: { a: true }, propertyNames: { minLength: 1 } }, [": propertyNames"]],
    ["names of any length", { patternProperties: { a: true }, propertyNames: true }, [": propertyNames"]],
    ["names with a maxLength", { patternProperties: { a: true }, propertyNames: { maxLength: 5 } }, []],
    ["names of an enum", { patternProperties: { a: true }, propertyNames: { enum: ["a"] } }, []],
    ["names of a const", { patternProperties: { a: true }, propertyNames: { const: "a" } }, []],
    ["no pattern for names", { patternProperties: {} }, []],
    ["names matched in an object of an enum", { patternProperties: { a: true }, enum: [{ a: 1 }] }, []],
    ["all of them", { pattern: "a", items: {}, patternProperties: { a: true } }, [": maxLength", ": maxItems", ": propertyNames"]],
    ["a boolean", true, []],
  ])("%s", (_, schema, want) => {
    expect(body(schema)).toEqual(want);
  });

  it.each(["allOf", "anyOf", "oneOf", "prefixItems"])("is found in the list of %s", (keyword) => {
    expect(body({ maxItems: 5, [keyword]: [true, string] })).toEqual([`/${keyword}/1: maxLength`]);
  });

  it.each([
    ...["if", "then", "else", "items", "contains", "unevaluatedItems", "additionalProperties", "propertyNames"],
    "unevaluatedProperties",
  ])("is found under %s", (keyword) => {
    expect(body({ if: true, maxItems: 5, [keyword]: string })).toEqual([`/${keyword}: maxLength`]);
  });

  it.each(["properties", "patternProperties", "dependentSchemas"])("is found by name in %s", (keyword) => {
    expect(body({ propertyNames: { maxLength: 5 }, [keyword]: { "a/b": string } })).toEqual([`/${keyword}/a~1b: maxLength`]);
  });

  it.each([
    { not: { ...string, pattern: "a", items: {} } },
    { $defs: { S: string } },
    { contentSchema: string },
    { default: string, examples: [string] },
  ])("is not one that accepts nothing: %j", (schema) => {
    expect(body(schema)).toEqual([]);
  });

  it("is not bounded by another schema for the same value", () => {
    expect(body({ maxLength: 5, allOf: [string, { maxLength: 5 }] })).toEqual(["/allOf/0: maxLength"]);
    expect(body({ $ref: "#/components/schemas/S", maxLength: 5 }, { S: string })).toEqual(["/components/schemas/S: maxLength"]);
  });

  it("is reported once where it is written, however many references lead to it", () => {
    const Node = {
      $id: "node",
      properties: { next: { $ref: "node" }, name: { $ref: "#name" } },
      $defs: { N: { $anchor: "name", ...string } },
    };

    expect(body({ maxItems: 5, items: { $ref: "node" }, contains: { $ref: "#/components/schemas/Node" } }, { Node })).toEqual([
      "/components/schemas/Node/$defs/N: maxLength",
    ]);
  });

  it("is found beside a schema that does not compile", () => {
    expect(body({ properties: { a: { ...string, pattern: "(" } } })).toEqual(["/properties/a: maxLength"]);
  });
});

describe("where a caller sends it", () => {
  it.each(["application/json", "Application/JSON; charset=utf-8", "application/problem+json"])("is a body of %s", (mediaType) => {
    expect(bodyOf(mediaType, string)).toHaveLength(1);
  });

  it.each(["text/plain", "application/octet-stream"])("is not a body of %s, which no schema judges", (mediaType) => {
    expect(bodyOf(mediaType, string)).toEqual([]);
  });

  it("is a body of a range whose schema states a rule, by which JSON alone is judged", () => {
    expect(bodyOf("*/*", array)).toEqual(["/*~1*/schema: maxItems"]);
    expect(bodyOf("image/*", { ...string, pattern: "a" })).toEqual(["/image~1*/schema: maxLength"]);
    expect(bodyOf("image/*", { $ref: "#/components/schemas/S" }, { S: { ...string, pattern: "a" } })).toEqual([
      "/components/schemas/S: maxLength",
    ]);
  });

  it("is not a body of a range that takes bytes", () => {
    expect(bodyOf("image/*", { ...string, format: "binary" })).toEqual([]);
    expect(bodyOf("*/*", undefined)).toEqual([]);
    expect(bodyOf("*/*", { $ref: "#/components/schemas/S" }, { S: { $ref: "#/components/schemas/S" } })).toEqual([]);
  });

  it("is a parameter of any place, but for a header the server ignores", () => {
    const parameters = ["query", "header", "cookie"].map((place) => ({ name: "q", in: place, schema: { ...string } }));
    const ignored = { name: "Accept", in: "header", schema: string };

    expect(unbounded(operation({ parameters: [...parameters, ignored] }))).toEqual(
      [0, 1, 2].map((index) => `/paths/~1a/post/parameters/${index}/schema: maxLength`),
    );
    const id = { name: "id", in: "path", required: true, schema: string };
    expect(unbounded({ paths: { "/{id}": { parameters: [id], get: {} } } })).toEqual(["/paths/~1{id}/parameters/0/schema: maxLength"]);
  });

  it("is not a response, nor a component no request uses", () => {
    const responses = { 200: { description: "ok", content: { "application/json": { schema: string } } } };

    expect(unbounded(operation({ responses }, { schemas: { S: string } }))).toEqual([]);
  });
});
