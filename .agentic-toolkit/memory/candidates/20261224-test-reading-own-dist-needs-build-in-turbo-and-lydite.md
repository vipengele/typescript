---
about: "a test that bundles its package's own dist needs that build declared in a per-package turbo.json and in the lydite setup"
saw:
  - source/core/turbo.json
  - source/core/packages/http/turbo.json
  - .lydite/components.yml
  - source/core/packages/http/src/otel/isolation.node.test.ts
---
`source/core/turbo.json` makes `test` depend on `^build` only, which builds dependencies and not the package under
test. A test that reads `dist/` (`src/otel/isolation.node.test.ts`) needs the package's `turbo.json` to add `build`,
and its `.lydite/components.yml` `setup` to build it. A local `dist/` left by an earlier build hides the omission.
