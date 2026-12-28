# @vipengele/ts-core-observability

Structured logging and error reporting for the browser and Node, as three entry points:

| Entry point | What it is |
|-------------|------------|
| `@vipengele/ts-core-observability/logger` | Category-scoped loggers with configurable levels, sinks and redaction |
| `@vipengele/ts-core-observability/errors` | An error reporter: capture, normalization, breadcrumbs, redaction and pluggable transports |
| `@vipengele/ts-core-observability/otel` | `runInSpan`, which runs a function in an OpenTelemetry span; needs the optional peer `@opentelemetry/api` |

An application that only logs imports only `/logger` and bundles none of the reporter.

```sh
pnpm add @vipengele/ts-core-observability
```

Runs in the browser and in Node 24+. ESM only, side-effect free.

## `./logger`

`Logging` is a frozen facade object (not a class) over a default `LoggerProvider` that every copy of
the package in a realm shares:

```ts
import { Logging } from "@vipengele/ts-core-observability/logger";

const log = Logging.logger("services.editing"); // module scope, costs nothing

Logging.configure((b) => b.addLevels({ services: "debug" })); // an application, never a library
Logging.override("services.editing", "trace"); // live, on top of the build
Logging.override("services.editing", null); // removes that override
Logging.reset(); // drops overrides and the builder layer, restoring the defaults

log.enabled("debug"); // reads the configuration in force on every call

const provider = Logging.createProvider((b) => b.addLevels({ "*": "trace" })); // isolated
```

- **Levels** — `trace`, `debug`, `info`, `warn`, `error`, `fatal`, or `off`. The default is `"*": "warn"`.
- **Categories** — dot-separated names; the longest dot-boundary prefix with a configured level
  governs, so `services` governs `services.editing` but not `servicesX`. `*` is the root.
- **Spec strings** — `parseSpec` reads `category:level,category:level`; an entry with a bad level
  or category is skipped and reported as an issue rather than failing the whole spec.
- **`LoggingConfigError`** — thrown for an invalid level or category in code, checked with
  `isLoggingConfigError`; a failed `configure` leaves the configuration in force untouched.
- **Warn target** — `Logging.configure` reports spec issues through `console.warn`, or through the
  function given to `setWarnTarget`. The target belongs to each copy of the package: a configure call
  made through another copy's default provider reports through that copy's target.
- **Two copies agree** — the default provider and the level table live behind shared `globalThis`
  slots, so a level raised through one copy reaches Loggers created by another.

**Emitting** — a `Logger` has six emit methods. Each takes the `ExecutionContext` the call runs
under first, and there is no form without a context. The
first three take no error; the last three take the thrown value ahead of the attributes:

```ts
log.trace(ctx, message, attributes?);
log.debug(ctx, message, attributes?);
log.info(ctx, message, attributes?);
log.warn(ctx, message, error?, attributes?);
log.error(ctx, message, error?, attributes?);
log.fatal(ctx, message, error?, attributes?);
```

```ts
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";

const ctx = ExecutionContext.root().newUnitOfWork("save document");

log.info(ctx, "saved", { documentId: 7 });
log.error(ctx, "save failed", caught, { documentId: 7 });
```

Code with no execution of its own passes `ExecutionContext.root()`. The examples below use a `ctx`
made this way.

Either `attributes` argument may be a function, `AttributesThunk` (`() => AttributesInput`, a type
exported from `@vipengele/ts-core-observability/logger`), computed only when the record is written:

```ts
log.debug(ctx, "state", () => ({ snapshot: expensiveSnapshot() })); // runs only if a debug record is written
log.error(ctx, "save failed", caught, () => ({ documentId: doc.id }));
```

- **Dispatch** — only the `attributes` argument is read as a thunk. In `warn`, `error` and `fatal` a
  function in the `error` position is an error value, serialized like any thrown value, never a
  thunk; pass `undefined` there to give a thunk in the third position.
- **Once per record** — the thunk runs after the level check and the no-sink check, once however
  many sinks receive the record, and before normalization and redaction, so a secret key it returns
  is redacted like any other.
- **Failure** — a thunk that throws, or returns anything but a record (a string, array, `null`,
  `undefined`, number or function), gives `{}` for its layer. The record is still written, and
  nothing is reported to `onSinkError`, which is for sinks and processors.
- **No re-entry** — while any attributes thunk runs, every other thunk, per-call or bound, on any
  logger of the same copy of the package gets `{}`, so a thunk that logs cannot recurse. The flag
  belongs to each copy of the package; a thunk that recurses through a second copy is not stopped.

A call below the level in force does nothing. One that passes the check becomes a `LogRecord`:
`time` (epoch milliseconds with a sub-millisecond fraction), `level`, `category`, `message`,
`attributes`, the context fields below, and, when the call passed one, `error`, the thrown value
serialized with its whole `cause`/`errors` chain.

**Bindings** — `log.with(attributes)` returns a new `Logger` for the same category whose records
carry those attributes:

```ts
const requestLog = log.with({ requestId: "abc" });

requestLog.info(ctx, "saved", { documentId: 7 }); // attributes: { requestId, documentId }
requestLog.with({ requestId: "def" }); // overrides the parent's requestId
```

- **Bound once** — the attributes are normalized and deeply frozen when `with` is called, so later
  changes to the object passed in do not reach the Logger. Redaction still runs when a record is
  emitted, over the whole record.
- **Detached and live** — the returned Logger is frozen and works detached from the object, so
  `const { info } = requestLog` is safe. It shares the parent's level configuration and emit
  settings, so a level change through `Logging.override` or `configure` reaches it.
- **No attributes** — `with({})` returns the same Logger.

`log.with(thunk)` binds attributes computed lazily:

```ts
const sessionLog = log.with(() => ({ user: currentUser().id }));

sessionLog.debug(ctx, "not written"); // below the level: the thunk does not run
sessionLog.info(ctx, "opened"); // first record with a sink: the thunk runs, the result is kept
sessionLog.info(ctx, "saved"); // reuses the kept result
```

- **At most once** — the thunk runs at the bound Logger's first record that passes the level check
  and has a sink; the result is normalized, deeply frozen and reused. If it throws, that record gets
  `{}` for the binding and the failure is not kept, so the next record runs the thunk again.
- **Children** — a Logger made by `with` on `sessionLog` carries the value when `sessionLog` has
  already evaluated it, as a fixed value. If `sessionLog` has not, the child holds its own cell and
  runs the thunk at its own first record, so parent and child can hold different values.
- **Order** — `with(thunk).with({ x })` lets the static `x` win over the same key from the thunk. A
  thunk always makes a new Logger, even though `with({})` returns the same one.
- **The first record decides** — a thunk that reads changing state captures its value at that first
  record for every later one. A value that follows each record belongs in a property of its
  `ExecutionContext`, not in a bound thunk.

**What the context supplies** — a record carries the properties of its `ExecutionContext` and of the
context's ancestors in `attributes`, never the Resource keys. Attributes merge from least to most
specific: context properties, then the Logger's bindings, then the call's own attributes, the more
specific layer winning a shared key. Each layer is normalized separately; the reporter merges its
events with the same helper.

Beside `attributes`, and never redacted, a record carries the context fields, typed `ContextFields`:
`execution_context` (`{ id, chain, entry_point }`, the chain joined by `,`), always present, and
`correlation_id`, `request_id`, `upstream_id`, `upstream_service` and `security_context`
(`{ id, principal_kind, principal_id }`) where the context has them. All are read when the record is
built, so nothing is lost across an `await`. A first argument that is not an `ExecutionContext`,
which only untyped code can pass, drops the record.

A record also has a top-level `downstream_request_id`, the ID a called server gave the HTTP request
the record describes. It comes from the attributes: a `downstream_request_id` among the merged
attributes that is a valid ID (1 to 128 of `A-Z a-z 0-9 . _ -`) is moved out of them. Like the
context fields it is never redacted, and no processor can change or remove it. Any other value stays
an attribute, redacted like the rest.

- **Cost** — the context is read on every record that passes the level check and has a sink. An
  attributes thunk, the clock and the emit settings likewise run once per record, after the level and
  sink checks.

**Hot path** — a disabled call makes the Logger allocate nothing and run nothing: no thunk, clock,
context read or emit settings read. A category with nothing configured resolves through one shared,
frozen level entry. What the caller writes is its own cost: an arrow function inline at a disabled
call site still allocates a closure, which the Logger cannot avoid. The free guard is
`enabled`:

```ts
if (log.enabled("debug")) {
  log.debug(ctx, "state", { snapshot: expensiveSnapshot() });
}
```

The test suite checks this in both runtimes (nothing runs for a disabled or sinkless call) and in
Node (heap growth of 1e5 disabled calls with one hoisted thunk stays under 256 KB).

**Sinks** — a `Sink` is an object with `write(record, resource, trail)`, where `resource` is the
`Resource` in force when the record was emitted and `trail`, typed `BreadcrumbTrail`, records a
breadcrumb into the trail of the context it was emitted under; that `(record, resource, trail)` arity
is part of the `vipengele.logger.provider.v2` protocol. `builder.addSink(sink)` adds one, and every sink receives
every record in the order added (`createTestSink` is the sink for asserting on them in a test, see
**The test sink** below):

```ts
const records: LogRecord[] = [];

Logging.configure((b) => b.addSink({ write: (record) => records.push(record) }));
```

- **Replacement** — `configure` replaces the sinks, never appends to those of an earlier call, and
  `Logging.reset()` drops them along with the overrides. A provider from `createProvider` owns its
  sinks alone and shares none with the default provider.
- **No sink** — with none configured, emit does nothing.
- **Clock** — `builder.clock(clock)` replaces the source of `time`; the default is `systemClock`
  from `@vipengele/ts-core-common`.
- **A throwing sink** never reaches the caller and never stops another sink from receiving the
  record. The default warn path reports each failing sink or processor once per configuration,
  through the warn target, which belongs to each copy of the package, like spec issues. The set of
  reported sources is cleared by `configure` and `Logging.reset()`, not by `override`; a sink added
  twice, or a processor shared by the global chain and a sink's chain, is reported once. The warn
  says whether a sink or a processor failed. A host that builds a provider with its own
  `onSinkError(error, source)` receives every failure, with the failing sink or processor as
  `source`, unless it also sets `sinkErrorsOncePerSource: true`.
- **Another record protocol** — a copy that finds a `vipengele.logger.provider.<version>` slot other
  than `v2` on `globalThis` warns once, the first time its default provider is resolved: sinks
  configured on one protocol do not receive the other's records.
- **A throwing clock or redaction policy** drops the record silently: no sink receives it, and the
  caller does not see the throw.
- **An async `write`** — a promise returned by `write` is neither awaited nor observed, so a
  rejecting async `write` is the sink's own to handle.

**Processors** — a `LogProcessor` is `(record: LogRecord) => LogRecord | null`: it returns the
record to pass on, the one it was handed or another, or `null` to drop it. `builder.addProcessor(p)`
runs ahead of every sink; `builder.addSink(sink, { processors: [p] })` runs ahead of that sink only,
after the global chain. Each chain runs in the order added, each processor on what the previous one
returned:

```ts
Logging.configure((b) =>
  b
    .addProcessor((record) => (record.category === "noisy" ? null : record))
    .addSink(consoleSink)
    .addSink(remoteSink, { processors: [redactionProcessor(strictPolicy)] }),
);
```

- **Fail closed** — a processor that throws, or returns neither a record nor `null`, drops the
  record. A global processor drops it for every sink; a per-sink processor drops it for that sink
  alone. The failure is reported like a sink's. A returned value that is not an object, lacks
  `time`, `level`, `category` or a string `message`, or carries an `error` link without a string
  `type` and `message`, counts as a failure.
- **Output is re-normalized** — a returned record is rebuilt from the `LogRecord` fields alone, so
  any other key is dropped. Its `attributes` and each error link's `data` go back through the
  attribute normalization, and its error chain is bounded by the same limits as a thrown error's:
  each link's `message` and `stack` are cut at 8192 characters, as for a thrown error, and its
  `type` and `code` are cut as well because a processor's strings are arbitrary, a link more than 5 links from
  the outermost one becomes a `"[Truncated]"` link, an `errors` array keeps 100 entries and
  summarises the rest in one `"[Truncated]"` entry, and an error link that recurs on its own chain
  becomes a `"[Circular]"` link. Links passed on from the record the processor was handed are kept
  as they are. The rebuilt copy is deeply frozen, so a sink only receives JSON-safe, bounded,
  frozen records and the processor's own objects stay unfrozen. The record `redactionProcessor`
  returns, redacted from the record it was handed, is already JSON-safe, bounded and deeply frozen,
  so only its `time`, `level`, `category` and `message` are checked and its `attributes` and error
  are kept without a second pass; a copy a processor makes of it is re-normalized like any other.
- **Validation** — `build()` throws `LoggingConfigError` for a processor that is not a function,
  `addSink` options that are not an object, or `processors` that is not an array.
- **The reporter's `ErrorEventProcessor`** — `./errors` exports `ErrorEventProcessor`, the same
  shape for an `ErrorEvent`: `(event: ErrorEvent) => ErrorEvent | null`, with `null` dropping the
  event. The reporter's drops are described under "Pipeline control" below.

**Redaction** — on by default, using the `secretKeys` preset from `@vipengele/ts-core-redaction`. A
policy is applied to `attributes` and to every link of the error chain, when the record is created
and before any sink sees it: to the `data` of an `Error` and to its `code`, read under the key
`code`, and to the fields of a structured thrown value that is not an `Error` (a plain object, an
array, a parsed API error body), whether it was thrown itself or reached through a `cause` or an
`errors` entry. A thrown string that opens with `{` or `[` once leading whitespace and a byte order
mark are skipped is parsed and redacted the same way. Such a value's JSON text is replaced whole by
`"[REDACTED: unparseable structured value]"` when it does not parse, as when it was cut at the
serialization length bound. `builder.redaction(policy)` replaces it and `builder.redaction(null)`
disables it. A policy that carries `detectors` (for example `valueDetectors`) also replaces matched
spans in the string values of `attributes` and of an error's `data` and structured fields. A
record's `message`, the `message` and `stack` of a real `Error`, and a thrown string that is not
JSON are not scanned: a secret interpolated into one of those is the caller's to keep out.

Built-in redaction is the first stage, ahead of every processor, so a processor sees a redacted
record. `redactionProcessor(policy = secretKeys)` is the opt-in extra for a different policy on one
sink: it redacts `attributes` and the error chain with that policy and does not scan `message`.

**The test sink** — `createTestSink()` returns a `Sink` that keeps every record and its `Resource`,
so a test asserts on logging without spying on `console`. `records` and `resources` are live arrays,
oldest first and aligned by index; `find(criteria)` returns a fresh array of the records that match
every field given, and `find({})` returns a copy of all of them:

```ts
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { Logging, createTestSink } from "@vipengele/ts-core-observability/logger";

const sink = createTestSink();
const provider = Logging.createProvider((builder) => builder.addLevels({ "*": "info" }).addSink(sink));

provider.logger("app.db.pool").info(ExecutionContext.root(), "connected", { host: "db1" });
provider.logger("app.http").info(ExecutionContext.root(), "listening", { port: 8080 });

const found = sink.find({ category: "app.db", attributes: { host: "db1" } });

expect(found).toHaveLength(1);
expect(found[0]?.message).toBe("connected");
```

- **`level`** matches exactly: `{ level: "warn" }` finds `warn` records only, not `error`.
- **`category`** is a case-sensitive prefix on a dot boundary: `app.db` matches `app.db` and
  `app.db.pool`, not `app.dbx`. An invalid category, `*` included, throws a `LoggingConfigError`.
- **`message`** is an exact match for a string; a `RegExp` is tested against the message, whatever
  its `g` or `y` flags.
- **`attributes`** is a shallow subset: each given key must be strictly equal to the record's value.
  A nested object or array never matches, because it is never the same reference.
- **`clear()`** empties `records` and `resources` in place, so a reference to either stays valid.
- **After redaction and processors** — the sink receives the record the built-in redaction and the
  processors ahead of it produced, so a secret-keyed value is redacted and `find` for its original
  value finds nothing under the default policy.

**Formatters and the console sink** — a `Formatter` is an object with `format(record, resource)`
that returns the arguments of one console call. It never picks the console method: the console sink
routes by level (`error` and `fatal` to `console.error`, `warn` to `console.warn`, `info` to
`console.info`, `trace` and `debug` to `console.debug`, never `console.trace`) and calls
`console[method](...formatter.format(record, resource))`.

```ts
import { createConsoleSink, Logging } from "@vipengele/ts-core-observability/logger";

Logging.configure((b) => b.addSink(createConsoleSink()));
```

`createConsoleSink({ formatter?, console?, source? })` returns a `Sink`:

- **Selection** — an explicit `formatter` always wins. Without one the runtime's capabilities pick:
  `consoleStyling` gives `browserFormatter`, else `ansiColour` gives `ansiFormatter`, else
  `jsonLinesFormatter`. Deno offers both capabilities and gets the browser formatter. `source`
  stands in for `globalThis` when the capabilities are read. The formatter is resolved once, when
  the sink is created.
- **Console** — `console` defaults to `globalThis.console`, read on every write. A `ConsoleLike`
  has `error`, `warn`, `info` and `debug`.
- **Failure** — a formatter that throws propagates out of `write` to the provider's `onSinkError`,
  as any sink's failure does.

To assert on records instead of printing them, use the test sink (**The test sink**, above).

The four formatters:

- **`jsonLinesFormatter`** — one JSON object per line, keyed `time`, `level`, `category`,
  `message`, `attributes`, `error` (absent without one), `trace_id` and `span_id` (absent without a
  trace; see **Trace correlation**), the context fields (`execution_context`, `correlation_id`,
  `request_id`, `upstream_id`, `upstream_service`, `security_context`, each absent when the record
  lacks it), `downstream_request_id` (absent without one) and `resource`. `time` stays the record's
  epoch milliseconds as a number, sub-millisecond fraction included.

  ```text
  {"time":1760000000123.456,"level":"info","category":"app.checkout","message":"order placed","attributes":{"orderId":"o-1"},"execution_context":{"id":"<id>","chain":"<root id>,<id>","entry_point":"place order"},"correlation_id":"<id>","resource":{"service.name":"checkout"}}
  ```

- **`ansiFormatter`** — one coloured line for a terminal: a dim UTC ISO 8601 time, the level in its
  colour, the category in bold, the message, the attributes as compact JSON, then the error with
  its stack and `cause` chain on the following lines.

  ```text
  2025-10-09T08:53:20.123Z INFO  app.checkout order placed {"orderId":"o-1"}
  ```

- **`plainFormatter`** — the line of `ansiFormatter` without escape codes, for output that does not
  render them, such as a file or a log collector. The console sink never picks it on its own.

  ```ts
  import { createConsoleSink, Logging, plainFormatter } from "@vipengele/ts-core-observability/logger";

  Logging.configure((b) => b.addSink(createConsoleSink({ formatter: plainFormatter })));
  ```

- **`browserFormatter`** — a `%c` format string for the time, level and category with a CSS
  argument for each, then the message, the attribute object and the serialized error as separate
  arguments, so DevTools can expand them.

  ```text
  %c2025-10-09T08:53:20.123Z %cINFO %capp.checkout, <css>, <css>, <css>, "order placed", { orderId: "o-1" }
  ```

A console reads the first string argument as a format string (`%s`, `%d`, `%c`, `%o`, ...), so user
text there is mangled or swallows the next argument. The built-in formatters return their text
behind `"%s"`, or escape `%` as `%%` in the format string they build. A `Formatter` of your own must
do the same and never hand a message, category or attribute value to the first argument unescaped.

### Configuration sources

A level spec reaches the logger from the defaults, from sources the builder adds, from live
overrides and from the `VPG_LOG` environment variable. Lowest first, a higher layer's level for a
category replacing a lower one's:

1. **Defaults** — `"*": "warn"`.
2. **Builder sources** — `addLevels`, `addSpec` and `addBrowserSources`, in the order added, a later
   source replacing an earlier one's entry for a category.
3. **Live overrides** — `Logging.override` and the console handle.
4. **`VPG_LOG`** — beats an override for the same category.

**`VPG_LOG`** — a level spec read from `process.env`:

```sh
VPG_LOG="*:warn,services:debug" node server.js
```

- **One lazy read** — each provider reads it once, on its first `configure`, `override` or `reset`
  or on the first level check of one of its Loggers, whichever comes first, never on import. The
  levels are published to the shared level table, so a module-scope Logger and every copy of the
  package see them with no `configure` call. A `createProvider` provider reads it too.
- **Bad entries** — an entry with a bad level or category is skipped and reported through the warn
  target, the warning naming `VPG_LOG`. A missing `process.env`, a non-string value or a throwing
  read means no spec. Nothing reaches the caller.
- **It stays** — `clearDefaults()` and `Logging.reset()` keep it; only `.ignoreEnvironment()` on the
  builder removes it, for as long as that configuration is in force. A later `configure` that does
  not call it restores the layer.

```ts
Logging.configure((b) => b.ignoreEnvironment().addLevels({ "*": "info" }));
```

**Policy modifiers** — a spec entry may follow its level with `;`-separated modifiers that set the
category's sampling and rate-limit rules (see [Sampling and rate limits](#sampling-and-rate-limits)):

```sh
VPG_LOG="*:warn,db:debug;sample=0.1;limit=20/60;upto=info"
```

- **`;sample=<rate>`** keeps that share of records, from 0 to 1. `sample=1` clears a sampling rule
  the category would otherwise inherit.
- **`;limit=<burst>/<perMinute>`** sets a token bucket. `limit=off` clears a rate limit the category
  would otherwise inherit.
- **`;upto=<level>`** names the highest level the entry's rules apply to, `info` unless given. An
  `upto` on an entry that sets neither `sample` nor `limit` is reported and ignored.
- **Bad modifiers** — a modifier that cannot be read is skipped and reported like any bad entry,
  naming its source, and the entry's level still applies. This holds for `addSpec`, `VPG_LOG` and the
  browser sources.
- **Layers** — rules are layered like levels (defaults, builder, overrides, `VPG_LOG`), each kind
  resolving by the longest matching prefix on its own. A key that sets only a level does not clear a
  rule it inherits.
- **Console handle** — it stays strict: a spec with any issue, a bad modifier included, throws
  `LoggingConfigError` and changes nothing. A spec entry replaces that category's whole override,
  level and rules, so an entry with no modifiers clears the rules an earlier call set for it. The
  `{ levels }` form and `Logging.override` are level-only and leave a category's rules alone;
  `handle(null)` clears both levels and rules. A stored spec keeps its modifiers.

**Browser sources** — `addBrowserSources(options?)` reads a level spec from `localStorage` and from
the URL, and does nothing outside a browser:

```ts
Logging.configure((b) => b.addBrowserSources().addSink(createConsoleSink()));
// https://example.test/app?log=services:trace
```

- **Options** — `BrowserSourcesOptions` is `{ urlParameter?, storageKey? }`, defaulting to `log` and
  `vipengele.log`. Each is a non-empty string; anything else makes `build()` throw
  `LoggingConfigError`.
- **Order** — storage is added before the URL, so the URL wins where both set a category.
- **Guarded reads** — a throwing access, a missing `location` or blocked storage means no source. An
  empty stored string counts as absent: no warning, nothing cleared.
- **Bad entries** — warned like any spec, each warning naming the URL parameter or the storage key.
- **An unreadable stored spec** — a non-empty stored string that holds no level is removed from
  storage, but only once the configuration built from it is in force: `build()` touches no storage
  and a rejected `configure` removes nothing. A bad URL parameter never removes good stored
  levels.

**Console handle** — `installConsole(name)` puts a function on `globalThis[name]` for changing
levels live from the browser console, and returns the function that removes it:

```ts
const uninstall = Logging.installConsole("logging");
// in the console:
logging("services:debug,*:warn"); // a spec string
logging({ levels: { services: "debug" } }); // a { levels } object
logging(null); // removes every override and the stored spec
logging(); // reports the levels in force
uninstall();
```

`LoggerProvider.installConsole(name)` does the same for a provider from `createProvider`.

- **Input** — `ConsoleHandleInput` is a spec string, `{ levels }`, `null` or nothing; the handle's
  type is `ConsoleHandle`. A spec or `{ levels }` is validated whole before anything is written: a
  skipped or repeated entry, or a spec that sets no level, throws `LoggingConfigError` and changes
  nothing. A valid one is merged into the overrides, as `override` sets them.
- **Persistence** — only when the build in force has browser sources, the change is merged into the
  spec stored under their storage key. It never writes the URL parameter. Blocked storage leaves
  the change in force for this page only, and the confirmation says so.
- **Confirmation** — every call writes one `info` record under the category
  `vipengele.logger.console`, whatever level governs that category, through the processors and
  sinks in force. It lists the levels in force, names every override `VPG_LOG` takes precedence
  over, and says whether the change was stored. With no sink in force the same line goes to the
  `warn` provider option; the default provider and a `createProvider` provider use the warn target,
  and a provider built without the option uses `console.warn`.
- **Name collision** — `LoggingConfigError` when `globalThis[name]` holds anything but `undefined`
  or a console handle. Installing the same name again replaces the earlier handle, and the
  returned function removes a handle only while it is still the one installed.
- **Another copy's provider** — `Logging.installConsole` throws `LoggingConfigError` when the
  default provider in the realm was created by a copy of the package that has no `installConsole`.

**Persistence caveat** — a spec the console handle stored comes back on the next load as a builder
source: below the overrides and below any source added after `addBrowserSources`. `Logging.reset()`
does not clear storage; `logging(null)` does.

**Types** — `BrowserSourcesOptions`, `BrowserSourcesSetting` (`{ storageKey }`, what
`LoggingSettings.browserSources` and `LoggingBuild.browserSources` hold, or `null` when the build
read no browser sources), `ConsoleHandle` and `ConsoleHandleInput` are exported. `LoggingBuild` also
carries `ignoreEnvironment`, and `LoggerProviderOptions` takes `environment()`, which reads the raw
`VPG_LOG` value (`Logging` supplies it from `process.env`; a provider built without it has no
environment layer), and `warn(message)`, the destination of a console handle's confirmation when
no sink is in force.

**What the logger does not have:** configuration files. Levels are set in code, with `configure`,
`override` and spec strings, and from `VPG_LOG` and the browser sources above.

### Sampling and rate limits

A category can sample its records and cap their rate, so a hot loop at `debug` cannot flood a sink.
Both checks run before the record is built: a dropped call runs no attributes thunk and reads
neither the context, the bindings nor the redaction policy.

```ts
Logging.configure((b) =>
  b
    .addLevels({ "*": "info", db: "debug" })
    .sample({ db: 0.1, "db.pool": { rate: 0.5, upTo: "debug" } }) // keep 10% of db records
    .rateLimit({ db: { burst: 20, perMinute: 60 }, "db.noisy": false }) // 20 at once, then 1 a second
    .random(() => 0.42) // the number a sampling rule draws against; Math.random unless set
    .addSink(createConsoleSink()),
);
```

- **Builder methods** — `sample(rules)` takes a category key (a Category or `*`) to a `SampleRule`:
  a rate from 0 to 1, or `{ rate, upTo? }`. `rateLimit(rules)` takes a key to a `RateLimitRule`:
  `{ burst, perMinute, upTo? }`, or `false` to clear an inherited rule. `random(source)` replaces
  `Math.random`. The same rules come from a spec string (`db:debug;sample=0.1;limit=20/60`). A rule
  governs a category by the longest dotted prefix, as a level does; `sample: 1` and `rateLimit:
  false` clear one. A bad rule given in code throws `LoggingConfigError` and leaves the builder
  unchanged.
- **Level exemption** — a rule covers `trace`, `debug` and `info`. `warn`, `error` and `fatal`
  always pass. `upTo` (or `upto=` in a spec) names another highest level, so `upTo: "error"` covers
  everything below `fatal`.
- **Order** — sampling first, then the rate limit. A sampled-out record takes no token and is not
  counted as dropped.
- **One bucket per rule** — a rate-limit rule owns one token bucket, shared by every category it
  governs: `db` at `20/60` caps `db`, `db.pool` and `db.query` together, not each. The bucket holds
  `burst` tokens and refills at `perMinute` a minute. Its state lives with the provider and survives
  `configure`, `override` and the console handle for as long as the rule's key and value are
  unchanged; changing the rule starts a full bucket.
- **Dropped count** — a record a rule's bucket rejects is counted against the rule. The next record
  the rule admits, whichever category it is under, carries `vipengele.logger.dropped: n`. The
  attribute is written after the call's attributes and the redaction policy, so it wins over a
  caller's attribute of the same name. The count resets once that record is built; a record whose
  build fails leaves it for the next one. Sampling drops are not counted.
- **Silent failures** — a throwing clock or `random` drops the record without a report, takes no
  token and is not counted. A call a rate limit covers reads the clock once, and that reading is the
  record's `time`.
- **Never limited** — the console handle's confirmation record is never sampled or limited.
  `Logger.enabled` reports the level alone, so an enabled call can still be dropped.
- **Older copies** — the default provider is shared by every copy of the package in a realm. A
  newer copy's `configure` against a default provider an older copy created hands its callback a
  builder without `sample` and `rateLimit`, and an older copy skips a spec entry that carries
  modifiers.

**Types** — `SampleRule`, `RateLimitRule` and `PolicyLayer` (what `ParsedSpec.policy` and
`LoggingBuild.policy` hold) are exported, with `PolicyLayers`, `SampleRules`, `RateLimitRules`,
`SampleSetting` and `RateLimitSetting`.

### Trace correlation

A record written under an `ExecutionContext` that holds a span carries it in a top-level `trace`
field:

```ts
interface LogTrace {
  readonly traceId: string; // 32 hex characters
  readonly spanId: string; // 16 hex characters
  readonly flags: number; // the span context's traceFlags
}
```

```ts
import { trace } from "@opentelemetry/api";

trace.getTracer("checkout").startActiveSpan("place order", (span) => {
  log.info(ctx.withSpan(span), "order placed"); // record.trace is the span's
  span.end();
});
```

- **Source** — the span the context holds (`ctx.withSpan(span)`) is the only source (ADR-0045).
  OpenTelemetry's registry is not read, so a span that is merely active is not seen. `./logger` and
  `./errors` never import `@opentelemetry/api`; any object with `spanContext()` is a span. Only
  [`./otel`](#otel) imports it, an optional peer at `^1.9`.
- **Absent** — with no span, all-zero ids (the no-op tracer's) or a span that throws, the record has
  no `trace` field and is still written. Nothing reaches `onSinkError`.
- **Not redacted** — `trace` holds identifiers of a fixed shape, not caller data, so the built-in
  redaction does not touch it.
- **Processors** — a `LogProcessor` cannot add, replace or strip `trace` or a context field: its
  output takes them from the record it was handed.
- **Formatters** — `jsonLinesFormatter` writes `trace_id` and `span_id` after `error`, and omits both
  without a trace; the flags are not written. `ansiFormatter`, `plainFormatter`,
  `browserFormatter` and `createTestSink` show nothing of the trace; the test sink keeps the record, so
  `sink.records[0]?.trace` is there to assert on.

```text
{"time":1760000000123.456,"level":"info","category":"app.checkout","message":"order placed","attributes":{},"trace_id":"0af7651916cd43dd8448eb211c80319c","span_id":"b7ad6b7169203331","execution_context":{"id":"<id>","chain":"<root id>,<id>","entry_point":"place order"},"resource":{}}
```

An Error Event carries the span its capture's context holds as `trace`, typed `LogTrace`, under the
same rules: processors and `beforeSend` cannot change it. A record reported through the reporter's
logger sink keeps its own `trace` (see [Logger integration](#logger-integration)).

`LogTrace` is exported from `./logger`.

### OTLP export

`createOtlpLogSink` is a `Sink` that batches records and exports them to an OpenTelemetry collector
as OTLP/HTTP JSON (`/v1/logs`), retrying transient failures:

```ts
import { createOtlpLogSink, Logging } from "@vipengele/ts-core-observability/logger";

const otlp = createOtlpLogSink({
  url: "https://collector.example.com/v1/logs",
  headers: () => ({ authorization: `Bearer ${readToken()}` }),
  onDrop: (reason, count) => metrics.increment(`log.drop.${reason}`, count),
});

Logging.configure((b) => b.addSink(otlp));

// Before a Node process exits:
await otlp.close();
```

`write` returns at once and never throws. The sink is an `OtlpLogSink`, a `Sink` with `flush` and
`close` added; the `Sink` interface and the provider are unchanged (ADR-0022).

- **Options** — `url` is required and must be an absolute `http:` or `https:` URL. `headers` is a
  record, or a function read once per batch; `content-type: application/json` is always sent. `fetch`
  defaults to `globalThis.fetch`, `clock` and `scheduler` to the system ones, and `lifecycle` to the
  `pagehide` and `visibilitychange` targets found on `globalThis`. `limits` overrides the defaults
  below. A bad `url` or limit throws `LoggingConfigError`.
- **Defaults** — a queue of 2048 records, batches of 512, a batch sent every 5 s, 5 attempts with
  full-jitter exponential backoff from 1 s to 30 s, 10 s per attempt and 2 s for `flush`. One export
  is in flight at a time.
- **Retry** — a network error, a timeout, and a 429, 502, 503 or 504 response are retried, and a
  `Retry-After` header (seconds or an HTTP date) sets the wait. Any other response drops the batch.
- **Drops** — `onDrop(reason, count)` reports records that never reached the collector, and a throw
  from it is swallowed. `queue-full`: the queue held `maxQueueSize` records. `rejected`: the
  collector refused the batch with a non-retryable status, or the batch could not be sent at all
  because `encode` or the `headers` function threw, or `fetch` threw synchronously; an encode or
  `headers` throw during the unload drain drops every entry the same way. `retries-exhausted`: every
  attempt failed. `closed`: `close` ended with records still unsent. `unload-budget`: records did
  not fit the unload request.
- **Flush and close** — `flush(timeoutMs?)` cuts any backoff short, exports what is buffered and
  resolves `true` once it is delivered or dropped, `false` when the timeout elapses first. `close`
  flushes, drops what is left as `closed`, and turns every later `write` into a no-op. Neither
  rejects. The sink installs no exit hook, so a Node host awaits `close()` before it exits.
- **Page unload** — on `pagehide`, or `visibilitychange` to `hidden`, the sink sends the largest
  oldest prefix of its queue that fits 64 KiB as one `keepalive` `fetch` with the configured
  headers. The rest is dropped as `unload-budget`.
- **Offline queue** — `offline: true`, or `offline: { maxEntries?, maxBytes?, indexedDB? }`, saves
  a batch the sink gives up on (`retries-exhausted`, `unload-budget` or `closed`) in IndexedDB as its
  encoded request body, and replays the saved bodies oldest first, one request at a time, when the
  sink is created and whenever the window reports `online`. A network error while
  `navigator.onLine` is `false` ends the batch at once, with no further attempt. The queue holds at
  most `maxEntries` bodies (30) and `maxBytes` UTF-8 bytes (1 MiB) across everything sharing the
  `vipengele-otlp-offline` database, and keeps the oldest: a batch that would pass either bound is
  refused and reported as `offline-full`. `indexedDB` defaults to `globalThis.indexedDB`; with none,
  or when the open fails, nothing is saved and the drop is reported as it is without the option.
  Delivery is at least once: a body sent but not yet deleted is sent again by the next replay. The
  save on `pagehide` is best effort, since the browser may end the page before the write
  completes. With the option on, a drop is reported after the save's outcome rather than
  synchronously, and `flush` and `close` also wait for pending saves, resolving `false` if they
  outlast the timeout; a `close` that resolves `false` still closes the database once those saves
  finish. `lifecycle: {}` watches no window, so it also turns off the `online`
  replay. With the option off, no database is opened. An invalid `maxEntries` or `maxBytes` throws
  `LoggingConfigError`.
- **No `sendBeacon`** — a beacon cannot set request headers, so an authenticated collector would
  refuse it, and a cross-origin beacon with an `application/json` body is blocked by the browser.
  A `keepalive` fetch carries headers and the same budget.
- **Mapping** — a record becomes an OTLP log record by the mapping of ADR-0007: severity (the
  `severityText` is the upper-case level name, such as `"ERROR"`), the attributes, the error chain, the context fields and `downstream_request_id` as attributes under their own names, and `trace` as the trace and span ids. Records group by Resource, then
  by category, which becomes the instrumentation scope.

### Batching

`createBatchingSink` wraps a destination and hands it records in batches, so a target that can take
many records at once (an HTTP endpoint, a file append) pays one call per batch:

```ts
import { type BatchEntry, createBatchingSink, Logging } from "@vipengele/ts-core-observability/logger";

const batching = createBatchingSink(
  {
    async writeBatch(entries: readonly BatchEntry[]) {
      await archive.append(entries.map(({ record, resource }) => ({ ...record, resource })));
    },
  },
  {
    limits: { maxBatchSize: 200, scheduleDelayMs: 2000 },
    onDrop: (reason, count, error) => metrics.increment(`log.drop.${reason}`, count),
  },
);

Logging.configure((b) => b.addSink(batching));

// Before a Node process exits:
await batching.close();
```

`write` returns at once and never throws. The sink is a `BatchingSink`, a `Sink` with `flush` and
`close` added; the `Sink` interface and the provider are unchanged (ADR-0023). A bad option throws
`LoggingConfigError`.

- **Wrapping a `BatchSink`** — a `BatchSink` is `{ writeBatch(entries) }`, returning `void` or a
  `Promise`. Each `BatchEntry` is `{ record, resource, trail }` and carries the Resource and the
  breadcrumb trail its record was written with, which can differ from entry to entry. One batch is in flight at a time: a returned
  Promise is awaited before the next batch starts. When the inner has `writeBatch` it is used, even
  if it also has `write`.
- **Wrapping a plain `Sink`** — its `write` is called for each record of a batch, in order. A record
  whose `write` throws is dropped alone as `failed` (count 1) and the rest of the batch continues.
- **When a batch is handed on** — once `maxBatchSize` records are buffered, once `scheduleDelayMs`
  has passed since the buffer stopped being empty, on `flush` and `close`, and on page hide. No timer
  runs while the buffer is empty, so an idle Node process is never kept alive.
- **Options** — `limits`, `onDrop`, `scheduler` (the interval timer and the flush deadline, the
  system scheduler by default), `lifecycle` and `flushOnExit`, each described here. `limits`
  overrides the defaults below; the sizes are integers of at least 1 and the delay is positive and
  finite.

| `limits` key | Default | Meaning |
|--------------|---------|---------|
| `maxQueueSize` | 2048 | Records buffered before a new one is dropped as `queue-full` |
| `maxBatchSize` | 512 | Records per batch; a full buffer starts a batch at once |
| `scheduleDelayMs` | 5000 | How long a non-empty buffer waits before a batch starts |

- **Drops** — `onDrop(reason, count, error?)` reports records that never reached the inner, and a
  throw from it is swallowed. `queue-full`: a write arrived with the buffer full, and the new record
  is dropped. `failed`: `writeBatch` threw or rejected, with the batch size as `count` and the error
  as `error`; a plain Sink's throw counts 1. `closed`: a write after `close`, or records still
  buffered when `close` timed out. The type is `BatchDropReason`, and the limits are
  `BatchingSinkLimits`.
- **No retry** — a failed batch is dropped. Retry belongs to the destination.
- **Flush and close** — `flush(timeoutMs?)` hands on everything buffered and resolves `true` once
  it all settled, `false` when the timeout elapses first; the timeout defaults to 2 s. `close`
  flushes, drops what is left as `closed`, and turns every later `write` into a drop. It is
  idempotent. Neither rejects.
- **Page hide** — on by default: on `pagehide`, or `visibilitychange` to `hidden`, the whole buffer
  goes to the inner at once, without waiting for a batch in flight, because a hidden page may never
  run another task. `lifecycle` takes the targets to watch in place of those found on `globalThis`,
  and `lifecycle: {}` turns the watch off. An asynchronous inner may therefore see batches out of
  order across a page hide. No byte budget is applied; a destination that sends over the network owns
  its own `keepalive` budget.
- **Process exit** — `flushOnExit: true` adds one process `exit` listener that hands the buffer to
  the inner once, synchronously. It defaults to `false`, is ignored without a message in a browser,
  and is removed by `close`. An `exit` listener cannot await, so only a synchronous `writeBatch`
  completes inside it, and entries already in an asynchronous batch in flight get no further
  handling.
- **An asynchronous destination** — it needs `await batching.close()` before the process exits,
  since the `exit` listener cannot wait for it.
- **The inner's lifecycle** — the wrapper never calls the inner's `flush` or `close`. The application
  that created the inner flushes and closes it, after `await batching.close()`.

The names `BatchSink`, `BatchEntry`, `BatchingSink`, `BatchingSinkOptions`, `BatchingSinkLimits` and
`BatchDropReason` are exported from `./logger` as types.

## `./errors`

`createReporter` builds a `Reporter` from a builder, starting from the defaults — no transport,
`systemClock` from `@vipengele/ts-core-common` as the clock (the `Clock` type is exported from
`./errors`, to name what `builder.clock()` takes) — and a `configure` callback that adds to them:

```ts
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { createConsoleTransport, createReporter } from "@vipengele/ts-core-observability/errors";

const reporter = createReporter((builder) => builder.transport(createConsoleTransport()));

const ctx = ExecutionContext.root().newUnitOfWork("checkout");

try {
  riskyThing();
} catch (error) {
  reporter.captureException(ctx, error, { attributes: { userId: 42 } });
}

reporter.captureMessage(ctx, "checkout started", "info");
```

Both capture methods, `captureException(context, error, options?)` and
`captureMessage(context, message, level?)`, take an `ExecutionContext` first; work with none of its
own passes `ExecutionContext.root()`. `options` is `CaptureOptions`, `{ attributes?, level? }`.

Every capture method turns its argument into an `ErrorEvent` — one normalized shape for a caught
error and its whole `cause`/`errors` chain, or a plain message — and hands it to the reporter's
transport. No capture method throws, and each returns the event's `id` whether or not the event
was delivered.

**The Transport contract** (ADR-0010) — where an Error Event goes once captured:

```ts
interface Transport {
  send(event: ErrorEvent, resource: Resource): void;
  flush(timeoutMs?: number): Promise<boolean>;
  close(timeoutMs?: number): Promise<boolean>;
}
```

`send` is fire-and-forget: it returns at once and never throws, and the reporter never awaits it —
batching, retry and the decision to drop an event it cannot deliver belong to the transport. `resource` is the `Resource` read
from `Scope.resource()` once per event at capture, before any stage runs, frozen, with every key
present; the same `Resource` the environment gate read is the one `send` receives. `flush` resolves `true` once
everything accepted so far is delivered or dropped, `false` if `timeoutMs` elapses first; `close`
flushes, then turns every later `send` into a no-op.

**Four built-in transports:**

- `createConsoleTransport(options?)` writes each event to `console` (or `options.console`, for a
  test double): `error` and `fatal` go to `console.error`, `warn` to `console.warn`, `info` to
  `console.info`, and `trace` and `debug` to `console.debug`.
- `createHttpTransport(options)` POSTs events as JSON in batches; see [HTTP transport](#http-transport).
- `createOtlpTransport(options)` exports events to an OpenTelemetry collector as OTLP log records; see
  [OTLP transport](#otlp-transport).
- `createTestTransport()` records every sent event on its `events` array, and the `Resource` it was
  sent with on `resources` at the same index, instead of delivering it anywhere, for asserting what a
  reporter sent without a network or a console. Its `clear()` empties both without affecting
  whether the transport is closed. `createConsoleTransport` does not print the Resource.

**No transport configured** — the reporter still normalizes and returns an event `id` for every
capture, but the event reaches nowhere: it is dropped once the pipeline runs. `flush` and `close`
resolve `true` in that case, since there is nothing to wait on.

**An unknown level** — a `CaptureOptions.level` or `captureMessage` level that is not one of the six
`Level` values (or is absent) becomes `"error"`.

### HTTP transport

`createHttpTransport` delivers events to an endpoint as batched JSON, retrying what can be retried
and bounding what it holds (ADR-0040):

```ts
import { createHttpTransport, createReporter } from "@vipengele/ts-core-observability/errors";

const transport = createHttpTransport({
  url: "https://errors.example.com/ingest",
  headers: () => ({ authorization: `Bearer ${readToken()}` }),
  onDrop: (events, reason) => console.warn(`dropped ${events.length} event(s): ${reason}`),
});
const reporter = createReporter((builder) => builder.transport(transport));

// Before a CLI or serverless handler returns:
await transport.close(2000);
```

| Option | Meaning | Default |
|--------|---------|---------|
| `url` | Absolute endpoint, a string or `URL` (required) | none |
| `headers` | A record, or a function (sync or async) called before every request | none |
| `fetch` | The `fetch` to send with, read from `globalThis` at send time | `globalThis.fetch` |
| `maxQueueEvents` | Events the queue holds | `100` |
| `maxQueueBytes` | Estimated bytes the queue holds | `1_048_576` |
| `maxBatchEvents` | Events per request | `20` |
| `maxBatchBytes` | Bytes per request body, and the most one event's estimated size may measure | `65_536` |
| `lingerMs` | How long a non-full batch waits for more events, `0` to `2147483647` | `1000` |
| `maxAttempts` | Delivery attempts per batch, the first included | `5` |
| `maxDelayMs` | Cap on both a backoff wait and a `Retry-After` wait | `30_000` |
| `requestTimeoutMs` | How long one attempt (resolving `headers`, then `fetch`) may run before it is aborted and retried | `10_000` |
| `serialize` | `(events, resource) => string`, builds the body | JSON envelope |
| `contentType` | The `Content-Type` of the body | `application/json` |
| `lifecycle` | `{ window?, document? }`, the targets the unload drain listens on (`window` fires `pagehide`, `document` fires `visibilitychange`); `{}` watches none | detected on `globalThis` |
| `offline` | `true` or `{ maxEntries?, maxBytes?, indexedDB? }`, saves undelivered batches in IndexedDB; see the offline queue below | off |
| `onDrop` | `(events, reason) => void`, called for events given up on | warn once per reason |
| `console` | Where the default warning goes | `globalThis.console` |
| `clock`, `scheduler`, `random` | Time source for `Retry-After` dates, timer for linger, backoff and `requestTimeoutMs`, jitter source | system clock, system scheduler, `Math.random` |

A bad value throws `HttpTransportConfigError` (code `observability.errors.http-transport.config`,
checked with `isHttpTransportConfigError`) when the transport is created. `send` never throws.

- **Wire format** — the body is `{"resource": {...}, "events": [...]}` as `application/json`. `resource`
  holds the Resource keys that have a value. A batch never mixes Resources: events whose Resources
  differ go in separate requests. `serialize` and `contentType` replace the body and its type.
- **Byte bounds** — the queue measures an event as the UTF-8 length of its JSON. An event whose
  estimated size exceeds `maxBatchBytes` is dropped as `"too-large"` by `send`, never entering the
  queue. The request step measures the real serialized body; one over `maxBatchBytes` is split in
  half and each half sent, and a lone event whose real body is still over is dropped as
  `"too-large"` then.
- **Retry rules** — a 2xx is delivered. A network error, 408, 429, 5xx or an attempt still
  unanswered after `requestTimeoutMs` is retried up to `maxAttempts`, waiting an exponential backoff
  from 1 s with full jitter, capped at `maxDelayMs`. A timed-out attempt's `fetch` is aborted, and a
  `headers` promise that never settles is abandoned. A `Retry-After` header, in seconds or as an
  HTTP-date, sets the wait instead, also capped at `maxDelayMs`. Any other status, a 3xx that
  `fetch` did not follow included, is rejected and not retried.
- **One request at a time** — a backoff or `Retry-After` wait holds back every batch behind it, and
  so does an attempt in progress, for at most `requestTimeoutMs`. A `headers` function that throws,
  rejects or never settles is a retryable failure; one that always fails pauses the queue for the
  whole of each batch's retries.
- **Drops** — `onDrop(events, reason)` receives `"queue-full"`, `"too-large"`,
  `"retries-exhausted"`, `"rejected"`, `"unsendable"` (no `fetch`, or a throwing `serialize`),
  `"closed"`, `"unload-budget"` or, with `offline`, `"offline-full"`. `DropReason` includes
  `"offline-full"` and `"unload-budget"`, so an exhaustive `switch` over it stops compiling until it
  handles those cases. Without `onDrop`, the transport warns once per reason. A throwing `onDrop` is ignored.
- **`flush(timeoutMs?)`** — cuts a pending linger short but waits out a backoff. It resolves `true`
  once the events accepted before the call are delivered or dropped, `false` if `timeoutMs` elapses
  first; later sends are not waited on.
- **`close(timeoutMs?)`** — stops accepting events at once, flushes with `timeoutMs`, then aborts the
  request in flight and drops what is still queued or in flight as `"closed"`. Part of a batch split
  for size that was delivered or dropped before the abort keeps that outcome. It resolves to the
  flush result. A second call returns the same promise.
- **Offline queue** — `offline: true`, or `offline: { maxEntries?, maxBytes?, indexedDB? }`, saves a
  batch the transport gives up on as `"retries-exhausted"` or `"closed"` in IndexedDB as the exact
  request body (the bytes sent, or, for a closed batch, the body the same `serialize` and size split
  would send), and replays the saved bodies oldest first, one request at a time, when the transport is
  created and whenever the window reports `online`. A replay uses the transport's own status rules
  (2xx deletes the body, 408, 429 and 5xx keep it, any other status rejects it), `contentType` and
  `headers`. A network error or timeout while `navigator.onLine` is `false` ends the batch at once,
  with no further attempt. The queue holds at most `maxEntries` bodies (30) and `maxBytes` UTF-8 bytes
  (1 MiB) across everything sharing the `vipengele-otlp-offline` database, under the key
  `${url}|http-errors`, and keeps the oldest: a batch that would pass either bound is refused and
  reported to `onDrop` as `"offline-full"`. `indexedDB` defaults to `globalThis.indexedDB`; with none,
  or when the open fails, nothing is saved and the drop is reported as it is without the option.
  Delivery is at least once: a body sent but not yet deleted is sent again by the next replay. A batch
  that is saved is not reported; one whose save fails is reported with its events and its original
  reason. With the option on, a drop is reported after the save's outcome rather than synchronously,
  and `flush` and `close` also wait for pending saves, resolving `false` if they outlast the timeout;
  `close` closes the database once they finish. A saved body the endpoint rejects on replay reaches
  `onDrop` as `"rejected"` with an empty events array, since a custom `serialize` makes the body
  impossible to decode back into events. `"queue-full"`, `"too-large"`, `"rejected"` and
  `"unsendable"` are never saved. An invalid `maxEntries` or `maxBytes` throws
  `HttpTransportConfigError`.
- **Unload delivery** — on `pagehide`, or `visibilitychange` to `"hidden"`, at the `lifecycle`
  targets (detected on `globalThis` by default), the request in flight is aborted and the oldest
  events, in flight then queued, go out as one `fetch` with `keepalive: true`, carrying the
  configured `headers` and `contentType`. Its outcome is not reported. There is no `sendBeacon`: a
  beacon cannot set headers, and a cross-origin `application/json` beacon is blocked. The request
  carries the leading run of events that share the oldest event's Resource, since the serializer
  takes one Resource per body, cut to `maxBatchEvents` and to the largest prefix whose body fits
  both `maxBatchBytes` and the 64 KiB `keepalive` budget. The rest is saved through the `offline`
  queue as `"unload-budget"` when `offline` is on, and otherwise reaches `onDrop` as
  `"unload-budget"`. Events the request cannot be built for, because `serialize` throws on them,
  there is no `fetch` or `headers` throws, are dropped as `"unsendable"`; an async `headers`
  function delays the request until its promise resolves. The 64 KiB budget belongs to this
  transport alone: an OTLP sink or transport in the same document draws on the browser's budget by
  itself, so the browser may refuse whichever request comes second. The transport keeps working for
  a page that comes back, and `close` removes both listeners once its flush is over. `lifecycle: {}`
  watches nothing and also stops the offline `online` replay.
- **Exit** — the transport registers no exit hook and does not `unref` its timers, which keep a Node
  process alive. A CLI or serverless handler awaits `close()` before it exits. After a 429 with a
  long `Retry-After`, `globalHandlers`' `flush(2000)` resolves `false`, since the wait is not cut
  short.

### OTLP transport

`createOtlpTransport` is a `Transport` that batches Error Events and exports them to an
OpenTelemetry collector as OTLP/HTTP JSON log records (`/v1/logs`), retrying transient failures. It
runs on the same delivery core and encoder as the logger's `createOtlpLogSink` (ADR-0022), so a
collector receives exceptions and logs on one endpoint:

```ts
import { createOtlpTransport, createReporter } from "@vipengele/ts-core-observability/errors";

const otlp = createOtlpTransport({
  url: "https://collector.example.com/v1/logs",
  headers: () => ({ authorization: `Bearer ${readToken()}` }),
  onDrop: (reason, count) => metrics.increment(`error.drop.${reason}`, count),
});

const reporter = createReporter((builder) => builder.transport(otlp));

// Before a Node process exits:
await reporter.close();
```

`send` returns at once and never throws. The transport installs no exit hook: `reporter.close()`
drains it, and so does `globalHandlers` under an `"exit"` policy, which waits up to its own
`flushTimeoutMs` (2000 ms by default) for the transport to flush before exiting; see
[Global handlers](#global-handlers).

- **Options** — the same as the log sink's: `url`, `headers`, `fetch`, `clock`, `scheduler`,
  `lifecycle`, `limits`, `offline` and `onDrop`, with the same defaults, retry rules, drop reasons,
  flush and close behaviour, and page-unload `keepalive` request; see [OTLP export](#otlp-export).
  `clock` stamps each event's observed time. A bad `url`, limit or `offline` bound throws
  `ReporterConfigError`.
- **Offline queue** — `offline` saves undelivered batches in IndexedDB and replays them, exactly as
  the log sink's does (see [OTLP export](#otlp-export)): defaults of 30 bodies and 1 MiB, the
  oldest kept, `offline-full` for a refused batch, at-least-once delivery, a best-effort save on
  `pagehide`, drops reported after the save's outcome, and `lifecycle: {}` turning off the
  `online` replay. Its bodies are saved under the transport's own key, so the transport replays
  only error batches.
- **Mapping** — an Error Event becomes one OTLP log record under the instrumentation scope
  `@vipengele/ts-core-observability/errors`, grouped by Resource:
  - `time` is `timeUnixNano`, the moment the transport received the event is
    `observedTimeUnixNano`, `level` is the severity (`severityText` is the upper-case level name, such as `"ERROR"`),
    and `trace` is `traceId`, `spanId` and `flags`.
  - The body is the captured message; otherwise the outermost exception's message, or its type when
    the message is empty.
  - `id` is `log.record.uid`. The outermost exception is `exception.type` and `exception.message`,
    and the whole `cause`/`errors` chain is `exception.stacktrace`, its links marked `Caused by:` and
    `Suppressed:`.
  - An event carrying an `exception` has `eventName` `"exception"`; a captured message has none.
  - `mechanism` is `vipengele.mechanism.handled`, `vipengele.mechanism.source` and, when present,
    `vipengele.mechanism.data`; `fingerprint`, when present, is `vipengele.fingerprint`, a string
    array.
  - `breadcrumbs`, when the event carries any, is `vipengele.breadcrumbs`, an array of kvlists
    (`time`, `message`, `category`, `level`, `data`; a field the crumb lacks is omitted), oldest first.
  - The context fields are attributes under their own names, `execution_context` and
    `security_context` as kvlists.
  - The event's own attributes come first. A key the encoder writes wins over an event attribute of
    the same name.
- **Not mapped** — the parsed stack frames are not sent as structure; the stacktrace text carries
  them. A chain link's fields beyond type, message and stack, such as `code`, are not sent.
- **Two keepalive requests** — the 64 KiB keepalive budget is per document. A page that uses both
  the log sink and this transport sends two requests on unload, and the browser may refuse the
  second.

### Pipeline control

A drop has one of two owners (ADR-0020). A delivery drop, a full queue or exhausted retries, belongs
to the Transport. A policy drop, whether the event should be reported at all, belongs to the
Reporter, and the builder configures it. Every capture runs these stages in order:

1. the `enabledEnvironments` gate
2. `sampleRate`
3. normalize
4. `ignoreErrors`
5. enrich (context properties and fields, `trace` and the breadcrumb trail)
6. redaction
7. processors
8. `beforeSend`
9. deduplication
10. rate limit
11. transport (`send(event, resource)`)

Every drop, at any stage, still returns the event's `id`, and no capture method throws. A dropped
event never blocks the `"exit"` sequence of a global handler.

```ts
type ErrorEventProcessor = (event: ErrorEvent) => ErrorEvent | null;
```

| Builder method | Default | Effect |
| --- | --- | --- |
| `addProcessor(processor: ErrorEventProcessor)` | none | Appends a processor, run in the order added. |
| `beforeSend(hook: ErrorEventProcessor)` | none | Sets the one hook that runs after every processor; a later call replaces it. |
| `sampleRate(rate: number)` | `1` | Keeps an event when `random() < rate`; `rate` is from 0 to 1. Runs before normalization. |
| `random(source: () => number)` | `Math.random` | The number each event is sampled with, in `[0, 1)`. |
| `ignoreErrors(patterns: readonly (string \| RegExp)[])` | `[]` | Drops an event a pattern matches. |
| `dedupe(enabled: boolean)` | `true` | Drops an event that repeats the last one that passed. |
| `rateLimit(limit: false \| RateLimitOptions)` | `{ burst: 60, perMinute: 60 }` | A token bucket; `false` turns it off. |
| `maxBreadcrumbs(n: number)` | `100` | The most breadcrumbs an event carries, 0 to 100; the newest are kept. |
| `beforeBreadcrumb(hook: (crumb: Breadcrumb) => Breadcrumb \| null)` | none | Maps each breadcrumb at attach time; `null` drops it. See [Execution contexts and breadcrumbs](#execution-contexts-and-breadcrumbs). |

`RateLimitOptions` is `{ burst: number; perMinute: number }`: `burst` a finite number of at least 1, since a bucket holding less than one token never lets an event pass, and `perMinute` a positive finite number. An invalid
argument throws `ReporterConfigError` and leaves the builder unchanged.

- **Processors and `beforeSend`** — each returns the event to pass on, or `null` to drop it; one that
  throws drops the event silently. `addProcessor` appends, so processors accumulate, while
  `beforeSend` replaces, so there is one hook, and it runs after every processor. Redaction runs
  first, so both see redacted data.
- **`ignoreErrors` matching** — a string matches as a substring and a `RegExp` is tested as it is,
  with `lastIndex` reset to 0 first. A pattern is tried against the top exception's
  `"<type>: <message>"` and against its message alone; for `captureMessage` it is tried against the
  message text. It runs after normalization and before redaction.
- **Deduplication key** — an event is compared only with the last event that passed deduplication,
  with no time window. Two events are identical when their fingerprints are equal, or when their
  message, top exception type and message, and stack frames are equal. Attributes are not part of
  the key, so the same error raised for two users collapses to one event, and two identical
  `captureMessage` calls collapse too. Deduplication runs after the processors, so one that rewrites
  the message changes the key.
- **Unhandled events** — an event whose `mechanism.handled` is `false` skips deduplication and the
  rate limit and takes no token, so a burst of handled errors never drops the
  `uncaughtException` report that follows. It still passes the gate, sampling, `ignoreErrors`, the
  processors and `beforeSend`.
- **The rate limit protects the backend, not the client** — an event that finds the bucket empty is
  dropped, but only after it has paid for normalization, enrichment, redaction, the processors and
  `beforeSend`. The bucket refills lazily from each event's `time`; there is no timer.

To deliver every handled event, call `dedupe(false)` and `rateLimit(false)`.

### Execution contexts and breadcrumbs

An Error Event's `attributes` carry the properties of the capture's `ExecutionContext` and of its
ancestors beneath the call's own attributes, which win on a shared key. Each side is normalized
separately and bounded by the reporter's limits (`maxBreadth`, 100 entries by default). The event
also carries the context fields a Log Record does (`execution_context`, `correlation_id`,
`request_id`, `upstream_id`, `upstream_service`, `security_context`) beside `attributes`, never
redacted; no processor and no `beforeSend` can remove or change them. The Resource (see Release,
environment and runtime context for its keys) is not copied into events; a `Transport` receives it as
the second argument of `send`.

```ts
import { contextKey, ExecutionContext, userPrincipal } from "@vipengele/ts-core-common/execution-context";

const region = contextKey<string>("region");
const orderId = contextKey<string>("order_id");

const request = ExecutionContext.root().newUnitOfWork("POST /checkout");
request.authenticate(userPrincipal("u-42")); // security_context.principal_id
request.set(region, "eu-west");

const payment = request.child("payment");
payment.set(orderId, "o-9");
reporter.captureException(payment, error, { attributes: { amount: 7 } });
// attributes: { region, order_id, amount }
```

`./errors` re-exports `Scope` (`resource`, `setResource`) and the `Resource`, `Breadcrumb` and
`ContextFields` types. The event has no `tags`, `user` or `contexts` field.

**Breadcrumbs** — `context.addBreadcrumb({ message, category?, level?, data?, time? })` records one
step into the trail of the context's Unit of Work. `child` shares its parent's trail, which keeps the
newest 100 entries. `newUnitOfWork` and `continueFrom` begin a fresh one, except in a browser page or
web worker, where every context shares one. `data` is normalized and the entry frozen when it is
recorded, and `time` (epoch milliseconds) defaults to the system clock. The call never throws: an
input without a string `message` is dropped.
[Automatic breadcrumbs](#automatic-breadcrumbs) records console, `fetch`, `XMLHttpRequest`, navigation and
click crumbs without a call to `addBreadcrumb`, the first three by default only in a browser page or a
worker; it redacts their URLs when it records them, and leaves
console messages and click selectors to the redaction stage, like any other crumb.

```ts
const request = ExecutionContext.root().newUnitOfWork("POST /checkout");

request.addBreadcrumb({ message: "cart loaded", category: "checkout", data: { items: 3 } });
reporter.captureException(request, error); // event.breadcrumbs: [{ time, message: "cart loaded", ... }]
```

- **`event.breadcrumbs`** — set in the enrich stage, for every capture including one that comes from
  `reporter.loggerSink()`: the trail of the capture's context, oldest first. With an empty trail the
  field is absent. The trail is only read, never cleared.
- **`builder.maxBreadcrumbs(n)`** — the most breadcrumbs an event carries, an integer from 0 to 100
  (default 100). The newest `n` are kept; `0` attaches none. Anything else throws
  `ReporterConfigError`.
- **`builder.beforeBreadcrumb(hook)`** — `(crumb: Breadcrumb) => Breadcrumb | null`, called for each
  crumb of the trail, oldest first, on a copy, before the newest `maxBreadcrumbs` are sliced. It
  returns the crumb to keep, possibly changed, or `null` to drop it. A hook that throws, or returns
  anything that is not an object or `null`, drops that crumb. A later call replaces the hook.
- **Redaction** — the redaction stage applies the policy to each crumb's `data` and `message`, so value detectors scan the message. Its
  `category` and `level` are not scanned. Processors and `beforeSend` see the redacted trail, and
  deduplication ignores it. A crumb's `data` is cut to the reporter's `limits` as the event's
  attributes are.
- A context's entry point is not a breadcrumb.

**Redaction** — on by default, using the `secretKeys` preset from `@vipengele/ts-core-redaction`. A
stage after enrichment and before the processors applies the policy to the merged `attributes`, to
`mechanism.data` and to every link of the exception chain (`code`, `data`, and the JSON `message`
of a synthetic link), as the logger does for a record. The event's `message`, and each link's `stack`
and `frames`, are not scanned. A Transport receives an event that is already redacted.
`builder.redaction(policy)` replaces the policy and `builder.redaction(null)` disables redaction:

```ts
const reporter = createReporter((builder) => builder.transport(createConsoleTransport()).redaction(null));
```

`secretKeys` splits keys on every non-alphanumeric character, so a dotted key is read word by word:
a property named `session.id`, `sessionId` or `token.value` is masked by default. A policy that
throws drops the event silently, as the logger drops a record.

If reading the Resource throws, the event is enabled by the environment gate and delivered with a Resource whose
keys are all `undefined`; the logger drops the record on the same throw, since an event is worth
more than its Resource.

### Release, environment and runtime context

A release, an environment and a build distinguisher are Resource keys, set once with
`Scope.setResource`; none is a builder option, so the logger and every reporter read the same values
(ADR-0016):

| Bugsnag / Sentry | Resource key | Vocabulary |
|------------------|--------------|------------|
| `release` | `service.version` | OpenTelemetry |
| `environment` | `deployment.environment.name` | OpenTelemetry |
| `dist` | `service.dist` | vipengele extension |
| `enabledReleaseStages` | `builder.enabledEnvironments(list)`, checked against `deployment.environment.name` | |

```ts
import { createConsoleTransport, createReporter, Scope } from "@vipengele/ts-core-observability/errors";

Scope.setResource({
  "service.name": "checkout",
  "service.version": "1.4.2",
  "service.dist": "2026-10-11.3",
  "deployment.environment.name": "production",
});

const reporter = createReporter((builder) =>
  builder.transport(createConsoleTransport()).enabledEnvironments(["production", "staging"]),
);
```

**Detected keys** — `createReporter` detects the runtime once, synchronously and without
dependencies, and fills these Resource keys:

| Key | Vocabulary |
|-----|------------|
| `process.runtime.name` | OpenTelemetry |
| `process.runtime.version` | OpenTelemetry |
| `os.type` | OpenTelemetry |
| `os.version` | OpenTelemetry |
| `browser.name` | vipengele extension |
| `browser.version` | vipengele extension |
| `device.type` | vipengele extension |

Together with `service.name`, `service.version`, `service.dist` and `deployment.environment.name`
these are the eleven reserved Resource keys, all present in every `Resource` a `Transport` receives
and none usable as a context property.

- **Node, Bun, Deno and edge runtimes** — `process.runtime.version` is the runtime's own version
  without a leading `v` (`Bun.version`, `Deno.version.deno`; their `process.version` names the Node
  release they imitate). `os.type` is `process.platform` in OpenTelemetry's lowercase vocabulary
  (`win32` is `windows`, `sunos` is `solaris`; `darwin`, `linux` and the other Node platform names
  pass through). `os.version` is never set there.
- **Browsers and workers** — `process` is never read. The browser, OS and device keys come from
  `navigator.userAgent`, with the synchronous `navigator.userAgentData` hints outranking the string
  where present. `os.type` is `windows`, `darwin`, `linux`, `ios`, `android` or `chromeos`;
  `device.type` is `mobile`, `tablet` or `desktop`.
- **Best-effort** — what a user agent cannot tell is not guessed at. Chromium and Safari freeze the OS
  version they report (macOS is always `10.15.7`, Windows 10 and 11 are both `10`). iPadOS sends a Mac
  user agent unless `navigator.maxTouchPoints` indicates touch. "Request Desktop Site" hides a mobile
  device. A spoofed user agent is reported as claimed.
- **Unset keys only** — detection writes a key only when the Resource holds no value for it, so an
  explicit `Scope.setResource` wins whether it runs before `createReporter` or after. A second
  reporter fills only the keys still unset. A throw in detection leaves the Resource as it was and the
  reporter working.
- **Reporter-only** — an application that only logs creates no reporter and gets no detected values.
  There is no opt-out, and the detector is not exported; set a better value with `Scope.setResource`.

**The environment gate** — `builder.enabledEnvironments(list)` is an allow-list checked first,
against the Resource read at capture. An event whose `deployment.environment.name` the list does not
hold is dropped before it is normalized, and the capture still returns its event `id`.

- **Unset is enabled** — an unset environment is enabled, and so is a Resource whose read threw. The
  empty string is a set environment, enabled only when the list holds it.
- **Validation** — an empty list, a value that is not an array, or a non-string entry throws
  `ReporterConfigError` and leaves the builder as it was. This differs from Bugsnag, where
  `enabledReleaseStages: []` reports nowhere; to report nowhere, configure no transport.
- **The gate drops the report, never the exit** — with `globalHandlers` and an `"exit"` policy, an
  uncaught error in a disabled environment is still written to `console.error`, the transport is
  still flushed for up to `flushTimeoutMs`, and the process still exits with code `1`.

### Limits

`builder.limits(options)` bounds what one event carries. Any subset of the options may be set; each
is a positive integer or `Infinity`:

| Option | Bounds | Default |
|--------|--------|---------|
| `maxDepth` | nesting levels of an attribute or error `data` value | `6` |
| `maxBreadth` | entries per object or array, and the `frames` of each exception link | `100` |
| `maxStringLength` | UTF-16 code units per string, and the event `message` | `8192` |
| `maxLinks` | links followed through `cause` and `errors` | `5` |
| `maxErrors` | entries of one link's `errors` | `100` |

```ts
const reporter = createReporter((builder) => builder.limits({ maxStringLength: 2048, maxBreadth: 50 }));
```

- **Validation** — any other value, or a `limits` argument that is not an object, throws
  `ReporterConfigError` (code `observability.errors.config`, checked with `isReporterConfigError`)
  and leaves the builder as it was. An option left `undefined` is not set.
- **Replacement** — a later call replaces only the options it sets; the rest keep their earlier value
  or the default.
- **What is bounded** — the merged `attributes`, the serialized exception chain, the event `message`
  and each link's `frames`. A `frames` list keeps its first `maxBreadth` frames, the throw site
  first, with no marker entry.
- **The cut is marked, so the result exceeds the limit** — a cut string is the first
  `maxStringLength` code units plus the `"…[truncated]"` suffix, and a cut object or array holds
  `maxBreadth` entries plus one marker entry. Frames are the exception: exactly `maxBreadth`, no
  marker.
- **Units** — levels, entries per container and code units per string. There is no byte limit and no
  total over an event; the transport owns wire limits (ADR-0010).
- **The logger** has the same defaults for its records but no builder option to change them. Neither
  the logger nor the reporter scans free text for secrets; see Redaction.

### Stack frames

Every `ExceptionRecord` — the event's `exception` and each `cause` and `errors` link under it —
carries `frames: StackFrame[]`, parsed from its `stack`:

```ts
interface StackFrame {
  function?: string;
  file?: string;
  line?: number;
  column?: number;
  inApp?: boolean;
}
```

V8, SpiderMonkey and JavaScriptCore stacks all parse, and a line that is not a frame (the
`Error: message` header, `[native code]`, a truncation marker) is dropped. The raw `stack` stays a
string on the record and is the lossless record; `frames` is a convenience over it. Parsing never
throws, and a missing or unreadable stack gives `[]`. `frames` is set in the normalize stage, so
processors see it.

**Frame order** is the engine's: `frames[0]` is the throw site. A transport that targets a
bottom-first format reverses the array at its own edge.

**In-app** — `inApp: true` marks the application's own code. A frame is not in-app when:

- it has no `file`;
- its `file` has a `node_modules` path segment, whether it is a filesystem path or an `http(s)://`
  URL;
- its `file` uses the `node:` scheme.

Every other frame is in-app when no project root is set. With a root, a frame is in-app only when
its `file` is under the root on a path boundary: `/app` covers `/app/x.js` but not
`/application/x.js`. `file://` URLs and backslashes are normalised before comparing, so
`C:\app\x.js` and `file:///C:/app/x.js` match the same root. An empty or whitespace-only root
counts as unset.

`builder.projectRoot()` sets the root. It takes a filesystem path or a URL prefix, since a browser's
frames are URLs:

```ts
const nodeReporter = createReporter((builder) => builder.projectRoot("/srv/checkout"));
const browserReporter = createReporter((builder) => builder.projectRoot("https://app.example.com/"));
```

**No self-detection** — the reporter does not mark its own frames not-in-app. Deriving its location
from `import.meta.url` is wrong under bundling: it resolves to the application's bundle, so every
application frame would be marked not-in-app. Unbundled, the reporter's frames sit under
`node_modules` and are already not in-app. Bundled into an application, its own frames are in-app;
that is accepted.

### Logger integration

`reporter.loggerSink(options?)` returns a logger `Sink` that reports the errors a program logs, so a
caught error written with `log.error(ctx, message, error)` reaches the same transport as one passed to
`captureException`:

```ts
import { Logging } from "@vipengele/ts-core-observability/logger";
import { createConsoleTransport, createReporter } from "@vipengele/ts-core-observability/errors";

const reporter = createReporter((builder) => builder.transport(createConsoleTransport()));

Logging.configure((b) => b.addLevels({ "*": "info" }).addSink(reporter.loggerSink({ minLevel: "error" })));

Logging.logger("app.checkout").error(ctx, "charge failed", new Error("card declined"), { orderId: 7 });
```

- **What is reported** — a record that carries an `error` at `minLevel` or above. `minLevel` is any
  `Level` and defaults to `"error"`; anything else throws `ReporterConfigError`. A record without an
  error, or below `minLevel`, is not reported (it is still recorded as a breadcrumb), so a bare
  `log.error(ctx, "message")` produces no event.
- **Breadcrumbs** — unless `{ breadcrumbs: false }` is passed, the sink records every record it
  receives, whether it is reported or not, as a breadcrumb in the trail of the context it was written
  under: the record's
  `time`, `message`, `category` and `level`, with no attributes. It records after capturing the
  record's error, so a reported event's trail ends before the record that caused it. A record that
  arrives during the sink's own capture is recorded, not reported. The logger's thresholds decide
  which records reach the sink, so a category nothing configures, which resolves to `warn`, gives
  `warn` and above. Every event the reporter produces, from `captureException` too, carries the trail
  of its context.
- **Batching** — `createBatchingSink` hands records on at flush, each with the trail of the context it
  was written under, so a wrapped `loggerSink` records into the right trail. An event it captures
  carries that trail as it is at flush, which can hold breadcrumbs recorded after the record.
- **Mapping** — the event has the record's `level`, the record's attributes plus `logger.category`
  and `logger.message`, the record's serialized error chain (frames and `cause`/`errors` links
  included) and the mechanism `{ handled: true, source: "logger" }`. Its `time` comes from the
  reporter's clock, not the record's. The attributes, context fields and `trace` come from the record
  alone, and the breadcrumb trail from the context the record was written under. The event does not
  carry the record's `downstream_request_id`.
- **Pipeline** — every stage applies: sampling, `ignoreErrors`, processors, `beforeSend`, and, since
  the event is handled, deduplication and the rate limit. The record's attributes are already
  redacted by the logger; the reporter redacts them again, which changes nothing. The error was
  already serialized under the logger's limits, so `limits(...)` only cuts each link's frames to
  `maxBreadth`.
- **Trace** — the event carries the record's `trace`, and none when the record has none. See [Trace correlation](#trace-correlation).
- **Re-entrancy** — a `write` that arrives while the same sink's own capture is still on the stack is
  dropped, so a transport or processor that logs back through the same logger cannot report itself
  recursively.
- **After `close()`** — the sink behaves exactly as `captureException` does after the reporter is
  closed. The reporter keeps no closed flag; refusing events is the transport's concern.
- **Direction** — the logger never depends on the reporter. `./logger` does not import `./errors`;
  shipped `./errors` source takes only types from `./logger`, which are erased, so an application that only logs
  bundles none of the reporter.

### Global handlers

`builder.add(integration)` installs an `Integration` when the reporter is created and removes it
again on `close()` (ADR-0012):

```ts
interface Integration {
  readonly name: string;
  setup(host: IntegrationHost): (() => void) | void;
}

interface IntegrationHost {
  capture(context: ExecutionContext, error: unknown, options: { mechanism: Mechanism; level?: Level; attributes?: AttributesInput }): string;
  flush(timeoutMs?: number): Promise<boolean>;
}
```

`setup` returns the function that undoes it, if there is anything to undo. Integrations are set up in
the order added and torn down newest first. A `setup` or a teardown that throws is contained: that
integration is skipped, and every other one still installs or tears down. Adding a second
integration with the same `name` replaces the first, in its place, so one builder installs each
integration once.

`globalHandlers` captures what nothing else caught, as `handled: false` events with the
`global.error` and `global.rejection` mechanisms. Such an error has no context to take, so it is
captured under `ExecutionContext.root()`:

```ts
import { createConsoleTransport, createReporter, globalHandlers } from "@vipengele/ts-core-observability/errors";

const reporter = createReporter((builder) =>
  builder
    .transport(createConsoleTransport())
    .add(globalHandlers({ onUncaught: "exit", onUnhandledRejection: "exit", flushTimeoutMs: 2000 })),
);
```

- **`onUncaught` and `onUnhandledRejection`** — each `"exit"` or `"continue"`, and both required.
  There is no default: whether a process survives an unhandled error is a decision about the
  application, and a default would make it silently on the caller's behalf.
- **`flushTimeoutMs`** — how long an `"exit"` waits for the transport to flush. Defaults to `2000`.
- **`eventTarget` and `process`** — inject a fake in a test. An injected `eventTarget` wins, then an
  injected `process`, then `globalThis` where it has an `addEventListener`, then `globalThis.process`;
  a runtime with none of them installs nothing.

**In the browser** it listens for `error` and `unhandledrejection` on `globalThis` and captures both
at level `error`. It never exits, ignores the exit options and `flushTimeoutMs`, and never calls
`preventDefault`, so the browser still reports each error to its own console. A cross-origin
`"Script error."` arrives without its `error`; it is captured as an exception built from the event's
`message`.

**In Node** it listens for `uncaughtException` (captured at level `fatal`) and `unhandledRejection`
(level `error`), always both. A listener switches off Node's own crash report and exit, so the exit
policy decides what follows:

- **`"exit"`** writes the error to `console.error` first, so a transport that does not write to the
  console still leaves a trace of the crash, then awaits `flush(flushTimeoutMs)` and calls
  `process.exit(1)` whether or not the flush finished. A second error with an `"exit"` policy while
  that flush is pending exits at once, and the first event may be lost.
- **`"continue"`** captures the event and leaves the process running.

> **Warning: `"continue"` keeps a process Node considers corrupt.** After an uncaught exception
> Node treats the process state as undefined: open handles, half-finished writes and invariants the
> code relied on may be broken. `"continue"` for `onUncaught` is a deliberate choice to keep running
> anyway; `"exit"` is the safe one.

A reporter with integrations owns the global state they install until `close()`. Two reporters that
both add `globalHandlers` each install their own listeners, and each captures every error.

### Automatic breadcrumbs

`autoBreadcrumbs` is an `Integration` that records Breadcrumbs from the runtime's own globals into
the Root Context's trail (ADR-0028). In a browser page or web worker every context shares that trail,
so an event carries what the page did just before it. Elsewhere a Unit of Work begun with
`newUnitOfWork` or `continueFrom` has a trail of its own, and only events captured under the Root
Context or its `child` contexts list these crumbs:

```ts
import { autoBreadcrumbs, createConsoleTransport, createReporter } from "@vipengele/ts-core-observability/errors";

const reporter = createReporter((builder) =>
  builder
    .transport(createConsoleTransport())
    .add(autoBreadcrumbs({ xhr: false, clicks: { selectorAttributes: ["data-testid", "aria-label"] } })),
);
```

**On a server** — `console`, `fetch` and `xhr` are on by default only in a browser page or a worker.
In any other runtime (Node, Deno, Bun, an edge runtime or an unknown one) they are off, because every
concurrent request shares the Root Context's trail. Switching one on there, as in
`autoBreadcrumbs({ console: true, fetch: true })`, means an event captured under the root, every
`globalHandlers` event included, can carry console messages and request URLs from other requests and
tenants. Record per-request steps with `context.addBreadcrumb` instead.

- **Toggles** — `console`, `fetch`, `xhr`, `navigation` and `clicks`. `false` turns a type off, `true`
  or an options object turns it on. Left out, `navigation` and `clicks` are on, and the other three
  follow the runtime as above. A type whose global the runtime lacks is skipped silently, so in a
  browser page all five install by default and in Node none does. Only `clicks` has an option of its
  own, `selectorAttributes`.
- **`redaction`** — the `RedactionPolicy` every recorded URL is redacted with. Defaults to
  `secretKeys`. It does not apply to console messages or click selectors.
- **`clock`** — supplies each crumb's `time` and each request's `duration_ms`. Defaults to
  `systemClock`.
- **Bad options** — the factory throws `ReporterConfigError` when `options` is not an object, a
  toggle is neither a boolean nor an object, `clicks.selectorAttributes` is not an array of strings,
  `redaction` is not a `RedactionPolicy` or `clock` is not a function. It throws when `autoBreadcrumbs`
  is called, not when the reporter is built.

| Type | Category | Level | Message | `data` |
|------|----------|-------|---------|--------|
| `console` | `console` | `debug` for `debug`, `info` for `info` and `log`, `warn`, `error` | the arguments rendered and joined by a space, cut at 1000 characters | none |
| `fetch` | `http` | `error` for a rejection or a status of 500 or more, `warn` for 400 or more, else `info` | `GET https://…` | `method`, `url`, `status_code`, `duration_ms`, and `error` (the error's name) for a rejection |
| `xhr` | `http` | as `fetch`; a status of 0 is `error` | `GET https://…` | `method`, `url`, `status_code`, `duration_ms`; a status of 0 has no `status_code` and `error: "NetworkError"` |
| `navigation` | `navigation` | `info` | `<from> → <to>` | `from`, `to` |
| `clicks` | `ui.click` | `info` | the clicked element's selector | none |

`fetch` and `xhr` record when the request settles. `navigation` covers `history.pushState`,
`replaceState` and `popstate`, and records nothing when the URL does not change.

**URLs** — `fetch`, `xhr` and `navigation` pass every URL through `redactUrl` when the crumb is
recorded, so the buffer never holds a raw URL: userinfo is replaced and each query and fragment
parameter the policy matches is masked. A URL the policy fails on is replaced whole by
`[REDACTED: unredactable url]`. The pipeline's redaction stage still runs over the trail on top.

**Console messages and click selectors** — these are stored as rendered, not redacted when they are
recorded. Like any crumb added with `addBreadcrumb`, they are redacted when an event attaches
the trail, by the pipeline's redaction stage (see [Execution contexts and breadcrumbs](#execution-contexts-and-breadcrumbs)). Until then the trail holds the
logged text as it was, and a `beforeBreadcrumb` hook, which runs before the redaction stage, sees it
unredacted.

**Clicks** — a click records the clicked element and up to four ancestors, innermost last, joined by
` > `, each as `tag#id.class[attr="v"]` with the tag lower-cased. `selectorAttributes` names the
attributes rendered, in order, and defaults to `["data-testid", "name", "aria-label", "title",
"role"]`. `value` is never rendered, even when listed, and an `<input>` renders only as
`input[type="…"]`. The selector is cut at 200 characters, dropping ancestors from the outermost in;
if the clicked element's own segment is longer, it is cut at its end. An element's text and an input's
value are never read.

**One patch per realm** — each global is wrapped at most once per realm, however many reporters or
resolved copies of the package install the integration, so an event is recorded once. The oldest live
install's `redaction`, `clock` and type options apply. Closing a reporter removes its install; when
the last one for a type closes, the original is restored, except where something else has wrapped
the global since, in which case the wrapper stays beneath it and records nothing.

**Self-traffic** — a `fetch` or `xhr` crumb is recorded when the request settles, with the options it
started under (`send` for `xhr`). The
package's own `fetch` and `console` calls (transports, the OTLP and HTTP delivery, the console sink)
are never recorded.

## `./otel`

`runInSpan(ctx, name, fn, options?)` runs `fn` in a new span named `name`, a child of the span `ctx`
holds. With no span on `ctx` the new span starts a trace: a span that is only active belongs to other
work. It returns what `fn` returns. `@opentelemetry/api` is an optional peer dependency (`^1.9`),
needed only for this entry point; spans are recorded by the tracer provider the application registers.

```ts
import { runInSpan } from "@vipengele/ts-core-observability/otel";

await runInSpan(ctx, "place order", async (inner) => {
  log.info(inner, "order placed"); // the record carries the new span's IDs
});
```

- `fn` receives `ctx` holding the new span, so pass that context on: what is logged or captured under
  `ctx` itself carries the outer span. The new span is also OpenTelemetry's active one while `fn`
  runs, given a registered context manager.
- The span's attributes are `ctx`'s string, number and boolean properties, redacted with
  `options.redaction`, then `options.attributes` as given (they are not redacted), then
  `execution_context.id`, `execution_context.chain`, `execution_context.entry_point` and
  `correlation_id`, a later one winning a shared key.
- The span ends when `fn` returns or, when it returns a promise, when that settles.
- What `fn` throws or rejects with is recorded on the span as an exception, redacted with
  `options.redaction` as a record's error is, marks the span failed, and reaches the caller unchanged.
  The URLs in the error's message and stack are redacted with the same policy through
  `redactUrlsInText`: userinfo, and each query and fragment parameter whose name it matches. Any other
  text in them is recorded as it is, so keep secrets out of messages.
- `options.redaction` is a `RedactionPolicy` that replaces the `secretKeys` preset, or `null` to
  disable redaction; the other options are OpenTelemetry's `SpanOptions`. A policy given to the
  logger or the reporter is not picked up by `runInSpan`: pass it here too, or what only it matches
  is exported to the tracing backend in clear.

```ts
import { composePolicies, secretKeys } from "@vipengele/ts-core-redaction";

const redaction = composePolicies(secretKeys, { keys: ["email", "sessionRef"] });

runInSpan(ctx, "place order", placeOrder, { redaction });
```

`recordFailure(span, thrown, policy)`, which records a thrown value on a span this way, is
framework-internal, not for application use.

To open a span for each outgoing HTTP call, see `clientSpanFilter` in `@vipengele/ts-core-http/otel`.
