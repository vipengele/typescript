import { describe, expect, it } from "vitest";

// `@vipengele/ts-core-observability` is an optional peer that only `./logging` may name. The
// package's own tests resolve it as a devDependency, so a root import of it would pass every
// other suite here and break a consumer who never installed it. Two guards cover it: no other
// source names the peer, and none imports or re-exports `./logging`, which would load the peer
// through the root without naming it.
//
// `vite` is not a direct dependency, so `import.meta.glob` is typed by the one call shape this
// file uses. Vite rewrites the literal `import.meta.glob(` call into the matched files' inlined
// source.
type GlobMeta = {
  glob(patterns: string[], options: { query: string; import: string; eager: true }): Record<string, string>;
};
const sources = (import.meta as ImportMeta & GlobMeta).glob(["../**/*.ts", "!../**/*.test.ts", "!../logging/**"], {
  query: "?raw",
  import: "default",
  eager: true,
});

describe("observability peer isolation", () => {
  it("reads the package's non-test sources outside ./logging", () => {
    expect(Object.keys(sources)).toContain("../index.ts");
    expect(Object.keys(sources)).toContain("../client.ts");
    expect(Object.keys(sources).filter((path) => path.startsWith("../logging/"))).toEqual([]);
  });

  it.each(Object.entries(sources))("%s neither names @vipengele/ts-core-observability nor imports ./logging", (_path, source) => {
    expect(source).not.toContain("@vipengele/ts-core-observability");
    expect(source).not.toMatch(/(?:from\s*|import\s*\(\s*)["'](?:\.{1,2}\/)+(?:[^"']*\/)?logging(?:\/[^"']*)?["']/);
  });
});
