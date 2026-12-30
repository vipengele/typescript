import { describe, expect, test } from "vitest";
import type { CaseFile, CaseRequest, ContractCase } from "../contract/cases.test-support";
import { FILES } from "../contract/files.test-support";
import { type Came, runCase } from "../contract/runner.test-support";
import { WIRE } from "../contract/wire.test-support";
import { sendVerbatim, useWorker } from "../workerd.test-support";

// The built package in real workerd, without `nodejs_compat`. The Worker builds its server and
// configures logging at module scope, where workerd refuses random values and timers.

// `/wait/{name}` logs, waits until the other request has logged too, and logs again. The wait polls
// on a timer of its own request, since workerd ties a promise to the request that made it.
const WORKER = `
import { HttpServer } from "@vipengele/ts-core-httpserver";
import { toWorker } from "@vipengele/ts-core-httpserver/cloudflare";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";

const sink = createTestSink();
Logging.configure((logging) => logging.addSink(sink));
Logging.override("worker", "info");
Logging.override("vipengele.httpserver", "info");
const logger = Logging.logger("worker");
let arrived = 0;

const ok = { responses: { 200: { description: "ok" } } };
const answering = (mediaType) => ({ responses: { 200: { description: "ok", content: { [mediaType]: {} } } } });
const json = answering("application/json");
const named = { ...json, parameters: [{ name: "name", in: "path", required: true, schema: { type: "string", maxLength: 100 } }] };

const server = HttpServer.builder()
  .documents({
    openapi: "3.1.0",
    info: { title: "worker", version: "1" },
    components: { securitySchemes: { token: { type: "http", scheme: "bearer" } } },
    paths: {
      "/wait/{name}": { get: named },
      "/stream": { get: answering("text/plain") },
      "/upload": { post: ok },
      "/secured": { get: { ...ok, security: [{ token: [] }] } },
      "/records": { get: json },
    },
  })
  .handler("GET", "/wait/{name}", async (ctx, request) => {
    const caller = request.path.name;
    logger.info(ctx, "before", { caller });
    arrived += 1;
    while (arrived < 2) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    logger.info(ctx, "after", { caller });
    return { body: { caller, id: ctx.id, correlationId: ctx.correlationId } };
  })
  .handler("GET", "/stream", async () => {
    const chunks = ["one ", "two ", "three"];
    const body = new ReadableStream({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const chunk = chunks.shift();
        if (chunk === undefined) {
          controller.close();
        } else {
          controller.enqueue(new TextEncoder().encode(chunk));
        }
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/plain" } });
  })
  .handler("POST", "/upload", async () => ({}))
  .handler("GET", "/secured", async () => ({}))
  .handler("GET", "/records", async () => ({ body: sink.records }))
  .liveness("alive", () => {})
  .readiness("stuck", () => new Promise(() => {}))
  .build();

// No operation of this one is secured, so it says which paths and methods exist. The first run of its
// check takes about 500 ms, and /runs says how often the check ran. The outcome is reused for a minute,
// so a slow machine does not cause a second run.
let runs = 0;
const pet = { type: "object", required: ["name"], properties: { name: { type: "string", maxLength: 100, pattern: "^[A-Z][a-z]+$" }, age: { type: "integer" } } };
const adding = { ...json, requestBody: { required: true, content: { "application/json": { schema: pet } } } };
const open = HttpServer.builder()
  .documents({
    openapi: "3.1.0",
    info: { title: "open", version: "1" },
    paths: { "/stream": { get: ok }, "/runs": { get: json }, "/pets": { post: adding } },
  })
  .handler("GET", "/stream", async () => ({}))
  .handler("GET", "/runs", async () => ({ body: runs }))
  .handler("POST", "/pets", async (_ctx, { body }) => ({ body: { greeting: "hello " + body.name, nextAge: body.age + 1 } }))
  .readiness("slow once", () => {
    runs += 1;
    return runs === 1 ? new Promise((resolve) => setTimeout(resolve, 500)) : undefined;
  }, { reuseMs: 60_000 })
  .build();

const workers = { secured: toWorker(server), unsecured: toWorker(open) };

export default { fetch: (request, env, ctx) => workers[request.headers.get("X-Server") ?? "secured"].fetch(request, env, ctx) };
`;

type Served = { readonly caller: string; readonly id: string; readonly correlationId: string };
type Entry = {
  readonly message: string;
  readonly correlation_id: string;
  readonly request_id: string;
  readonly execution_context: { readonly id: string; readonly entry_point: string };
  readonly attributes: Readonly<Record<string, unknown>>;
};

const worker = useWorker(WORKER, new URL("../..", import.meta.url));

const get = (path: string, method = "GET"): Promise<Response> => fetch(`${worker.url}${path}`, { method });

async function records(): Promise<Entry[]> {
  return (await get("/records")).json() as Promise<Entry[]>;
}

test("overlapping requests are served, and no record carries another request's IDs", async () => {
  const responses = await Promise.all([get("/wait/a"), get("/wait/b%2Fc")]);
  const [a, b] = await Promise.all(
    responses.map(async (response) => ({
      ...((await response.json()) as Served),
      requestId: response.headers.get("X-Request-Id") as string,
    })),
  );
  // The warning about secured operations is the first request's, and is no part of the exchange.
  const own = (await records()).filter(
    (record) => record.execution_context.entry_point === "GET /wait/{name}" && !record.message.includes("answered 401"),
  );

  // An escaped slash stays inside its segment, and is decoded after matching.
  expect([a?.caller, b?.caller]).toEqual(["a", "b/c"]);
  expect(a?.requestId).not.toBe(b?.requestId);
  expect(a?.correlationId).not.toBe(b?.correlationId);
  // Both first records precede both second ones, so each request ran while the other was waiting.
  expect(own.map((record) => record.message).slice(0, 2)).toEqual(["before", "before"]);
  expect(own).toHaveLength(6);
  for (const served of [a, b] as (Served & { requestId: string })[]) {
    const mine = own.filter((record) => record.request_id === served.requestId);
    expect(mine.map((record) => record.message)).toEqual(["before", "after", "http request"]);
    for (const record of mine) {
      expect(record).toMatchObject({ correlation_id: served.correlationId, execution_context: { id: served.id } });
    }
    expect(mine.map((record) => record.attributes.caller)).toEqual([served.caller, served.caller, undefined]);
  }
});

test("an unknown path and an undeclared method answer 401, as a secured operation does", async () => {
  const unknown = await get("/nowhere");
  const undeclared = await get("/stream", "DELETE");

  expect(unknown.status).toBe(401);
  expect(await unknown.json()).toMatchObject({ code: "unauthorized", request_id: unknown.headers.get("X-Request-Id") });
  expect(undeclared.status).toBe(401);
  expect(undeclared.headers.get("Allow")).toBeNull();
  expect(await undeclared.json()).toMatchObject({ code: "unauthorized" });
});

test("with no secured operation, an unknown path answers 404 and an undeclared method 405", async () => {
  const headers = { "X-Server": "unsecured" };
  const unknown = await fetch(`${worker.url}/nowhere`, { headers });
  const undeclared = await fetch(`${worker.url}/stream`, { method: "DELETE", headers });

  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toMatchObject({ code: "not_found", request_id: unknown.headers.get("X-Request-Id") });
  expect(undeclared.status).toBe(405);
  expect(undeclared.headers.get("Allow")).toBe("GET, HEAD");
  expect(await undeclared.json()).toMatchObject({ code: "method_not_allowed" });
});

test("a secured operation answers 401 and the warning is logged once", async () => {
  expect((await get("/secured")).status).toBe(401);
  expect((await records()).filter((record) => record.message.includes("answered 401"))).toHaveLength(1);
});

test("a stream body arrives whole", async () => {
  expect(await (await get("/stream")).text()).toBe("one two three");
});

test("HEAD answers as GET does, without the body", async () => {
  const response = await get("/stream", "HEAD");

  expect(response.status).toBe(200);
  expect(response.headers.get("X-Request-Id")).not.toBeNull();
  expect(await response.text()).toBe("");
});

test("a JSON body reaches the handler when its schema accepts it, and is refused with its first failure otherwise", async () => {
  const add = (body: string) =>
    fetch(`${worker.url}/pets`, { method: "POST", headers: { "X-Server": "unsecured", "Content-Type": "application/json" }, body });
  const added = await add('{"name":"Rex","age":3}');
  const refused = await add('{"name":"rex","age":"three"}');

  expect(added.status).toBe(200);
  expect(await added.json()).toEqual({ greeting: "hello Rex", nextAge: 4 });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({
    code: "bad_request",
    errors: [{ in: "body", path: "/name", message: 'does not satisfy "pattern"' }],
  });
});

test("a refused body left unread does not break the answer", async () => {
  // workerd may close the connection on an unread body while the client still writes it, which fails the
  // fetch. A body the socket buffers take whole is written before that.
  const upload = () => fetch(`${worker.url}/upload`, { method: "POST", body: new Uint8Array(64 * 1024) });

  expect((await upload()).status).toBe(415);
  expect((await upload()).status).toBe(415);
});

test("liveness answers ok, and a readiness check over its time limit makes readyz unready", async () => {
  const live = await get("/livez");
  const ready = await get("/readyz");

  expect([live.status, await live.text()]).toEqual([200, "ok\n"]);
  expect([ready.status, await ready.text()]).toEqual([503, "unready\n"]);
}, 10_000);

test("a client that disconnects in mid-check leaves its run to every other probe", async () => {
  const headers = { "X-Server": "unsecured" };
  const probe = async () => (await fetch(`${worker.url}/readyz`, { headers })).text();
  const runs = async () => (await fetch(`${worker.url}/runs`, { headers })).json();
  const client = new AbortController();
  const disconnected = expect(fetch(`${worker.url}/readyz`, { headers, signal: client.signal })).rejects.toThrow("aborted");
  await expect.poll(runs, { interval: 10 }).toBe(1);

  const during = probe();
  client.abort();
  const after = Array.from({ length: 10 }, probe);

  expect(await Promise.all([during, ...after])).toEqual(Array(11).fill("ok\n"));
  expect(await runs()).toBe(1);
  await disconnected;
});

// Serves the server of the case that `X-Contract-Case` names, as `file/index`. What the server was seen to
// do, and the principal of its access record, go back in `X-Contract-Observed`.
const CONTRACT_WORKER = `
import * as api from "@vipengele/ts-core-httpserver";
import { toWorker } from "@vipengele/ts-core-httpserver/cloudflare";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";
import { FILES } from "./src/contract/files.test-support";
import { buildCaseServer, problemsOf } from "./src/contract/server.test-support";
import { WIRE } from "./src/contract/wire.test-support";

const ALL = { ...FILES, wire: WIRE };
const sink = createTestSink();
Logging.configure((logging) => logging.addSink(sink));
Logging.override("vipengele.httpserver", "info");

export default {
  async fetch(request, env, ctx) {
    const [file, index] = request.headers.get("X-Contract-Case").split("/");
    const { documents, cases } = ALL[file];
    const observed = { calls: [], asked: [] };
    const build = () => buildCaseServer(api, documents, cases[index], observed);
    if (cases[index].startup !== undefined) {
      return Response.json({ problems: problemsOf(api, build) });
    }
    const response = await toWorker(build()).fetch(request, env, ctx);
    const id = response.headers.get("X-Request-Id");
    const record = sink.records.find((entry) => entry.message === "http request" && entry.request_id === id);
    sink.clear();
    const sent = new Response(response.body, response);
    const seen = { ...observed, principal: record?.security_context };
    sent.headers.set("X-Contract-Observed", encodeURIComponent(JSON.stringify(seen)));
    return sent;
  },
};
`;

const contract = useWorker(CONTRACT_WORKER, new URL("../..", import.meta.url));

const ALL: Readonly<Record<string, CaseFile>> = { ...FILES, wire: WIRE };

/** Has the Worker build the server of a case and answer `request`, and gives the principal its record names. */
async function sendToWorker(file: CaseFile, testCase: ContractCase, request: CaseRequest | undefined) {
  const name = Object.keys(ALL).find((key) => ALL[key] === file);
  const headers = { ...request?.headers, "X-Contract-Case": `${name}/${file.cases.indexOf(testCase)}` };
  const response = await sendVerbatim(contract.url, { method: "GET", target: "/", ...request, headers });
  if (request === undefined) {
    return { came: (await response.json()) as Came };
  }
  const observed = response.headers.get("X-Contract-Observed");
  expect(observed, `the Worker answered ${response.status} without saying what it observed`).not.toBeNull();
  const { calls, asked, principal } = JSON.parse(decodeURIComponent(observed as string));
  return { came: { response, calls, asked }, principal: principal as unknown };
}

describe.each(Object.entries(ALL))("contract in workerd: %s", (_, content) => {
  test.each(content.cases.map((testCase) => [testCase.name, testCase] as const))("%s", async (_name, testCase) => {
    await runCase(content, testCase, async (...sent) => (await sendToWorker(...sent)).came);
  });
});

test("the access record of an authorized call carries the principal", async () => {
  const file = FILES.security as CaseFile;
  const testCase = file.cases.find(({ expect: expected }) => expected?.asked !== undefined && expected.operation !== undefined);
  const { asked } = testCase?.expect ?? {};
  const { principal } = await sendToWorker(file, testCase as ContractCase, {
    ...(testCase?.request as CaseRequest),
    headers: { Host: "localhost", ...testCase?.request?.headers },
  });

  expect(principal).toMatchObject({ principal_kind: "user", principal_id: asked?.caller });
});
