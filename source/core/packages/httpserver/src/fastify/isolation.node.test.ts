import { build, type Plugin } from "esbuild";
import { expect, test } from "vitest";

// The built entry points bundled with an optional peer missing: an import of it anywhere in what an entry loads,
// static or dynamic, fails the bundle.

const { fileURLToPath } = (
  globalThis as unknown as { process: { getBuiltinModule(id: "node:url"): { fileURLToPath(url: URL): string } } }
).process.getBuiltinModule("node:url");

const without = (peer: string): Plugin => ({
  name: `without-${peer}`,
  setup(builder) {
    builder.onResolve({ filter: /.*/ }, ({ path }) =>
      path === peer || path.startsWith(`${peer}/`) ? { errors: [{ text: `${path} is not installed` }] } : undefined,
    );
  },
});

const load = (entry: string, peer: string, external: string[] = []) =>
  build({
    entryPoints: [fileURLToPath(new URL(`../../dist/${entry}`, import.meta.url))],
    bundle: true,
    format: "esm",
    write: false,
    logLevel: "silent",
    external,
    plugins: [without(peer)],
  });

test.for(["index.js", "cloudflare/index.js", "otel/index.js"])("dist/%s loads without fastify", async (entry) => {
  await expect(load(entry, "fastify")).resolves.toMatchObject({ errors: [] });
});

test("./fastify needs fastify", async () => {
  await expect(load("fastify/index.js", "fastify")).rejects.toThrow("fastify is not installed");
});

const HOST = "@vipengele/ts-core-host";

test.for(["index.js", "cloudflare/index.js", "otel/index.js", "fastify/index.js"])(
  "dist/%s loads without the Host, which the application brings",
  async (entry) => {
    await expect(load(entry, HOST, ["fastify", "@opentelemetry/api"])).resolves.toMatchObject({ errors: [] });
  },
);

// An `import type` leaves the bundle and stays in the declarations, which then need the peer to be installed.
// `vite` is not a direct dependency, so `import.meta.glob` is typed by the one call shape this file uses.
type GlobMeta = {
  glob(patterns: string[], options: { query: string; import: string; eager: true }): Record<string, string>;
};
const sources = (import.meta as ImportMeta & GlobMeta).glob(["../**/*.ts", "!../**/*.test.ts"], {
  query: "?raw",
  import: "default",
  eager: true,
});

test("only the sources of ./cloudflare and ./fastify name the Host", () => {
  const naming = Object.entries(sources).flatMap(([path, source]) => (source.includes(HOST) ? [path] : []));

  expect(Object.keys(sources)).toContain("../index.ts");
  expect(naming.length).toBeGreaterThan(0);
  expect(naming.filter((path) => !path.startsWith("./") && !path.startsWith("../cloudflare/"))).toEqual([]);
});
