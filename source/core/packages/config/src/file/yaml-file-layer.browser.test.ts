import { expect, test } from "vitest";
import { loadConfiguration } from "../index";
import { problemsOf } from "../problems.test-support";
import { yamlFileLayer } from "./index";

test("a runtime without a file system reports that files cannot be read", () => {
  expect(problemsOf(() => loadConfiguration({ name: "x" }, yamlFileLayer("config.yaml")))).toEqual([
    "config.yaml: files cannot be read in this runtime",
  ]);
});
