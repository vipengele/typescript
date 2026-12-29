import { build, type Plugin } from "esbuild";
import { expect, test } from "vitest";

// The built entry points bundled with `fastify` missing: an import of it anywhere in what an entry loads,
// static or dynamic, fails the bundle.

// The package compiles without Node's types, so the built-in used here is typed by hand.
const { fileURLToPath } = (
  globalThis as unknown as { process: { getBuiltinModule(id: "node:url"): { fileURLToPath(url: URL): string } } }
).process.getBuiltinModule("node:url");

const withoutFastify: Plugin = {
  name: "without-fastify",
  setup(builder) {
    builder.onResolve({ filter: /^fastify(\/|$)/ }, (args) => ({
      errors: [{ text: `${args.path} is not installed` }],
    }));
  },
};

const load = (entry: string) =>
  build({
    entryPoints: [fileURLToPath(new URL(`../../dist/${entry}`, import.meta.url))],
    bundle: true,
    format: "esm",
    write: false,
    logLevel: "silent",
    plugins: [withoutFastify],
  });

test.for(["index.js", "cloudflare/index.js", "otel/index.js"])("dist/%s loads without fastify", async (entry) => {
  await expect(load(entry)).resolves.toMatchObject({ errors: [] });
});

test("./fastify needs fastify", async () => {
  await expect(load("fastify/index.js")).rejects.toThrow("fastify is not installed");
});
