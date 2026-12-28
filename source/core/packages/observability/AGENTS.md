# @vipengele/ts-core-observability

The logger (`./logger`), the error reporter (`./errors`) and tracing (`./otel`), three entry points of
one package.
Run commands from `source/core` (`pnpm build`, `pnpm type-check`, `pnpm test`, `pnpm lint`,
`pnpm format:check`).
`logger/workerd.node.test.ts` bundles this package's `dist/` into `workerd`, so its test needs the
package built first (`turbo.json` here, and the `setup` step in `.lydite/components.yml`).

## Logger emit path (`src/logger`)

- `logger.ts` checks the level, then the sinks, then sampling, then the rate limit
  (`LogPolicy.admit`, `policy.ts`), then hands the call to `emitRecord` (`emit.ts`) with the
  `EmitSettings` (`record.ts`) read on every call: `sinks`, `clock`, `redaction`, `policy`, `random`,
  `resource`, `onSinkError`. `sinks`/`clock`/`redaction` are builder state (`builder.ts`); `resource` and
  `onSinkError` are provider options wired from `logging.ts` (`logger.ts` cannot import it).
- With no sink, `emitRecord` reads nothing (not the clock, attributes, thunk or error). A disabled
  call stops at the level check: the Logger allocates nothing and runs nothing. A call dropped by
  sampling or the rate limit runs no thunk and reads no context, bindings or redaction; only a call a
  rate-limit rule covers reads the clock (once, in `admit`), and that time becomes the record's
  `time`. A throwing clock or `random` drops the call silently.
- Policy state (`LogPolicy`: one token bucket and dropped counter per rate-limit rule, shared by every
  category the rule governs) is provider-local and carried across every commit while a rule's key and
  value are unchanged. The next admitted record carries `vipengele.logger.dropped`, written after
  redaction over any caller attribute of that name; `Admission.settle()` resets the count once the
  record is built. Sampling drops are not counted. The console handle's confirmation calls
  `emitRecord` directly and is never sampled or limited. Policy layers mirror the level layers; only
  the console handle's spec string feeds the overrides policy layer (ADR-0025).
- `attributes` of an emit method is `AttributesInput | AttributesThunk` (`logger.ts`), dispatched on
  `typeof === "function"` of that argument alone; in `warn`/`error`/`fatal` a function in the `error`
  position is an error value. `createRecord` runs a per-call thunk once per record, after the sampling and rate-limit checks, through
  `evaluateAttributes` (`emit.ts`), before normalization and redaction. A throw, a re-entrant call or
  a non-record result (string, array, `null`, `undefined`) gives `{}`; nothing reaches `onSinkError`.
  The re-entrancy flag is module-level, so it is global within one copy of the package and not shared
  across copies (ADR-0019).
- Hot-path proof: `hot-path.test.ts` (both runtimes) asserts nothing runs for a disabled or sinkless
  call; `hot-path.node.test.ts` (Node only) measures heap growth of disabled calls with a hoisted
  thunk, discarding any attempt a GC ran in (observed through `PerformanceObserver`). There is no
  bench: `src/**` counts toward the coverage gate and ships in the build output.
- Level layers, lowest first: defaults, builder, overrides, environment (`VPG_LOG`). The environment
  layer is read once per provider, lazily (`environment-source.ts`), survives `clearDefaults()` and
  `reset()`, and only `ignoreEnvironment()` drops it. Every `Logger` call checks the level, then calls
  `emitRecord`; the console handle's confirmation (`console-handle.ts`) is the one internal caller
  that skips the level check, through the provider's `confirm` path, and with no sink it goes to the
  provider's `warn` option instead.
- `build()` is side-effect free: it reads browser storage but never writes it. A stored spec found
  unreadable is cleared only after the provider commits the build, so a rejected `configure` clears
  nothing. The published level table is replaced whole and frozen, never mutated.
- `Logger#with(attributes)` returns a frozen Logger whose closure holds an ordered list of binding
  layers (`BindingLayer`, `emit.ts`); `emitRecord` takes them as its last argument. A static input is
  normalized and deeply frozen at `with()` time (`{}` returns the same Logger; any thunk makes a new
  one). A thunk makes a lazy layer: evaluated at the first record that passes the level check with a
  sink, normalized, frozen and reused; a throw gives `{}` for that record and is not memoized. A
  child carries an evaluated parent layer as a fixed value, and an unevaluated one as a fresh cell
  that evaluates at the child's own first record, so parent and child can disagree. Layers merge in
  order, so `with(thunk).with({ x })` lets the static layer win. Consecutive static layers (and a
  static layer after an already-evaluated thunk) merge into one fixed layer at `with()` time; a
  static layer after an unevaluated thunk stays its own layer. A child shares the parent's level
  resolver and `emit` settings getter, so live level changes reach it.
- Every emit method takes an `ExecutionContext` first (ADR-0043). `context-fields.ts` holds
  `readContextFields` (`execution_context`, `correlation_id`, `request_id`, `upstream_id`,
  `upstream_service`, `security_context`; never redacted) and `contextAttributes` (the context's
  properties without the framework's three keys), shared with the reporter.
- Record building (clock, context read, `normalizeAttributes`, `serializeError`, redaction,
  `resource()`) runs in one guard: a throw, a non-context argument included, drops the record
  silently. Attributes merge through `mergeAttributes` (`src/merge-attributes.ts`, shared with the
  reporter) as context properties < bindings < call, then are redacted as one record. Each `Sink.write` has its own guard that reports to
  `onSinkError(error, source)`; every sink is tried and the caller never sees a throw.
- Processors (`LogProcessor`: record in, record or `null` out): `builder.addProcessor` runs ahead of
  every sink, `addSink(sink, { processors })` after the global chain, ahead of that sink. A throw, a
  malformed return or a cyclic attribute fails closed: a global processor drops the record for all
  sinks, a per-sink one for that sink. Returned attributes are re-normalized and the result frozen.
  `build()` throws `LoggingConfigError` for invalid processors or options. `redactionProcessor(policy)`
  (`redaction-processor.ts`) is the opt-in per-sink extra (ADR-0017).
- `trace` (`trace.ts`): `readSpanTrace(context.span)` reads the span the context holds (ADR-0045);
  OpenTelemetry's registry is never read, and `@opentelemetry/api` is not imported (optional peer
  `^1.9`). No span, malformed or all-zero ids, or a throw gives no `trace` key. A processor's output
  takes `trace` and the context fields from the record it was handed, so none can set or strip them.
  `trace.contract.test.ts` runs against the real API. The json-lines formatter writes
  `trace_id`/`span_id` and the context fields.
- `Sink.write(record, resource, trail)`: `trail` is the context, typed `BreadcrumbTrail`; a
  `BatchEntry` carries it. That arity is the `vipengele.logger.provider.v2` protocol.
- The default warn path (`sinkErrorsOncePerSource: true`) warns once per sink or processor per
  configuration (identity `WeakSet`; `configure` and `reset` clear it, `override` does not); a
  host-supplied `onSinkError` receives every failure. A copy that finds another
  `vipengele.logger.provider.<non-v2>` slot warns once, when its default provider is first resolved.
- Redaction is the fixed first stage, before any processor. It (`secretKeys` by default, `null` disables) covers `attributes` and every link of the
  error chain, including the JSON `message` of a synthetic link; it runs unbounded over input
  already bounded by normalization. The record message and an `Error`'s `message`/`stack` are not
  scanned. The finished record is deeply frozen and shared by all sinks.
- `configure` replaces the sinks rather than appending; a `createProvider` provider shares none
  with the default one. Level table and default provider live in `globalThis` slots (ADR-0005).

- A valid `downstream_request_id` among the merged attributes moves to the record's own field before
  redaction (`emit.ts`). Processors cannot change it, json-lines and the OTLP encoder write it, and the
  logger sink leaves it out of the reported event.

## Tracing (`src/otel`)

- `runInSpan` (`run-in-span.ts`) parents on the span `ctx` holds, never the ambient one (ADR-0045), and
  hands `fn` a context holding the new span. Its `redaction` option defaults to `secretKeys`; the
  logger's and reporter's policies are not picked up.
- A thrown error is serialized with no string limit, redacted, and its `message` and `stack` passed
  through `redactUrlsInText`, which truncates after redacting. `recordFailure` does this and is
  framework-internal: exported from the sub-path for `serverTracing` in `@vipengele/ts-core-httpserver`.
- `@opentelemetry/api` is imported at runtime only here; `isolation.node.test.ts` bundles the built
  `dist/` to prove `./logger` and `./errors` load without it.

## Console sink and formatters (`src/logger`)

- A `Formatter` (`formatter.ts`) returns the argument list of one console call. The sink owns
  routing: `createConsoleSink` (`console-sink.ts`) calls `console[consoleMethodFor(level)](...args)`,
  so a formatter never picks a method.
- The first argument is a console format string. JSON lines, ANSI and plain return `["%s", text]`; the
  browser formatter escapes `%` as `%%` in the `%c` format string it builds and passes message,
  attributes and error as later arguments. A formatter must not put user text in the first slot.
- With no `formatter` option, `formatters/select.ts` reads `detectCapability`: `consoleStyling`
  gives browser, else `ansiColour` gives ANSI, else JSON lines (Deno has both, styling wins). It is
  resolved once at creation. Without an injected `source`, `detectCapability` memoises per module
  copy, so tests inject a `source` (or a `formatter`) to control the outcome; a bare call is only
  asserted to return one of the three formatters.
- `plainFormatter` (`formatters/plain.ts`) is `ansiFormatter`'s `layout` (`formatters/ansi.ts`) with
  no escape codes, so a change to the text line changes both. `select.ts` never picks it.
- `createTestSink` (`test-sink.ts`) is the in-memory sink: live `records`/`resources` arrays plus
  `find` and `clear`; it stores the shared frozen records by reference.
- `ConsoleLike` has no `log`. The routing table in `formatter.ts` is a private copy that mirrors
  the errors console transport; ADR-0007 "Levels" is the authority. `logger/` must not import
  `errors/`; shipped `errors/` source may import types only from `logger/`.
- `write` has no try/catch: a throwing formatter or console reaches `onSinkError`. `time` is the
  epoch-ms number in JSON lines and UTC ISO text in the ANSI, plain and browser formatters (ADR-0018).

## OTLP export (`src/logger/otlp-sink.ts`, `src/errors/transports/otlp-transport.ts`, `src/otlp/`, `src/delivery/`)

- `createOtlpLogSink` (`logger/otlp-sink.ts`, exported from `./logger`) returns an `OtlpLogSink`,
  `Sink & { flush, close }`. The sink owns its lifecycle, and the `Sink` interface, the provider and
  the `vipengele.logger.provider.v2` slot protocol are unchanged (ADR-0022). It validates `url` and
  `limits` (`LoggingConfigError`) and adds no Node exit hook: the host awaits `close()`. The
  batching sink has an opt-in one (`flushOnExit`).
- `createBatchingSink` (`logger/batching-sink.ts`, exported from `./logger`) returns a
  `BatchingSink`, `Sink & { flush, close }`, wrapping a `BatchSink` (`writeBatch(entries)`, each
  entry a record with its own Resource and trail) or a plain `Sink` replayed record by record. One batch is
  in flight at a time, and a returned Promise is awaited before the next. `limits` take the delivery
  core's names and defaults (`maxQueueSize`, `maxBatchSize`, `scheduleDelayMs`), and a bad option
  throws `LoggingConfigError`. `onDrop(reason, count, error?)` reports `queue-full`, `failed` and
  `closed`. Page hide drains the whole buffer by default, through `delivery/unload.ts` only
  (`delivery/` never imports from `./logger`); `lifecycle: {}` turns it off. `flushOnExit` adds one
  process `exit` listener, where the `processExitHooks` capability holds, that reuses the hide
  drain, so it completes only for a synchronous `writeBatch`. It never calls the inner's `flush` or
  `close` (ADR-0023).
- `createOtlpTransport` (`errors/transports/otlp-transport.ts`, exported from `./errors`) returns an
  `OtlpTransport`, a `Transport` with `flush` and `close`. It validates `url` and `limits`
  (`ReporterConfigError`) and adds no exit hook: the reporter's `close()` or a `globalHandlers`
  `"exit"` policy drains it. These two are the only public pieces.
- `src/delivery/` is internal and unexported. `delivery.ts` is payload-generic: it queues items with
  their Resource, batches, retries, flushes, closes and reports drops (`queue-full`, `rejected`,
  `retries-exhausted`, `closed`, `unload-budget`), and takes an `encode` function for the body.
  `options.ts` holds the `url` and limit checks both wrappers share; each throws its own config
  error. `retry-policy.ts` classifies failures (network error, timeout, 429, 502, 503, 504;
  `Retry-After`) over `@vipengele/ts-core-resilience`.
  `unload.ts` watches `pagehide` and `visibilitychange` and drains one `keepalive` fetch within
  64 KiB; there is no `sendBeacon` (ADR-0022).
- `src/delivery/offline/` is the opt-in offline queue behind both wrappers' `offline` option
  (ADR-0024): `store.ts` (`openOfflineStore`, IndexedDB, bounded by count and UTF-8 bytes across all
  keys, keep-oldest) and `offline-queue.ts` (`OfflineQueue`, which persists the encoded body of a batch
  given to the delivery's internal `undelivered` hook and replays on open and `online`). The wrapper
  keys the queue `${url}|logs` or `${url}|errors`, passes `globalThis.navigator` and the lifecycle
  window itself, and on `close` closes the store once its saves finish, after `settle` or, when `close` times out, later. The queue never closes the store.
  `wrapper.ts` holds what both wrappers share (`openOffline`, `offlineProblem`, `drain`), generic over
  the item type; each wrapper passes its key suffix and `encode` and throws its own config error from
  the problem text. `fake-indexed-db.test-support.ts` is the in-memory `IDBFactory` their tests use; `*.test-support.ts` files are test-only, excluded from the build and from coverage.
  `OtlpDropReason` and `OtlpTransportDropReason` add `"offline-full"`; the core's `DropReason` does
  not.
- `createHttpTransport` takes the same `offline` option (`HttpTransportOfflineOptions`, validated in
  `http/options.ts` with `offlineProblem`) over its own queue, keyed `${url}|http-errors`. It saves
  the exact request body of a `retries-exhausted` or `closed` batch through `OfflineQueue.saveBody`,
  whose listener reports a failed save with the batch's own events, since `onDrop(reason, count)`
  cannot name them; a body rejected on replay reports an empty events array. Replay uses the
  transport's `classify`, `contentType` and headers. The HTTP `DropReason` includes `"offline-full"` and `"unload-budget"`.
- `src/otlp/` is internal and unexported: the OTLP/HTTP JSON encoder. `encode-logs.ts` is the only
  file that knows `LogRecord` and `encode-error-events.ts` the only one that knows `ErrorEvent`;
  `resource.ts` (Resource grouping), `exception.ts` (`exception.*` attributes), `any-value.ts`,
  `severity.ts` and `time.ts` know neither. `severity.ts` gives `severityText` as the upper-case
  level name (`Uppercase<Level>`) for both wrappers. `encode-error-events.ts` sets `eventName:
  "exception"` on a record for an event carrying an `exception`; a captured message has none.
  It also writes `vipengele.breadcrumbs` (arrayValue of kvlistValue with `time`, `message`, `category`,
  `level`, `data`, oldest first; no attribute for an empty trail), an encoder-owned key that wins over
  an event attribute of the same name.
- `src/delivery/` and `src/otlp/` are entry-point-neutral: any entry point may import them, the OTLP
  Transport of `./errors` included (ADR-0010, ADR-0022), so `delivery/` stays free of `LogRecord`,
  `ErrorEvent` and anything from `./logger`, and `logger/` never imports `errors/` (shipped `errors/` source takes only types from `logger/`).

## Shared redaction helpers (`src/redaction.ts`)

- `redactAttributes` and `redactError` are used by the logger's emit path and the reporter's
  pipeline. Both run unbounded over input already bounded by normalization; a link's `code` goes
  through the policy under the key `code`, and a synthetic link's JSON `message` is parsed,
  redacted and rewritten, or replaced whole when it does not parse.

## Reporter pipeline (`src/errors/pipeline.ts`)

- Every capture takes an `ExecutionContext` first. `identityOf` reads its context fields and span
  trace (a `serialized-exception` brings its record's), and `withIdentity` puts them back on whatever
  a processor or `beforeSend` returns. A capture whose context is not one is dropped.
- `enrich` merges `contextAttributes(context)` beneath the call's own attributes (the call wins on a
  shared key), each side normalized separately. The Resource is never copied into events.
  Redaction never touches the context fields or `trace`.
- `enrich` also sets `breadcrumbs` for every input kind, a serialized exception included: `trailOf`
  reads the trail of the capture's context (`contextBreadcrumbs`; a trail that is not an Execution
  Context gives none), runs `beforeBreadcrumb` on a `structuredClone` of each crumb oldest first (a
  throw, `null` or non-object drops that crumb), then keeps the newest `maxBreadcrumbs` (0..100,
  default 100, `ReporterConfigError` otherwise) with `data` cut to `limits`; an empty trail leaves
  the key out. The trail is never cleared. Redaction covers each crumb's `data` and `message` (the
  message as an attribute value, so detectors scan it), not `category`/`level`; processors and
  `beforeSend` see the trail; dedupe ignores it.
- Stages: gate, `sampleRate`, normalize, `ignoreErrors`, enrich, redaction, processors, `beforeSend`,
  dedupe, rate limit, transport (ADR-0020). The Reporter owns policy drops and the Transport delivery
  drops; every drop still returns the id. `sampleRate` 1, `ignoreErrors` `[]`, `dedupe` on and
  `rateLimit` 60 burst / 60 per minute are the defaults; dedupe compares only with the last event
  that passed (no window, attributes excluded) and `mechanism.handled === false` bypasses dedupe and
  the rate limit. `addProcessor` appends, `beforeSend` replaces. Redaction applies
  `builder.redaction(policy | null)` (default `secretKeys`, `null` disables) to the merged
  `attributes`, `mechanism.data` and every link of the exception chain; never the event `message`,
  `stack` or `frames`. A throwing policy drops the event silently, as the logger drops a record.
- `builder.limits({ maxDepth, maxBreadth, maxStringLength, maxLinks, maxErrors })` is validated at
  the call (`ReporterConfigError`, builder left unchanged) and merges per option. The pipeline
  passes it to `normalizeAttributes` and `serializeError`, cuts the event `message` at
  `maxStringLength` and each link's `frames` at `maxBreadth` (default 100, throw site first, no
  marker entry), so the limits also bound what redaction and processors see.
- `Transport.send(event, resource)`: `eventResource()` reads `Scope.resource()` once per event,
  before any stage, inside a guard; the same Resource gates the event and is handed to `send`. A throw
  yields a Resource with all eleven keys `undefined` and the event still goes out — asymmetric with the
  logger, which drops the record, because an event is worth more than its Resource. `send` stays
  synchronous and non-throwing (ADR-0010).
- `builder.enabledEnvironments(list)` is an allow-list checked first in capture, before normalize: an
  event whose `deployment.environment.name` is set and not in the list is dropped. An unset
  environment (including an unreadable Resource) is enabled; no list enables every environment.
- `createReporter` calls `fillRuntimeContext` (`reporter.ts`), which writes the keys
  `detectRuntimeContext` (`runtime-context.ts`, unexported, best effort) finds into Resource keys that
  hold no value; a key already set is never overwritten and a throw is swallowed (ADR-0016).
- `createTestTransport` records `events` and `resources` as parallel arrays; the console transport
  does not print the Resource.
- `./errors` re-exports `Scope` and the `Resource`, `Breadcrumb` and `ContextFields` types. An event
  has no `tags`, `user` or `contexts` field. `secretKeys` splits keys on every non-alphanumeric
  character, so a context property named `session.id` is masked by default.

## Automatic breadcrumbs (`src/errors/integrations/auto-breadcrumbs/`, `src/breadcrumb-suppression.ts`)

- `autoBreadcrumbs` is an `Integration` recording console, fetch, XHR, navigation and click breadcrumbs
  into the Root Context's trail. Console, fetch and XHR are on by default only when `detectRuntime` says
  `browser` or `worker`; elsewhere concurrent requests share that trail, so they need an explicit `true`
  or options object. Each global is patched at most once per realm through a `globalThis` slot
  (`Symbol.for("vipengele:breadcrumbs:instrumentation:<type>:v1")`, `registry.ts`); every install joins
  the slot's list, the oldest live install's options apply, and a restore only undoes a property that
  still holds its own wrapper. Per-property patching is fallible: a failed assignment is skipped
  (ADR-0028).
- The package's own `fetch` and `console` calls (delivery, offline queue, HTTP transport, console
  sink) run inside `suppressBreadcrumbs` (`breadcrumb-suppression.ts`, a realm-wide counter in a
  `globalThis` slot). Suppression covers the synchronous call only; an instrumented `fetch` reads it
  when called. Any new code in this package that calls `fetch` or `console` must wrap it, or its
  traffic lands in the trail.

## Logger sink (`src/errors/logger-sink.ts`)

- `reporter.loggerSink(options?: LoggerSinkOptions)` returns a `Sink` closing over the private
  pipeline (`createLoggerSink`, wired in `reporter.ts`). It reports each record with an `error` at
  `minLevel` (default `"error"`) or above as a handled event, mechanism `{ handled: true, source:
  "logger" }`, the record's level, its attributes plus `logger.category` and `logger.message`, the
  record's context fields and `trace`, and the reporter's clock for `time`. `enrich` takes its
  attributes from the record alone, since they already carry the context's properties; the trail is
  the one `write` was handed. An invalid `minLevel`
  throws `ReporterConfigError`. A write during the same sink's own capture is not reported (synchronous
  re-entrancy guard), only recorded as a breadcrumb. After `close()` it behaves like `captureException` after close; there is no
  reporter closed flag. Every stage applies (ADR-0026).
- Unless `{ breadcrumbs: false }`, `write` then records every received record (even one with no error
  or below `minLevel`) into the trail `write` was handed, as `{ time, message, category, level }`, no
  data, after capturing, so the event's own trail ends before the record. A record arriving during the
  sink's own capture is recorded, not reported. Wrapped in `createBatchingSink` an event carries the
  trail as it is at flush. Logger thresholds apply (warn+ for an unconfigured category).
- It captures through an internal `serialized-exception` kind, not public: the error is already a
  `SerializedError`, so `serializeError` is skipped, but it is lifted to an `ExceptionRecord` (frames,
  `cause`/`errors` chain) like a thrown value, with the record's own `trace`. It is
  bounded by the logger's serialization limits, not `limits(...)`, except frames cut to `maxBreadth`.
- `src/trace.ts` holds `readSpanTrace`, `LogTrace` and the guards, shared by `./logger` and
  `./errors`. `logger/` never imports from `errors/`; `src/logger/no-errors-import.node.test.ts`
  enforces it. Shipped `errors/` source imports only types from `logger/` (`LogRecord`, `Sink`, via `import type`);
  its tests may value-import it.

## HTTP transport (`src/errors/transports/http-transport.ts`, `http/`)

- `createHttpTransport` POSTs batched Error Events as JSON. Its steps live in `http/`: `options.ts`
  (resolution; an invalid option throws `HttpTransportConfigError`), `queue.ts` (bounded queue that
  batches by structural Resource key, not identity), `request.ts` (one batch: byte-size split, per-attempt
  `requestTimeoutMs`, retries through `@vipengele/ts-core-resilience/retry`), `classify.ts` (retry or
  reject by status) and `retry-after.ts`.
- One request is in flight at a time; every wait runs on the injected `Scheduler`. Nothing is `unref`'d and
  no exit hook is registered, so a process that must not lose events awaits `close()` (ADR-0040).
- On `pagehide` or a hidden `visibilitychange` (the `lifecycle` option, `{}` watches none and also stops the
  offline `online` replay) it aborts the request in flight and sends the oldest events sharing the oldest
  event's Resource as one `keepalive` `fetch`, cut to `maxBatchEvents` and, by `largestFittingPrefix`, to
  `maxBatchBytes` and the 64 KiB budget. The tail is saved through `offline` or reaches `onDrop` as
  `"unload-budget"`. No `sendBeacon`, and the budget is not shared with an OTLP queue (ADR-0040).
- Every undeliverable event goes to `onDrop(events, reason)`; with no `onDrop` it warns once per reason.
  `send` never throws, a throwing `onDrop` is swallowed.
- `@vipengele/ts-core-resilience` is a `workspace:*` dependency of this package.
