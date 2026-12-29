import { describe, expect, it } from "vitest";
import { readDocuments } from "../document";
import { createMatcher } from "./matcher";

/** The matcher of documents, each given as lines of "METHOD path". */
function matcherOf(...documents: string[]) {
  const read = readDocuments(
    documents.map((lines) => {
      const paths: Record<string, Record<string, unknown>> = {};
      for (const line of lines.split("\n")) {
        const [method, path] = line.split(/ (.*)/) as [string, string];
        const parameters = [...path.matchAll(/\{([^}]*)\}/g)].map(([, name]) => ({ name, in: "path", required: true, schema: {} }));
        paths[path] = { ...paths[path], [method.toLowerCase()]: { parameters, responses: { "204": { description: "none" } } } };
      }
      return { openapi: "3.1.0", info: { title: "t", version: "1" }, paths };
    }),
  );
  expect(read.problems).toEqual([]);
  const match = createMatcher(read.operations);
  return (request: string) => {
    const [method, path] = request.split(/ (.*)/) as [string, string];
    const found = match(method, path);
    if (found === undefined) {
      return "404";
    }
    const { operation, params, allow } = found;
    return operation === undefined ? `405 ${allow.join(" ")}` : [`${operation.method} ${operation.template.path}`, params];
  };
}

const pets = "GET /pets\nPOST /pets\nGET /pets/mine\nGET /pets/{id}\nPOST /pets/{id}\nDELETE /pets/{id}";
const overlapping = "GET /a/{x}\nGET /{y}/b";

describe("createMatcher", () => {
  it.each<[documents: string[], request: string, found: string, params?: Record<string, string>]>([
    [[pets], "GET /pets", "GET /pets"],
    [[pets], "POST /pets", "POST /pets"],
    [[pets], "GET /pets/7", "GET /pets/{id}", { id: "7" }],
    [[pets], "GET /pets/mine", "GET /pets/mine"],
    [[pets], "POST /pets/mine", "405 GET HEAD"],
    [[pets], "PUT /pets/7", "405 DELETE GET HEAD POST"],
    [[pets], "get /pets", "405 GET HEAD POST"],
    [[pets], "GET /dogs", "404"],
    [[pets], "GET ", "404"],
    [[pets], "GET *", "404"],
    [[pets], "HEAD /pets/mine", "GET /pets/mine"],
    [["POST /a"], "HEAD /a", "405 POST"],
    [["GET /a\nHEAD /a"], "HEAD /a", "HEAD /a"],
    [["GET /a", "HEAD /a"], "HEAD /a", "HEAD /a"],
    [[pets], "GET /pets/", "404"],
    [[pets], "GET /pets/7/", "404"],
    [["GET /a\nGET /a/"], "GET /a/", "GET /a/"],
    [[pets], "GET /pets/a%2Fb", "GET /pets/{id}", { id: "a%2Fb" }],
    [[pets], "GET /pets%2Fmine", "404"],
    [[pets], "GET /pets/%6Dine", "GET /pets/{id}", { id: "%6Dine" }],
    [[pets], "GET /pets/..", "GET /pets/{id}", { id: ".." }],
    [[pets], "GET /pets/%2e%2e", "GET /pets/{id}", { id: "%2e%2e" }],
    [[pets], "GET /pets/x/../mine", "404"],
    [[pets], "GET //pets", "404"],
    [[pets], "GET /pets//mine", "404"],
    // biome-ignore lint/security/noSecrets: an escaped path, not a secret
    [[pets], "GET /pets/café au lait", "GET /pets/{id}", { id: "caf%C3%A9%20au%20lait" }],
    [[pets], "GET /pets/%EF%BB%BF%FF", "GET /pets/{id}", { id: "%EF%BB%BF%FF" }],
    [["GET /{x}F\nGET /{x}"], "GET /a%2F", "404"],
    [[overlapping], "GET /a/b", "GET /a/{x}", { x: "b" }],
    [[overlapping], "GET /c/b", "GET /{y}/b", { y: "c" }],
    [["GET /{y}/b", "GET /a/{x}"], "GET /a/b", "GET /a/{x}", { x: "b" }],
    [["GET /a/{x}/c\nGET /a/b/{y}"], "GET /a/b/c", "GET /a/b/{y}", { y: "c" }],
    [["GET /{x}/{y}\nGET /{z}/b"], "GET /a/b", "GET /{z}/b", { z: "a" }],
    [["GET /a/{x}/c\nGET /{y}/b/d"], "GET /a/b/d", "GET /{y}/b/d", { y: "a" }],
    [["GET /{a}/b/c\nGET /a/{x}/{y}"], "GET /a/b/c", "GET /a/{x}/{y}", { x: "b", y: "c" }],
    [["GET /{x}\nGET /v{x}"], "GET /v1", "GET /v{x}", { x: "1" }],
    [["GET /v{x}"], "GET /v", "404"],
    [["GET /v{x}"], "GET /w1", "404"],
    [["GET /{x}\nGET /{x}.json"], "GET /a.json", "GET /{x}.json", { x: "a" }],
    [["GET /{x}.json"], "GET /a.yaml", "404"],
    [["GET /{x}.json\nGET /a.json"], "GET /a.json", "GET /a.json"],
    [["GET /{x}-{y}"], "GET /a-b-c", "GET /{x}-{y}", { x: "a-b", y: "c" }],
    [["GET /{x}{y}"], "GET /abc", "GET /{x}{y}", { x: "ab", y: "c" }],
    [["GET /{x}{y}"], "GET /a", "404"],
    [["GET /{x}-{y}"], "GET /-b", "404"],
    [["GET /{x}-{y}"], "GET /a-", "404"],
    [["GET /{x}-{y}"], "GET /ab", "404"],
    [["GET /{x}--{y}"], "GET /-", "404"],
    [["GET /{__proto__}"], "GET /a", "GET /{__proto__}", Object.fromEntries([["__proto__", "a"]])],
    [["GET /caf%C3%A9"], "GET /café", "GET /caf%C3%A9"],
    [["GET /a.c"], "GET /abc", "404"],
    [["GET /a/{x}", "POST /a/{y}"], "POST /a/1", "POST /a/{y}", { y: "1" }],
    [["GET /a\nGET /a/b"], "GET /a/b", "GET /a/b"],
    [["GET /a/b\nGET /a"], "GET /a", "GET /a"],
  ])("%j answers %s with %s", (documents, request, found, params = {}) => {
    const expected = found.startsWith("4") ? found : [found, params];
    expect(matcherOf(...documents)(request)).toStrictEqual(expected);
  });

  it("does not depend on the order of the operations", () => {
    const lines = ["GET /a/b", "GET /a/{x}", "GET /{y}/b", "GET /{y}/{x}"];
    for (const order of [lines, [...lines].reverse()]) {
      const match = matcherOf(order.join("\n"));
      expect([match("GET /a/b"), match("GET /a/c"), match("GET /c/b"), match("GET /c/d")]).toEqual([
        ["GET /a/b", {}],
        ["GET /a/{x}", { x: "c" }],
        ["GET /{y}/b", { y: "c" }],
        ["GET /{y}/{x}", { y: "c", x: "d" }],
      ]);
    }
  });
});
