import { contextKey, type ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { resetRootContext } from "@vipengele/ts-core-common/testing";
import { Host, type ShutdownSignal } from "@vipengele/ts-core-host";
import { createTestSink } from "@vipengele/ts-core-observability/logger";
import { expect, test } from "vitest";
import { workerBuilder } from "./cloudflare";
import { fastifyBuilder } from "./fastify";
import { HttpServer } from "./index";

const REGION = contextKey<string>("app.region");

const defaults = { greeting: "unset" };

const options = (sink: ReturnType<typeof createTestSink>) => ({
  defaults,
  envPrefix: "APP",
  initialise: (root: ExecutionContext) => {
    root.set(REGION, "north");
  },
  logging: (builder: { addSink(added: typeof sink): unknown }) => {
    builder.addSink(sink);
  },
});

/** The application's handlers, which know their Host and no adapter. */
function greetingServer(host: Host<typeof defaults>) {
  // Obtained before a Worker's Host has set up.
  const logger = host.logger("app.greeting");
  return HttpServer.builder()
    .documents({
      openapi: "3.1.0",
      info: { title: "greeting", version: "1" },
      paths: { "/greeting": { get: { responses: { 200: { description: "ok", content: { "application/json": {} } } } } } },
    })
    .handler("GET", "/greeting", async (ctx) => {
      const { greeting } = host.configuration();
      const region = host.executionContext().get(REGION);
      logger.info(ctx, "greeted", { greeting });
      return { body: { greeting, region } };
    })
    .build();
}

async function answerOf(response: Response) {
  return { status: response.status, type: response.headers.get("content-type"), body: await response.text() };
}

/** What the handler and the server wrote, without what differs from one request to the next. */
const recordsIn = (sink: ReturnType<typeof createTestSink>) =>
  sink.records.map(({ category, level, message, attributes }) => ({
    category,
    level,
    message,
    greeting: attributes.greeting,
    region: attributes["app.region"],
  }));

async function fromFastify() {
  const sink = createTestSink();
  const listeners = new Map<ShutdownSignal, () => void>();
  const host = Host.create({
    ...options(sink),
    env: { APP_GREETING: "hello" },
    args: [],
    signals: { on: (signal, listener) => listeners.set(signal, listener), off: (signal) => listeners.delete(signal) },
  });
  const app = fastifyBuilder(greetingServer(host)).hostedBy(host).listen({ port: 0, host: "127.0.0.1" }).build();
  const running = host.run();
  try {
    await expect.poll(() => app.server.listening).toBe(true);
    const { port } = app.server.address() as { port: number };
    const answer = await answerOf(await fetch(`http://127.0.0.1:${port}/greeting`));
    return { answer, records: recordsIn(sink) };
  } finally {
    listeners.get("SIGTERM")?.();
    await running;
  }
}

async function fromWorker() {
  const sink = createTestSink();
  const host = Host.forWorker(options(sink));
  const worker = workerBuilder(greetingServer(host)).hostedBy(host).build();
  const response = await worker.fetch(new Request("http://127.0.0.1/greeting"), { APP_GREETING: "hello" }, { waitUntil: () => {} });
  return { answer: await answerOf(response), records: recordsIn(sink) };
}

test("one handler module using its Host's logger, configuration and Root Context is served alike by Fastify and as a Worker", async () => {
  resetRootContext();
  const fastify = await fromFastify();
  // Each Host is its process's own default one, which starts the Root Context.
  resetRootContext();
  const worker = await fromWorker();

  expect(fastify.answer).toEqual({
    status: 200,
    type: expect.stringMatching(/^application\/json/),
    body: '{"greeting":"hello","region":"north"}',
  });
  expect(worker.answer).toEqual(fastify.answer);
  expect(fastify.records).toMatchObject([
    { category: "app.greeting", level: "info", message: "greeted", greeting: "hello", region: "north" },
    { category: "vipengele.httpserver", message: "http request" },
  ]);
  expect(worker.records).toEqual(fastify.records);
});
