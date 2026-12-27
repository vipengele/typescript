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
- Only text that is not of the key's number or boolean type is quoted. Its URLs are redacted with
  `redactUrlsInText` and `secretKeys` before it is cut: a cut can drop the `@` that marks a password.
  A split at `,` can do the same, so a list given as one string that the redaction changes is quoted
  whole. Conversion reads the raw text: the redaction cuts long text.
- A name the defaults do not declare is never printed, whatever it looks like: it may be a secret, and
  nothing tells the two apart. Its problem gives the location and the nearest declared section, and
  has no `key`; `unknownKeyAt` in `src/keys.ts` builds it for every layer. `keyMatcher` there returns
  canonical declared names only, and a problem names a key by what it returns, never by the text that
  was given. An alias the application declared may be named.
- Names come from outside, so they are looked up in a `Map` or as own properties, and result objects
  are built with `Object.fromEntries`: a key named `__proto__` or `constructor` is ordinary data.
- Dependencies are `@vipengele/ts-core-common` and `@vipengele/ts-core-redaction`, resolved through
  their built `dist/`, so they are built before this package's tests run, and `yaml`, which only
  `./file` imports: the root entry must load without it (`src/file/isolation.node.test.ts` bundles the
  built `dist/`, so tests run after `build`).
- The file layer hands on each scalar's text as written, never the parser's converted value, and
  never passes on the parser's error messages, which can quote the file.

## Layout

- `src/keys.ts` holds how a name matches a declared key and how a problem is built; layers use it, and
  it is not exported from the package.
- `src/defaults.ts` turns the defaults into the declared keys.
- `src/environment-layer.ts` and `src/arguments-layer.ts` are the layers.
- `src/file/` is the YAML file layer, the `./file` entry point.
