import { describe, expect, it } from "vitest";
import { readDocuments } from "./document";
import { isRequestRefusedError } from "./errors";
import { createRequestCheck } from "./request-shape";

const { operations, schemas, problems } = readDocuments([
  {
    openapi: "3.1.0",
    info: { title: "t", version: "1" },
    paths: {
      "/a": {
        post: {
          parameters: [{ name: "n", in: "query", schema: { type: "integer" } }],
          requestBody: { content: { "application/json": { schema: { type: "array", items: { type: "string" } } } } },
        },
      },
    },
  },
]);

const check = createRequestCheck({ operations, schemas, maxBodyBytes: 1000, bodyTimeoutMs: 1000 });

function ask(query: string, body: string, type = "application/json") {
  const [operation] = operations;
  return check(operation as NonNullable<typeof operation>, {
    path: {},
    query,
    headers: new Headers({ "Content-Type": type }),
    body: new Blob([body]).stream(),
  });
}

async function refusalOf(answer: Promise<unknown>) {
  const thrown = await answer.then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!isRequestRefusedError(thrown)) {
    throw new Error("not refused");
  }
  return thrown;
}

describe("createRequestCheck", () => {
  it("reads the documents of the test", () => {
    expect(problems).toEqual([]);
  });

  it("gives the converted parameters and body", async () => {
    expect(await ask("n=7", '["x"]')).toEqual({ path: {}, query: { n: 7 }, header: {}, cookie: {}, body: ["x"] });
  });

  it("lists the failures of the parameters before those of the body", async () => {
    const refusal = await refusalOf(ask("n=x", "[1]"));

    expect([refusal.status, refusal.code, refusal.errors.map(({ in: place, path }) => [place, path])]).toEqual([
      400,
      "bad_request",
      [
        ["query", "n"],
        ["body", "/0"],
      ],
    ]);
  });

  it("lists at most 100 failures of the parameters and the body together", async () => {
    const failing = async (parameters: number) => {
      const query = Array.from({ length: parameters }, (_, i) => `u${i}`).join("&");
      const { errors } = await refusalOf(ask(query, "[1]"));
      return [errors.length, errors.at(-1)?.in];
    };

    expect(await failing(99)).toEqual([100, "body"]);
    expect(await failing(100)).toEqual([100, "query"]);
  });

  it("refuses the media type of a body although a parameter fails too", async () => {
    const refusal = await refusalOf(ask("n=x", "x", "text/plain"));

    expect([refusal.status, refusal.errors]).toEqual([415, []]);
  });
});
