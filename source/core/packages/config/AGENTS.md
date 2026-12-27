# @vipengele/ts-core-config

Typed configuration from layers. Entry points: `.` (`loadConfiguration`, `environmentLayer`,
`argumentsLayer`, `ConfigurationError`, its code and guard, and their types) and `./file`
(`yamlFileLayer`). Run commands from `source/core` (`pnpm build`, `pnpm type-check`, `pnpm test`,
`pnpm lint`, `pnpm format:check`). ADR-0047 records the decisions.

## Invariants

- The package never reads `process.env` or `process.argv`; a layer is handed what it reads.
- A layer returns raw text. `src/load-configuration.ts` converts it, so every layer accepts the same
  values.
- All problems of all layers, the defaults' included, are reported in one `ConfigurationError`.
- Only text that is not of the key's number or boolean type is quoted. An argument is named up to
  its `=`. A positional or single-dash argument, and one that stands where a value is expected and
  names no declared key or alias, is named by its position, since any of them may be a secret. A
  value is expected after an argument that does not carry its own value, an `=` with at least one
  character after it, when that argument is positional or single-dash, or starts with `--`, has not
  taken the next argument and is not a boolean written alone.
- Names come from outside, so they are looked up in a `Map` or as own properties, and result objects
  are built with `Object.fromEntries`: a key named `__proto__` or `constructor` is ordinary data.
- Dependencies are `@vipengele/ts-core-common`, resolved through its built `dist/`, so it is built
  before this package's tests run, and `yaml`, which only `./file` imports: the root entry must load
  without it (`src/file/isolation.node.test.ts` bundles the built `dist/`, so tests run after `build`).
- The file layer hands on each scalar's text as written, never the parser's converted value, and
  never passes on the parser's error messages, which can quote the file. A key's text may hold a
  value, so every problem that names a key of the file goes through `reportKey`, for its message and
  its `key` alike, and no unknown key is handed to the loader. An undeclared key is named only when
  it is made of key characters and not nested under a key that holds a value, and never as a
  duplicate or without a value.

## Layout

- `src/keys.ts` holds how a name matches a declared key; layers use it, and it is not exported from
  the package.
- `src/defaults.ts` turns the defaults into the declared keys.
- `src/environment-layer.ts` and `src/arguments-layer.ts` are the layers.
- `src/file/` is the YAML file layer, the `./file` entry point.
