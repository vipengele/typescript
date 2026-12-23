---
about: "ts-core-auth compiles without Node types, so its workerd test reaches built-ins through process.getBuiltinModule with hand-written types"
saw:
  - source/core/packages/auth/src/google/workerd.node.test.ts
  - source/core/packages/auth/turbo.json
---
`workerd.node.test.ts` (`source/core/packages/auth/src/google/`) bundles a Worker over the package's
built `dist/` with esbuild and runs it in the `workerd` binary; `turbo.json` therefore makes `test`
depend on `build`. The package has no `@types/node`, so the test types the `node:` built-ins and the
`workerd` package's default export (the binary's path) by hand.
