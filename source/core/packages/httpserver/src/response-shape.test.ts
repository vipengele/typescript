import { describe, expect, it } from "vitest";
import { type DeclaredOperation, readDocuments } from "./document";
import { createResponseCheck, isResponseRefusedError } from "./response-shape";

const content = (mediaType: string, schema?: unknown) => ({ description: "d", content: { [mediaType]: { schema } } });
const none = { description: "d" };

const document = {
  openapi: "3.1.0",
  info: { title: "t", version: "1" },
  paths: {
    "/a": {
      get: {
        responses: {
          "200": content("application/json", { type: "object", required: ["id"] }),
          "201": content("text/*", false),
          "204": content("application/json"),
          "205": none,
          "2XX": content("application/merge+json", { type: "array" }),
          "404": none,
          default: content("application/json", true),
        },
      },
      put: { responses: { "200": content("*/*") } },
      head: { responses: { "200": content("application/json", { type: "object" }) } },
    },
  },
};

const { operations, schemas } = readDocuments([document]);
const check = createResponseCheck({ operations, schemas });
const [get, put, head] = ["GET", "PUT", "HEAD"].map((method) => operations.find((operation) => operation.method === method)) as [
  DeclaredOperation,
  DeclaredOperation,
  DeclaredOperation,
];

const answer = (status: number, type: string | undefined, body: BodyInit | null = null): Response =>
  new Response(typeof body === "string" ? new TextEncoder().encode(body) : body, {
    status,
    headers: type === undefined ? {} : { "Content-Type": type },
  });

/** What refuses `response`, or `undefined` when it is to be sent. */
async function refusal(response: Response, operation = get): Promise<[string, string] | undefined> {
  try {
    await check(operation, response);
    return undefined;
  } catch (thrown) {
    if (isResponseRefusedError(thrown)) {
      return [thrown.keyword, thrown.location];
    }
    throw thrown;
  }
}

/** A body that yields `chunks` and then neither ends nor fails. */
function endless(...chunks: string[]) {
  const state = { cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(new TextEncoder().encode(chunk));
      }
    },
    cancel() {
      state.cancelled = true;
      throw new Error("a failure to cancel changes nothing");
    },
  });
  return { stream, state };
}

describe("createResponseCheck", () => {
  it.each<[string, Response]>([
    ["a JSON body its schema accepts", answer(200, "Application/JSON; charset=utf-8", '{"id":1}')],
    ["a range of statuses before the default", answer(202, "application/merge+json", "[]")],
    ["the default", answer(302, "application/json", "1")],
    ["a null-body status that declares content", answer(204, undefined)],
    ["no body where none is declared", answer(205, undefined)],
    ["an empty body where none is declared", answer(404, undefined, "")],
    ["a declared 4xx without content in problem+json", answer(404, "application/problem+json", "no JSON")],
    ["1000 levels", answer(302, "application/json", "[".repeat(1000) + "]".repeat(1000))],
    ["a whole number too large to be held exactly", answer(302, "application/json", "9007199254740993")],
  ])("takes %s", async (_, response) => {
    expect(await refusal(response)).toBeUndefined();
  });

  it.each<[string, Response, [string, string]]>([
    ["a body its schema refuses", answer(200, "application/json", "{}"), ["required", ""]],
    ["a range judged by its schema", answer(202, "application/merge+json", "{}"), ["type", ""]],
    ["1001 levels", answer(302, "application/json", "[".repeat(1001) + "]".repeat(1001)), ["depth", ""]],
    ["a body that is not JSON", answer(302, "application/json", "{"), ["json", ""]],
    ["a repeated name", answer(302, "application/json", '{"a":1,"a":1}'), ["repeated-name", ""]],
    ["a body that is not UTF-8", answer(302, "application/json", new Uint8Array([0xff])), ["utf-8", ""]],
    ["no body where JSON is declared", answer(200, "application/json"), ["json", ""]],
    ["no content type where content is declared", answer(200, undefined, "{}"), ["content-type", ""]],
    ["a media type that is not declared", answer(200, "text/plain", "x"), ["content-type", ""]],
    ["a body where no content is declared", answer(404, "text/plain", "x"), ["content", ""]],
  ])("refuses %s", async (_, response, expected) => {
    expect(await refusal(response)).toEqual(expected);
  });

  it("refuses a JSON body the handler compressed, whatever its Content-Encoding", async () => {
    const compressed = () => new Blob(['{"id":1}']).stream().pipeThrough(new CompressionStream("gzip"));
    const encoded = new Response(compressed(), { headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" } });

    expect(await refusal(encoded)).toEqual(["utf-8", ""]);
    expect(await refusal(answer(200, "application/json", compressed()))).toEqual(["utf-8", ""]);
  });

  it.each<[string, Response, [string, string] | undefined]>([
    ["takes headers with a declared type", answer(200, "application/json"), undefined],
    ["takes headers without a type", answer(200, undefined), undefined],
    ["refuses headers with an undeclared type", answer(200, "text/plain"), ["content-type", ""]],
    ["refuses headers of an undeclared status", answer(201, "application/json"), ["status", ""]],
    ["judges a body that is given", answer(200, "application/json", "[]"), ["type", ""]],
  ])("of a declared HEAD %s", async (_, response, expected) => {
    expect(await refusal(response, head)).toEqual(expected);
  });

  it("refuses an undeclared status, unless it is a 4xx or 5xx in problem+json", async () => {
    expect(await refusal(answer(201, "text/plain", "x"), put)).toEqual(["status", ""]);
    expect(await refusal(answer(302, "application/problem+json"), put)).toEqual(["status", ""]);
    expect(await refusal(answer(409, "application/problem+json", "no JSON"), put)).toBeUndefined();
    expect(await refusal(answer(503, "application/problem+json"), put)).toBeUndefined();
  });

  it.each<[string, unknown, string]>([
    ["keeps a declared name", { age: "x" }, "/age"],
    ["masks an undeclared name", { users: { "a@b.test": { age: "x" } } }, "/users/*/age"],
    ["keeps an array index", { list: [0, "x"] }, "/list/1"],
    ["masks an all-digit name of an object", { users: { "4111": { age: "x" } } }, "/users/*/age"],
    ["masks a name with a slash and a tilde", { users: { "a/~b": { age: "x" } } }, "/users/*/age"],
    ["keeps a declared name with a slash and a tilde", { "c/~d": "x" }, "/c~1~0d"],
    ["keeps a name that is only required", { users: { u: { id: 1 } } }, "/users/*/id"],
    ["keeps a name that is only a dependent requirement", { users: { u: { on: 1 } } }, "/users/*/on"],
    ["keeps a name that only depends on another", { users: { u: { if: 1, on: "s" } } }, "/users/*/if"],
  ])("%s in the location", async (_, body, location) => {
    const integer = { type: "integer" };
    const user = {
      properties: { age: integer },
      required: [],
      dependentRequired: { if: ["on"] },
      additionalProperties: { type: "string" },
    };
    const schema = {
      properties: {
        age: integer,
        list: { items: integer },
        "c/~d": integer,
        users: { additionalProperties: user },
      },
      not: { required: ["id"] },
    };
    const read = readDocuments([{ ...document, paths: { "/a": { get: { responses: { "200": content("application/json", schema) } } } } }]);
    const [operation] = read.operations as [DeclaredOperation];

    await expect(createResponseCheck(read)(operation, answer(200, "application/json", JSON.stringify(body)))).rejects.toMatchObject({
      location,
    });
  });

  it("gives a JSON body it has read as the same bytes, status and headers", async () => {
    const response = new Response(new TextEncoder().encode(' { "id" : 1 } '), {
      status: 200,
      headers: { "Content-Type": "application/json", "X-A": "1" },
    });

    const sent = await check(get, response);

    expect([sent.status, sent.headers.get("X-A"), await sent.text()]).toEqual([200, "1", ' { "id" : 1 } ']);
  });

  it("leaves a body that is not JSON unread, whatever its schema says", async () => {
    const response = answer(201, "text/plain", endless("a").stream);

    expect(await check(get, response)).toBe(response);
    expect(response.bodyUsed).toBe(false);
  });

  it("refuses at its first byte a body that never ends where no content is declared, and releases it", async () => {
    const { stream, state } = endless("", "a");

    expect(await refusal(answer(404, "text/plain", stream))).toEqual(["content", ""]);
    expect(state.cancelled).toBe(true);
  });

  it("releases the body it refuses unread", async () => {
    const { stream, state } = endless();

    expect(await refusal(answer(200, "text/plain", stream))).toEqual(["content-type", ""]);
    expect(state.cancelled).toBe(true);
  });

  it("rejects a body already read rather than take it for an empty one", async () => {
    const response = answer(404, undefined, "x");
    await response.text();

    await expect(check(get, response)).rejects.toThrow("already read");
  });
});
