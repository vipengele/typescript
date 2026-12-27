import { build, type Plugin } from "esbuild";
import { expect, test } from "vitest";

// The built entry points bundled with `yaml` missing: an import of it anywhere in what an entry loads
// fails the bundle.

// The package compiles without Node's types, so the built-in used here is typed by hand.
const { fileURLToPath } = (
  globalThis as unknown as { process: { getBuiltinModule(id: "node:url"): { fileURLToPath(url: URL): string } } }
).process.getBuiltinModule("node:url");

const withoutYaml: Plugin = {
  name: "without-yaml",
  setup(builder) {
    builder.onResolve({ filter: /^yaml(\/|$)/ }, (args) => ({ errors: [{ text: `${args.path} is not installed` }] }));
  },
};

const load = (entry: string) =>
  build({
    entryPoints: [fileURLToPath(new URL(`../../dist/${entry}`, import.meta.url))],
    bundle: true,
    format: "esm",
    write: false,
    logLevel: "silent",
    plugins: [withoutYaml],
  });

test("the root entry contains no yaml", async () => {
  await expect(load("index.js")).resolves.toMatchObject({ errors: [] });
});

test("./file needs yaml", async () => {
  await expect(load("file/index.js")).rejects.toThrow("yaml is not installed");
});
