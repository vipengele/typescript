import { describe, expect, it } from "vitest";
import { compileDocument } from "../schema/schema.test-support";

type Json = { [name: string]: unknown };

const places = (schemas: Json, unread?: Json) => compileDocument(schemas, unread).problems.map(({ kind, pointer }) => `${kind} ${pointer}`);

describe("resolveSchemas", () => {
  it("reports a place that holds no schema, unless it is unread", () => {
    expect(places({ S: 7, T: true, U: null }, { V: 7 })).toEqual([
      "invalid_schema /components/schemas/S",
      "invalid_schema /components/schemas/U",
    ]);
  });

  it("reports a $ref that is no string or leads to no schema", () => {
    expect(places({ S: { $ref: 7 }, T: { $ref: "#/components/schemas/U/type" }, U: { type: "null" } })).toEqual([
      "invalid_ref /components/schemas/S/$ref",
      "invalid_ref /components/schemas/T/$ref",
    ]);
  });

  it("reports of an unread place only a $ref that leaves the document and a $dynamicRef", () => {
    const unread = { U: { $id: 7, type: 7, $ref: "#/none", not: { $ref: "other.json" }, items: { $dynamicRef: "#a" } } };

    expect(places({}, unread)).toEqual(["dynamic_ref /unread/U/items/$dynamicRef", "external_ref /unread/U/not/$ref"]);
  });

  it("checks a schema of an unread place that a read one refers to", () => {
    const { problems, compiled } = compileDocument({ S: { $ref: "#/unread/U" } }, { U: { type: 7 }, V: { type: 7 } });

    expect(problems.map(({ pointer }) => pointer)).toEqual(["/unread/U/type"]);
    expect(compiled.size).toBe(2);
  });
});
