import { describe, expect, it } from "vitest";
import { judge } from "../schema/evaluate";
import { read } from "../schema/schema.test-support";
import { readDocuments } from "./index";

type Json = { [name: string]: unknown };

const doc = (schemas: Json, members: Json = {}) => ({
  openapi: "3.1.0",
  info: { title: "t", version: "1" },
  components: { schemas },
  ...members,
});

/** The problems as "kind pointer", the pointer from `/components/schemas`. */
const places = (document: unknown) =>
  readDocuments([document]).problems.map(({ kind, pointer }) => `${kind} ${pointer.replace("/components/schemas", "")}`);

const integer = { type: "integer" };
const body = (id: string): Json => ({ content: { "a/b": { schema: { ...integer, $id: id } } } });
const webhooks = (id: string): Json => ({ webhooks: { w: { post: { requestBody: body(id) } } } });

describe("a $ref of a schema leads to an integer", () => {
  it.each<[string, Json, Json?]>([
    ["by an anchor", { S: { $ref: "#a" }, T: { ...integer, $anchor: "a" } }],
    ["by a dynamic anchor", { S: { $ref: "#a" }, T: { ...integer, $dynamicAnchor: "a" } }],
    ["by a percent-encoded anchor", { S: { $ref: "#%61" }, T: { ...integer, $anchor: "a" } }],
    ["by an anchor of both kinds on one schema", { S: { $ref: "#a" }, T: { ...integer, $anchor: "a", $dynamicAnchor: "a" } }],
    ["by a relative $id", { S: { $ref: "./x/../t.json" }, T: { ...integer, $id: "t.json" } }],
    ["by an absolute $id", { S: { $ref: "https://e.com/t" }, T: { ...integer, $id: "https://e.com/t#" } }],
    ["by an $id that is a URN", { S: { $ref: "urn:a:b" }, T: { ...integer, $id: "urn:a:b" } }],
    [
      "by a relative $id in another resource",
      { S: { $ref: "https://e.com/a/c" }, T: { $id: "https://e.com/a/b", not: { items: { ...integer, $id: "c" } } } },
    ],
    ["by a pointer into another resource", { S: { $ref: "t#/$defs/a" }, T: { $id: "t", $defs: { a: integer } } }],
    ["by an anchor of another resource", { S: { $ref: "t#a" }, T: { $id: "t", $defs: { a: { ...integer, $anchor: "a" } } } }],
    ["by a pointer from the root of its resource", { S: { $id: "s", $ref: "#/$defs/a", $defs: { a: integer } } }],
    ["by the anchor of its own resource", { S: { $id: "s", $ref: "#a", $defs: { a: { ...integer, $anchor: "a" } } }, T: { $anchor: "a" } }],
    [
      "in a resource that a pointer enters from outside",
      { S: { $ref: "#/components/schemas/T/$defs/b" }, T: { $id: "t", $defs: { a: integer, b: { $ref: "#/$defs/a" } } } },
    ],
    [
      "in plain data of a resource",
      { S: { $ref: "#/components/schemas/T/x-b" }, T: { $id: "t", $defs: { a: integer }, "x-b": { allOf: [{ $ref: "#/$defs/a" }] } } },
    ],
    ["in a part the server never reads", { S: { $ref: "h" } }, webhooks("h")],
  ])("%s", (_, schemas, members) => {
    const { problems, schemas: compiled } = readDocuments([doc(schemas, members)]);
    expect(problems).toEqual([]);
    const schema = compiled[0]?.get(schemas.S as Json) as object;
    expect([judge(schema, read("1")).valid, judge(schema, read('"a"')).valid]).toEqual([true, false]);
  });
});

describe("a $ref of a schema", () => {
  it.each<[string, Json, string[]]>([
    ["to no $id of the document", { S: { $id: "s", $ref: "t" } }, ["external_ref /S/$ref"]],
    ["that is no URI", { S: { $ref: "https://[" } }, ["external_ref /S/$ref"]],
    ["relative to a URN", { S: { $id: "urn:a:b", $ref: "c" } }, ["external_ref /S/$ref"]],
    ["to nothing in another resource", { S: { $ref: "t#/$defs/a" }, T: { $id: "t" } }, ["invalid_document /S/$ref"]],
    [
      "to an anchor of another resource by its name alone",
      { S: { $ref: "#a" }, T: { $id: "t", $anchor: "a" } },
      ["invalid_document /S/$ref"],
    ],
    ["with a broken escape", { S: { $ref: "#%zz" } }, ["invalid_document /S/$ref"]],
    ["to the document by an empty reference", { S: { $ref: "" } }, ["invalid_document /S/$ref"]],
    ["to an $id in plain data", { S: { $ref: "t", const: { $id: "t" }, "x-a": { $id: "t" } } }, ["external_ref /S/$ref"]],
    ["to an anchor in plain data", { S: { $ref: "#a", enum: [{ $anchor: "a" }] } }, ["invalid_document /S/$ref"]],
    [
      "to an $id in data that a reference makes a schema",
      { S: { $ref: "#/components/schemas/S/x-a", "x-a": { $id: "t", not: { $ref: "t" } } } },
      ["external_ref /S/x-a/not/$ref"],
    ],
  ])("%s", (_, schemas, want) => {
    expect(places(doc(schemas))).toEqual(want);
  });

  it("is quoted by no problem", () => {
    const secret = `https://user:${"secret"}@e.com/s`;
    const schemas = { S: { $id: secret, not: { $ref: `${secret}#none` }, items: { $ref: `${secret}2` } }, T: { $id: secret } };
    const { problems } = readDocuments([doc(schemas)]);
    expect(problems.map(({ kind }) => kind).sort()).toEqual(["external_ref", "invalid_document", "invalid_schema"]);
    expect(JSON.stringify(problems)).not.toContain("secret");
  });
});

describe("the names of a schema", () => {
  it.each<[string, Json, string[]]>([
    ["$id with a fragment", { S: { $id: "s#a" } }, ["/S/$id"]],
    ["$id that is no string", { S: { $id: 7 } }, ["/S/$id"]],
    ["$id that is no URI", { S: { $id: "https://[" } }, ["/S/$id"]],
    ["one $id twice", { S: { $id: "s" }, T: { $id: "./s#" } }, ["/T/$id"]],
    ["the $id of what is around it", { S: { $id: "s", not: { $id: "#" } } }, ["/S/not/$id"]],
    [
      "anchors that are no names",
      { S: { $anchor: "#a" }, T: { $dynamicAnchor: "1" }, U: { $anchor: 7 } },
      ["/S/$anchor", "/T/$dynamicAnchor", "/U/$anchor"],
    ],
    ["one anchor twice", { S: { $anchor: "a" }, T: { $dynamicAnchor: "a" } }, ["/T/$dynamicAnchor"]],
    ["one anchor in two resources", { S: { $anchor: "a" }, T: { $id: "t", $anchor: "a" } }, []],
    ["names in plain data", { S: { $id: "s", $anchor: "a", const: { $id: "s", $anchor: "a" }, default: { $id: 7 } } }, []],
  ])("%s", (_, schemas, want) => {
    expect(places(doc(schemas))).toEqual(want.map((pointer) => `invalid_schema ${pointer}`));
  });

  it("are of one schema where a parsed object stands in several places", () => {
    const shared = { $id: "t", $anchor: "a" };
    expect(places(doc({ S: { not: shared }, T: shared }))).toEqual([]);
  });

  it("are not checked in a part the server never reads", () => {
    expect(places(doc({ S: { $id: "s" } }, webhooks("s")))).toEqual([]);
  });
});
