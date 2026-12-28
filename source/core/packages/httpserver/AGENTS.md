# @vipengele/ts-core-httpserver

An HTTP server that binds OpenAPI 3.1 documents to handlers. Entry points: `.` (`HttpServer`, the
decorators, types and errors), `./cloudflare` (`toWorker`) and `./otel` (`serverTracing`). The package
is `"private": true`, so the release workflow does not publish it. Run commands from `source/core`
(`pnpm build`, `pnpm type-check`, `pnpm test`, `pnpm lint`, `pnpm format:check`). ADR-0044,
ADR-0047 and ADR-0048 record the decisions.

## Invariants

- Nothing but the declared operations and the health endpoints is served.
- Every rule lives in the core; a host adapter only translates a request and a response.
- Nothing at module scope or in `build()` draws a random value, starts a timer or calls
  `ExecutionContext.root()`: workerd refuses the first two there.
- No request awaits work another request started, which workerd refuses. A probe reads the outcome of a
  health check run from memory, polling on its own timer, and the run is kept alive through `waitUntil`
  (ADR-0048).
- The inbound headers are labels any client can send; none of them decides access.
- `@opentelemetry/api` is imported only under `src/otel/`, and the root does not re-export it.
- The only dependencies are `@vipengele/ts-core-common`, `-observability` and `-redaction`, resolved
  through their built `dist/`. Tests also use `-http`.

## Layout

- `src/document/` reads and checks the documents; `src/errors/` holds the errors.
- `src/json/` reads a text strictly into a tree that knows its locations, and compares numbers exactly by
  their text.
- `src/schema/` compiles the schemas of the documents at start-up and judges a value by one; nothing
  judges a request or response by them.
- `src/builder.ts`, `src/decorators.ts`, `src/handler.ts` and `src/server.ts` are the public surface.
- `src/pipeline.ts` runs a request through the stages in their order; the authentication, request shape
  and response shape stages pass everything through. `src/routing/`, `src/health/`, `src/problem.ts`,
  `src/request-context.ts` and `src/access-log.ts` are what it calls.
- `tsup.config.ts` has one entry per export and `package-exports.test.ts` fails when an `exports` key
  and a tsup entry disagree.

## Schema engine

- A verdict is remembered per schema and node, together with what it evaluated, so each pair is judged
  once. Without that a recursive schema takes time exponential in the depth of a value.
- Compiling, reading and judging keep their own stacks: the call stack grows with no depth, which
  workerd would overflow on.
- A `pattern` is refused at start-up when a crafted text can make it run for exponential time;
  `src/schema/pattern.ts` states the rule and its limits.
- `src/schema/fixtures/` holds byte-for-byte copies from the commit its `README.md` records. An omission
  in `src/schema/suite.test.ts` needs the maintainer.

## Contract cases

The case files and `README.md` in `src/contract/` are copies, byte for byte, of
`source/httpserver/openapi/testdata/contract/` in the Go repository (`vipengele/go`) at commit
`518c7935fe4e75252e0afb898df35ec953b0080c`. They are the contract both servers keep, so a case or the
README is changed in both repositories together, never in one. Biome does not format the JSON files.

- `contract.test.ts` imports each case file by name, so a new one has to be added to its imports and
  its `files` list, or none of its cases runs.
- `cases.test-support.ts` rejects a member the README does not name.
- `pending.test-support.ts` lists, by file and missing capability, the cases that cannot pass. A listed case
  is run and has to fail an assertion, so a case that comes to pass is taken off the list. A listed case
  whose `server` has a member the runner cannot configure is skipped. An unlisted case has to pass.
- `SUPPORTED_SERVER_MEMBERS` in `runner.test-support.ts` names the `server` members the builder is
  configured with.

## Tests

- The tests apply the decorators by hand in both dialects, since the test transform leaves `@` syntax
  untouched.
- `src/cloudflare/workerd.node.test.ts` runs the built package in the `workerd` binary without
  compatibility flags, and `src/otel/isolation.node.test.ts` bundles the built entry points without
  `@opentelemetry/api`. Both need `dist/`: `turbo.json` makes `test` depend on `build`.
  `src/schema/workerd.node.test.ts` runs the engine from its source there. `src/workerd.test-support.ts`
  starts `workerd` for both.
