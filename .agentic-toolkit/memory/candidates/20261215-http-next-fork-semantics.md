---
about: "http next()/fork() semantics: next(ctx) default passes the received ctx; retry builds each attempt from the untouched base (not fork); oauth2 replay forks and re-enters the whole stack inside AUTH"
saw:
  - source/core/packages/http/src/chain.ts
  - source/core/packages/http/src/context.ts
  - source/core/packages/http/src/resilience/retry-filter.ts
  - source/core/packages/http/src/auth/oauth2-filter.ts
  - docs/adr/0030-http-resilience-filters.md
  - docs/adr/0031-oauth2-filter-single-flight-refresh-and-replay-once.md
---

- chain.ts:50 `next = (next = ctx) => run(index+1, next)`: no argument passes the received ctx; may be
  called repeatedly, each call reruns everything downstream.
- context.ts:85-101 `fork()`/`createAttemptContext`: new URL(url.href) and new Headers(headers) are
  cloned; body, signal, attributes (same Map), execution (the ExecutionContext given to the terminal), fetch are shared; attempt = source.attempt+1
  (fork) or the retry policy's number. `request` itself is a fresh object, so mutating
  url/headers/method on a fork never reaches the parent; mutating attributes does.
- retry-filter.ts:46 `next(createAttemptContext(base, attempt))` for every attempt incl. the first:
  base is never touched, so an ATTEMPT-order filter (inside retry) can mutate request url/headers
  freely, and it does not leak into the next attempt (ADR-0030 item 4; chain-of-forks rejected).
- oauth2-filter.ts:245,282 replay: `fork`, set header, `next(fork)` once; re-enters retry with a fresh
  budget and counts again in breaker/limiter/bulkhead; HttpResilienceAttributes.attempts reflects only
  the replay (ADR-0031 item 8). Never replays a one-shot body (dispatch.ts:63 would throw HttpConfigError).
- Gotcha: because the 401 replay is `next(fork)`, a filter OUTSIDE AUTH (OBSERVABILITY, RESPONSE_CACHE)
  sees one call; filters inside AUTH see two passes.
