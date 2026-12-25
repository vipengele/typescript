# @vipengele/ts-core-http

An HTTP client for the browser and Node, built on `fetch`: an immutable request builder, an ordered
chain of filters for cross-cutting behaviour, and typed errors.

| Entry point | What it holds |
|-------------|---------------|
| `@vipengele/ts-core-http` | `HttpClient`, `filter`, `Order`, `oauth2Filter`, `clientCredentials`, `sameOriginRefreshTokenSource`, `createTokenCoordinator`, `isOneShotBody` and the types, plus the errors |
| `@vipengele/ts-core-http/errors` | `HttpStatusError`, `HttpConfigError`, `OAuth2TokenRefusedError`, `OAuth2TokenError`, `OAuth2SignedOutError` and their guards |
| `@vipengele/ts-core-http/logging` | `loggingFilter`, `logCircuitTransitions` and `LoggingFilterOptions`; needs the optional peer `@vipengele/ts-core-observability` |
| `@vipengele/ts-core-http/otel` | `clientSpanFilter`; needs the optional peer `@opentelemetry/api` |
| `@vipengele/ts-core-http/response-cache` | `responseCacheFilter`, `ResponseCacheMode`, `ResponseStore`, `memoryResponseStore`, `indexedDbResponseStore`, `fallbackResponseStore` and the types |

```sh
pnpm add @vipengele/ts-core-http @vipengele/ts-core-common
```

Runs in the browser and in Node 24+. ESM only, side-effect free. It sends through `fetch` and has
no HTTP dependency; the decisions behind it are in
[ADR-0029](../../../../docs/adr/0029-http-client-is-a-fetch-filter-chain.md).
A walkthrough of building a client, writing filters and testing is in the
[usage guide](https://github.com/vipengele/typescript/blob/main/docs/guides/http.md).

## Quick example

```ts
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { HttpClient, clientCredentials } from "@vipengele/ts-core-http";

const client = HttpClient.builder()
  .baseUrl("https://api.example.com")
  .oauth2({
    source: clientCredentials({
      tokenUrl: "https://auth.example.com/token",
      clientId: "my-client",
      clientSecret: "my-secret",
      scope: ["read"],
    }),
  })
  .build();

const ctx = ExecutionContext.root().newUnitOfWork("list things");
const result = await client.get("/things").json<{ ok: boolean }>(ctx);
await client.post("/things").jsonBody({ name: "lamp" }).void(ctx);
```

A request builder is immutable: `header`, `query`, `jsonBody(value)`, `body`, `signal` and `attribute`
each return a new builder, and nothing is sent until a terminal is called. Each terminal call sends
the request again. A header set on the request wins over a client header of the same name.

## OAuth2

`builder.oauth2(options)` adds an `oauth2Filter`, a filter named `"oauth2"` at `Order.AUTH`. It
sends `Authorization: Bearer <token>`, keeps the token, refreshes it when it goes stale and recovers
from a token the server rejects. The decisions are in
`docs/adr/0031-oauth2-filter-single-flight-refresh-and-replay-once.md`.

- `authorize(request)` chooses the requests that get a token. Through `builder.oauth2()` it is
  optional and defaults to the requests whose URL has the `baseUrl`'s origin, so a request to an
  absolute URL on another host goes without the token. The `baseUrl` is read when `build()` runs, so
  `.baseUrl()` may come before or after `.oauth2()`; `build()` throws an `HttpConfigError` when
  neither a `baseUrl` nor `authorize` is given. `oauth2Filter(options)` used on its own knows no
  `baseUrl` and requires `authorize`. `authorize: () => true` sends the token with every request. A
  request that already carries an `Authorization` header is passed through untouched: the caller's
  header wins.
- `clientCredentials({ tokenUrl, clientId, clientSecret, scope?, params?, authentication? })` is the
  built-in token source for the client-credentials grant. `scope` is a string or an array joined with
  spaces, `params` adds form parameters such as `audience`. The client authenticates with an
  `Authorization: Basic` header by default (RFC 6749 section 2.3.1); `authentication: "body"` sends
  `client_id` and `client_secret` as form parameters instead. A `tokenUrl` with userinfo or an empty
  `clientId` throws an `HttpConfigError`. A response without `expires_in` gives a token valid until a
  server rejects it; a `token_type` other than `Bearer` fails.
- A custom source implements `OAuth2TokenSource` (`getToken({ fetch, signal, clock, reason })`,
  resolving `{ accessToken, expiresAt? }` with `expiresAt` in epoch milliseconds on that `clock`), and
  a custom store `OAuth2TokenStore` (`get()` and `set(token)`), passed as `source` and `store`. The
  default store is in memory and belongs to one filter. The token request goes through the request's
  own `fetch`, so no filter sees it.
- A token request carries the [correlation headers](#correlation-headers) of the call that started
  the refresh, whichever calls wait on it, and no `traceparent`. The `fetch` a source is given adds
  them, so a source uses it for that refresh alone and never keeps it.
- A token turns stale `refreshSkewMs` before `expiresAt` (30 000 by default), at most half of the
  lifetime left when the filter first sees it, so a short-lived token is not refreshed on every
  request. One refresh runs at a time and every request that needs a token waits for it; a request
  whose own signal aborts stops waiting without cancelling the refresh. A refresh is aborted after
  `refreshTimeoutMs` (30 000 by default) and fails with an `OAuth2TokenError` whose `timedOut` is
  `true`; the next request starts a new one. One whose token request's `fetch` threw a `TypeError`,
  as for a network failure, has `unreachable` `true`. The `clock` and `scheduler` options replace `systemClock` and `systemScheduler`.
- A 401 marks its token as rejected, cancels the response body, obtains a token (refreshing only
  when the store still holds the rejected one) and sends the request again, once. A 401 to that
  second request is returned as it is. A request whose body can be sent only once is not sent again:
  its 401 is returned and the next request refreshes. The store is never cleared. The replay goes
  through the retry filter again with a fresh budget.
- The filters raise two errors, both reached through the root and `./errors`.
  `OAuth2TokenRefusedError` (`status`, `error`) means the token endpoint refused the request (400 or 401 from `clientCredentials`, 401 from `sameOriginRefreshTokenSource`);
  `OAuth2TokenError` is every other failure and has a `cause` only for a thrown `fetch` error or an
  error from a custom source. Their messages carry the redacted token URL and a status, never a
  secret, a token or the endpoint's response; a token that is not a valid bearer token fails
  without its value. `OAuth2SignedOutError` (`reason`) reports a session that has been signed out; its
  message never carries a token. An `OAuth2TokenSource` may implement the optional `signOut` to end the
  session at the issuer.

Every client built from `extend()` of one client shares its filter, so it shares the token and the
in-flight refresh. The shared filter keeps the origin the first client was built with, even when the
extension sets another `baseUrl`; calling `.oauth2()` on the extension builds a new filter for it.

### Same-origin refresh token

`sameOriginRefreshTokenSource({ url, logoutUrl?, origin?, headers? })` is the token source for a
browser app whose refresh token is an `HttpOnly` cookie on its own origin. It holds no secret: each
refresh POSTs to `url` with `credentials: "same-origin"`, and the endpoint answers with an OAuth2
token response that must carry `expires_in`. `url` and `logoutUrl` are bound to the page origin, which
`origin` sets where `globalThis.location` has none; `headers` are sent on both POSTs, for instance a
CSRF header. `signOut` exists when `logoutUrl` is given. Only a 401 from `url` is an
`OAuth2TokenRefusedError`. Where the provider rotates the refresh cookie, give the source to
`createTokenCoordinator` as `source` so tabs do not race. The decisions are in
`docs/adr/0034-same-origin-refresh-token-source.md`.

### Cross-tab coordination

Where the provider rotates the refresh token on every grant, each refresh invalidates the previous
access token, so two tabs refreshing on their own sign each other out. `createTokenCoordinator`
shares one access token between every tab of a scope; pass it to `.oauth2()` or `oauth2Filter` as
`coordinator`, in place of `source`. The decisions are in
`docs/adr/0033-cross-tab-token-coordination-is-a-standalone-coordinator.md`.

```ts
import { HttpClient, createTokenCoordinator } from "@vipengele/ts-core-http";

const coordinator = createTokenCoordinator({ scope: "api", source: mySessionSource });
coordinator.signedOut.on(({ reason }) => showSignIn(reason));
coordinator.resumed.on(() => checkIdentity());

const client = HttpClient.builder().baseUrl("https://api.example.com").oauth2({ coordinator }).build();
```

- The coordinator owns the source, the clock, the scheduler, `refreshSkewMs` and `refreshTimeoutMs`;
  giving `coordinator` with any of them, or with `store`, throws an `HttpConfigError`. A client
  without a refresh token that rotates has no need of one.
- `scope` is required and names the Web Lock and the `BroadcastChannel` the tabs share. It is never
  derived from a URL: two clients share a token only when they name the same scope. Every
  coordinator for a scope in one page shares one state, whichever copy of the package created it.
  While a coordinator for the scope is open, another must be created with the same `source` object:
  one with a different source throws an `HttpConfigError` instead of handing it the open one's token.
  Once every coordinator for the scope is closed its state is released, and the next coordinator for
  the scope (after an unmount or a hot reload) starts as a fresh tab of the scope with its own
  source: it may adopt a sibling tab's token, because a scope is one issuer's session across the
  origin. A signed-out state is kept instead: it hears no sibling while no coordinator for the scope
  is open, so a resume broadcast then is not heard in this realm, and the next coordinator with the
  same source stays signed out until its own `resume()`; one with a different source starts on a
  fresh state. An account switch
  goes through `signOut()`, which ends every tab's session. A closed coordinator's `token()` and
  `refresh()` reject with an `OAuth2TokenError` and its `current()` returns `undefined`; a refresh
  already running when the last coordinator closes installs no token, signs no tab out and makes
  no further call to the source, so it never reaches the coordinator that replaces it; its `signOut()` ends whichever session the scope
  holds, and a sign-out or a resume with no channel open is broadcast over one opened for it, while its
  `resume()` restarts only the state it was created on, and only while the scope still holds it. The
  channel reaches every tab of the origin, so a scope names one issuer's session and must be unique
  per issuer across the origin. A coordinator is one session per realm, never per-user state in a
  server realm that many users share.
- Every token carries a generation, one number shared by every tab of the scope. A request records
  the generation it was sent with; a 401 to a token another tab has already replaced replays once
  with the current token and does not refresh, and a 401 to the current one refreshes and replays
  once. A request whose body can be sent only once is never replayed.
- A tab holding no token asks its siblings first and waits `askTimeoutMs` (500 by default, 0 never
  asks); it adopts a token a sibling answers with and refreshes only when nobody does. Refreshes run
  one at a time across tabs, under the lock.
- A refused refresh (`OAuth2TokenRefusedError`) adopts a newer token a sibling broadcast meanwhile,
  or is retried once; a second refusal signs every tab out. A transport failure (`OAuth2TokenError`)
  signs nobody out, and the next request tries again.
- `coordinator.signOut()` calls the source's optional `signOut`, drops the token and signs every tab
  out. `signedOut` fires in every tab with `reason` `"requested"` or `"refused"`, and every waiting or
  later request rejects with an `OAuth2SignedOutError` until `coordinator.resume()`, which every tab
  of the scope follows: each leaves the signed-out state, fires `resumed` with the resume's
  `generation` and acquires a token again. The next token is whatever session the source now has,
  possibly another user's, so an app holding per-user state resets it on `signedOut` and may check
  identity on `resumed` before sending requests. `close()`
  releases the handle; the channel closes once every handle for the scope is closed, since an open
  channel keeps a Node process alive; a closed handle's `token()` and `refresh()` reject with an
  `OAuth2TokenError` and its `current()` returns `undefined`.
- Web Locks and `BroadcastChannel` are detected on `globalThis` (`detectCapability("webLocks")`,
  `detectCapability("broadcastChannel")`), and `locks` and `channel` options replace them. Where the
  runtime lacks either, or an option is `null`, the coordinator falls back to a single refresh at a
  time within its own realm plus the generation check, without an error.

## Terminals

Every terminal takes the `ExecutionContext` the call runs for
(`@vipengele/ts-core-common/execution-context`, also exported by `@vipengele/ts`). Filters read it as
`ctx.execution`, and the client sends its IDs as the [correlation headers](#correlation-headers).

| Terminal | Resolves with | Status 400 and above |
|----------|---------------|----------------------|
| `send(ctx)` | the raw `Response` | `HttpStatusError` only when the client sets `throwOnError(true)`; off by default |
| `exchange(ctx)` | an `HttpResponse` (`status`, `ok`, `headers`, `raw`, `json()`, `text()`, `discard()`) | never raises |
| `json<T>(ctx)` | the parsed body | always `HttpStatusError` |
| `text(ctx)` | the body as a string | always `HttpStatusError` |
| `void(ctx)` | nothing; the body is cancelled unread | always `HttpStatusError` |

`json()` and `HttpResponse#json()` resolve `undefined` for an empty body: status 204 or 205, a `HEAD`
request or a zero-length body. The status conversion happens once, after the filter chain returns,
so a filter always sees the response. A failing response's body is left unread. A caller who catches
`HttpStatusError` owns `error.response` and should read or cancel its body (`await
error.response.body?.cancel()`): in Node an unread body holds its connection until garbage
collection, so a run of failing responses can exhaust the pool. `HttpStatusError`
redacts its `url` with `redactUrl` and keeps `response` non-enumerable.

## Filters and `Order`

A filter has a `name`, an `order` and `handle(ctx, next)`. Filters run in ascending `order`: lower is
outermost, seeing the request first and the response last. `next()` runs the rest of the chain with
the same context, `next(ctx)` with another, and calling it again reruns everything downstream.

| `Order` | Value |
|---------|-------|
| `OBSERVABILITY` | 100 |
| `TRACING` | 110 |
| `CORRELATION` | 125 |
| `RESPONSE_CACHE` | 150 |
| `AUTH` | 200 |
| `RETRY` | 1000 |
| `CIRCUIT_BREAKER` | 1100 |
| `RATE_LIMITER` | 1200 |
| `TIMEOUT` | 1300 |
| `BULKHEAD` | 1400 |
| `ATTEMPT` | 2000 |

Adding a filter with the name of an existing one replaces it in place; `removeFilter(name)` removes
one. Two filters may share an order only when every filter at that order sets `allowsOrderTie`;
`build()` throws an `HttpConfigError` naming both otherwise. `ctx.attempt` is 1 for the root context
and one more for each `ctx.fork()`; under the retry filter each attempt's context carries the retry
policy's attempt number instead. `ctx.execution` is the context given to the terminal, the same one
on every fork and attempt.

## Correlation headers

A client sends three headers taken from the `ExecutionContext` of each call:

| Header | Value |
|--------|-------|
| `X-Correlation-Id` | `correlationId`, when the context has one (the Root Context has none) |
| `X-Upstream-Id` | the context's `id` |
| `X-Upstream-Service` | the context's `serviceName`, or else the Resource's `service.name`, when it is a valid service name |

They are on by default under Node, Deno, Bun and edge runtimes, and off in a browser, a web worker
and an unrecognised runtime. `.correlationHeaders(boolean)` sets it either way, and `extend()` keeps
the setting. A client that sends them sends them to **every host it calls, third parties included**,
so a client for a host that must not learn these IDs or the service name turns them off:

```ts
const thirdParty = HttpClient.builder().baseUrl("https://api.example.net").correlationHeaders(false).build();
```

A browser application opts in:

```ts
const client = HttpClient.builder().baseUrl("https://api.example.com").correlationHeaders(true).build();
```

A custom header makes a cross-origin request preflighted, so before opting in, every cross-origin
server the client calls answers the `OPTIONS` preflight and lists `X-Correlation-Id`,
`X-Upstream-Id` and `X-Upstream-Service` in `Access-Control-Allow-Headers`. A server that does not
makes the browser block the request.

When the headers are sent, the filter named `"correlation"` at `Order.CORRELATION` owns them and
`X-Service-Name`: it removes any value the request already carries under one of those names, from
`header(...)` or from a filter further out. A filter inside it can still change them; a token request keeps the values this filter set. The filter is
not in the builder's list, so `correlationHeaders(false)` turns it off, not `removeFilter`. When the
headers are off, the request's headers are left as they are.

A server reads them with `continueFrom` (see the
[execution context guide](https://github.com/vipengele/typescript/blob/main/docs/guides/execution-context.md)).

## Tracing

`clientSpanFilter()`, from `@vipengele/ts-core-http/otel`, is a filter named `"client-span"` at
`Order.TRACING`. It opens one OpenTelemetry client span per logical call, a call the response cache
answers included, and sends the span's `traceparent` and `tracestate`. `@opentelemetry/api` is an
optional peer dependency, needed only for this entry point.

```ts
import { HttpClient } from "@vipengele/ts-core-http";
import { clientSpanFilter } from "@vipengele/ts-core-http/otel";

const client = HttpClient.builder().baseUrl("https://api.example.com").filter(clientSpanFilter()).build();
```

- The span is named by the request method and is a child of the span the call's `ExecutionContext`
  holds; with none it starts a trace, since a span that is only active belongs to other work.
- It carries `http.request.method`, `url.full` and `http.response.status_code`,
  and ends when the response arrives, before the body is read. A status of 400 or more, or a throw,
  marks it failed; a throw adds `error.type` and never the error's message.
- `url.full` is redacted with `secretKeys`, a URL nested in a query value included.
  `clientSpanFilter({ redaction: { policy } })` adds `policy` to `secretKeys`. Only its `keys`
  and `except` apply to a URL: `detectors` are ignored, so list a sensitive query parameter by name in
  `keys`. The policy given to `loggingFilter` is not picked up, so pass it to both.
- The filter owns `traceparent` and `tracestate`: a value the request already carries is removed, and
  the registered OpenTelemetry propagator writes the span's. With no propagator registered, neither
  header is sent. Baggage is not propagated.
- The client span is **not made OpenTelemetry's active span**. A `fetch` auto-instrumentation
  therefore parents its own span elsewhere and can overwrite the `traceparent` header.
- The span is not put on the call's `ExecutionContext` either, so a record logged inside the chain,
  `loggingFilter`'s included, carries the trace and span IDs of the parent span.
- In a browser, `traceparent` and `tracestate` need the same
  `Access-Control-Allow-Headers` allowance on a cross-origin server as the correlation headers.

## Resilience

The five resilience filters wrap the policies of `@vipengele/ts-core-resilience` at their `Order`
bands, so a chain of them nests the way the registry's pipeline does. `builder.resilience(registry,
name)` adds those the registry configures or holds for `name`:

```ts
import { HttpClient } from "@vipengele/ts-core-http";
import { createRegistry } from "@vipengele/ts-core-resilience";

const registry = createRegistry((builder) =>
  builder.configure("retry", "api", { maxAttempts: 4 }).configure("timeout", "api", { durationMs: 2_000 }),
);

const client = HttpClient.builder().baseUrl("https://api.example.com").resilience(registry, "api").build();
```

The kinds are read and the policies resolved once, when `resilience()` runs. A later call replaces
the whole set. Without a registry, add the filters one by one: `retryFilter(policy)`,
`circuitBreakerFilter(policy)`, `rateLimiterFilter(policy)`, `timeoutFilter(policy)` and
`bulkheadFilter(policy)`, or `resilienceFilters(registry, name, { kinds })` for an array to pass to
`filter(...)`.

- A failure is a thrown error, a status of 500 or above, 408 or 429 (`defaultIsFailure`). Pass
  `isFailure` to replace the rule for the retry and the circuit breaker. A failing status is still a
  `Response`: when the attempts run out the last one is returned, and the terminal converts it.
- The retry repeats only an idempotent method (`GET`, `HEAD`, `OPTIONS`, `TRACE`, `PUT`, `DELETE`).
  For another, set the `RetryNonIdempotent` attribute to `true` (`.attribute(RetryNonIdempotent,
  true)`) or send an `Idempotency-Key` header. It never retries a refusal (`CircuitOpenError`,
  `RateLimitExceededError`, `BulkheadFullError`), an `HttpConfigError`, a one-shot body, an aborted
  signal; it does retry an `OperationTimeoutError`. `defaultRetryPredicate(base, options)` builds the
  predicates if you drive a `RetryPolicy` yourself.
- `Retry-After`, in delta-seconds or as an HTTP-date, replaces the backoff for that wait. A delay
  above `maxRetryAfterMs` (30 000 by default) ends the retries and the caller gets that `Response`
  with its header. `clock` sets the time an HTTP-date is measured from.
- Each attempt runs on its own context, so `ctx.attempt` is the policy's attempt number and a
  mutation a filter makes does not reach the next attempt. The timeout filter bounds one attempt
  under the retry and the whole call without it.
- A `Response` that is discarded (a retried attempt's, one arriving after a timeout) has its body
  cancelled; one that is returned keeps it.
- The filters record state on the call's attributes under `HttpResilienceAttributes.attempts` (the
  attempts made) and `HttpResilienceAttributes.circuitState`, which a filter further out can read.

The decisions are in `docs/adr/0030-http-resilience-filters.md`.

## Logging

`loggingFilter(options?)`, from `@vipengele/ts-core-http/logging`, is a filter named `"logging"` at
`Order.OBSERVABILITY`. It writes one `"http request"` record per logical call, after the rest of the
chain returns or throws. `@vipengele/ts-core-observability` is an optional peer dependency, needed
only for this entry point; the root and `./errors` never import it.

```ts
import { loggingFilter } from "@vipengele/ts-core-http/logging";

const client = HttpClient.builder().filter(loggingFilter()).build();
```

The message is `"http request"`, or `"http request not sent"` when `fetch` was never called (a
refusal, or a response served without a send).

| Field | Holds |
|-------|-------|
| `http.method` | the request method |
| `http.host` | the URL's host, with a port only when the URL names one, never userinfo |
| `http.path` | the path, without query or fragment, URLs inside it redacted |
| `http.status` | the last status `fetch` resolved with; absent when none, kept beside a later error |
| `http.elapsed` | the whole call, in integer nanoseconds |
| `http.sends` | the number of `fetch` calls, retries and the replay after a 401 included |
| `downstream_request_id` | a response's valid `X-Request-Id` |
| `error.type`, `error.code`, `error.message` | a thrown value |
| `http.request.headers`, `http.response.headers` | with `headers: true` |
| `http.request.body` or `.body_size`, `http.response.body` or `.body_size` | with `bodies: true` |

`http.status` is what `fetch` answered, so it can be `304` where the caller got a `200` from the
response cache.

The final outcome decides the level, whatever earlier attempts met. A response logs at `info`, or at
`error` from status 500. A thrown value logs at the level of the first line that holds, and is
rethrown as it is:

| Thrown | Level |
|--------|-------|
| anything, with the caller's signal aborted | `info` |
| `OAuth2SignedOutError` | `error` for reason `"refused"`, else `info` |
| `OAuth2TokenRefusedError` | `error` |
| `OAuth2TokenError` | `warn` when `timedOut` or `unreachable`; else `error` |
| `OperationTimeoutError` | `warn` |
| `CircuitOpenError`, `RateLimitExceededError`, `BulkheadFullError` | `error` when a send of the call got a 5xx, else `warn` |
| the value `fetch` threw, for a request it refuses to send too | `warn` |
| anything else | `error` |

A 4xx is an `info` record, so the default `warn` threshold writes none: set `vipengele.http` to
`info` to see them.

- A response with exactly one valid `X-Request-Id` (checked as a correlation ID is) gives
  `downstream_request_id`, the ID the called server gave the request, which the Logger writes at the
  top level of the record. A browser reads that header from a cross-origin server only when the
  server lists it in `Access-Control-Expose-Headers`.
- A thrown error is never passed to the Logger as an error value: the record carries `error.type`,
  `error.code` and an `error.message` with every URL in it redacted.
- Every URL, header and body is redacted with `secretKeys`. `redaction: { policy }` adds a policy to
  it, never in place of it: `secretKeys` leaves a bare `key` or `sig` parameter alone, and
  `{ policy: { keys: [{ segments: "key" }, { segments: "sig" }] } }` covers them too. An `except` in
  that policy applies to the whole composed policy, so it can exempt a `secretKeys` key on purpose.
  URLs and headers are redacted by `keys` and `except` alone: `detectors` are ignored there, so list
  a sensitive query parameter or header by name in `keys`.
- `http.path` and `error.message` are redacted whole and cut to 8192 UTF-16 code units, with
  `…[truncated]` appended, only after every redaction pass, so a cut never lands inside a secret
  that a later pass would then fail to recognise.
- The logger defaults to `Logging.logger("vipengele.http")`, and a category with nothing configured
  resolves to `warn`, so success records appear only once `vipengele.http` is at `info`. `logger` and
  `clock` replace the defaults. The record is written under the `ExecutionContext` the terminal was
  given.
- `logCircuitTransitions(events, logger?)` writes a `warn` record under the Root Context for each
  circuit breaker state change of a registry's `events` and returns the `Unsubscribe`; nothing subscribes unless it is called.

### Bodies

`bodies: true` adds the request and response bodies. It is off by default, and without it no body is
read.

```ts
const client = HttpClient.builder().filter(loggingFilter({ bodies: true })).build();
```

- Each body is described by its content (`http.request.body`, `http.response.body`) or else by its
  size in bytes when that is known (`http.request.body_size`, `http.response.body_size`), never
  both.
- Content is logged for `application/json`, any `+json` type and
  `application/x-www-form-urlencoded`, when the body is at most 64 KiB, is valid UTF-8, parses and
  redacts. It is a structured value, a form being an object of names to values with an array for a
  repeated name, so the Logger's depth and breadth limits apply.
- A request body is the one the filter received. A stream, an async iterable, a `Blob` and
  `FormData` are never read, and only a `Blob` among them has a known size.
- A response body is read from a clone, so the caller's stays unread, and only when the Logger is
  enabled at the call's level. A record that sampling or a rate limit then drops has still paid for
  the read.
- **The call waits for that read**, at most one second: it ends at the end of the body, past 64 KiB,
  after one second, on an abort of the caller's signal or on a read error. All but the first leave
  the size from `Content-Length`, absent under a `Content-Encoding`. The read changes neither the
  outcome nor the level, and `http.elapsed` leaves it out.
- A body is redacted with the composed policy, `valueDetectors` and the policy's own `detectors`,
  and `redactUrlsInText` over string values and keys. A key is scanned after
  the key rules match the name the body holds, and takes a `#2`, `#3` suffix when its redacted name
  is another's. A secret under an unlisted key that no detector recognises is written.
- A string value or key that carries a document is replaced whole by `[REDACTED]`, since no key rule
  sees the document's keys: one that holds a JSON key (a `"` then a `:`) or starts with
  `name=value`. A percent-encoded piece of any other is decoded once and replaced when that shows a
  document or a secret, does not decode or leaves another escape. A form that
  starts amid other text, JSON written with single quotes and any other encoding, such as base64, are
  read as text, so a secret inside one is written unless a detector knows it.
- A body also redacts the keys holding `code verifier`, `assertion`, `otp`, `passcode`,
  `passphrase`, `pin`, `cvv`, `cvc`, `ssn`, `device code`, `user code`, `verification uri complete`,
  `auth req id`, `auth code`, `saml response`, `totp`, `mfa code`, `2fa code`, `two factor code`,
  `one time code`, `sms code`, `verification code`, `confirmation code`, `login code`, `reset code`,
  `recovery code`, `recovery codes`, `backup code`, `backup codes`, `security answer`,
  `security code`, `card code`, `card verification` or `csc` as words: `deviceCode` and
  `device_code` both hold `device code`, and `devicecode` does not.
- The exact key `code` is redacted only in an OAuth request, a body whose top level has
  `grant_type`, `grantType`, `client_id`, `code_verifier`, `codeVerifier`, `redirect_uri` or
  `redirectUri`; a `code` in any other body is written unless a detector matches it.
- A JSON integer of 14 to 19 digits that a detector matches is redacted. A 13-digit one is not
  scanned, so as not to redact epoch-millisecond timestamps: a 13-digit card number sent as a number
  is written. About one in ten long numeric IDs passes the card check and is redacted too.
- `except` in the policy exempts a matching key in a body too. The Logger's own redaction still
  applies after the filter's, so a key both redact needs the exemption in both.

The decisions are in `docs/adr/0032-http-logging-filter-over-an-optional-observability-peer.md`.

## Response cache

`responseCacheFilter({ store, partition })`, from `@vipengele/ts-core-http/response-cache`, is a filter
named `"response-cache"` at `Order.RESPONSE_CACHE`, outside retry and the circuit breaker and outside
`Order.AUTH`, so a response answered from the store never reaches authentication. It keeps a GET or
HEAD `200` next to its `ETag` or `Last-Modified` and, on the next identical read, sends the validator
and turns a `304` into the stored response.

```ts
import { memoryResponseStore, responseCacheFilter } from "@vipengele/ts-core-http/response-cache";

const client = HttpClient.builder()
  .filter(responseCacheFilter({ store: memoryResponseStore(), partition: () => session.userId }))
  .build();
```

- `partition(ctx)` is required and names whose request it is; `undefined` leaves the store out of the
  call, read and write. The key is Partition, method and URL, never `Authorization` or `Cookie`, and
  an entry is matched on `Vary`, and `Authorization` and `Cookie` are never compared even when `Vary`
  names them. A constant Partition, or one keyed by tenant or device, shares entries across every
  credential, so the Partition must identify the signed-in user: `session.userId` above is `undefined`
  when nobody is signed in.
- `ResponseCacheMode`, an attribute key set through `RequestBuilder.attribute`, is `"revalidate"` (the
  default: every read asks the server, no freshness lifetimes) or `"stale-ok"` (a matching entry
  answers without a request).
- A response served from the store carries `Age`, in whole seconds since the entry was last
  validated, and the request URL as `url`; a `304` answer carries `Age: 0`. Its `X-Request-Id` is
  the `304`'s, and it has none when the `304` has none or no request was made: the stored one names
  the request that fetched the entry.
- A failed revalidation is returned as it is, never replaced by the stored response. A `404`, and a `200` that
  cannot be stored (`no-store`, `Vary: *`, no validator, a body over `maxBodyBytes`), delete the entry.
- `maxBodyBytes` (5 MiB when omitted) bounds what is kept: a `200` whose `Content-Length` is above it
  is not cloned or read, and a body that grows past it is cancelled mid-read, so a large download is
  never buffered for the store.
- A store failure never fails a request. `indexedDbResponseStore` never falls back to memory on its
  own; `fallbackResponseStore(primary, secondary)` composes that. The secondary
  holds a copy of every write, so give a memory secondary a bound: `memoryResponseStore({ maxEntries })`
  deletes the least-recently-used entries past it, and is unbounded without it. The bound counts
  entries, not bytes, so a memory secondary holds up to `maxEntries` × `maxBodyBytes`.
- A request with its own `If-None-Match`, `If-Modified-Since`, `If-Match`, `If-Unmodified-Since`,
  `If-Range` or `Range`, or `Cache-Control: no-store`, or that is not a replayable GET or HEAD, bypasses the store.
- Sign-out is the integrator's job. The filter sits outside `Order.AUTH`, so `"stale-ok"` answers a
  signed-out user's entries from the store (from disk with `indexedDbResponseStore`), and a `401` or
  `403` deletes nothing. `partition` must stop returning that user's Partition, and the app deletes the
  entries on sign-out, for example `coordinator.signedOut.on(() => store.deletePartition(partitionOf(user)))`
  or `store.clear()`.
  A `200` still in flight when its Partition is deleted is never written back: `put` drops a write
  whose generation, read before the request went out, `deletePartition`, `deleteMatching` or
  `clear` has since moved on.

The decisions are in `docs/adr/0035-response-cache-revalidates-every-read-and-never-substitutes-a-stored-response.md`.

## One-shot bodies

A `ReadableStream` or an async iterable body can be sent once. `ctx.replayable` is `false` for one,
and `isOneShotBody(body)` answers the same question. An async iterable is wrapped in a
`ReadableStream` at dispatch, in both runtimes, and sent with `duplex: "half"`. The record of sent
bodies is realm-wide, shared by every attempt, terminal call, request builder and client, so a second
dispatch of the same object rejects with an `HttpConfigError` before `fetch` is called — whether it
comes from a retry, a second `send(ctx)` on the same builder or a derived one. A filter that retries, or
a caller that sends again, must supply a fresh body.

Streaming request bodies are limited by the platform, and the package does not work around it:
Chromium needs HTTP/2 or later, and Firefox and Safari do not support them.

## Joining `baseUrl`

An absolute input (a `scheme://` string or a `URL`) is used as it is. A relative input is joined to the
base path with exactly one `/`; the base's query and hash are dropped and the input's own are kept.
`..` segments are resolved after the join, so `client.get("../x")` can climb above the base path; this
is documented and not prevented. A protocol-relative `//host` and a relative input with no `baseUrl`
throw an `HttpConfigError` when the request is started.

A URL carrying credentials (`https://user:pass@host`) is refused with an `HttpConfigError`, whether it
is the `baseUrl` (refused by `.baseUrl(...)` itself) or an absolute request URL (refused when the
request is started); the message carries the URL through `redactUrl`. `fetch` rejects such a URL with
a `TypeError` that quotes it, password included. Send credentials in a header, from an auth filter such as `oauth2Filter`.

## Errors

```ts
import { isHttpStatusError } from "@vipengele/ts-core-http/errors";

try {
  await client.get("/orders/42").json(ctx);
} catch (error) {
  if (isHttpStatusError(error)) {
    console.log(error.status, error.method, error.url);
  }
}
```

| Error | `code` | Guard |
|-------|--------|-------|
| `HttpStatusError` (`method`, `url`, `status`, `response`) | `http.status` | `isHttpStatusError` |
| `HttpConfigError` | `http.config` | `isHttpConfigError` |
| `OAuth2TokenRefusedError` (`status`, `error`) | `http.oauth2-token-refused` | `isOAuth2TokenRefusedError` |
| `OAuth2TokenError` (`status`, `timedOut`, `unreachable`) | `http.oauth2-token` | `isOAuth2TokenError` |
| `OAuth2SignedOutError` (`reason`: `"refused"` or `"requested"`) | `http.oauth2-signed-out` | `isOAuth2SignedOutError` |
| `HttpError` (the base) | any `http.*` | `isHttpError` |

Guards match on `code`, never on class identity, so they hold across two resolved copies of the package.
