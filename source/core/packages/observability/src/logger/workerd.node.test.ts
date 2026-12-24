import { build } from "esbuild";
import { afterAll, beforeAll, expect, test } from "vitest";

// The built package in real workerd, without `nodejs_compat`, where no async context store carries
// an execution across an await: a record's context is the one its call was given.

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

// A request to `/<name>` logs, waits until the other request has logged too, and logs again. The
// wait polls on a timer of its own request, since workerd ties a promise to the request that made it.
const WORKER = `
import { contextKey, ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";

const sink = createTestSink();
Logging.configure((logging) => logging.addSink(sink));
Logging.override("worker", "info");
const logger = Logging.logger("worker");
const tenant = contextKey("tenant");
let arrived = 0;

export default {
  async fetch(request) {
    const name = new URL(request.url).pathname.slice(1);
    if (name === "records") {
      return Response.json(sink.records);
    }
    const context = ExecutionContext.root().newUnitOfWork("fetch " + name);
    context.set(tenant, "tenant-" + name);
    logger.info(context, "before", { caller: name });
    arrived += 1;
    while (arrived < 2) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    logger.info(context, "after", { caller: name });
    return Response.json({ id: context.id, chain: context.chain.join(","), correlationId: context.correlationId });
  },
};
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

type Execution = { readonly id: string; readonly chain: string; readonly correlationId: string };
type Entry = { readonly message: string; readonly attributes: { readonly caller: string } };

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

async function get<T>(path: string): Promise<T> {
  const response = await fetch(`${url}/${path}`);
  return response.json() as Promise<T>;
}

beforeAll(async () => {
  directory = await mkdtemp(`${builtin("node:os").tmpdir()}/ts-core-observability-workerd-`);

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

test("interleaved requests each log only their own execution context", async () => {
  const [a, b] = await Promise.all([get<Execution>("a"), get<Execution>("b")]);
  const records = await get<Entry[]>("records");

  // Both first records precede both second ones, so each request ran while the other was waiting.
  expect(records.map((record) => record.message)).toEqual(["before", "before", "after", "after"]);
  expect(a.id).not.toBe(b.id);
  expect(a.correlationId).not.toBe(b.correlationId);
  for (const [name, execution] of Object.entries({ a, b })) {
    const own = {
      correlation_id: execution.correlationId,
      execution_context: { id: execution.id, chain: execution.chain, entry_point: `fetch ${name}` },
      attributes: { tenant: `tenant-${name}`, caller: name },
    };
    expect(records.filter((record) => record.attributes.caller === name)).toMatchObject([
      { message: "before", ...own },
      { message: "after", ...own },
    ]);
  }
});
