import { build } from "esbuild";
import { afterAll, beforeAll, expect, test } from "vitest";

// The built package in real workerd, without `nodejs_compat`, where a Worker has no `process`: what
// its Host reads comes from the bindings `handle` is given.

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

// A request logs below `info`, then waits until `?together=` requests are in flight. The wait polls
// on a timer of its own request, since workerd ties a promise to the request that made it.
const WORKER = `
import { Host } from "@vipengele/ts-core-host";
import { createTestSink } from "@vipengele/ts-core-observability/logger";

const sink = createTestSink();
let setUps = 0;
let arrived = 0;
const host = Host.forWorker({
  defaults: { greeting: "unset", failFirst: false },
  envPrefix: "APP",
  initialise: () => {
    setUps += 1;
  },
  logging: (builder, { configuration }) => {
    if (configuration.failFirst && setUps === 1) {
      throw new Error("the first set-up fails");
    }
    builder.addSink(sink);
  },
});
const logger = host.logger("worker");

export default {
  fetch(request, env) {
    return host.handle(env, async () => {
      logger.debug(host.executionContext(), "handled");
      const together = Number(new URL(request.url).searchParams.get("together"));
      arrived += 1;
      while (arrived < together) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return Response.json({
        greeting: host.configuration().greeting,
        root: host.executionContext().id,
        setUps,
        records: sink.records.map((record) => record.message),
      });
    });
  },
};
`;

// Two services of one module, each in an isolate of its own.
const CONFIG = `
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "bound", worker = (
      modules = [(name = "worker.js", esModule = embed "worker.js")],
      compatibilityDate = "2026-12-01",
      bindings = [(name = "APP_GREETING", text = "hello"), (name = "VPG_LOG", text = "worker:debug")],
    )),
    (name = "failing", worker = (
      modules = [(name = "worker.js", esModule = embed "worker.js")],
      compatibilityDate = "2026-12-01",
      bindings = [(name = "APP_FAIL_FIRST", text = "true")],
    )),
  ],
  sockets = [
    (name = "bound", address = "127.0.0.1:0", http = (), service = "bound"),
    (name = "failing", address = "127.0.0.1:0", http = (), service = "failing"),
  ],
);
`;

type Answer = { readonly greeting: string; readonly root: string; readonly setUps: number; readonly records: string[] };
type Sockets = { readonly bound: string; readonly failing: string };

let directory: string;
let workerd: Workerd | undefined;
let urls: Sockets;
let inputs: string[];
/** What workerd wrote to its standard error, where a Worker's console goes. */
let errors = "";

/** Starts workerd and resolves to the URL of each socket, from the ports it reports on its control descriptor. */
function serve(config: string): Promise<Sockets> {
  const child = spawn(workerdBinary, ["serve", config, "--control-fd=3"], { stdio: ["ignore", "ignore", "pipe", "pipe"] });
  workerd = child;
  return new Promise((resolve, reject) => {
    let control = "";
    child.stderr.on("data", (chunk) => {
      errors += chunk;
    });
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`workerd exited with ${code}: ${errors}`)));
    (child.stdio[3] as Output).on("data", (chunk) => {
      control += chunk;
      // One JSON message per line; the text after the last newline is not a whole one yet.
      const listening = control
        .split("\n")
        .slice(0, -1)
        .map((line) => JSON.parse(line) as { socket: string; port: number });
      if (listening.length === 2) {
        resolve(Object.fromEntries(listening.map(({ socket, port }) => [socket, `http://127.0.0.1:${port}`])) as Sockets);
      }
    });
  });
}

beforeAll(async () => {
  directory = await mkdtemp(`${builtin("node:os").tmpdir()}/ts-core-host-workerd-`);

  const { metafile } = await build({
    stdin: { contents: WORKER, resolveDir: fileURLToPath(new URL("..", import.meta.url)) },
    bundle: true,
    format: "esm",
    platform: "neutral",
    outfile: `${directory}/worker.js`,
    metafile: true,
  });
  inputs = Object.keys(metafile.inputs);
  await writeFile(`${directory}/config.capnp`, CONFIG);

  urls = await serve(`${directory}/config.capnp`);
}, 30_000);

afterAll(async () => {
  workerd?.kill();
  await rm(directory, { recursive: true, force: true });
});

test("concurrent first requests share one set-up and root, which follows the string and VPG_LOG bindings", async () => {
  const answers = await Promise.all(
    Array.from({ length: 5 }, async () => (await fetch(`${urls.bound}/?together=5`)).json() as Promise<Answer>),
  );

  expect(new Set(answers.map((answer) => answer.root)).size).toBe(1);
  for (const answer of answers) {
    expect(answer).toMatchObject({ greeting: "hello", setUps: 1, records: Array(5).fill("handled") });
  }
});

test("a failed first set-up answers 500, and the next request sets up", async () => {
  const failed = await fetch(urls.failing);

  expect(failed.status).toBe(500);
  expect(failed.headers.get("content-type")).toBe("application/problem+json");
  expect(await failed.json()).toEqual({ type: "about:blank", title: "Internal Server Error", status: 500 });

  // Standard error and the response arrive in no fixed order.
  await expect.poll(() => errors).toContain("The host failed to set up.");
  await expect.poll(() => errors).toContain("the first set-up fails");

  const recovered = await fetch(urls.failing);

  expect(recovered.status).toBe(200);
  // Without a `VPG_LOG` binding the level is `info`, so the record below it is not written.
  expect(await recovered.json()).toMatchObject({ greeting: "unset", setUps: 2, records: [] });
});

test("the Worker's bundle holds no YAML parser, which only the configuration file layer needs", () => {
  // The bundle is of the built packages, the configuration loader among them.
  expect(inputs).toContainEqual(expect.stringMatching(/config\/dist\//));
  expect(inputs.filter((input) => input.includes("node_modules/yaml/"))).toEqual([]);
});
