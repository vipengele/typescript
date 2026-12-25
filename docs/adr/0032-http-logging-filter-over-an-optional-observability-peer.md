# The HTTP logging filter writes through the observability Logger, an optional peer

`@vipengele/ts-core-http` logs a call with `loggingFilter`, a filter at `Order.OBSERVABILITY`
(`0029-http-client-is-a-fetch-filter-chain.md`) that writes through the `Logger` of
`@vipengele/ts-core-observability`. This records how the package reaches that logger without making
observability a dependency of every consumer, what the filter logs and what it refuses to hand over.

## Context

The filter chain places a logging filter outside every resilience filter, so it sees the logical
call once, its final outcome included, whatever the resilience filters did
(`0030-http-resilience-filters.md`). What `fetch` was asked to do is in the record dispatch keeps in
`HttpContext.attributes`. The framework already has a `Logger`, a level table, sinks,
redaction and sampling; a second logger type in the HTTP package would duplicate them. A consumer
who never logs must not install observability or pay for it in a bundle.

## Decisions

1. **`loggingFilter` writes one log record per logical call through the observability `Logger`.**
   The logger is `options.logger`, or `Logging.logger("vipengele.http")` by default. No new logger
   type is introduced. A logger with nothing configured resolves to `warn` and no sink, so an
   unconfigured logger makes the filter a no-op.
   *Rejected: a structural `HttpLogger` interface in the HTTP package, with a
   `HttpClientBuilder.logging()` method.* It keeps observability out of the build graph, but it
   gives the package a second logger contract next to the one the framework already ships, and the
   decision is to reuse the existing `Logger`. The builder method is dropped as well: the builder
   lives in the root entry and cannot import the peer, so a caller writes
   `.filter(loggingFilter(options))`.

2. **`@vipengele/ts-core-observability` is an optional peer dependency.** `package.json` lists it in
   `peerDependencies` and marks it `peerDependenciesMeta.optional`, the way observability treats
   `@opentelemetry/api`, with a `workspace:*` `devDependency` for the package's own tests. A consumer
   that never imports the logging sub-path installs nothing extra.

3. **The static import of observability lives only under `src/logging/`, exposed as `./logging`,
   and never from the root entry.** `@vipengele/ts-core-http/logging` is the one sub-path the root
   does not re-export (`./errors` is re-exported), an exception to `0030-http-resilience-filters.md`
   item 11, which exports everything from the root. The root cannot re-export it: a static import of an absent optional peer fails module
   resolution for every consumer of the root. `sideEffects: false` is not enough here, because it
   decides what a bundler keeps, not what a resolver must find. The sub-path needs a `tsup` entry and
   an `exports` key kept in step.

4. **The dependency graph stays acyclic, and one edge is closed for good.** Observability depends on
   common, redaction and resilience, never on HTTP, so HTTP depending on observability adds no
   cycle. With observability in the HTTP package's build graph, observability can never depend on
   HTTP: the error reporter's HTTP Transport (`0010-the-transport-contract-is-fire-and-forget.md`)
   stays on `fetch` and does not use this client.

5. **A thrown error is never handed to the logger as an error value.** A `fetch` failure quotes the
   whole request URL, userinfo and secret query parameters included, in its message, and the logger
   would serialize that message and its `cause` chain. The filter logs `error.type`, `error.code`
   and an `error.message` passed through redaction instead.
   *Rejected: passing the error to the logger and relying on the logger's redaction.* The policy
   matches keys, not text embedded in a message, so a URL inside a message is not caught.

6. **`logCircuitTransitions` is a separate opt-in export of the same sub-path.** It logs circuit
   breaker state changes through the same logger and is not part of `loggingFilter`'s output, so a
   caller who wants call records alone gets only those.

7. **The level follows the final outcome of the call.** A resolved response logs at `info`, or at
   `error` from status 500; a 4xx is an `info` record, so at the default `warn` threshold it is not
   written. A thrown value logs at the level of the first that holds:

   | thrown | level |
   | --- | --- |
   | anything, with the caller's signal aborted | `info` |
   | `OAuth2SignedOutError` | `error` for reason `"refused"`, else `info` |
   | `OAuth2TokenRefusedError` | `error` |
   | `OAuth2TokenError` | `warn` when `timedOut` or `unreachable`; else `error` |
   | `OperationTimeoutError` | `warn` |
   | circuit open, rate limit exceeded, bulkhead full | `error` when a send of the call got a 5xx, else `warn` |
   | the value `fetch` threw | `warn` |
   | anything else | `error` |

   `error` is left for what points at a fault to act on: a server failure, refused credentials, or a
   throw that is not an expected condition of the network or of a resilience policy. An
   `OAuth2TokenError` carries `timedOut` so a deadline is told apart from a bad answer without
   reading its message, and `unreachable` so a token request whose `fetch` threw a `TypeError` is
   told apart from a `TypeError` a token source threw itself. The message is `"http request"`, or `"http request not sent"` when `fetch`
   was never called.
   *Rejected: `warn` for a 4xx.* A 4xx is an answer the caller asked for and handles, and a warning
   for each one is noise at the default threshold. *Rejected: a level taken from any attempt's
   outcome*, which reports a call that a retry recovered as a failure.

8. **The record's fields carry the names the Go HTTP client of the platform writes, not the
   OpenTelemetry semantic convention ones.** `http.method`, `http.host`, `http.path`, `http.status`,
   `http.elapsed` (integer nanoseconds) and `http.sends` (`fetch` calls), beside
   `downstream_request_id`, `error.*` and the optional headers and bodies. One set of names lets a
   query or an alert span the services of both languages. The path has no query or fragment.
   `http.status` is the last status `fetch` resolved with, so it can be a `304` where the caller got
   a cached `200`, and it stays beside a later error.
   *Rejected: the OpenTelemetry names (`http.request.method`, `url.full`,
   `http.response.status_code`).* They describe spans, and `./otel`'s client span uses them; a log
   record under them does not match the Go client's.

9. **Bodies are logged only on request, redacted, within bounds.** `bodies: true` (off by default)
   records `http.request.body` and `http.response.body` for `application/json`, any `+json` type and
   `application/x-www-form-urlencoded`, up to 64 KiB, as a structured value; a body that is not
   recorded as content gives `http.request.body_size` or `http.response.body_size` when its size is
   known. The content is redacted with the filter's policy, `valueDetectors` and `redactUrlsInText`
   over string values and object keys, a key after the policy's key rules have matched it, and the
   Logger's redaction applies after. A string value or key that carries a document, one that holds a
   JSON key (a `"` then a `:`) or starts with `name=value`, is replaced whole, since no key rule sees
   the document's keys. A percent-encoded piece of any other is decoded once and replaced when that
   shows a document or a secret, does not decode or leaves another escape. Any other encoding, such
   as base64, is read as text. A body also redacts the keys holding `code verifier`,
   `assertion`, `otp`, `passcode`, `passphrase`, `pin`, `cvv`, `cvc` or `ssn` as words, which the
   shared `secretKeys` leaves out. The exact key `code` is redacted only when the body's top level
   has `grant_type`, `client_id` or `code_verifier`, since error bodies use `code`; a `code` outside
   such an OAuth request is not covered. A JSON integer of 14 to 19 digits that a detector matches is
   redacted; a 13-digit one is not scanned, because epoch-millisecond timestamps have 13 digits and
   about one in ten passes the Luhn check, so a 13-digit card sent as a number is written. A request body that can only be
   consumed once, a `Blob` and `FormData` are never read. A response body is read from a clone, only
   when the Logger is enabled at the call's level, and for at most one second; the call resolves
   once that read ends. Bodies are what a failed exchange is diagnosed from, and they are also where
   personal data and secrets sit, which is why they are opt-in and why anything that does not parse
   and redact is reduced to its size.
   *Rejected: reading after the call has returned*, so no caller waits. The record would be written
   out of order with the caller's own records, possibly after the process or page is gone, and a
   short-lived runtime has no place to keep that work alive. The wait is bounded and only paid by a
   caller who asks. *Rejected: never logging bodies*, which leaves a caller to write its own filter,
   with its own redaction and bounds. *Rejected: logging the raw text*, since redaction matches keys
   and cannot find one in unparsed text. *Rejected: parsing nested documents layer by layer* to
   redact them by key: the shapes (cut, doubly stringified, encoded, amid prose) and the cost are
   unbounded, for a log line.

## Consequences

- `import { loggingFilter } from "@vipengele/ts-core-http/logging"` needs
  `@vipengele/ts-core-observability` installed; the root entry works without it.
- `HttpClient.builder().filter(loggingFilter(options))` is the one way to add it; there is no
  builder shortcut.
- A change to what the filter logs is a change to the record's attributes, which a sink or a
  reporter reads; the redacted `error.message` is the only text the filter derives from a thrown
  error.
- A query or an alert names the fields of decision 8.
- With `bodies: true`, a call with a JSON or form response body takes up to a second longer, and a
  record that sampling or a rate limit drops has still paid for the read. Redaction of a body matches
  keys and known value shapes, so a secret under an unlisted key in no known shape is written.
- The reporter's HTTP transport and this client do not share a code path, so a fix to one is made
  in both when it applies to both.
