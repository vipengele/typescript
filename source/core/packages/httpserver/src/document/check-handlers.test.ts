import { describe, expect, it } from "vitest";
import { checkHandlers, readDocuments } from "./index";

const head = { openapi: "3.1.0", info: { title: "t", version: "1" } };
const id = { name: "id", in: "path", required: true, schema: {} };
const read = readDocuments([{ ...head, paths: { "/a": { get: {} }, "/a/{id}": { parameters: [id], get: {}, post: {} } } }]);

const kinds = (...args: Parameters<typeof checkHandlers>) => checkHandlers(...args).map(({ kind, message }) => `${kind} ${message}`);

describe("checkHandlers", () => {
  const all = [
    { method: "GET", path: "/a" },
    { method: "GET", path: "/a/{id}" },
    { method: "POST", path: "/a/{id}" },
  ];

  it("finds nothing when every operation has its handler", () => {
    expect(checkHandlers(read, all, false)).toEqual([]);
  });

  it("places an operation without a handler in its document", () => {
    expect(checkHandlers(read, all.slice(0, 2), false)).toEqual([
      { kind: "missing_handler", document: 0, pointer: "/paths/~1a~1{id}/post", message: "POST /a/{id} has no handler" },
    ]);
  });

  it("misses no handler where a catchAll serves the rest", () => {
    expect(checkHandlers(read, [], true)).toEqual([]);
  });

  it("places a handler without an operation, and a second one, in no document", () => {
    const handlers = [...all, { method: "GET", path: "/a/{other}" }, { method: "get", path: "/a" }, { method: "GET", path: "/a" }];
    expect(checkHandlers(read, handlers, true)).toEqual([
      {
        kind: "unknown_operation",
        document: undefined,
        pointer: "",
        message: "GET /a/{other} has a handler and no document declares it",
      },
      { kind: "unknown_operation", document: undefined, pointer: "", message: "get /a has a handler and no document declares it" },
      { kind: "duplicate_handler", document: undefined, pointer: "", message: "GET /a has more than one handler" },
    ]);
  });

  it("reports an unknown operation that is registered twice once as unknown", () => {
    const handler = { method: "GET", path: "/__proto__" };
    expect(kinds(read, [handler, handler], true)).toEqual([
      "unknown_operation GET /__proto__ has a handler and no document declares it",
      "duplicate_handler GET /__proto__ has more than one handler",
    ]);
  });

  it("calls no operation unknown when a document could not be read", () => {
    expect(checkHandlers(readDocuments([{}]), all, false)).toEqual([]);
  });

  it("knows an operation under the parameter names of each document that declares it", () => {
    const other = { ...head, paths: { "/a/{x}": { get: { parameters: [{ ...id, name: "x" }] } } } };
    const twice = readDocuments([{ ...head, paths: { "/a/{id}": { parameters: [id], get: {} } } }, other]);
    expect(kinds(twice, [{ method: "GET", path: "/a/{x}" }], false)).toEqual(["missing_handler GET /a/{id} has no handler"]);
  });
});
