# @vipengele/ts-core-openapi-client

Calls to an API through types generated from its OpenAPI 3.1 document. The one entry point is `.`:
`createOpenApiClient(http, options)`, which sends each call of an API Shape through the application's
`HttpClient` and gives back its Answer; the types `OpenApiClient`, `OpenApiClientOptions`,
`OpenApiRequest`, `OpenApiAnswer`, `ApiShape`, `OperationShape`, `ParameterStyle` and
`FromOpenApiTypescript`; and `OpenApiRequestError`, `OpenApiUnexpectedAnswerError` and their guards.
Run commands from `source/core` (`pnpm build`, `pnpm type-check`, `pnpm test`, `pnpm lint`,
`pnpm format:check`). ADR-0046 records the decisions.

## Invariants

- The package knows the document only through types, and generates no code.
- Everything about sending belongs to the `HttpClient` the application passes in: no filter, `fetch`
  option or retry lives here.
- No parameter value and nothing a server sent reaches an error message or its `cause`. A path in an
  error is the template.
- `send` resolves the path template through `http.request` before it writes any value, since the HTTP
  client quotes a URL it cannot resolve.
- `BodyOf` in `request.ts` and the types in `shape.ts` restate the rule `readAnswer` (`answer.ts`)
  reads a body by. A change to one is a change to the other.
- A response body is returned, read to its end or cancelled. A cancellation is never awaited.
- `OpenApiUnexpectedAnswerError` defines `problem` and `headers` as non-enumerable.
- The only dependencies are `@vipengele/ts-core-common` and `@vipengele/ts-core-http`, resolved
  through their built `dist/`, so they are built before this package's tests run.
