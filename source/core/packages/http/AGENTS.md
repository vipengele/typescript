# @vipengele/ts-core-http

HTTP client over `fetch`. Entry points: `.` (everything but logging, tracing and the response cache, errors included), `./errors`,
`./logging`, `./otel` and `./response-cache`. Run commands
from `source/core` (`pnpm build`, `pnpm type-check`, `pnpm test`, `pnpm lint`, `pnpm format:check`).
The decisions are in ADR-0029 (`0029-http-client-is-a-fetch-filter-chain.md`) and, for the resilience
filters, ADR-0030 (`0030-http-resilience-filters.md`) and, for the OAuth2 filter, ADR-0031
(`0031-oauth2-filter-single-flight-refresh-and-replay-once.md`) and, for the logging filter, ADR-0032
(`0032-http-logging-filter-over-an-optional-observability-peer.md`) and, for the response cache,
ADR-0035 (`0035-response-cache-revalidates-every-read-and-never-substitutes-a-stored-response.md`).

## Errors (`src/errors/http-errors.ts`)

- `HttpError` is an abstract class extending `VipengeleError`. `HttpStatusError` (`http.status`) and
  `HttpConfigError` (`http.config`) fix `code` to an exported `*_ERROR_CODE` constant.
- Every concrete guard is `value instanceof Error && code === CODE`, anchored to `Error` (ADR-0002).
  `isHttpError` matches any string `code` starting with `http.`.
- `HttpStatusError` takes `({ method, url, response }, options?)`. It stores `url` after `redactUrl`
  and defines `response` non-enumerable, so logging the error never walks into the response.

## Package layout

- `src/index.ts` is the root barrel; `src/errors/index.ts` is `./errors`. `tsup.config.ts` has one
  entry per export and `package-exports.test.ts` fails when an `exports` key and a tsup entry disagree.
- `client.ts` holds `HttpClient` and `HttpClientBuilder`. The builder is mutable and `build()` takes a
  snapshot; `extend()` seeds a new builder from a client. `compileChain` runs at `build()`, so a tie
  error surfaces there.
- `request-builder.ts` holds the immutable `RequestBuilder` and its terminals. The status conversion
  happens there, after the chain returns; `send` converts only under `throwOnError`, `json`, `text`
  and `void` always, `exchange` never. Every terminal requires an `ExecutionContext`; `jsonBody(value)`
  sets a JSON body.
- `filter.ts` holds `Filter`, `filter()` (validates and freezes), `Next` and `Order` (`RESPONSE_CACHE` is 150, between `OBSERVABILITY` and `AUTH`). `chain.ts` holds
  `sortFilters` (ascending by `order`, registration order among ties, a tie needs `allowsOrderTie` on
  every filter at that order), `compose` and `compileChain`.
- `context.ts` holds `HttpContext`. `attempt` is 1 for the root context and one more per `fork()`;
  under the retry filter it is the retry policy's attempt number. `fork()` copies the URL and headers
  and shares the body, signal, attributes and `execution`, the public `ExecutionContext` the terminal was
  given. The internal `createAttemptContext(source, attempt)` makes
  the same copy for a given attempt number from `source`'s public fields only. `replayable` is read live from `request.body`. `markSent(body)`/`wasSent(body)`
  read the realm-wide record of dispatched one-shot bodies: one `WeakSet` on `globalThis` under
  `Symbol.for("vipengele:http:sent-one-shot-bodies")`, created on first access and shared by every
  resolved copy of the package.
- `dispatch.ts` calls `ctx.fetch(url.href, init)` and guards one-shot bodies (an async iterable goes
  through `toReadableStream` in `body.ts`, `duplex: "half"`, and any second dispatch of the same
  object — from a fork, another terminal call, a derived builder or another client — rejects with
  `HttpConfigError` before `fetch` is called). `resolveFetch` calls an injected `fetch` as a plain
  function (`this` undefined) and the default as `globalThis.fetch(...)`, a method of `globalThis`,
  read at each call. `dispatch` records the request object it sent for each response in a
  module-level `WeakMap`, read through `dispatchedRequest`, so a status error and the empty-body rule
  describe the request that produced the response (a forked one included), or the root request when
  a filter answered without dispatching.
- `url.ts` holds `resolveUrl`, the `baseUrl` join. A resolved URL with a username or password, from
  the input or the base, throws `HttpConfigError` with the URL passed through `redactUrl`.
  `http-response.ts` holds `HttpResponse` and the empty-body rule (204, 205, `HEAD`, zero-length
  body gives `undefined`).
- `src/resilience/` holds the resilience filters (ADR-0030), exported from the root only:
  - `predicates.ts`: `defaultIsFailure`, `defaultRetryPredicate`, `RetryNonIdempotent` and
    `HttpResilienceAttributes` (`Symbol.for` keys).
  - `retry-filter.ts`: `retryFilter`, a fresh `createAttemptContext` per attempt from the untouched base,
    cancelling discarded responses and recording the attempts.
  - `circuit-breaker-filter.ts`: `circuitBreakerFilter`, per-call `isFailure`, records the circuit state.
  - `rate-limiter-filter.ts`: `rateLimiterFilter`.
  - `timeout-filter.ts`: `timeoutFilter`, sets the received context's signal and cancels a late response.
  - `bulkhead-filter.ts`: `bulkheadFilter`.
  - `resilience-filters.ts`: `resilienceFilters`, which reads `registry.kinds()` once; `builder.resilience()`
    in `client.ts` replaces the set.
- `src/auth/` holds the OAuth2 filter (ADR-0031), exported from the root only: `token.ts` (the
  `OAuth2Token`, `OAuth2TokenRequest`, `OAuth2TokenSource` and `OAuth2TokenStore` types),
  `client-credentials.ts` (`clientCredentials`), `same-origin-refresh-token.ts` (`sameOriginRefreshTokenSource`, a cookie refresh token bound to the page origin, ADR-0034) and `oauth2-filter.ts` (`oauth2Filter` at `Order.AUTH`;
  `builder.oauth2()` in `client.ts` takes `OAuth2Options`, where `authorize` is optional, and is
  `filter(oauth2Filter(options))` when `authorize` is given; without it the builder holds a `DeferredOAuth2`
  in the filter list and `build()` binds it to the `baseUrl` origin, one filter per origin, throwing
  `HttpConfigError` without a `baseUrl`). `OAuth2FilterOptions.authorize` is required on the bare filter. `OAuth2TokenRefusedError`
  (`http.oauth2-token-refused`) and `OAuth2TokenError` (`http.oauth2-token`, with `timedOut` for a deadline that ran out and `unreachable` for a token request whose `fetch` threw a `TypeError`) live in `errors/http-errors.ts`, as does `OAuth2SignedOutError`
  (`http.oauth2-signed-out`, with a `reason` of `"refused"` or `"requested"`). `OAuth2TokenSource.signOut` is optional and takes an `OAuth2SignOutRequest` (`fetch`, `signal`).
  `coordinator.ts` holds `createTokenCoordinator` (ADR-0033, `0033-cross-tab-token-coordination-is-a-standalone-coordinator.md`),
  whose state per scope lives behind the `Symbol.for("vipengele.http.token-coordinator.v1")` slot in
  `coordinator-realm.ts`. `OAuth2FilterOptions` and `OAuth2Options` are each a union of a `source` shape
  and a `coordinator` shape, written out, not an `Omit` over a union; `validateOAuth2Options` rejects a
  `coordinator` given with `source`, `store`, `clock`, `scheduler`, `refreshSkewMs` or `refreshTimeoutMs`,
  so the builder refuses before it changes. With a `coordinator`, `oauth2Filter` keeps no token of its
  own: it sends `coordinator.token()`'s token, records the generation, and on a replayable 401 calls
  `coordinator.refresh(request, generation)`, which answers a superseded generation with the held token
  and refreshes only the current one.
  Invariants:
  - The token request goes through `tokenFetch(ctx)` (`token-support.ts`), never `next`, so no filter
    sees it. It is the raw `ctx.fetch` plus the headers the correlation filter recorded for that call,
    set on a copy of the source's `init`, built per refresh and never kept.
  - No token value, secret or response content reaches an error message or its `cause`; a `cause` is
    kept only for a thrown `fetch` error or an error from a custom source.
  - A 401 refreshes only when `store.get()?.accessToken` still equals the rejected access token, a
    string compare, never an object identity compare; with a `coordinator`, only when the rejected
    generation is the coordinator's current one.
  - The store is never cleared; a rejection is remembered in the filter.
  - The single-flight promise is cleared in `finally`, and a failure is not cached.
  - A replay happens at most once and never for a non-replayable body.
  - The access token is checked against the `b64token` charset before `store.set` and before every
    `headers.set`.
  - The builder's default `authorize` is the `baseUrl` origin, never every request; a built client
    holds the bound filter, so `extend()` shares that instance and its origin.
- `correlation-filter.ts` holds `correlationFilter` (`"correlation"` at `Order.CORRELATION`, not
  exported as a filter). `HttpClient` appends it in its constructor when `sendsCorrelationHeaders` says
  so (`builder.correlationHeaders()`, else Node, Deno, Bun or edge). It owns `X-Correlation-Id`,
  `X-Upstream-Id`, `X-Upstream-Service` and `X-Service-Name`, and records what it sent under the
  `CORRELATION_HEADERS` attribute for requests made outside the chain.
- `src/otel/` holds `./otel`, never re-exported from the root: `client-span-filter.ts`
  (`clientSpanFilter`, `"client-span"` at `Order.TRACING`). The parent is the span on
  `ctx.execution`, never the ambient one; `url.full` is redacted like a URL in a message, with
  `options.redaction.policy` added to `secretKeys` (`loggingFilter`'s policy is not picked up); the filter owns `traceparent`/`tracestate`, injects no
  baggage and records no error message. `isolation.node.test.ts` bundles the built `dist/`, so it
  needs this package built first.
- `src/logging/` holds `./logging` (ADR-0032), never re-exported from the root: `logging-filter.ts`
  (`loggingFilter`, `"logging"` at `Order.OBSERVABILITY`, one `"http request"` or `"http request not sent"`
  record per call under `ctx.execution`; the level follows the final outcome, and the fields
  (`http.method`, `http.host`, `http.path`, `http.status`, `http.elapsed` in ns, `http.sends`) carry
  the Go client's names; `http.status` and `http.sends` come from `src/dispatch-record.ts`, which
  dispatch writes; the attributes are a thunk, and a thrown value is described by
  `error.type`/`error.code`/a message with every URL in it redacted by `redactUrlsInText`, never passed
  to the Logger as an error; a valid `X-Request-Id` is logged as `downstream_request_id`), `bodies.ts`
  (`bodies: true`: JSON and form bodies up to 64 KiB redacted, else the size; a response is read from a
  clone for at most 1 s, only when the Logger is enabled at the call's level, and a one-shot body, a
  `Blob` and `FormData` are never read) and `circuit-transitions.ts` (`logCircuitTransitions`, a `warn` under `ExecutionContext.root()`
  per `circuit-state-changed` event, subscribed only when called).
- `src/response-cache/` holds `./response-cache` (ADR-0035), never re-exported from the root:
  `response-cache-filter.ts` (`responseCacheFilter`, `"response-cache"` at `Order.RESPONSE_CACHE`,
  `ResponseCacheMode`), `store.ts` (the `ResponseStore` contract), `memory-store.ts`,
  `indexed-db-store.ts`, `fallback-store.ts` (`fallbackResponseStore`) and `vary.ts` (`Vary` matching).
  Every `"revalidate"` read asks the server; a served response carries `Age` and a failed revalidation
  is never replaced by the stored one. A served response's `X-Request-Id` is the `304`'s or absent,
  never the stored one. The filter reads `store.generation(partition)` before the
  request and passes it to `put`, which writes nothing once a delete moved it; the IndexedDB store
  keeps one generation for every Partition and a running byte total, and bypasses an open that is
  blocked or outlasts `OPEN_DEADLINE_MS` (3 s). `src/emitter.ts` holds `createEmitter`, the listener list the
  stores' `events` and the token coordinator share.
- Dependencies are `@vipengele/ts-core-common`, `@vipengele/ts-core-redaction` and
  `@vipengele/ts-core-resilience`, resolved through their built `dist/`. `@vipengele/ts-core-observability`
  is an optional peer, imported only under `src/logging/` and so needed only by `./logging` (ADR-0032).
  `@opentelemetry/api` is an optional peer, imported only under `src/otel/` and so needed only by `./otel`.
