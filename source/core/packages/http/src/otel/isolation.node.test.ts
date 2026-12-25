import { build, type Plugin } from "esbuild";
import { expect, test } from "vitest";

// The built entry points bundled with `@opentelemetry/api` missing: an import of it anywhere in what
// an entry loads, static or dynamic, fails the bundle.

// The package compiles without Node's types, so the built-in used here is typed by hand.
const { fileURLToPath } = (
  globalThis as unknown as { process: { getBuiltinModule(id: "node:url"): { fileURLToPath(url: URL): string } } }
).process.getBuiltinModule("node:url");

const withoutOpenTelemetry: Plugin = {
  name: "without-opentelemetry",
  setup(builder) {
    builder.onResolve({ filter: /^@opentelemetry\/api(\/|$)/ }, (args) => ({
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
    plugins: [withoutOpenTelemetry],
  });

test.for(["index.js", "errors/index.js", "response-cache/index.js"])("dist/%s loads without @opentelemetry/api", async (entry) => {
  await expect(load(entry)).resolves.toMatchObject({ errors: [] });
});

test("./otel needs @opentelemetry/api", async () => {
  await expect(load("otel/index.js")).rejects.toThrow("@opentelemetry/api is not installed");
});
