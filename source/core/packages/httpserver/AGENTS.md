# @vipengele/ts-core-httpserver

An HTTP server that binds OpenAPI 3.1 documents to handlers. Entry points: `.` (`HttpServer`, the
decorators, types and errors), `./cloudflare` (`toWorker`, `workerBuilder`), `./fastify` (`toFastify`,
`fastifyBuilder`) and `./otel` (`serverTracing`). The package is published to npm. Run commands from `source/core`
(`pnpm build`, `pnpm type-check`, `pnpm test`, `pnpm lint`, `pnpm format:check`). ADR-0044,
ADR-0047, ADR-0048 and ADR-0050 record the decisions.

## Invariants

- Nothing but the declared operations and the health endpoints is served.
- Every rule about a request lives in the core. A host adapter translates requests and responses and,
  under a Host, also starts, drains and stops the platform's server.
- A host adapter writes its own failures through the server's logger, never the host framework's, which
  would copy an error's properties unredacted.
- Nothing at module scope or in `build()` draws a random value, starts a timer or calls
  `ExecutionContext.root()`: workerd refuses the first two there.
- No request awaits work another request started, which workerd refuses. A probe reads the outcome of a
  health check run from memory, polling on its own timer, and the run is kept alive through `waitUntil`
  (ADR-0048).
- The correlation, upstream and Request ID headers are labels any client can send; none of them decides
  access. `Host` and `Origin` only refuse a request, and credentials are judged by the application's
  `Authenticator` alone.
- The handler of a secured operation runs only after the authenticator establishes a caller and the
  authorizer answers `true`.
- `@opentelemetry/api` is imported only under `src/otel/`, and the root does not re-export it.
- `fastify` is an optional peer, imported only under `src/fastify/`, and the root does not re-export it.
- `@vipengele/ts-core-host` is an optional peer: no shipped source imports it, not even with
  `import type`, which would stay in the declarations. `src/cloudflare/builder.ts`, `src/fastify/builder.ts` and
  `src/fastify/hosted-service.ts` declare the part of its types they need, and tests check that the real ones fit.
- The only dependencies are `@vipengele/ts-core-common`, `-jsonschema`, `-observability` and `-redaction`,
  resolved through their built `dist/`. Tests also use `-http` and `-host`.

## Layout

- `src/document/` reads and checks the documents; `src/errors/` holds the errors. `walk.ts` finds where a
  document holds schemas, and `@vipengele/ts-core-jsonschema` resolves and compiles them at start-up (ADR-0050).
  Its `invalid_ref` is an `invalid_document` here. `check-bounds.ts` reports the strings, arrays and
  names for `patternProperties` a caller sends that nothing bounds, unless the builder's `allowUnboundedSchemas` is called;
  `readDocuments` checks them only with `requireBounds`, which the builder passes.
- `src/parameters/` plans at start-up how each parameter is converted, and converts and judges what a
  request sends. `src/body.ts` reads a request body within `maxBodyBytes` and `bodyTimeoutMs`. `src/content.ts` is what both
  sides share of media types and JSON bodies. `src/rounding.ts` judges a value again with the numbers JavaScript
  rounds, for both.
- `src/request-shape.ts` checks a request with those two, and lists every failure of the parameters. A body
  is judged up to its first failure, never with `allErrors`: that would run the patterns of subschemas on a string
  over its `maxLength`. `src/response-shape.ts` checks a response, and stops at the first failure too.
- `src/builder.ts`, `src/decorators.ts`, `src/handler.ts` and `src/server.ts` are the public surface.
- `src/pipeline.ts` runs a request through the stages in their order. `src/boundary/` holds the host and
  origin checks and CORS; `src/security/` the authentication and authorization stages, `Authenticator`,
  `Authorizer`, `bearerAuthenticator` and the query keys of `apiKey` schemes. `src/routing/`, `src/health/`,
  `src/problem.ts`, `src/request-context.ts` and `src/access-log.ts` are the rest it calls.
- `src/cloudflare/` and `src/fastify/` are the host adapters. Each has a `builder.ts` that can put the server
  under a Host. `src/fastify/hosted-service.ts` is the Hosted Service. The stop fixes what is served: its
  `request` listener takes the place of Fastify's, which it calls, and admits nothing once the drain has begun.
  The drain is Node's `server.close()`, with `closeIdleConnections` replaced since it cuts an answer not yet
  written, and the count of open exchanges of each connection: one without any is destroyed at the stop, and any
  other closes when its last exchange ends, which is when both the request and the response have closed. It runs
  from `stop` and from a `preClose` hook, so an `app.close()` drains too. When forced, all are destroyed.
- `tsup.config.ts` has one entry per export and `package-exports.test.ts` fails when an `exports` key
  and a tsup entry disagree.

## Contract cases

The case files and `README.md` in `src/contract/` are copies, byte for byte, of
`source/httpserver/openapi/testdata/contract/` in the Go repository (`vipengele/go`) at commit
`518c7935fe4e75252e0afb898df35ec953b0080c`. They are the contract both servers keep, so a case or the
README is changed in both repositories together, never in one. These copies differ from that commit in the
`unbounded_schema` rule: its text in the README, its cases in `startup.json`, and the `maxLength` and
`maxItems` in the documents. They differ in the refusal of an undeclared `Content-Encoding`: its README text, the `/encoded` path and its cases in `bodies.json`. They differ too in that one failure of a body is listed: its text in the README
and the cases with several failures in `bodies.json` and `parameters.json`; and in the text of the README on a
parameter with more items than a `maxItems`, of which no array is tried. They differ also in that a number is judged as rounded too: its text in the README
and the documents `numbers` and their cases in `bodies.json` and `parameters.json`. Biome does not format the JSON files.

- `files.test-support.ts` imports each case file by name, so a new one has to be added to its imports and
  its `contents`, or none of its cases runs.
- `cases.test-support.ts` rejects a member the README does not name.
- Every case has to pass in the runtime of the tests (`contract.test.ts`), in workerd
  (`src/cloudflare/workerd.node.test.ts`) and over a socket through the Fastify adapter
  (`src/fastify/contract.node.test.ts`), which run it through `runCase`, each with its own `Send`.
- `wire.test-support.ts` holds the cases of what a host does to a request before the server reads it. Every
  host adapter answers them alike: they run in workerd and over a socket, and each has to pass in both.
- `server.test-support.ts` builds the server of a case. The Worker bundles it and `files.test-support.ts`,
  so neither imports a test library or a value of this package's sources.
- `SUPPORTED_SERVER_MEMBERS` in `runner.test-support.ts` names the `server` members the builder is
  configured with.

## Tests

- The tests apply the decorators by hand in both dialects, since the test transform leaves `@` syntax
  untouched.
- `src/cloudflare/workerd.node.test.ts` runs the built package in the `workerd` binary without
  compatibility flags, and `src/otel/isolation.node.test.ts` bundles the built entry points without
  `@opentelemetry/api`, as `src/fastify/isolation.node.test.ts` does without `fastify` and without the Host.
  `src/cloudflare/hosted.workerd.node.test.ts` runs a hosted Worker in `workerd`. All of these need `dist/`:
  `turbo.json` makes `test` depend on `build`.
  `src/workerd.test-support.ts` starts `workerd`, and sends it a request with its target and `Host` as
  written, which `fetch` does not.
