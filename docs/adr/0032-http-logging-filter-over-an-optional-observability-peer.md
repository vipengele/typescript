# The HTTP logging filter writes through the observability Logger, an optional peer

`@vipengele/ts-core-http` logs a call with `loggingFilter`, a filter at `Order.OBSERVABILITY`
(`0029-http-client-is-a-fetch-filter-chain.md`) that writes through the `Logger` of
`@vipengele/ts-core-observability`. This records how the package reaches that logger without making
observability a dependency of every consumer, what the filter logs and what it refuses to hand over.

## Context

The filter chain places a logging filter outside every resilience filter, so it sees the logical
call once and can read the attributes the resilience filters record
(`0030-http-resilience-filters.md`). The framework already has a `Logger`, a level table, sinks,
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

## Consequences

- `import { loggingFilter } from "@vipengele/ts-core-http/logging"` needs
  `@vipengele/ts-core-observability` installed; the root entry works without it.
- `HttpClient.builder().filter(loggingFilter(options))` is the one way to add it; there is no
  builder shortcut.
- A change to what the filter logs is a change to the record's attributes, which a sink or a
  reporter reads; the redacted `error.message` is the only text the filter derives from a thrown
  error.
- The reporter's HTTP transport and this client do not share a code path, so a fix to one is made
  in both when it applies to both.
