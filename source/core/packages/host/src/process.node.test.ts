import { Logging } from "@vipengele/ts-core-observability/logger";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Host, type ShutdownSignal } from "./index";
import { captureErrors, resetRealm } from "./realm.test-support";
import { obedientService, settle } from "./service.test-support";

const { process } = globalThis as unknown as {
  process: { argv: string[]; listeners(signal: ShutdownSignal): (() => void)[] };
};
const argv = process.argv;

beforeEach(resetRealm);
afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
  resetRealm();
});

test("reads the environment and the arguments of the process unless given", () => {
  vi.stubEnv("HOSTTEST_NAME", "from the environment");
  vi.stubEnv("VPG_LOG", "db:trace");
  process.argv = ["node", "main.js", "--port=9090"];

  const host = Host.create({ defaults: { name: "", port: 80 }, envPrefix: "HOSTTEST" });

  expect(host.configuration()).toMatchObject({ name: "from the environment", port: 9090 });
  expect(host.logger("db").enabled("trace")).toBe(true);
});

test("follows its own VPG_LOG after the logger remembered the one of the process", () => {
  vi.stubEnv("VPG_LOG", "*:off,db:trace");
  expect(Logging.logger("db").enabled("trace")).toBe(true);

  const host = Host.create({ defaults: {}, envPrefix: "", env: { VPG_LOG: "db:error" }, args: [] });

  expect(host.logger("db").enabled("warn")).toBe(false);
  expect(host.logger("app").enabled("info")).toBe(true);
});

test("follows a VPG_LOG binding after the logger remembered the one of the process", async () => {
  vi.stubEnv("VPG_LOG", "db:trace");
  const host = Host.forWorker({ defaults: {}, envPrefix: "" });
  const logger = host.logger("db");
  expect(logger.enabled("trace")).toBe(true);

  await host.handle({ VPG_LOG: "db:error" }, () => new Response());

  expect(logger.enabled("warn")).toBe(false);
});

test("reports a failed set-up whatever the process's VPG_LOG", async () => {
  vi.stubEnv("VPG_LOG", "*:off");
  const calls = captureErrors();
  const host = Host.forWorker({ defaults: { port: 80 }, envPrefix: "APP" });

  const response = await host.handle({ APP_PORT: "many" }, () => new Response());

  expect(response.status).toBe(500);
  expect(calls).toHaveLength(1);
});

test("listens on the process for signals unless given a source", async () => {
  const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
  const host = Host.create({ defaults: {}, envPrefix: "", env: {}, args: [] });
  host.add(obedientService("only"));

  const run = host.run();
  await settle();
  const added = (signal: ShutdownSignal) => process.listeners(signal).filter((listener) => !before[signal].includes(listener));
  expect(added("SIGINT")).toHaveLength(1);
  const [onTerminate] = added("SIGTERM");
  onTerminate?.();
  await run;

  expect({ SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") }).toEqual(before);
});
