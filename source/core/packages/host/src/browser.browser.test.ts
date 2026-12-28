import { afterEach, beforeEach, expect, test } from "vitest";
import { Host } from "./index";
import { captureInfo, resetRealm } from "./realm.test-support";
import { obedientService } from "./service.test-support";

beforeEach(resetRealm);
afterEach(resetRealm);

function printed(format: string): unknown[] {
  const calls = captureInfo();
  const host = Host.create({ defaults: { logging: { format } }, envPrefix: "" });
  host.logger("app").info(host.executionContext(), "ready");
  return calls[0] ?? [];
}

test("prints text without colour codes where there is no terminal, reading no process", () => {
  const line = printed("text").join(" ");

  expect(line).toContain("ready");
  expect(line).not.toContain("\u001b");
});

test("leaves auto to the console sink", () => {
  expect(printed("auto")[0]).toContain("%c");
});

test("runs services without process signals", async () => {
  const host = Host.create({ defaults: {}, envPrefix: "" });
  const service = obedientService("only");
  host.add(service);

  const run = host.run();
  service.finishing.resolve();

  await expect(run).resolves.toBeUndefined();
});
