# Using `@vipengele/ts-core-http`

A guide to building a client, writing filters, authenticating, adding resilience, logging and
testing. The package README is the reference for every option; this guide says how the parts fit.
The umbrella `@vipengele/ts` re-exports the root of `@vipengele/ts-core-http`; `./logging`, `./otel` and
`./response-cache` are imported from `@vipengele/ts-core-http` itself. To call an API through types
generated from its OpenAPI document, over a client built here, see the
[OpenAPI client guide](openapi-client.md).

## A client and its requests

`HttpClient.builder()` configures a client; `build()` seals it. A request builder is immutable: each
step (`header`, `query`, `jsonBody`, `body`, `signal`, `attribute`) returns a new builder, and a terminal
sends it for the `ExecutionContext` it is given.

```ts
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { HttpClient } from "@vipengele/ts-core-http";

const client = HttpClient.builder().baseUrl("https://api.example.com").header("accept", "application/json").build();
const ctx = ExecutionContext.root().newUnitOfWork("list things");

const base = client.get("/things").query("limit", "20");
const first = await base.json<{ items: string[] }>(ctx);
const raw = await base.exchange(ctx);
await client.post("/things").jsonBody({ name: "lamp" }).void(ctx);
```

Every terminal call sends the request again, so one builder can be sent many times. The terminals
differ in what they return and in whether a status of 400 or above throws:

| Terminal | Resolves with | Status 400 and above |
|----------|---------------|----------------------|
| `send(ctx)` | the raw `Response` | throws only when the client sets `throwOnError(true)` |
| `exchange(ctx)` | an `HttpResponse` | never throws |
| `json<T>(ctx)`, `text(ctx)`, `void(ctx)` | the parsed body, a string, nothing | always `HttpStatusError` |

The status conversion happens after the filter chain returns, so a filter sees every response.

## The filter chain and `Order`

A filter has a `name`, an `order` and `handle(ctx, next)`. Filters run in ascending `order`: the lowest
is outermost, sees the request first and the response last. The `Order` bands name where each built-in
kind sits, and the last column says how often a filter at that band runs for one call:

| `Order` | Value | Runs |
|---------|-------|------|
| `OBSERVABILITY` | 100 | once per call |
| `TRACING` | 110 | once per call |
| `CORRELATION` | 125 | once per call |
| `RESPONSE_CACHE` | 150 | once per call |
| `AUTH` | 200 | once per call; its replay runs everything inside it a second time |
| `RETRY` | 1000 | once per call; it runs everything inside it once per attempt |
| `CIRCUIT_BREAKER` | 1100 | once per attempt |
| `RATE_LIMITER` | 1200 | once per attempt |
| `TIMEOUT` | 1300 | once per attempt when a retry is present, otherwise once per call |
| `BULKHEAD` | 1400 | once per attempt |
| `ATTEMPT` | 2000 | once per attempt |

Without a retry filter every band inside `AUTH` runs once per call.

## Writing a filter

`filter({ name, order, handle })` builds one. `handle` receives the context and `next`, and returns the
response. Calling `next()` passes the same context on; `next(ctx)` passes another; calling it again
runs everything downstream again. `ctx.execution` is the `ExecutionContext` given to the terminal.

```ts
import { contextKey } from "@vipengele/ts-core-common/execution-context";
import { filter, HttpClient, Order } from "@vipengele/ts-core-http";

const tenant = contextKey<string>("tenant");

const tenantHeader = filter({
  name: "tenant",
  order: Order.OBSERVABILITY + 1,
  async handle(ctx, next) {
    const value = ctx.execution.get(tenant);
    if (value !== undefined) {
      ctx.request.headers.set("x-tenant-id", value);
    }
    return next();
  },
});

const stamp = filter({
  name: "attempt-stamp",
  order: Order.ATTEMPT,
  async handle(ctx, next) {
    ctx.request.headers.set("x-attempt", String(ctx.attempt));
    return next();
  },
});

const client = HttpClient.builder().baseUrl("https://api.example.com").filter(tenantHeader).filter(stamp).build();
```

Where a filter sits decides what it may rely on:

- **Outside `Order.RETRY`** (`tenant`) runs once per call. A header it sets is on every attempt.
- **Inside `Order.RETRY`** (`attempt-stamp`) runs once per attempt, on that attempt's own request. Its
  mutations do not reach the next attempt.
- Two filters share an order only when every filter at that order sets `allowsOrderTie`; `build()`
  throws an `HttpConfigError` otherwise. Adding a filter with an existing name replaces it.

### What `next()` and `fork()` share

| | `next()` | `ctx.fork()` / the retry filter's attempt context |
|---|---|---|
| Request `url`, `headers` | the same objects | cloned: a mutation on the copy does not reach the original |
| Request `method` | the same | copied by value |
| `body`, `signal`, `fetch`, `execution` | shared | shared |
| `attributes` | shared | shared: one `Map` for the whole call |
| `ctx.attempt` | unchanged | `fork()` is the receiver's attempt plus one; the retry filter sets the policy's attempt number |
| One-shot body | marked sent on first dispatch | still marked: any second dispatch throws `HttpConfigError`, whichever context sends it |

- The retry filter builds every attempt, the first included, from the call's base context with
  `createAttemptContext`; it does not chain forks. The base context is never mutated, so a filter at
  `Order.ATTEMPT` may change the request freely.
- Attributes are the one channel that crosses attempts: a filter inside the retry band that writes
  an attribute is visible to every later attempt and to filters further out.
- The `AUTH` replay forks the context once, sets the new `Authorization` header on the fork and calls
  `next(fork)`. That re-enters every filter inside `AUTH`: the retry policy starts a fresh budget, and
  the circuit breaker, rate limiter and bulkhead count the call again. Filters outside `AUTH`
  (`OBSERVABILITY`, `RESPONSE_CACHE`) see one pass. A one-shot body is never replayed.

## Correlation headers

On a server a client sends `X-Correlation-Id` (when the context has a correlation ID),
`X-Upstream-Id` (the context's ID) and `X-Upstream-Service` (its service name) with every request,
**to every host, third parties included**. A browser, a web worker and an unrecognised runtime send
none unless the client asks:

```ts
import { HttpClient } from "@vipengele/ts-core-http";

const api = HttpClient.builder().baseUrl("https://api.example.com").correlationHeaders(true).build(); // a browser app
const thirdParty = HttpClient.builder().baseUrl("https://api.example.net").correlationHeaders(false).build(); // a server
```

In a browser, the headers make a cross-origin request preflighted: the server answers the `OPTIONS`
request and names all three in `Access-Control-Allow-Headers`, or the browser blocks the call.

The built-in `"correlation"` filter at `Order.CORRELATION` owns these headers and `X-Service-Name`, so
a value set by `header(...)` or by a filter further out is removed. OAuth2 token requests carry the
same headers as the call that started the refresh. A response's `X-Request-Id` identifies the request
at that server, and `loggingFilter` records it as `downstream_request_id`.

## Tracing

`clientSpanFilter()` from `@vipengele/ts-core-http/otel` sits at `Order.TRACING`, opens one client span
per call as a child of the span the call's context holds, and sends `traceparent`. It needs the
optional peer `@opentelemetry/api`, and the application registers the tracer provider and the
propagator.

```ts
import { HttpClient } from "@vipengele/ts-core-http";
import { clientSpanFilter } from "@vipengele/ts-core-http/otel";
import { runInSpan } from "@vipengele/ts-core-observability/otel";

const client = HttpClient.builder().baseUrl("https://api.example.com").filter(clientSpanFilter()).build();

await runInSpan(ctx, "load things", (inner) => client.get("/things").json<{ items: string[] }>(inner));
```

`url.full` is redacted with `secretKeys`, a URL nested in a query value included.
`clientSpanFilter({ redaction: { policy } })` adds `policy` to `secretKeys`. Only its `keys`
and `except` apply to a URL: `detectors` are ignored, so list a sensitive query parameter by name in
`keys`. The policy given to `loggingFilter` is not picked up, so pass it to both.

The client span is not made OpenTelemetry's active span, so a `fetch` auto-instrumentation can
overwrite `traceparent`. It is not put on the call's context either: a record logged inside the chain
carries the parent span's IDs.

## OAuth2

`builder.oauth2(options)` adds the `oauth2Filter` at `Order.AUTH`. It sends a bearer token, refreshes
it single-flight when it is stale and replays a request once after a 401.

```ts
import { clientCredentials, HttpClient } from "@vipengele/ts-core-http";

const client = HttpClient.builder()
  .baseUrl("https://api.example.com")
  .oauth2({
    source: clientCredentials({
      tokenUrl: "https://auth.example.com/token",
      clientId: "my-client",
      clientSecret: "my-secret",
    }),
  })
  .build();
```

Only requests to the `baseUrl`'s origin get a token unless `authorize` says otherwise. A refresh or a
wait that runs out of time fails with an `OAuth2TokenError` whose `timedOut` is `true`, and a token
request that could not reach its endpoint with one whose `unreachable` is `true`. Across tabs,
`createTokenCoordinator({ scope, source })` shares one token over Web Locks and a `BroadcastChannel`;
pass it as `coordinator` in place of `source`. A browser app whose refresh token is an `HttpOnly`
cookie uses `sameOriginRefreshTokenSource({ url })` as that source:

```ts
import { createTokenCoordinator, HttpClient, sameOriginRefreshTokenSource } from "@vipengele/ts-core-http";

const coordinator = createTokenCoordinator({
  scope: "my-app",
  source: sameOriginRefreshTokenSource({ url: "/auth/refresh" }),
});

const client = HttpClient.builder().baseUrl(`${location.origin}/api`).oauth2({ coordinator }).build();
```

## Resilience from a registry

`builder.resilience(registry, name)` adds a filter for each policy kind the registry configures for
`name`, at the matching `Order` band. A registry builds from code or from a parsed document through
`fromConfig({ defaults, configure })`. Neither package ships a parser: the consumer reads the file.

```yaml
# resilience.yaml
defaults:
  retry:
    maxAttempts: 3
configure:
  retry:
    api:
      maxAttempts: 4
  timeout:
    api:
      durationMs: 2000
```

```ts
import { readFileSync } from "node:fs";
import { HttpClient } from "@vipengele/ts-core-http";
import { createRegistry, type RegistryBuilderLayer } from "@vipengele/ts-core-resilience";
import { parse } from "yaml";

const layer = parse(readFileSync("resilience.yaml", "utf8")) as RegistryBuilderLayer;
const registry = createRegistry((builder) => builder.fromConfig(layer));

const client = HttpClient.builder().baseUrl("https://api.example.com").resilience(registry, "api").build();
```

`fromConfig` validates names and kinds and throws a `ResilienceConfigError` for an unknown one; the
policy factories validate each value when the policy is first created. A parsed document is not
checked against the config types, so validate it first if it comes from outside the process.

A retry repeats only idempotent methods unless the request sets the `RetryNonIdempotent` attribute or
an `Idempotency-Key` header. `Retry-After` replaces the backoff for that wait, up to `maxRetryAfterMs`.

## Logging

`loggingFilter()` from `@vipengele/ts-core-http/logging` sits at `Order.OBSERVABILITY` and writes one
record per call, `"http request"`, or `"http request not sent"` when `fetch` was never called. It needs the optional peer
`@vipengele/ts-core-observability`.

```ts
import { HttpClient } from "@vipengele/ts-core-http";
import { loggingFilter } from "@vipengele/ts-core-http/logging";

const client = HttpClient.builder().filter(loggingFilter()).build();
```

The record carries `http.method`, `http.host`, `http.path` (no query or fragment), `http.status` (the
last status `fetch` got, so a `304` where the response cache handed the caller a `200`),
`http.elapsed` (integer nanoseconds), `http.sends` (`fetch` calls), `downstream_request_id` and, for
a thrown value, `error.type`, `error.code` and a redacted `error.message`. These are the names the
platform's Go HTTP client writes.

The final outcome decides the level:

| Outcome | Level |
|---------|-------|
| any throw after the caller's signal aborted | `info` |
| a response below 500, 4xx included | `info` |
| a response of 500 or above | `error` |
| signed out (`OAuth2SignedOutError`) | `error` for reason `"refused"`, else `info` |
| `OAuth2TokenRefusedError` | `error` |
| `OAuth2TokenError` | `warn` when `timedOut` or `unreachable`, else `error` |
| `OperationTimeoutError`, a `fetch` failure | `warn` |
| circuit open, rate limit exceeded, bulkhead full | `error` when a send of the call got a 5xx, else `warn` |
| any other throw | `error` |

A category with nothing configured resolves to `warn`, which writes no 4xx record and no success:
raise `vipengele.http` to `info` to see them.

`headers: true` adds the request and response headers. `bodies: true`, off by default, adds JSON and
form bodies of at most 64 KiB, redacted, and the size in bytes of any other body whose size is known:

```ts
const client = HttpClient.builder().filter(loggingFilter({ bodies: true })).build();
```

A call whose response has a JSON or form body then waits for that body, at most one second, before it
resolves, when the logger is enabled at the call's level. A stream, an async iterable, a `Blob` and
`FormData` sent as a request body are never read. The package README lists every limit.

`loggingFilter({ redaction: { policy } })` adds `policy` to `secretKeys` for URLs, headers and bodies.
URLs and headers are redacted by `keys` and `except` alone, so list a sensitive query parameter or
header by name in `keys`. A body is also scanned by `valueDetectors`, the policy's `detectors` and, for
URLs, `redactUrlsInText`. String values and keys are scanned. A key is scanned after the key rules
match the name the body holds, and takes a `#2`, `#3` suffix when its redacted name is another's. An
`except` exempts a body key too, but the Logger's own redaction still applies after the filter's.

A string value or key that carries a document of its own, such as stringified JSON or a form
(`name=value`), is replaced whole by `[REDACTED]`, because no key rule sees the keys inside it. A
percent-encoded piece of any other string is decoded once and replaced when that shows a document or
a secret, does not decode or leaves another escape. Any other encoding, such as base64, is read as
text, so a secret inside it is written.

A body also redacts the keys that name OAuth and device-grant codes, one-time and recovery codes,
PINs, card security codes and SSNs; the [package
README](../../source/core/packages/http/README.md#bodies) lists them. The exact key `code` is
redacted only in an OAuth request, which the README's list of top-level markers identifies; a `code`
in any other body is written unless a detector matches it. A JSON integer of 14 to 19 digits that a
detector matches is redacted. A 13-digit one is not scanned, so as not to redact epoch-millisecond
timestamps: a 13-digit card number sent as a number is written.

`logCircuitTransitions(registry.events)` writes a `warn` record for each circuit breaker state
change.

## Testing

A client sends through `builder.fetch(fn)`, so a test passes a stand-in `fetch` and never touches the
network. A registry takes a `clock` and a `scheduler`, so `createManualTime` from
`@vipengele/ts-core-common/testing` drives retry backoff and timeouts without waiting.

```ts
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { HttpClient } from "@vipengele/ts-core-http";
import { createRegistry } from "@vipengele/ts-core-resilience";
import { createManualTime } from "@vipengele/ts-core-common/testing";
import { expect, test, vi } from "vitest";

test("a 503 is retried after its backoff", async () => {
  const time = createManualTime();
  const registry = createRegistry((builder) =>
    builder.clock(time.clock).scheduler(time.scheduler).configure("retry", "api", { maxAttempts: 2 }),
  );
  const statuses = [503, 200];
  const calls: string[] = [];
  const client = HttpClient.builder()
    .baseUrl("https://api.example.com")
    .fetch(async (input) => {
      calls.push(input);
      return new Response(null, { status: statuses.shift() ?? 200 });
    })
    .resilience(registry, "api")
    .build();

  const pending = client.get("/things").exchange(ExecutionContext.root().newUnitOfWork("test"));
  await vi.waitFor(() => expect(time.pendingSleeps).toBe(1));
  await time.advance(60_000);
  const response = await pending;

  expect(response.status).toBe(200);
  expect(calls).toHaveLength(2);
});
```

`advance` fires only the sleeps already registered, so the test waits for the backoff sleep first. Do not combine it with `vi.useFakeTimers()`.
