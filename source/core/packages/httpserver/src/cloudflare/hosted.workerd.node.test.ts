import { expect, test } from "vitest";
import { useWorker } from "../workerd.test-support";

// The built package run by a Host in real workerd, without `nodejs_compat`. The Worker declares its Host and
// server at module scope, where workerd refuses random values and timers.

const WORKER = `
import { Host } from "@vipengele/ts-core-host";
import { HttpServer } from "@vipengele/ts-core-httpserver";
import { workerBuilder } from "@vipengele/ts-core-httpserver/cloudflare";
import { createTestSink } from "@vipengele/ts-core-observability/logger";

const sink = createTestSink();
let setUps = 0;
const host = Host.forWorker({
  defaults: { greeting: "unset", failures: 0 },
  envPrefix: "APP",
  initialise: () => {
    setUps += 1;
  },
  logging: (builder, { configuration }) => {
    if (setUps <= configuration.failures) {
      throw new Error("the set-up fails");
    }
    builder.addSink(sink);
  },
});

const json = { responses: { 200: { description: "ok", content: { "application/json": {} } } } };
const server = HttpServer.builder()
  .documents({
    openapi: "3.1.0",
    info: { title: "hosted", version: "1" },
    components: { securitySchemes: { token: { type: "http", scheme: "bearer" } } },
    paths: { "/greeting": { get: json }, "/secured": { get: { ...json, security: [{ token: [] }] } } },
  })
  .handler("GET", "/greeting", async () => ({
    body: { greeting: host.configuration().greeting, setUps, categories: sink.records.map((record) => record.category) },
  }))
  .handler("GET", "/secured", async () => ({ body: {} }))
  .liveness("alive", () => {})
  .build();

export default workerBuilder(server).hostedBy(host).build();
`;

const from = new URL("../..", import.meta.url);
const bound = useWorker(WORKER, from, { APP_GREETING: "hello" });
const failing = useWorker(WORKER, from, { APP_FAILURES: "2" });

test("the first request is configured from its bindings, and the server writes to the Host's logger", async () => {
  const first = await fetch(`${bound.url}/greeting`);
  const second = await fetch(`${bound.url}/greeting`);

  expect(await first.json()).toMatchObject({ greeting: "hello", setUps: 1 });
  // The second answer holds the access record of the first, and the warning about the secured operation.
  expect(await second.json()).toMatchObject({ setUps: 1, categories: ["vipengele.httpserver", "vipengele.httpserver"] });
});

test("a failed set-up answers 500 on an operation and on /livez, and the next request is served", async () => {
  // A secured operation answers 401 to this request once the server is reached.
  for (const path of ["/secured", "/livez"]) {
    const failed = await fetch(`${failing.url}${path}`);

    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ type: "about:blank", title: "Internal Server Error", status: 500 });
  }

  const served = await fetch(`${failing.url}/greeting`);

  expect(served.status).toBe(200);
  expect(await served.json()).toMatchObject({ greeting: "unset", setUps: 3 });
  expect((await fetch(`${failing.url}/secured`)).status).toBe(401);
});
