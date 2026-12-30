import { Host, type NodeHost, type WorkerHost } from "@vipengele/ts-core-host";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";
import { expect, expectTypeOf, test } from "vitest";
import { HttpServer } from "../server";
import { type WorkerBuilder, workerBuilder } from "./index";

const ctx = { waitUntil: () => {} };

const documents = {
  openapi: "3.1.0",
  info: { title: "worker", version: "1" },
  paths: { "/pets": { get: { responses: { 200: { description: "ok" } } } } },
};

const serverBuilder = () =>
  HttpServer.builder()
    .documents(documents)
    .handler("GET", "/pets", async () => ({}));

/** A logger of its own provider, with the records it wrote. */
function recording() {
  const sink = createTestSink();
  const provider = Logging.createProvider();
  provider.configure((logging) => logging.addSink(sink).addLevels({ "*": "info" }));
  return { sink, logger: provider.logger("given") };
}

function hosted() {
  const sink = createTestSink();
  const host = Host.forWorker({
    default: false,
    defaults: { greeting: "unset" },
    envPrefix: "APP",
    logging: (builder) => {
      builder.addSink(sink);
    },
  });
  return { sink, host };
}

const get = (builder: WorkerBuilder, env: object = {}) => builder.build().fetch(new Request("http://localhost/pets"), env, ctx);

test("without a Host the server answers with its own logger", async () => {
  const { sink, logger } = recording();

  expect((await get(workerBuilder(serverBuilder().logger(logger).build()))).status).toBe(200);
  expect(sink.records.map((record) => record.category)).toEqual(["given"]);
});

test("without a Host a logger given to the builder is written to", async () => {
  const { sink, logger } = recording();

  expect((await get(workerBuilder(serverBuilder().build()).logger(logger))).status).toBe(200);
  expect(sink.records.map((record) => record.category)).toEqual(["given"]);
});

test("a hosted server is set up from the bindings and writes to the Host's logger", async () => {
  const { sink, host } = hosted();

  expect((await get(workerBuilder(serverBuilder().build()).hostedBy(host), { APP_GREETING: "hello" })).status).toBe(200);
  expect(host.configuration().greeting).toBe("hello");
  expect(sink.records.map((record) => record.category)).toEqual(["vipengele.httpserver"]);
});

test.each([
  [
    "before",
    (builder: WorkerBuilder, logger: ReturnType<typeof recording>["logger"], host: WorkerHost<unknown>) =>
      builder.logger(logger).hostedBy(host),
  ],
  [
    "after",
    (builder: WorkerBuilder, logger: ReturnType<typeof recording>["logger"], host: WorkerHost<unknown>) =>
      builder.hostedBy(host).logger(logger),
  ],
])("a logger given to the builder %s the Host wins", async (_order, configure) => {
  const { sink, logger } = recording();
  const { sink: hostSink, host } = hosted();

  await get(configure(workerBuilder(serverBuilder().build()), logger, host));

  expect(sink.records).toHaveLength(1);
  expect(hostSink.records).toEqual([]);
});

test("the server's own logger wins over the Host's", async () => {
  const { sink, logger } = recording();
  const { sink: hostSink, host } = hosted();

  await get(workerBuilder(serverBuilder().logger(logger).build()).hostedBy(host));

  expect(sink.records).toHaveLength(1);
  expect(hostSink.records).toEqual([]);
});

test("the answer of a Host that does not go on is returned, and the server is not run", async () => {
  let ran = 0;
  const server = serverBuilder()
    .liveness("alive", () => {
      ran += 1;
    })
    .build();
  const refusal = new Response("refused", { status: 500 });
  const { host } = hosted();
  const worker = workerBuilder(server)
    .hostedBy({ ...host, handle: async () => refusal })
    .build();

  expect(await worker.fetch(new Request("http://localhost/livez"), {}, ctx)).toBe(refusal);
  expect(ran).toBe(0);
});

test("a Worker's Host, and no other, can run a Worker", () => {
  expectTypeOf<WorkerHost<unknown>>().toExtend<Parameters<WorkerBuilder["hostedBy"]>[0]>();
  // @ts-expect-error a `NodeHost` has no `handle`
  const refused = (builder: WorkerBuilder, host: NodeHost<unknown>) => builder.hostedBy(host);
  expect(refused).toBeTypeOf("function");
});
