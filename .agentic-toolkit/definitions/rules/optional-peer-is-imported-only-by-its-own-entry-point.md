---
description: "An optional peer dependency is imported only under its own sub-path entry point, never by the root or another entry."
---

# Import an optional peer only from the entry point that exists for it

A consumer who has not installed the peer must still be able to load every other entry point; one
stray import, static or dynamic, breaks their bundle.

## Applies to

Every package with `peerDependenciesMeta.<name>.optional`, such as `ts-core-http` (`./logging` for
`ts-core-observability`, `./otel` for `@opentelemetry/api`) and `ts-core-observability` (`./otel`).
The root barrel does not re-export such a sub-path. `import type` is erased and allowed.

## Example

```ts
// ✗ src/index.ts:      export { clientSpanFilter } from "./otel/client-span-filter";
// ✓ src/otel/index.ts: export { clientSpanFilter } from "./client-span-filter";
```

An `isolation.node.test.ts` that bundles the built `dist/` with the peer unresolvable proves it.
