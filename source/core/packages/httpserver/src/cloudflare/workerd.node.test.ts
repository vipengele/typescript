import { build } from "esbuild";
import { afterAll, beforeAll, expect, test } from "vitest";

// The built package in real workerd, without `nodejs_compat`. The Worker builds its server and
// configures logging at module scope, where workerd refuses random values and timers.

// The package compiles without Node's types, so the parts of the built-ins used here are typed by hand.
type Output = { on(event: "data", listener: (chunk: unknown) => void): void };
type Workerd = {
  readonly stderr: Output;
  readonly stdio: readonly unknown[];
  on(event: "error", listener: (error: Error) => void): void;
  on(event: "exit", listener: (code: number | null) => void): void;
  kill(): void;
};
type Builtins = {
  (id: "node:child_process"): { spawn(command: string, args: string[], options: { stdio: string[] }): Workerd };
  (
    id: "node:fs/promises",
  ): {
    mkdtemp(prefix: string): Promise<string>;
    rm(path: string, options: { recursive: true; force: true }): Promise<void>;
    writeFile(path: string, data: string): Promise<void>;
  };
  (id: "node:module"): { createRequire(from: string): (id: "workerd") => { default: string } };
  (id: "node:os"): { tmpdir(): string };
  (id: "node:url"): { fileURLToPath(url: URL): string };
};

const builtin = (globalThis as unknown as { process: { getBuiltinModule: Builtins } }).process.getBuiltinModule;
const { spawn } = builtin("node:child_process");
const { mkdtemp, rm, writeFile } = builtin("node:fs/promises");
const { fileURLToPath } = builtin("node:url");
// The package's default export is the path of the platform's binary.
const workerdBinary = builtin("node:module").createRequire(import.meta.url)("workerd").default;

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
const named = { ...ok, parameters: [{ name: "name", in: "path", required: true, schema: { type: "string" } }] };

const server = HttpServer.builder()
  .documents({
    openapi: "3.1.0",
    info: { title: "worker", version: "1" },
    components: { securitySchemes: { token: { type: "http", scheme: "bearer" } } },
    paths: {
      "/wait/{name}": { get: named },
      "/stream": { get: ok },
      "/upload": { post: ok },
      "/secured": { get: { ...ok, security: [{ token: [] }] } },
      "/records": { get: ok },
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
    return new Response(body);
  })
  .handler("POST", "/upload", async () => ({ body: "unread" }))
  .handler("GET", "/secured", async () => ({}))
  .handler("GET", "/records", async () => ({ body: sink.records }))
  .liveness("alive", () => {})
  .readiness("stuck", () => new Promise(() => {}))
  .build();

// No operation of this one is secured, so it says which paths and methods exist. The first run of its
// check takes about 500 ms, and /runs says how often the check ran. The outcome is reused for a minute,
// so a slow machine does not cause a second run.
let runs = 0;
const open = HttpServer.builder()
  .documents({ openapi: "3.1.0", info: { title: "open", version: "1" }, paths: { "/stream": { get: ok }, "/runs": { get: ok } } })
  .handler("GET", "/stream", async () => ({}))
  .handler("GET", "/runs", async () => ({ body: runs }))
  .readiness("slow once", () => {
    runs += 1;
    return runs === 1 ? new Promise((resolve) => setTimeout(resolve, 500)) : undefined;
  }, { reuseMs: 60_000 })
  .build();

const workers = { secured: toWorker(server), unsecured: toWorker(open) };

export default { fetch: (request, env, ctx) => workers[request.headers.get("X-Server") ?? "secured"].fetch(request, env, ctx) };
`;

const CONFIG = `
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = (
      modules = [(name = "worker.js", esModule = embed "worker.js")],
      compatibilityDate = "2026-12-01",
    )),
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],
);
`;

type Served = { readonly caller: string; readonly id: string; readonly correlationId: string };
type Entry = {
  readonly message: string;
  readonly correlation_id: string;
  readonly request_id: string;
  readonly execution_context: { readonly id: string; readonly entry_point: string };
  readonly attributes: Readonly<Record<string, unknown>>;
};

let directory: string;
let workerd: Workerd | undefined;
let url: string;

/** Starts workerd and resolves to the port it reports on its control descriptor. */
function serve(config: string): Promise<number> {
  const child = spawn(workerdBinary, ["serve", config, "--control-fd=3"], { stdio: ["ignore", "ignore", "pipe", "pipe"] });
  workerd = child;
  return new Promise((resolve, reject) => {
    let errors = "";
    child.stderr.on("data", (chunk) => {
      errors += chunk;
    });
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`workerd exited with ${code}: ${errors}`)));
    (child.stdio[3] as Output).on("data", (chunk) => resolve((JSON.parse(String(chunk)) as { port: number }).port));
  });
}

const get = (path: string, method = "GET"): Promise<Response> => fetch(`${url}${path}`, { method });

async function records(): Promise<Entry[]> {
  return (await get("/records")).json() as Promise<Entry[]>;
}

beforeAll(async () => {
  directory = await mkdtemp(`${builtin("node:os").tmpdir()}/ts-core-httpserver-workerd-`);

  await build({
    stdin: { contents: WORKER, resolveDir: fileURLToPath(new URL("../..", import.meta.url)) },
    bundle: true,
    format: "esm",
    platform: "neutral",
    outfile: `${directory}/worker.js`,
  });
  await writeFile(`${directory}/config.capnp`, CONFIG);

  url = `http://127.0.0.1:${await serve(`${directory}/config.capnp`)}`;
}, 30_000);

afterAll(async () => {
  workerd?.kill();
  await rm(directory, { recursive: true, force: true });
});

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
  const unknown = await fetch(`${url}/nowhere`, { headers });
  const undeclared = await fetch(`${url}/stream`, { method: "DELETE", headers });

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

test("a request body nobody reads does not break the answer", async () => {
  // workerd may close the connection on an unread body while the client still writes it, which fails the
  // fetch. A body the socket buffers take whole is written before that.
  const upload = () => fetch(`${url}/upload`, { method: "POST", body: new Uint8Array(64 * 1024) });

  expect(await (await upload()).json()).toBe("unread");
  expect(await (await upload()).json()).toBe("unread");
});

test("liveness answers ok, and a readiness check over its time limit makes readyz unready", async () => {
  const live = await get("/livez");
  const ready = await get("/readyz");

  expect([live.status, await live.text()]).toEqual([200, "ok\n"]);
  expect([ready.status, await ready.text()]).toEqual([503, "unready\n"]);
}, 10_000);

test("a client that disconnects in mid-check leaves its run to every other probe", async () => {
  const headers = { "X-Server": "unsecured" };
  const probe = async () => (await fetch(`${url}/readyz`, { headers })).text();
  const runs = async () => (await fetch(`${url}/runs`, { headers })).json();
  const client = new AbortController();
  const disconnected = expect(fetch(`${url}/readyz`, { headers, signal: client.signal })).rejects.toThrow("aborted");
  await expect.poll(runs, { interval: 10 }).toBe(1);

  const during = probe();
  client.abort();
  const after = Array.from({ length: 10 }, probe);

  expect(await Promise.all([during, ...after])).toEqual(Array(11).fill("ok\n"));
  expect(await runs()).toBe(1);
  await disconnected;
});
