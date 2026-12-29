# @vipengele/ts-core-jsonschema

A JSON Schema 2020-12 validator with one entry point, `src/index.ts`. Run commands from `source/core`
(`pnpm build`, `pnpm type-check`, `pnpm test`, `pnpm lint`, `pnpm format:check`). ADR-0050 records the
decisions.

## Invariants

- The work of judging grows no faster than linearly with the size of the value, and never exponentially. For
  arrays and objects that hold something, work and memory grow with the value's size times the schema's. On any
  other value the work can grow with the square of the schema's size.
- The verdict on an array or object that holds something is remembered with what it evaluated, for each
  schema that more than one place leads to. Without that a recursive schema takes time exponential in the
  depth of a value. `subschemasOf` in `evaluate.ts` has to name every keyword that holds a schema, or such a
  place is missed. The verdicts on any other value are remembered only while it is judged.
- `judge` stops at the first failure unless `allErrors` is set. The verdict is the same either way, which
  `suite.test.ts` checks for every test of the suite.
- Children are judged one at a time, and none once the refusal is settled: at once without `allErrors`, else
  at 100 failures. With `allErrors`, a value over `maxItems` or `maxProperties` has only its children within
  the limit judged. A text of 1 MiB has to be judged in a heap of 128 MB, the limit of a Worker.
- Compiling, reading and judging keep their own stacks: the call stack grows with no depth, which workerd
  would overflow on. `plainValue` alone recurses.
- No text that is judged is matched by a `RegExp` made from a `pattern`, which can backtrack. The package's
  own matcher follows all ways to match at once.
- No message quotes the value, and no problem of a schema quotes the schema or a reference.
- The package holds nothing of OpenAPI. Its only dependency is `@vipengele/ts-core-common`, for
  `VipengeleError`, resolved through its built `dist/`.
- No code is generated, no `node:` specifier imported and nothing fetched.

## Layout

- `src/document/` finds the schemas of a parsed document (`resolve-schemas.ts`) and what `$id`, `$anchor` and
  `$ref` name in it (`schema-resources.ts`). A keyword that holds schemas has to be in `resolve-schemas.ts` too.
- `src/json/` reads a text strictly into a tree that knows its locations, and compares numbers exactly by
  their text.
- `src/schema/` compiles (`compile.ts`, `compile-schema.ts`) and judges (`evaluate.ts`). `pattern.ts` turns a
  `pattern` into a program and states what is refused, and `matcher.ts` runs that over a text.

## Tests

- `src/schema/fixtures/` holds byte-for-byte copies from the commit its `README.md` records. An omission in
  `src/schema/suite.test.ts` needs the maintainer. Biome does not format the JSON files.
- `src/schema/workerd.node.test.ts` runs the engine, bundled from its source, in the `workerd` binary, whose
  call stack is smaller than Node's.
