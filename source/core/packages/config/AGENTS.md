# @vipengele/ts-core-config

Typed configuration from layers. Entry point: `.` (`loadConfiguration`, `environmentLayer`,
`argumentsLayer`, `ConfigurationError`, its code and guard, and their types). Run commands from
`source/core` (`pnpm build`, `pnpm type-check`, `pnpm test`, `pnpm lint`, `pnpm format:check`).
ADR-0047 records the decisions.

## Invariants

- The package never reads `process.env` or `process.argv`; a layer is handed what it reads.
- A layer returns raw text. `src/load-configuration.ts` converts it, so every layer accepts the same
  values.
- All problems of all layers, the defaults' included, are reported in one `ConfigurationError`.
- Only a type error quotes a value. An argument is named up to its `=`, and a positional or
  single-dash argument by its position, since any of them may be a secret.
- Names come from outside, so they are looked up in a `Map` or as own properties, and result objects
  are built with `Object.fromEntries`: a key named `__proto__` or `constructor` is ordinary data.
- The only dependency is `@vipengele/ts-core-common`, resolved through its built `dist/`, so it is
  built before this package's tests run.

## Layout

- `src/keys.ts` holds how a name matches a declared key; layers use it, and it is not exported from
  the package.
- `src/defaults.ts` turns the defaults into the declared keys.
- `src/environment-layer.ts` and `src/arguments-layer.ts` are the layers.
