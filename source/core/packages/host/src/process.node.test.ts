import { Logging } from "@vipengele/ts-core-observability/logger";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Host } from "./index";
import { resetRealm } from "./realm.test-support";

const { process } = globalThis as unknown as { process: { argv: string[] } };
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
