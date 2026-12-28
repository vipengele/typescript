import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Host } from "./index";
import { captureInfo, resetRealm } from "./realm.test-support";

beforeEach(resetRealm);
afterEach(() => {
  vi.unstubAllEnvs();
  resetRealm();
});

// Whether the terminal takes colours is read once per realm, so this test has a file of its own.
test("colours text where the terminal takes colours", () => {
  vi.stubEnv("NO_COLOR", "");
  vi.stubEnv("FORCE_COLOR", "1");
  const calls = captureInfo();

  const host = Host.create({ defaults: {}, envPrefix: "", env: {}, args: ["--log-format=text"] });
  host.logger("app").info(host.executionContext(), "ready");

  expect(calls[0]?.join(" ")).toContain("\u001b[");
});
