import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/cloudflare/index.ts", "src/fastify/index.ts", "src/otel/index.ts"],
  format: ["esm"],
  target: "es2022",
  // `dts: true` throws against this repo's pinned typescript; `tsc -p tsconfig.build.json`
  // emits the declarations instead (see tsconfig.base.json).
  dts: false,
  sourcemap: true,
  clean: true,
  treeshake: true,
});
