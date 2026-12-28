import { describe, expect, it } from "vitest";
import { mediaTypeOf, readDocuments } from "./index";

type Json = { [name: string]: unknown };

const doc = (members: Json): Json => ({ openapi: "3.1.0", info: { title: "t", version: "1" }, ...members });
const api = (paths: unknown) => doc({ paths });
const get = (operation: unknown) => api({ "/a": { get: operation } });
const schema = (value: unknown) => doc({ components: { schemas: { S: value } } });
const param = (name: string) => ({ name, in: "path", required: true, schema: {} });
const none = { "204": { description: "none" } };
const parsed = (text: string): Json => JSON.parse(text);

/** The problems as "kind document pointer". */
const places = (...documents: unknown[]) =>
  readDocuments(documents).problems.map(({ kind, document, pointer }) => `${kind} ${document} ${pointer}`);

const messages = (document: unknown) => readDocuments([document]).problems.map(({ message }) => message);

describe("the document itself", () => {
  it.each<[string, unknown, string[]]>([
    ["paths", api({ "/a": { get: {} } }), []],
    ["no paths", doc({ components: {} }), []],
    ["text", "openapi: 3.1.0", ["invalid_document 0 "]],
    ["null", null, ["invalid_document 0 "]],
    ["an array", [], ["invalid_document 0 "]],
    ["no version", { info: {} }, ["invalid_document 0 /openapi"]],
    ["version 3.0", { ...doc({}), openapi: "3.0.3" }, ["invalid_document 0 /openapi"]],
    ["version 3.2", { ...doc({}), openapi: "3.2.0" }, ["invalid_document 0 /openapi"]],
    ["version 3.10", { ...doc({}), openapi: "3.10.0" }, ["invalid_document 0 /openapi"]],
    ["a version that is a number", { ...doc({}), openapi: 3.1 }, ["invalid_document 0 /openapi"]],
    ["no info", { openapi: "3.1.0", paths: {} }, ["invalid_document 0 /info", "invalid_document 0 /info"]],
    ["info without a version", doc({ info: { title: "t" } }), ["invalid_document 0 /info"]],
    ["paths of the wrong type", api(7), ["invalid_document 0 /paths"]],
    ["an unknown field", doc({ path: {}, "x-a": null }), ["invalid_document 0 /path"]],
    ["a member that is undefined", doc({ paths: undefined, security: undefined, path: undefined }), []],
  ])("%s", (_, document, want) => {
    expect(places(document)).toEqual(want);
  });
});

describe("paths and operations", () => {
  it.each<[string, unknown, string[]]>([
    [
      "every rule broken",
      { openapi: "3.1.0", info: { title: "t" }, paths: { "/a/{x}": { get: {} }, b: { get: {} } } },
      ["invalid_document 0 /info", "invalid_document 0 /paths/b", "invalid_document 0 /paths/~1a~1{x}/get"],
    ],
    ["a null path item", api({ "/a/{x}": {}, "/b": null }), ["invalid_document 0 /paths/~1b"]],
    [
      "one path twice",
      api({ "/a/{x}": { get: { parameters: [param("x")] } }, "/a/{y}": { post: { parameters: [param("y")] } } }),
      ["invalid_document 0 /paths/~1a~1{y}"],
    ],
    [
      "reserved paths",
      api({ "/livez": { get: {} }, "/readyz": {}, "/livez/": { get: {} } }),
      ["reserved_path 0 /paths/~1livez", "reserved_path 0 /paths/~1readyz"],
    ],
    ["extensions", api({ "x-a": 7, "/a": { "x-b": null, get: { "x-c": 1, responses: { "x-d": 1, ...none } } } }), []],
    ["a misspelt security", get({ Security: [] }), ["invalid_document 0 /paths/~1a/get/Security"]],
    ["a misspelt method", api({ "/a": { Get: {} } }), ["invalid_document 0 /paths/~1a/Get"]],
    ["an operation that is a list", get([]), ["invalid_document 0 /paths/~1a/get"]],
    ["an operationId that is a number", get({ operationId: 7 }), ["invalid_document 0 /paths/~1a/get/operationId"]],
    [
      "one operationId twice",
      api({ "/a": { get: { operationId: "o" }, post: { operationId: "o" } } }),
      ["invalid_document 0 /paths/~1a/post/operationId"],
    ],
    [
      "one operation at two paths",
      doc({
        components: { pathItems: { P: { get: { operationId: "o" } } } },
        paths: { "/a": { $ref: "#/components/pathItems/P" }, "/b": { $ref: "#/components/pathItems/P" } },
      }),
      [],
    ],
  ])("%s", (_, document, want) => {
    expect(places(document)).toEqual(want);
  });
});

describe("parameters", () => {
  const at = "invalid_document 0 /paths/~1a/get/parameters";
  it.each<[string, unknown, string[]]>([
    ["no list", {}, [at]],
    ["an entry that is no object", ["q"], [`${at}/0`]],
    ["nothing given", [{}], [`${at}/0`, `${at}/0`, `${at}/0`]],
    ["an unknown place", [{ name: "q", in: "body", schema: {} }], [`${at}/0`]],
    ["a place named by a prototype", [{ name: "q", in: "constructor", schema: {} }], [`${at}/0`]],
    [
      "wrong types",
      [{ name: "q", in: "query", schema: {}, required: 1, style: 1, explode: 1 }],
      [`${at}/0/required`, `${at}/0/style`, `${at}/0/explode`],
    ],
    ["a schema and content", [{ name: "q", in: "query", schema: {}, content: { "a/b": {} } }], [`${at}/0`]],
    ["content of two media types", [{ name: "q", in: "query", content: { "a/b": {}, "a/c": {} } }], [`${at}/0/content`]],
    ["content that is no object", [{ name: "q", in: "query", content: 7 }], [`${at}/0/content`]],
    ["a schema that is a number", [{ name: "q", in: "query", schema: 7 }], [`${at}/0/schema`]],
    ["a boolean schema", [{ name: "q", in: "query", schema: true }], []],
    ["an unknown field", [{ name: "q", in: "query", schema: {}, type: "string" }], [`${at}/0/type`]],
    [
      "one twice",
      [
        { name: "q", in: "query", schema: {} },
        { name: "q", in: "query", schema: {} },
      ],
      [`${at}/1`],
    ],
    [
      "one header in two cases",
      [
        { name: "X-A", in: "header", schema: {} },
        { name: "x-a", in: "header", schema: {} },
      ],
      [`${at}/1`],
    ],
    [
      "one name in two places or cases",
      [
        { name: "q", in: "query", schema: {} },
        { name: "Q", in: "query", schema: {} },
        { name: "q", in: "cookie", schema: {} },
      ],
      [],
    ],
  ])("%s", (_, parameters, want) => {
    expect(places(get({ parameters }))).toEqual(want);
  });

  it("reports a fault once that several operations share", () => {
    const q = { name: "q", in: "query", schema: {} };
    expect(places(api({ "/a": { parameters: [q, { ...q }], get: {}, post: {} } }))).toEqual(["invalid_document 0 /paths/~1a/parameters/1"]);
  });

  it("must match the parameters of the path", () => {
    const optional = { ...param("x"), required: false };
    expect(places(api({ "/a/{x}": { get: { parameters: [optional] } } }))).toEqual(["invalid_document 0 /paths/~1a~1{x}/get/parameters/0"]);
    expect(messages(api({ "/a/{x}": { get: { parameters: [param("y")] } } }))).toEqual([
      'GET /a/{x} does not declare its path parameter "x"',
      'the path of GET /a/{x} has no parameter "y"',
    ]);
  });
});

describe("bodies, responses and media types", () => {
  const at = "invalid_document 0 /paths/~1a/get";
  it.each<[string, unknown, string[]]>([
    ["a request body without content", { requestBody: { required: 1 } }, [`${at}/requestBody/required`, `${at}/requestBody`]],
    ["no response", { responses: { "x-a": {} } }, [`${at}/responses`]],
    [
      "every valid response key",
      {
        responses: Object.fromEntries(["100", "599", "1XX", "5XX", "default"].map((key) => [key, { description: "" }])),
      },
      [],
    ],
    [
      "response keys no status matches",
      {
        responses: Object.fromEntries(["2xx", "600", "099", "20X", "2000", "Default"].map((key) => [key, { description: "" }])),
      },
      ["600", "2000", "2xx", "099", "20X", "Default"].map((key) => `${at}/responses/${key}`),
    ],
    ["a response without a description", { responses: { "200": {} } }, [`${at}/responses/200`]],
    ["a null response", { responses: { "200": null } }, [`${at}/responses/200`]],
    [
      "media types",
      {
        responses: { "200": { description: "", content: { "*/*": {}, "text/*": {}, "text/plain; charset=utf-8": {}, "a/b+json": {} } } },
      },
      [],
    ],
    [
      "keys that are no media type",
      { responses: { "200": { description: "", content: { json: {}, "*/json": {} } } } },
      [`${at}/responses/200/content/json`, `${at}/responses/200/content/*~1json`],
    ],
    ["one media type twice", { requestBody: { content: { "a/b": {}, "A/B ; c=d": {} } } }, [`${at}/requestBody/content/A~1B ; c=d`]],
    ["a media type that is null", { requestBody: { content: { "a/b": null } } }, [`${at}/requestBody/content/a~1b`]],
    ["example and examples", { requestBody: { content: { "a/b": { example: 1, examples: {} } } } }, [`${at}/requestBody/content/a~1b`]],
  ])("%s", (_, operation, want) => {
    expect(places(get(operation))).toEqual(want);
  });

  it("reads a media type without its parameters and case", () => {
    expect(mediaTypeOf("Text/Plain ; charset=utf-8")).toBe("text/plain");
  });
});

describe("security", () => {
  const securitySchemes = { key: { type: "apiKey", in: "header", name: "K" }, web: { type: "http", scheme: "bearer" } };
  it.each<[string, Json, string[]]>([
    ["defined schemes", { components: { securitySchemes }, security: [{ key: [], web: ["a"] }, {}] }, []],
    ["an undefined scheme", { security: [{ none: [] }] }, ["/security/0/none"]],
    ["a scheme named by a prototype", { components: { securitySchemes }, security: [{ constructor: [] }] }, ["/security/0/constructor"]],
    ["no list", { security: {} }, ["/security"]],
    ["null in the list", { security: [null] }, ["/security/0"]],
    [
      "scopes that are no list of strings",
      { components: { securitySchemes }, security: [{ key: "a", web: [1] }] },
      ["/security/0/key", "/security/0/web"],
    ],
    ["an unknown type", { components: { securitySchemes: { a: { type: "basic" } } } }, ["/components/securitySchemes/a"]],
    [
      "an apiKey that says nothing",
      { components: { securitySchemes: { a: { type: "apiKey" } } } },
      ["/components/securitySchemes/a", "/components/securitySchemes/a"],
    ],
  ])("%s", (_, members, want) => {
    expect(places(doc(members))).toEqual(want.map((pointer) => `invalid_document 0 ${pointer}`));
  });

  it("is checked on an operation", () => {
    expect(places(get({ security: [{ none: [] }] }))).toEqual(["invalid_document 0 /paths/~1a/get/security/0/none"]);
  });
});

describe("references", () => {
  it.each<[string, unknown, string[]]>([
    [
      "to a file and to a URL",
      schema({ properties: { a: { $ref: "o.json#/A" }, b: { $ref: "https://u:p@e.com/b" }, c: { $ref: "#/components/schemas/S" } } }),
      ["external_ref 0 /components/schemas/S/properties/a/$ref", "external_ref 0 /components/schemas/S/properties/b/$ref"],
    ],
    ["to nothing", schema({ $ref: "#/components/schemas/None" }), ["invalid_document 0 /components/schemas/S/$ref"]],
    ["to an anchor of no schema", schema({ $anchor: "a", $ref: "#b" }), ["invalid_document 0 /components/schemas/S/$ref"]],
    [
      "to an anchor from a response",
      get({ responses: { "200": { $ref: "#a" } } }),
      ["invalid_document 0 /paths/~1a/get/responses/200/$ref"],
    ],
    ["to the whole document", schema({ $ref: "#" }), ["invalid_document 0 /components/schemas/S/$ref"]],
    [
      "to the member of a prototype",
      schema({ $ref: "#/components/schemas/constructor" }),
      ["invalid_document 0 /components/schemas/S/$ref"],
    ],
    ["with a broken escape", schema({ $ref: "#/components/%zz" }), ["invalid_document 0 /components/schemas/S/$ref"]],
    ["that is no string", schema({ $ref: 7 }), ["invalid_document 0 /components/schemas/S/$ref"]],
    [
      "past the end of an array",
      doc({ "x-l": [{}], components: { schemas: { S: { $ref: "#/x-l/1" }, T: { $ref: "#/x-l/length" }, U: { $ref: "#/x-l/0" } } } }),
      ["invalid_document 0 /components/schemas/S/$ref", "invalid_document 0 /components/schemas/T/$ref"],
    ],
    [
      "to a null",
      doc({ "x-r": null, ...get({ responses: { "200": { $ref: "#/x-r" } } }) }),
      ["invalid_document 0 /paths/~1a/get/responses/200/$ref"],
    ],
    [
      "to a boolean from a response",
      doc({ "x-r": true, ...get({ responses: { "200": { $ref: "#/x-r" } } }) }),
      ["invalid_document 0 /paths/~1a/get/responses/200/$ref"],
    ],
    ["to a boolean from a schema", doc({ components: { schemas: { S: { $ref: "#/components/schemas/T" }, T: true } } }), []],
    [
      "to an extension, which is then checked",
      doc({ "x-r": { content: 7 }, ...get({ responses: { "200": { $ref: "#/x-r" } } }) }),
      ["invalid_document 0 /x-r", "invalid_document 0 /x-r/content"],
    ],
    [
      "through another reference",
      doc({
        components: { pathItems: { P: { get: { responses: none } } } },
        paths: {
          "/a": { $ref: "#/components/pathItems/P" },
          "/b": { get: { responses: { "200": { $ref: "#/paths/~1a/get/responses/204" } } } },
        },
      }),
      ["invalid_document 0 /paths/~1b/get/responses/200/$ref"],
    ],
    [
      "in a cycle of responses",
      doc({
        components: { responses: { A: { $ref: "#/components/responses/B" }, B: { $ref: "#/components/responses/A" } } },
        paths: { "/a": { get: { responses: { "200": { $ref: "#/components/responses/A" } } } } },
      }),
      [
        "invalid_document 0 /components/responses/A/$ref",
        "invalid_document 0 /components/responses/B/$ref",
        "invalid_document 0 /paths/~1a/get/responses/200/$ref",
      ],
    ],
    ["of a path item to itself", api({ "/a": { $ref: "#/paths/~1a", get: {} } }), ["invalid_document 0 /paths/~1a/$ref"]],
    [
      "in a cycle of schemas",
      doc({ components: { schemas: { A: { $ref: "#/components/schemas/B" }, B: { $ref: "#/components/schemas/A" } } } }),
      ["invalid_schema 0 /components/schemas/A"],
    ],
    [
      "beside members it replaces",
      doc({ components: { responses: { A: { $ref: "#/components/responses/B", description: 7 }, B: { description: "" } } } }),
      [],
    ],
  ])("%s", (_, document, want) => {
    expect(places(document)).toEqual(want);
  });

  it("does not quote an external reference, which can hold credentials", () => {
    expect(messages(schema({ $ref: `https://user:${"secret"}@example.com` }))).toEqual(["$ref leaves the document"]);
  });

  it("unescapes a pointer once, percent-encoding first", () => {
    const names = ["a/b", "c~d", "~1", "é %"];
    const schemas = Object.fromEntries(names.map((name) => [name, { type: "string" }]));
    const refs = ["a~1b", "a%7E1b", "c~0d", "~01", "%C3%A9%20%25"].map((name) => ({ $ref: `#/components/schemas/${name}` }));
    expect(places(doc({ components: { schemas: { ...schemas, S: { allOf: refs } } } }))).toEqual([]);
  });
});

describe("$dynamicRef", () => {
  const found = { $dynamicRef: "#node" };
  const content = { "a/b": { schema: found } };
  it.each<[string, unknown, number]>([
    ["a schema", schema(found), 1],
    ["a list", schema({ allOf: [found, found], prefixItems: [found] }), 3],
    // biome-ignore lint/suspicious/noThenProperty: "then" is a JSON Schema keyword
    ["single schemas", schema({ items: found, not: { if: found, then: found, else: found }, contentSchema: found }), 5],
    ["a property called default", schema({ properties: { default: found } }), 1],
    ["a property called x-a", schema({ properties: { "x-a": found } }), 1],
    ["a property called properties", schema({ properties: { properties: found } }), 1],
    ["a property called $dynamicRef", schema({ properties: { $dynamicRef: found } }), 1],
    ["a definition", schema({ $defs: { a: found } }), 1],
    ["a component called x-a", doc({ components: { responses: { "x-a": { description: "", content } } } }), 1],
    ["the default response", get({ responses: { default: { description: "", content } } }), 1],
    ["a response header", get({ responses: { "200": { description: "", headers: { H: { schema: found } } } } }), 1],
    [
      "the header of an encoding",
      get({ requestBody: { content: { "a/b": { encoding: { f: { headers: { H: { schema: found } } } } } } } }),
      1,
    ],
    ["a callback", get({ callbacks: { c: { "{$url}": { post: { requestBody: { content } } } } } }), 1],
    ["a webhook", doc({ webhooks: { w: { post: { requestBody: { content } } } } }), 1],

    ["const, enum, default and examples", schema({ const: found, enum: [found], default: found, example: found, examples: [found] }), 0],
    ["a named example", doc({ components: { examples: { a: { value: found } } } }), 0],
    ["the example of a media type", get({ requestBody: { content: { "a/b": { example: found } } } }), 0],
    ["an extension", schema({ "x-a": found }), 0],
    ["an extension of the paths", api({ "x-a": found }), 0],
    ["an extension of the responses", get({ responses: { ...none, "x-a": found } }), 0],
    ["names", schema({ properties: { $dynamicRef: {} }, patternProperties: { $dynamicRef: {} }, $defs: { $dynamicRef: {} } }), 0],
    ["more names", schema({ dependentSchemas: { $dynamicRef: {} }, dependentRequired: { $dynamicRef: ["a"] } }), 0],
    ["the values of a link", doc({ components: { links: { L: { parameters: found, requestBody: found } } } }), 0],
  ])("in %s", (_, row, want) => {
    // A parsed document has an object for each place, where the rows above share one.
    const document = parsed(JSON.stringify(row));
    expect(readDocuments([document]).problems.map(({ kind }) => kind)).toEqual(Array(want).fill("dynamic_ref"));
  });
});

describe("schemas", () => {
  it("refuses the list-form items of draft 7 and still reads its elements", () => {
    expect(places(schema({ items: [{ type: "null" }] }))).toEqual(["invalid_schema 0 /components/schemas/S/items"]);
    expect(places(schema({ items: [{ $ref: "o.json" }] }))).toEqual(["external_ref 0 /components/schemas/S/items/0/$ref"]);
  });

  it("takes a property called items for a name", () => {
    expect(places(schema({ properties: { items: { type: "array" } } }))).toEqual([]);
  });

  it("are compiled whether they are used or not, and only those the server reads", () => {
    const wrong = { type: "text" };
    const content = { "a/b": { schema: wrong } };
    const document = doc({
      components: { schemas: { S: wrong }, headers: { H: { schema: { ...wrong } } } },
      webhooks: { w: { post: { requestBody: { content: { "a/b": { schema: { ...wrong } } } } } } },
      ...get({ requestBody: { content }, responses: { "200": { $ref: "#/x-r" } } }),
      "x-r": { description: "", content: { "a/b": { schema: { ...wrong } } } },
    });
    expect(places(document).sort()).toEqual([
      "invalid_schema 0 /components/schemas/S/type",
      "invalid_schema 0 /x-r/content/a~1b/schema/type",
    ]);
  });

  it("are found by the object the document writes them as", () => {
    const written = { type: "string" };
    const { schemas, operations } = readDocuments([api({}), get({ requestBody: { content: { "a/b": { schema: written } } } }), 7]);
    expect(schemas.map(({ size }) => size)).toEqual([0, 1, 0]);
    expect(schemas[1]?.get(written)?.type).toEqual(new Set(["string"]));
    expect(operations[0]?.requestBody?.content[0]?.schema?.value).toBe(written);
  });

  it("that do not compile leave the operations of their document declared", () => {
    const { declared, operations } = readDocuments([get({ requestBody: { content: { "a/b": { schema: { type: 7 } } } } })]);
    expect([...(declared ?? [])]).toEqual(["GET /a"]);
    expect(operations).toHaveLength(1);
  });
});

describe("parts the server never reads", () => {
  it("are not checked", () => {
    const callbacks = { c: { "{$url}": { Post: 7, parameters: 7, get: { responses: { "2xx": null } } } }, d: 7 };
    const links = { l: 7 };
    expect(
      places(doc({ tags: 7, servers: 7, webhooks: 7, components: { links, headers: { H: { schema: 7 } } }, ...get({ callbacks }) })),
    ).toEqual([]);
  });

  it("may not leave the document, but may refer to nothing", () => {
    const content = { "a/b": { schema: { $ref: "#/none" } } };
    const callbacks = { c: { $ref: "o.json" }, d: { $ref: "#/none" }, e: { "{$url}": { post: { requestBody: { content } } } } };
    expect(places(get({ callbacks }))).toEqual(["external_ref 0 /paths/~1a/get/callbacks/c/$ref"]);
  });

  it("does not excuse an object that a read part leads to as well", () => {
    const document = doc({
      webhooks: { w: { post: { requestBody: { $ref: "#/x-b" } } } },
      ...get({ requestBody: { $ref: "#/x-b" } }),
      "x-b": {},
    });
    expect(places(document)).toEqual(["invalid_document 0 /x-b"]);
  });
});

describe("several documents", () => {
  it("reports the problems of each", () => {
    expect(
      places(
        "nonsense",
        schema({ $ref: "other.json" }),
        api({ "/readyz": { get: {} }, "/a": { get: {} } }),
        doc({ paths: { "/a": { get: {} } }, components: { schemas: { S: { $dynamicRef: "#x" } } } }),
      ),
    ).toEqual([
      "invalid_document 0 ",
      "external_ref 1 /components/schemas/S/$ref",
      "reserved_path 2 /paths/~1readyz",
      "dynamic_ref 3 /components/schemas/S/$dynamicRef",
      "duplicate_operation 3 /paths/~1a/get",
    ]);
  });

  it("does not tell paths apart by the names of their parameters", () => {
    const [first, second] = ["x", "y"].map((name) => api({ [`/a/{${name}}`]: { parameters: [param(name)], get: {} } }));
    const { operations, declared, problems } = readDocuments([first, second]);
    expect(problems).toEqual([
      {
        kind: "duplicate_operation",
        document: 1,
        pointer: "/paths/~1a~1{y}/get",
        message: "GET /a/{y} is declared by document 0 as /a/{x}",
      },
    ]);
    expect(operations.map(({ document }) => document)).toEqual([0]);
    expect([...(declared ?? [])]).toEqual(["GET /a/{x}", "GET /a/{y}"]);
  });

  it("may declare different methods of one path", () => {
    expect(places(get({}), api({ "/a": { post: {} } }))).toEqual([]);
  });

  it("gives no operations of a document that is invalid", () => {
    expect(readDocuments([get({ operationId: 7 }), api({ "/b": { get: {} } })])).toMatchObject({
      operations: [{ template: { path: "/b" } }],
      declared: undefined,
    });
  });
});

describe("a declared operation", () => {
  const only = (document: Json) => {
    const { operations, problems } = readDocuments([api({}), document]);
    expect(problems).toEqual([]);
    return operations;
  };

  it("holds what the document declares, with each reference followed but those of schemas", () => {
    const [operation] = only(
      doc({
        security: [{ key: [] }],
        components: {
          securitySchemes: { key: { type: "apiKey", in: "query", name: "k" } },
          schemas: { S: { type: "string" } },
          parameters: { Q: { name: "q", in: "query", schema: { $ref: "#/components/schemas/S" } } },
          requestBodies: { B: { required: true, content: { "application/json": { schema: false } } } },
          responses: { R: { description: "", content: { "text/plain": {} } } },
        },
        paths: {
          "/a/{id}": {
            parameters: [param("id"), { name: "x-h", in: "header", schema: {} }, { $ref: "#/components/parameters/Q" }],
            post: {
              operationId: "o",
              parameters: [
                { name: "Accept", in: "header", schema: {} },
                { name: "c", in: "cookie", schema: true },
                { name: "X-H", in: "header", required: true, style: "simple", explode: true, schema: {} },
              ],
              requestBody: { $ref: "#/components/requestBodies/B" },
              responses: { "200": { $ref: "#/components/responses/R" }, default: { description: "" } },
            },
          },
        },
      }),
    );
    const at = "/paths/~1a~1{id}";
    const unset = { required: false, style: undefined, explode: undefined };
    expect(operation).toEqual({
      document: 1,
      pointer: `${at}/post`,
      id: "o",
      method: "POST",
      template: { path: "/a/{id}", shape: "/a/{}", names: ["id"] },
      security: [{ key: [] }],
      parameters: [
        {
          ...unset,
          name: "id",
          in: "path",
          required: true,
          schema: { value: {}, pointer: `${at}/parameters/0/schema` },
          pointer: `${at}/parameters/0`,
        },
        {
          name: "X-H",
          in: "header",
          required: true,
          style: "simple",
          explode: true,
          schema: { value: {}, pointer: `${at}/post/parameters/2/schema` },
          pointer: `${at}/post/parameters/2`,
        },
        {
          ...unset,
          name: "q",
          in: "query",
          schema: { value: { $ref: "#/components/schemas/S" }, pointer: "/components/parameters/Q/schema" },
          pointer: "/components/parameters/Q",
        },
        {
          ...unset,
          name: "c",
          in: "cookie",
          schema: { value: true, pointer: `${at}/post/parameters/1/schema` },
          pointer: `${at}/post/parameters/1`,
        },
      ],
      plans: ["id", "X-H", "q", "c"].map((name) => expect.objectContaining({ name })),
      requestBody: {
        required: true,
        content: [
          {
            mediaType: "application/json",
            schema: { value: false, pointer: "/components/requestBodies/B/content/application~1json/schema" },
            pointer: "/components/requestBodies/B/content/application~1json",
          },
        ],
        pointer: "/components/requestBodies/B",
      },
      responses: [
        {
          status: "200",
          content: [{ mediaType: "text/plain", schema: undefined, pointer: "/components/responses/R/content/text~1plain" }],
          pointer: "/components/responses/R",
        },
        { status: "default", content: [], pointer: `${at}/post/responses/default` },
      ],
      examples: [],
    });
  });

  it("comes from the path item before the one its $ref leads to", () => {
    const shared = { parameters: [param("x")], get: { operationId: "shared" }, post: { operationId: "hidden" } };
    const operations = only(
      doc({
        paths: { "/a~/{x}": { $ref: "#/components/pathItems/P", parameters: [], post: { operationId: "own" } } },
        components: { pathItems: { P: shared } },
      }),
    );
    expect(operations.map(({ method, id, pointer, parameters }) => [method, id, pointer, parameters.length])).toEqual([
      ["GET", "shared", "/components/pathItems/P/get", 1],
      ["POST", "own", "/paths/~1a~0~1{x}/post", 1],
    ]);
  });

  it("is open without security, and with an empty list in place of the document's", () => {
    const securitySchemes = { key: { type: "http", scheme: "basic" } };
    const paths = { "/a": { get: {}, put: { security: [] }, post: { security: [{}] } } };
    const security = (members: Json) =>
      only(doc({ components: { securitySchemes }, paths, ...members })).map((operation) => operation.security);
    expect(security({})).toEqual([[], [], [{}]]);
    expect(security({ security: [{ key: [] }] })).toEqual([[{ key: [] }], [], [{}]]);
  });

  it("holds the examples of its responses by status, media type and name", () => {
    const [operation] = only(
      doc({
        components: { examples: { E: { value: { a: 1 } } } },
        ...get({
          responses: {
            default: { description: "", content: { "b/b": { example: null }, "a/a": { examples: { z: { value: 2 }, b: { value: 1 } } } } },
            "200": {
              description: "",
              content: {
                "a/a": { examples: { e: { $ref: "#/components/examples/E" }, f: { externalValue: "https://e.com" }, g: { value: null } } },
              },
            },
            "204": { description: "" },
          },
        }),
      }),
    );
    expect(operation?.examples).toEqual([
      { status: "200", mediaType: "a/a", name: "e", value: { a: 1 } },
      { status: "200", mediaType: "a/a", name: "g", value: null },
      { status: "default", mediaType: "a/a", name: "b", value: 1 },
      { status: "default", mediaType: "a/a", name: "z", value: 2 },
      { status: "default", mediaType: "b/b", name: undefined, value: null },
    ]);
  });
});

describe("hostile documents", () => {
  it("reads names that a prototype has as names", () => {
    const text = `{"openapi":"3.1.0","info":{"title":"t","version":"1"},
      "components":{"schemas":{"__proto__":{"type":"string"},"constructor":{"$ref":"#/components/schemas/__proto__"}},
        "securitySchemes":{"__proto__":{"type":"http","scheme":"basic"}}},
      "paths":{"/__proto__":{"get":{"security":[{"__proto__":[]}]}},"/constructor/{__proto__}":{
        "parameters":[{"name":"__proto__","in":"path","required":true,"schema":{"$ref":"#/components/schemas/constructor"}}],"get":{}}}}`;
    const { operations, problems } = readDocuments([parsed(text)]);
    expect(problems).toEqual([]);
    expect(operations.map(({ template }) => template.path)).toEqual(["/__proto__", "/constructor/{__proto__}"]);
    expect(places(parsed(`{"__proto__":{"openapi":"3.1.0"}}`))).toEqual(["invalid_document 0 /openapi"]);
    expect(places(doc({ paths: parsed(`{"__proto__":{}}`) }))).toEqual(["invalid_document 0 /paths/__proto__"]);
  });

  it("ends on parsed objects that hold themselves", () => {
    const loop: Json = { type: "object" };
    loop.properties = { loop };
    const response: Json = { description: "" };
    response.content = { "a/b": { schema: loop } };
    response.headers = { H: response };
    expect(places(doc({ components: { schemas: { loop } }, ...get({ responses: { "200": response } }) }))).toEqual([]);
  });

  it("reads schemas nested deeper than the stack", () => {
    let nested: Json = { $dynamicRef: "#x" };
    for (let depth = 0; depth < 8_000; depth++) {
      nested = { not: nested };
    }
    expect(readDocuments([schema(nested)]).problems.map(({ kind }) => kind)).toEqual(["dynamic_ref"]);
  });

  const reference = (kind: string, name: string) => ({ $ref: `#/components/${kind}/${name}` });

  // Documents apart, since each replacement has the whole of its document read.
  it.each<[string, Json]>([
    [
      "an operation and its responses",
      {
        security: [{ key: [] }],
        paths: {
          "/shared/{id}": { parameters: [param("id")], post: { operationId: "o", responses: { "200": reference("responses", "R") } } },
        },
        components: {
          responses: { R: { description: "", content: { "a/b": { examples: { e: reference("examples", "E") } } } } },
          examples: { E: { value: 1 } },
          securitySchemes: { key: { type: "apiKey", in: "header", name: "K" } },
        },
      },
    ],
    [
      "a shared path and its parameters",
      {
        paths: { "/shared": reference("pathItems", "P") },
        components: {
          pathItems: {
            P: { parameters: [reference("parameters", "Q")], get: { security: [], parameters: [{ name: "h", in: "header", schema: {} }] } },
          },
          parameters: { Q: { name: "q", in: "query", schema: reference("schemas", "S") } },
          schemas: { S: { type: ["object", "array"], properties: { s: reference("schemas", "S") }, allOf: [{ items: {} }] } },
        },
      },
    ],
    [
      "a request body and a callback",
      {
        paths: {
          "/shared": {
            post: { requestBody: reference("requestBodies", "B"), callbacks: { c: { "{$url}": { post: { responses: none } } } } },
          },
        },
        components: {
          requestBodies: { B: { content: { "a/b": { schema: {}, examples: { e: reference("examples", "E") } } } } },
          examples: { E: { value: 1 } },
        },
      },
    ],
  ])("throws on no document in which any one value is replaced, in one with %s", (_, members) => {
    const root = parsed(JSON.stringify(doc(members)));
    expect(places(root)).toEqual([]);
    const [path] = Object.keys(members.paths as Json) as [string];
    const toPath = { $ref: `#/paths/${path.replaceAll("/", "~1")}` };
    let replaced = 0;
    const mutate = (node: unknown) => {
      if (typeof node !== "object" || node === null) {
        return;
      }
      const holder = node as Json;
      for (const [key, original] of Object.entries(holder)) {
        for (const replacement of [null, {}, [], [null], "x", 7, true, { $ref: "#/components" }, toPath]) {
          holder[key] = replacement;
          expect(() => readDocuments([root])).not.toThrow();
          replaced++;
        }
        holder[key] = original;
        mutate(original);
      }
    };
    mutate(root);
    expect(replaced).toBeGreaterThan(200);
  });
});
