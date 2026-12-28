import { expect, test } from "vitest";
import manifest from "../package.json";
import * as root from "./index";

test("the root is the one entry point and points at dist", () => {
  expect(manifest.exports).toEqual({
    ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
    "./package.json": "./package.json",
  });
});

test("the root exports the Host and its error alone", () => {
  expect(Object.keys(root).sort()).toEqual(["Host", "HostError", "isHostError"]);
});
