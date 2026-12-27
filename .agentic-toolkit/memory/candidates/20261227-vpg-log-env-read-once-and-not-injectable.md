---
about: "VPG_LOG is cached on a provider's first configure or level check and no public API injects an env record, so a Worker cannot feed bindings to the environment layer"
saw:
  - source/core/packages/observability/src/logger/provider.ts
  - source/core/packages/observability/src/logger/logging.ts
  - source/core/packages/observability/src/logger/index.ts
---

`readEnvironment` caches the first parse for the provider's life (`provider.ts:310-317`); it is asked by
the first configure/override/reset or the first Logger level check (`provider.ts:236-241`, `:406`).
`reset()` does not re-read. `Logging` wires `environment: readEnvironmentSpec`, which reads only
`globalThis.process.env` (`logging.ts:182,248`; `environment-source.ts:225`). `createLoggerProvider`,
which takes an `environment` option, is not exported from `logger/index.ts`. `addSpec` is the builder
layer, which overrides beat.
