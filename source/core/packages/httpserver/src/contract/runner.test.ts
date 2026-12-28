import { describe, expect, it } from "vitest";
import { HttpServer } from "../index";
import { type CaseRequest, type Expectation, readCaseFile } from "./cases.test-support";
import { compare, type Outcome } from "./compare.test-support";
import { sendToHandle } from "./runner.test-support";

const request: CaseRequest = { method: "GET", target: "/a", headers: { Origin: "https://app.example" } };

const problem = { type: "about:blank", title: "Bad Request", status: 400, detail: "d", instance: "/a", code: "c", request_id: "r" };
const errors = [
  { in: "query", path: "q", message: "one" },
  { in: "body", path: "/n", message: "two" },
];

const refusal = (body: object = { ...problem, errors }, status = 400, type = "application/problem+json") =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": type } });

const places = errors.map(({ in: place, path }) => ({ in: place, path }));
const refused: Expectation = { status: 400, code: "c", errors: [...places].reverse() };

const came = (response: Response, more: Partial<Outcome> = {}): Outcome => ({ response, calls: [], asked: [], ...more });

const ran = [{ operation: "GET /a", catchAll: true }];
const question = { caller: "u", operation: "GET /a", security: [{ key: ["read", "write"] }] };

describe("compare", () => {
  it.each<[string, Expectation, () => Outcome]>([
    ["a refusal with its errors in another order", refused, () => came(refusal())],
    [
      "the Allow header in another order",
      { status: 204, allow: ["PUT", "GET"] },
      () => came(new Response(null, { status: 204, headers: { Allow: "GET, PUT" } })),
    ],
    [
      "the handler that ran and the question asked",
      { status: 200, operation: "GET /a", catchAll: true, body: "x", asked: question },
      () => came(new Response("x"), { calls: ran, asked: [question] }),
    ],
    [
      "a granted preflight",
      { preflightGranted: true },
      () => came(new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "https://app.example" } })),
    ],
  ])("accepts %s", async (_, expected, outcome) => {
    await expect(compare(request, expected, outcome())).resolves.toBeUndefined();
  });

  it.each<[string, Expectation, () => Outcome]>([
    ["a handler that ran unexpectedly", { status: 200, body: "" }, () => came(new Response(""), { calls: ran })],
    ["a handler that did not run", { status: 200, operation: "GET /a", body: "" }, () => came(new Response(""))],
    ["another operation", { status: 200, operation: "GET /b", catchAll: true, body: "" }, () => came(new Response(""), { calls: ran })],
    ["a handler in place of catchAll", { status: 200, operation: "GET /a", body: "" }, () => came(new Response(""), { calls: ran })],
    ["a question not expected", { status: 200, body: "" }, () => came(new Response(""), { asked: [question] })],
    ["a question not asked", { status: 200, body: "", asked: question }, () => came(new Response(""))],
    ["another status", { status: 204 }, () => came(new Response(""))],
    ["another body", { status: 200, body: "x" }, () => came(new Response("xy"))],
    ["a missing method of Allow", { status: 204, allow: ["GET", "PUT"] }, () => came(new Response(null, { status: 204 }))],
    ["a preflight that names no origin", { preflightGranted: true }, () => came(new Response(null, { status: 204 }))],
    ["a refused preflight", { preflightGranted: true }, () => came(new Response(null, { status: 403 }))],
    ["a refusal that is not problem details", refused, () => came(refusal(undefined, 400, "application/json"))],
    ["a problem without a request_id", refused, () => came(refusal({ ...problem, errors, request_id: "" }))],
    ["a problem of another status", refused, () => came(refusal({ ...problem, errors, status: 401 }))],
    ["another code", refused, () => came(refusal({ ...problem, errors, code: "other" }))],
    ["a refusal in a case without a code", { status: 400 }, () => came(refusal())],
    ["errors in another place", refused, () => came(refusal({ ...problem, errors: [errors[0]] }))],
    ["errors on another status than 400", { status: 409, code: "c" }, () => came(refusal({ ...problem, status: 409, errors }, 409))],
    ["a code on a success", { status: 200, code: "c" }, () => came(new Response(""))],
  ])("rejects %s", async (_, expected, outcome) => {
    await expect(compare(request, expected, outcome())).rejects.toHaveProperty("name", "AssertionError");
  });
});

describe("readCaseFile", () => {
  const valid = { name: "n", documents: ["d"], request: { method: "GET", target: "/" }, expect: { status: 200 } };
  const fileOf = (...cases: object[]) => ({ documents: { d: {} }, cases });

  it.each<[string, object]>([
    ["file", { ...fileOf(valid), extra: 1 }],
    ["case", fileOf({ ...valid, extra: 1 })],
    ["server", fileOf({ ...valid, server: { extra: 1 } })],
    ["cors", fileOf({ ...valid, server: { cors: { extra: 1 } } })],
    ["handler", fileOf({ ...valid, handlers: [{ operation: "GET /", respond: { status: 200 }, extra: 1 }] })],
    ["catchAll", fileOf({ ...valid, catchAll: { respond: { status: 200 }, extra: 1 } })],
    ["respond", fileOf({ ...valid, catchAll: { respond: { status: 200, extra: 1 } } })],
    ["refuse", fileOf({ ...valid, catchAll: { refuse: { status: 403, code: "c", extra: 1 } } })],
    ["request", fileOf({ ...valid, request: { ...valid.request, extra: 1 } })],
    ["expect", fileOf({ ...valid, expect: { status: 200, extra: 1 } })],
    ["error", fileOf({ ...valid, expect: { status: 400, errors: [{ in: "body", path: "", extra: 1 }] } })],
    ["asked", fileOf({ ...valid, expect: { status: 200, asked: { extra: 1 } } })],
    ["startup", fileOf({ name: "n", documents: [], startup: { problems: [], extra: 1 } })],
  ])("rejects an unknown member of a %s", (_, file) => {
    expect(() => readCaseFile(file)).toThrow('unknown member "extra"');
  });

  it.each<[string, object]>([
    ["no case", fileOf()],
    ["a name used twice", fileOf(valid, valid)],
    ["an unknown document", fileOf({ ...valid, documents: ["e"] })],
    ["a handler that neither responds nor refuses", fileOf({ ...valid, catchAll: {} })],
    ["both startup and a request", fileOf({ ...valid, startup: { problems: [] } })],
    ["a request without expect", fileOf({ ...valid, expect: undefined })],
    ["no status", fileOf({ ...valid, expect: {} })],
    ["a code beside a body", fileOf({ ...valid, expect: { status: 400, code: "c", body: "" } })],
  ])("rejects a file with %s", (_, file) => {
    expect(() => readCaseFile(file)).toThrow();
  });
});

describe("sendToHandle", () => {
  it("sends the body with its length in bytes and adds no Content-Type", async () => {
    let got: [Headers, string] | undefined;
    const server = HttpServer.builder().build();
    server.handle = async ({ headers, body }) => {
      got = [headers, await new Response(body).text()];
      return new Response();
    };

    await sendToHandle(server, { method: "POST", target: "/a", headers: { Host: "localhost" }, body: "é" });

    expect([...(got?.[0] ?? [])]).toEqual([
      ["content-length", "2"],
      ["host", "localhost"],
    ]);
    expect(got?.[1]).toBe("é");
  });
});
