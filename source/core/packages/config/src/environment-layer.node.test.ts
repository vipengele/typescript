import { afterEach, expect, test, vi } from "vitest";
import { environmentLayer, loadConfiguration } from "./index";

const { env } = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process;

afterEach(() => {
  vi.unstubAllEnvs();
});

test("process.env is read as the variables", () => {
  vi.stubEnv("CONFIG_TEST_NAME", "from process");

  expect(loadConfiguration({ name: "x" }, environmentLayer("CONFIG_TEST", env)).value.name).toBe("from process");
});
