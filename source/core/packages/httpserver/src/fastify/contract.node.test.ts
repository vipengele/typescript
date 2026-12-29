import type { Socket } from "node:net";
import { requestIdKey } from "@vipengele/ts-core-common/execution-context";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";
import { afterEach, describe, expect, it, test, vi } from "vitest";
import { FILES } from "../contract/files.test-support";
import { runCase, runInProcess, type Send, unsupportedServerMembers } from "../contract/runner.test-support";
import { buildCaseServer, type Observed } from "../contract/server.test-support";
import { WIRE } from "../contract/wire.test-support";
import * as api from "../index";
import { sendVerbatim } from "../workerd.test-support";
import { toFastify } from "./index";

const apps: ReturnType<typeof toFastify>[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** Serves `server` through the adapter on a port of its own. */
async function listen(server: Pick<api.HttpServer, "handle">): Promise<number> {
  const app = toFastify(server);
  apps.push(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  return (app.server.address() as { port: number }).port;
}

/** Sends the request of a case over a socket. A case of start-up has none, and is only built. */
const sendOverSocket: Send = async (file, testCase, request) => {
  if (request === undefined) {
    return runInProcess(file, testCase, request);
  }
  const observed: Observed = { calls: [], asked: [] };
  const port = await listen(buildCaseServer(api, file.documents, testCase, observed));
  return { response: await sendVerbatim(`http://127.0.0.1:${port}`, request), ...observed };
};

describe.each(Object.entries({ ...FILES, wire: WIRE }))("contract over a socket: %s", (_, content) => {
  for (const testCase of content.cases) {
    it(testCase.name, async () => {
      expect(unsupportedServerMembers(testCase), "server members the runner cannot configure").toEqual([]);
      await runCase(content, testCase, sendOverSocket);
    });
  }
});

/** Sends `text` as written, and gives what arrives until the server closes the connection. */
function exchange(port: number, text: string): Promise<string> {
  const { process } = globalThis;
  const socket: Socket = process.getBuiltinModule("node:net").connect(port, "127.0.0.1");
  let received = "";
  socket.setEncoding("latin1");
  socket.on("data", (chunk) => {
    received += chunk;
  });
  socket.on("error", () => {});
  socket.write(text);
  return new Promise((resolve) => socket.on("close", () => resolve(received)));
}

const request = (line: string, ...headers: string[]) =>
  `${line} HTTP/1.1\r\n${["Host: localhost", "Connection: close", ...headers].join("\r\n")}\r\n\r\n`;

const document = (paths: object) => ({ openapi: "3.1.0", info: { title: "socket", version: "1" }, paths });
const ok = { responses: { 200: { description: "ok" } } };

describe("an Origin sent twice", () => {
  test("is refused, though each line alone is allowed", async () => {
    const handler = vi.fn(async () => ({}));
    const port = await listen(
      api.HttpServer.builder()
        .documents(document({ "/a": { get: ok } }))
        .handler("GET", "/a", handler)
        .allowedOrigins("http://app.example")
        .build(),
    );
    const line = "Origin: http://app.example";

    const once = await exchange(port, request("GET /a", line));
    const twice = await exchange(port, request("GET /a", line, line));

    expect(once).toMatch(/^HTTP\/1.1 200 /);
    expect(twice).toMatch(/^HTTP\/1.1 403 /);
    expect(twice).toContain('"code":"forbidden_origin"');
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe("a body over the limit", () => {
  test.each([
    ["declared by its length and never sent", "Content-Length: 9", ""],
    ["sent in chunks of no declared length", "Transfer-Encoding: chunked", "5\r\n12345\r\n4\r\n6789\r\n0\r\n\r\n"],
  ])(
    "%s is a 413, and no handler runs",
    async (_, framing, body) => {
      const handler = vi.fn(async () => ({}));
      const post = { ...ok, requestBody: { content: { "application/octet-stream": {} } } };
      const port = await listen(
        api.HttpServer.builder()
          .documents(document({ "/upload": { post } }))
          .handler("POST", "/upload", handler)
          .maxBodyBytes(8)
          .build(),
      );

      const answered = await exchange(port, `${request("POST /upload", "Content-Type: application/octet-stream", framing)}${body}`);

      expect(answered).toMatch(/^HTTP\/1.1 413 /);
      expect(answered).toContain('"code":"body_too_large"');
      expect(handler).not.toHaveBeenCalled();
      // The body that never comes is waited for 5 seconds before the connection closes.
    },
    10_000,
  );
});

describe("overlapping requests", () => {
  test("each keep their own request ID, in the answer and in every record", async () => {
    const sink = createTestSink();
    const logger = Logging.createProvider((builder) => builder.ignoreEnvironment().addLevels({ "*": "info" }).addSink(sink)).logger(
      "socket",
    );
    let arrived = 0;
    let release!: () => void;
    // Holds each handler until the other has started.
    const both = new Promise<void>((resolve) => {
      release = resolve;
    });
    const port = await listen(
      api.HttpServer.builder()
        .documents(document({ "/wait": { get: { responses: { 200: { description: "ok", content: { "application/json": {} } } } } } }))
        .handler("GET", "/wait", async (ctx) => {
          logger.info(ctx, "before");
          arrived += 1;
          if (arrived === 2) {
            release();
          }
          await both;
          logger.info(ctx, "after");
          return { body: ctx.get(requestIdKey) };
        })
        .logger(logger)
        .build(),
    );
    const url = `http://127.0.0.1:${port}`;
    const send = async (headers: Record<string, string>) => {
      const response = await sendVerbatim(url, { method: "GET", target: "/wait", headers: { Host: "localhost", ...headers } });
      return { answered: response.headers.get("X-Request-Id") as string, handled: (await response.json()) as string };
    };

    const [own, drawn] = await Promise.all([send({ "X-Request-Id": "caller-1" }), send({})]);

    expect(own).toEqual({ answered: "caller-1", handled: "caller-1" });
    expect(drawn.handled).toBe(drawn.answered);
    expect(drawn.answered).not.toBe("caller-1");
    for (const { answered } of [own, drawn]) {
      const mine = sink.records.filter((record) => record.request_id === answered);
      expect(mine.map((record) => record.message)).toEqual(["before", "after", "http request"]);
    }
  });
});

// Node's HTTP server answers these itself, so the answer is not problem details, carries no Request ID and
// leaves no access record. Those with a JSON body are written by Fastify's `clientErrorHandler`.
describe("what the host answers before the adapter sees the request", () => {
  const clientError = '{"error":"Bad Request","message":"Client Error","statusCode":400}';

  test.each([
    ["a method the parser does not know", request("BREW /"), "400 Bad Request", clientError],
    ["a method in lower case", request("get /"), "400 Bad Request", clientError],
    ["a space in the target", request("GET /a b"), "400 Bad Request", clientError],
    ["both framings of a body", request("POST /", "Content-Length: 3", "Transfer-Encoding: chunked"), "400 Bad Request", clientError],
    [
      "headers over 16 KiB",
      request("GET /", `X-Long: ${"a".repeat(20_000)}`),
      "431 Request Header Fields Too Large",
      '{"error":"Request Header Fields Too Large","message":"Exceeded maximum allowed HTTP header size","statusCode":431}',
    ],
    ["no Host", "GET / HTTP/1.1\r\nConnection: close\r\n\r\n", "400 Bad Request", ""],
    ["an expectation other than 100-continue", request("GET /", "Expect: nothing"), "417 Expectation Failed", ""],
  ])("%s", async (_, sent, status, body) => {
    const handle = vi.fn(async () => new Response());
    const port = await listen({ handle });

    const answered = await exchange(port, sent);

    expect(answered.split("\r\n", 1)[0]).toBe(`HTTP/1.1 ${status}`);
    // A body of no declared length is chunked, and an empty one is its last chunk alone.
    expect(answered.slice(answered.indexOf("\r\n\r\n") + 4)).toBe(body || "0\r\n\r\n");
    expect(handle).not.toHaveBeenCalled();
  });

  test("CONNECT closes the connection with no answer", async () => {
    const handle = vi.fn(async () => new Response());
    const port = await listen({ handle });

    expect(await exchange(port, request("CONNECT other.example:443"))).toBe("");
    expect(handle).not.toHaveBeenCalled();
  });
});
