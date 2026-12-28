import { expect, test } from "vitest";

// The built package in a process of its own: only there does a real signal arrive, and only there
// does a listener or a timer left behind keep the process from exiting.

// The package compiles without Node's types, so the parts of the built-ins used here are typed by hand.
type Output = { on(event: "data", listener: (chunk: unknown) => void): void };
type Child = {
  readonly stdout: Output;
  readonly stderr: Output;
  on(event: "close", listener: (code: number | null, signal: string | null) => void): void;
  kill(signal: "SIGTERM" | "SIGKILL"): boolean;
};
type Builtins = {
  (id: "node:child_process"): { spawn(command: string, args: string[], options: { cwd: string }): Child };
  (id: "node:url"): { fileURLToPath(url: URL): string };
};

const { process } = globalThis as unknown as { process: { execPath: string; getBuiltinModule: Builtins } };
const { spawn } = process.getBuiltinModule("node:child_process");
const { fileURLToPath } = process.getBuiltinModule("node:url");

// The batching sink holds every record back for a minute, so what it prints comes from the flush.
const PROGRAM = `
import { Host } from "@vipengele/ts-core-host";
import { createBatchingSink } from "@vipengele/ts-core-observability/logger";

const host = Host.create({
  defaults: {},
  envPrefix: "APP",
  args: ["--log-format=json"],
  logging: (builder, { consoleSink }) => builder.addSink(createBatchingSink(consoleSink, { limits: { scheduleDelayMs: 60_000 } })),
});
const logger = host.logger("app");
let finish;
let open;
host.add({
  name: "server",
  done: new Promise((resolve) => { finish = resolve; }),
  async start() {
    open = setInterval(() => {}, 1_000);
    setTimeout(() => console.log("ready"), 0);
  },
  async stop() {
    logger.info(host.executionContext(), "draining");
    await new Promise((resolve) => setTimeout(resolve, 50));
    clearInterval(open);
    logger.info(host.executionContext(), "drained");
    finish();
  },
});
await host.run();
`;

test("a process drains on SIGTERM, prints its last record and exits 0", async () => {
  const child = spawn(process.execPath, ["--input-type=module", "--eval", PROGRAM], { cwd: fileURLToPath(new URL("..", import.meta.url)) });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const closed = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  let sent = false;
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
    if (!sent && stdout.includes("ready\n")) {
      sent = true;
      child.kill("SIGTERM");
    }
  });
  // Ends a process that never exits, which the assertion then reports with its output.
  const deadline = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const exit = await closed;
  clearTimeout(deadline);

  expect({ ...exit, stderr }).toEqual({ code: 0, signal: null, stderr: "" });
  const [ready, ...records] = stdout.trim().split("\n");
  expect(ready).toBe("ready");
  expect(records.map((line) => (JSON.parse(line) as { message: string }).message)).toEqual(["draining", "drained"]);
}, 20_000);
