import { judge, readJson, type Schema } from "@vipengele/ts-core-jsonschema";
import { describe, expect, it } from "vitest";
import bodies from "../contract/bodies.json";
import { readDocuments } from "./index";

describe("a recursive body of the contract", () => {
  it.each([
    "a body refused by both branches of anyOf at every level is judged",
    "a body whose members two branches of anyOf lead to is served",
    "a wrong value that two branches of allOf lead to at every level is listed",
  ])("%s", (name) => {
    const found = bodies.cases.find((testCase) => testCase.name === name);
    const {
      documents,
      request,
      expect: expected,
    } = found as unknown as {
      documents: ["branches"];
      request: { target: "/any" | "/all"; body: string };
      expect: { errors?: readonly { path: string }[] };
    };
    const contract = bodies.documents[documents[0]];
    const { problems, schemas } = readDocuments([contract]);
    expect(problems).toEqual([]);
    const schema = contract.paths[request.target].post.requestBody.content["application/json"].schema;
    const body = readJson(request.body, 1000);
    if (!body.ok) {
      throw new Error(`the body is ${body.reason}`);
    }

    const judgement = judge(schemas[0]?.get(schema) as Schema, body.root, { allErrors: true });

    expect(judgement.valid ? [] : judgement.failures.map(({ pointer }) => pointer)).toEqual(expected.errors?.map(({ path }) => path) ?? []);
  });
});
