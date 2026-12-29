import { describe, expect, it } from "vitest";
import { compileSchema, isJsonSchemaError, judge, type SchemaProblem } from "../index";
import { read } from "./schema.test-support";

/** The problems by which `schema` does not compile. */
function problemsOf(schema: unknown): readonly SchemaProblem[] {
  try {
    compileSchema(schema);
  } catch (error) {
    return isJsonSchemaError(error) ? error.problems : [];
  }
  return [];
}

describe("compileSchema", () => {
  it("takes a boolean for the schema it is", () => {
    expect([compileSchema(true), compileSchema(false)]).toEqual([true, false]);
  });

  it("takes # for the schema itself", () => {
    const tree = compileSchema({ type: "object", additionalProperties: { $ref: "#" } });

    expect(judge(tree, read('{"a":{"b":{}}}'))).toEqual({ valid: true });
    expect(judge(tree, read('{"a":{"b":1}}'))).toEqual({
      valid: false,
      failures: [{ pointer: "/a/b", keyword: "type", message: 'does not satisfy "type"' }],
    });
  });

  it("resolves a pointer, an anchor and an $id", () => {
    const schema = compileSchema({
      $id: "https://example.com/list",
      prefixItems: [{ $ref: "#/$defs/a" }, { $ref: "#b" }, { $ref: "c" }],
      $defs: { a: { const: 1 }, b: { $anchor: "b", const: 2 }, c: { $id: "c", const: 3 } },
    });

    expect(judge(schema, read("[1,2,3]"))).toEqual({ valid: true });
    expect(judge(schema, read("[0,0,0]"), { allErrors: true })).toMatchObject({
      failures: [{ pointer: "/0" }, { pointer: "/1" }, { pointer: "/2" }],
    });
  });

  it("throws every problem at once", () => {
    const schema = { type: "text", properties: { a: { $ref: "other.json" }, b: { $ref: "#/none" } }, items: { $dynamicRef: "#a" } };

    expect(
      problemsOf(schema)
        .map(({ kind, pointer }) => `${kind} ${pointer}`)
        .sort(),
    ).toEqual([
      "dynamic_ref /items/$dynamicRef",
      "external_ref /properties/a/$ref",
      "invalid_ref /properties/b/$ref",
      "invalid_schema /type",
    ]);
  });

  it.each([[7], [null], [[]], [undefined], [new Date(0)]])("refuses %s", (schema) => {
    expect(problemsOf(schema)).toEqual([{ kind: "invalid_schema", pointer: "", message: "must be an object or a boolean" }]);
  });
});
