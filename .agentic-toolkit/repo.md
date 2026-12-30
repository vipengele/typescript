# Vipengele TypeScript

The `vipengele/typescript` repo: the TypeScript framework of the vipengele platform, holding
**projects** — each a self-contained pnpm workspace under `source/<project>/`. Every package is
released by toleo on its own version (ADR-0049). See `CONTEXT.md` for
the glossary (Project, Package, Runtime, Redaction, Logger, Category, Log Record, Sink, Reporter,
Error Event, Scope, Breadcrumb, Transport) before naming things.

**No code at the repo root** — everything that builds, tests or ships lives under `source/`
(`agentic/rules/all-code-lives-under-source.md`).

## Layout

- `source/<project>/` — one pnpm workspace per project, with its own `pnpm-workspace.yaml`,
  lockfile, `turbo.json`, `tsconfig.base.json`, `vitest.shared.ts` and `biome.json`. A
  package depends on a sibling by `workspace:*`, and no package depends on another project's
  (ADR-0049).
- `source/core/` — the framework's foundation:
  - `packages/common` — `@vipengele/ts-core-common`: shared types and primitives (context
    propagation, error normalization, runtime detection, locales) the other packages agree on. A
    sub-path like `./types/numeric` (`Numeric.parse`/`tryParse`/`format`, which take a `./locale`
    `Locale` — a validated BCP 47 tag with month and weekday names, hour cycle and first day of the
    week — ADR-0013), `./types/date-time` (`LocalDate`, `LocalTime`, `LocalDateTime`: validated,
    immutable, zoneless civil values with ISO 8601 parse/format, arithmetic, `now()`, locale-aware
    `format`/`parseLocalized`/`tryParseLocalized`, `LocalDate#segments`, `LocalTime#segments` and
    `LocalDateTime#segments`, with an opt-in `{ seconds }` on the time's and the date-time's localized methods and `LocalTime.dayPeriods`; `Instant`, a
    nanosecond point on the UTC timeline; `ZoneId`, a named time zone with `offsetSecondsAt`; `ZonedDateTime`, a date and time of day in a
    zone, built by `LocalDateTime#atZone`, `LocalDate#atStartOfDay` and `Instant#atZone`, with a
    `disambiguation` option settling a skipped or repeated local time, a `ZoneResolutionError` for
    `reject`, and a strict ISO parse; ADR-0015) or
    `./context` (`createAsyncContextStore`, a value carried across an async call chain behind a
    fixed carrier fallback — `AsyncLocalStorage`, then `AsyncContext.Variable`, then a synchronous
    stack, ADR-0004; state shared across dual-resolved copies of the package lives behind a
    `globalThis` registry, `agentic/rules/shared-realm-state-lives-behind-a-globalthis-symbol-slot.md`)
    is a tree-shakeable slice of the package's surface, not a separate package — a bundler-using
    consumer imports only the sub-path it needs. `./scope` is one such sub-path: `Scope`
    (`resource`/`setResource` alone), the realm's `Resource` behind a `Symbol.for` `globalThis` slot, with the
    eleven reserved keys (`service.name`, `service.version`, `service.dist`,
    `deployment.environment.name`, `process.runtime.name`, `process.runtime.version`, `os.type`,
    `os.version`, `browser.name`, `browser.version`, `device.type`; ADR-0016), the value handed to
    every Sink. `./serialization`'s
    `serializeError` is the one place a thrown value's whole `cause`/`errors` chain is walked into
    a `SerializedError`, the shape the logger and the error reporter share (ADR-0007); `Level`
    (`"trace"` through `"fatal"`) and `Threshold` (`Level | "off"`) are exported from the package
    root, not a sub-path, since every package that logs or reports needs them; so are `Clock` and
    `Scheduler` (with `systemScheduler`). `./testing`'s `createManualTime` is a virtual clock and
    scheduler on one timeline. `./execution-context` is `ExecutionContext`, the value standing for one
    execution and passed as an argument (ADR-0043, ADR-0045): `ExecutionContext.root()` is the realm's
    one Root Context, behind a `Symbol.for` `globalThis` slot, and `ExecutionContext.start(initialise)`
    freezes its properties once; `child` continues a Unit of Work, `newUnitOfWork` and `continueFrom`
    begin one with a correlation ID. A context has typed properties (`contextKey`, `set`, `get`), a
    Security Context (`authenticate` with `userPrincipal`/`systemPrincipal`), a held span (`withSpan`)
    and a breadcrumb trail; its errors carry a `code` and a guard, and `./testing`'s
    `resetRootContext` replaces the root. There is no ambient scope: every logger call
    and error capture takes an `ExecutionContext` first, and `contextProperties`/`contextBreadcrumbs` are framework-internal,
    as are the header names `CORRELATION_ID_HEADER`, `UPSTREAM_ID_HEADER`, `UPSTREAM_SERVICE_HEADER` and
    `REQUEST_ID_HEADER`.
  - `packages/redaction` — `@vipengele/ts-core-redaction`: the reusable redaction library. A `RedactionPolicy` matches keys by exact string, regex or
    `{ segments }` (word-segment match), carves exceptions out with `except`, and composes through
    `composePolicies`; `secretKeys` is the frozen preset (ADR-0011). `redactUrl`,
    `redactQueryString` and `redactHeaders` redact secrets in transit — they read a URL or query
    string as text and a header list by name, always replace URL userinfo, and replace a matched
    header's whole value (ADR-0037); `redactUrlsInText` redacts every URL quoted in free text.
  - `packages/observability` — `@vipengele/ts-core-observability`: the logger (`./logger`), the
    error reporter (`./errors`) and tracing (`./otel`), three entry points of one package. `./logger`'s `Logging` facade
    configures the default `LoggerProvider` through a layered builder or a spec string
    (`parseSpec`; a bad entry in a spec string is skipped with a warning, a bad level given in code
    throws `LoggingConfigError`); a `VPG_LOG` spec read from `process.env` sits above overrides,
    `addBrowserSources` reads a URL parameter and `localStorage`, and `installConsole` puts a
    handle on `globalThis` for changing levels live (all opt-in); the level table and the default provider live in two
    `globalThis` slots (`vipengele.logger.levels`, `vipengele.logger.provider.v2`) so every
    resolved copy of the package agrees (ADR-0005), and a category with nothing configured
    resolves to `warn`. A `Logger`'s `trace`..`fatal` calls take an `ExecutionContext` first; those that pass the level check build a
    `LogRecord` (the context's properties beneath the bindings and the call's attributes, its identity
    fields such as `execution_context` and `correlation_id` beside them, attributes normalized, errors through `serializeError`, both redacted with
    `secretKeys` unless the builder's `redaction` says otherwise; the span the context holds rides along as `trace`, which json-lines writes as `trace_id`/`span_id`, ADR-0045; a valid `downstream_request_id` among the attributes is moved to the record's own top-level field, which no redaction or processor changes) and write it with the Resource and the context's breadcrumb trail (`Sink.write(record, resource, trail)`) to
    every `Sink` the builder's `addSink` added (`createConsoleSink` prints them; `createTestSink`
    records them with their Resource and offers `find` and `clear`; `createOtlpLogSink` exports
    them as OTLP/HTTP JSON, batched, retried over `@vipengele/ts-core-resilience` and drained by
    its `flush`/`close`, ADR-0022; `createBatchingSink` wraps a `BatchSink` or a plain `Sink` and
    hands records on in batches by size, interval, flush/close and page hide, with an opt-in
    `flushOnExit`, ADR-0023), `clock` supplying `time`. Attributes may be a thunk
    (`AttributesThunk`), given to a call or to `with`, run once per record after the level and sink
    checks, or once per bound logger; a throw or non-record result gives `{}` (ADR-0019). A category
    can be sampled and rate-limited (`sample`, `rateLimit`, `random` on the builder; `;sample=`,
    `;limit=`, `;upto=` modifiers in a spec string, `VPG_LOG`, browser sources and the console
    handle): the check runs after the level and sink checks and before the record is built, sampling
    first, one token bucket per rule, and `warn` and above pass by default (ADR-0025). Log Processors
    (`addProcessor` for every sink, `addSink(sink, { processors })` for one, `redactionProcessor`)
    run after the built-in redaction and fail closed: a throwing processor drops the record for its
    sink(s). A throwing sink or processor goes to the provider's `onSinkError(error, source)` and
    never reaches the caller; the default warn path reports each failing sink or processor once per
    configuration (ADR-0007, ADR-0011, ADR-0017). `./errors`'s `createReporter`
    builds a `Reporter` from a `ReporterBuilder`, filling any runtime-context Resource key (runtime,
    OS, browser, device) the Resource holds no value for; `captureException`/`captureMessage` take an
    `ExecutionContext` first, read the Resource once, drop the event when `enabledEnvironments` is set and excludes its environment, then run it
    through an eleven-stage pipeline (gate, sampling, normalize, `ignoreErrors`, enrich, redaction, processors,
    `beforeSend`, dedupe, rate limit, transport; dedupe and the rate limit are on by default and skip an
    unhandled event, ADR-0020; `enrich` sets the context's identity fields and the `trace` of its span, which no processor changes, and `reporter.loggerSink()`
    reports each logged record that carries an error as a handled event, ADR-0026, and records every
    received Log Record as a breadcrumb unless `{ breadcrumbs: false }`; `enrich` attaches the breadcrumb trail of the
    context's Unit of Work, bounded by `maxBreadcrumbs` and filtered by `beforeBreadcrumb`, ADR-0027; the `autoBreadcrumbs`
    integration records console, fetch, XHR, navigation and click breadcrumbs into the Root Context's trail, patching each global once per realm and
    keeping the package's own fetch and console calls out of the trail, ADR-0028) and hand
    the survivor, with that Resource, to a `Transport`, the fire-and-forget delivery contract (ADR-0010;
    `agentic/rules/transport-send-is-fire-and-forget.md`) every transport — the built-in
    `createConsoleTransport`, `createHttpTransport`, `createTestTransport` and `createOtlpTransport`
    (which exports Error Events as OTLP log records over the delivery core `createOtlpLogSink` uses,
    drained by its `flush`/`close`, ADR-0022; `createHttpTransport` and both OTLP wrappers take an
    opt-in IndexedDB `offline` queue that persists undelivered bodies and replays them, ADR-0024; `createHttpTransport` also drains its queue on page hide as one `keepalive`
    fetch within the 64 KiB budget, through `src/delivery/unload.ts`, with a `lifecycle` option to
    turn it off and an `"unload-budget"` `DropReason` for what does not fit, ADR-0040) included — implements.
    `./otel`'s `runInSpan(ctx, name, fn, options?)` runs `fn` in a child of the span the context holds,
    with the context's primitive properties (redacted with `secretKeys`) and identity as span
    attributes and a thrown error recorded redacted, the URLs in its message and stack included; `@opentelemetry/api` is an optional peer.
  - `packages/resilience` — `@vipengele/ts-core-resilience`: resilience policies, each a tree-shakeable
    sub-path (`./retry`, `./timeout`, `./circuit-breaker`, `./rate-limiter` with `createRateLimiter`,
    `./bulkhead` with `createBulkhead`) re-exported from the root. `./compose`'s `compose(...policies)` nests
    policies into one, first outermost; `./registry`'s `createRegistry` holds one named instance per kind
    and name, from layered config (`builtInDefaults` ← `defaults` ← `configure` ← creating-call
    override), with `events` over every policy it created and `pipeline(name)` composing a name's policies
    in a fixed order; `defaultRegistry` is the realm-shared one behind a `Symbol.for` `globalThis` slot
    (ADR-0041); `registry.kinds(name)` lists the kinds configured or held for a name, and
    `RetryPolicy.execute` takes per-call `shouldRetry`/`retryAfter` (`RetryExecuteOptions`) and
    `CircuitBreakerPolicy.execute` a per-call `isFailure` (`CircuitBreakerExecuteOptions`), which win
    over the policy's own. `parseRegistryConfig` (`./registry`) validates a parsed YAML/JSON object, a
    `RegistryConfig`, into a `RegistryBuilderLayer`, reading durations as strings like `"500ms"`, and
    throws a `ResilienceConfigError` whose `path` names the offending key. `./errors` holds the
    `ResilienceError` family (`CircuitOpenError`, `RateLimitExceededError`, `BulkheadFullError`,
    `OperationTimeoutError`, `ResilienceConfigError`), each with a `resilience.<kind>` `code`, a
    type-guard and, for the first three, detail fields passed as a `details` constructor argument.
  - `packages/http` — `@vipengele/ts-core-http`: an HTTP client over `fetch`. `HttpClient.builder()`
    configures a client, whose immutable request builders end in the terminals `send`, `exchange`,
    `json`, `text` and `void`, each taking a required `ExecutionContext` that filters read as
    `HttpContext.execution` and `loggingFilter` writes its record under, and `jsonBody(value)` sets a JSON body; an ordered chain of filters (`filter`, the `Order` bands, lower is
    outermost, a tie only when every filter at that order sets `allowsOrderTie`) wraps dispatch,
    which guards one-shot bodies. A client sends `X-Correlation-Id`, `X-Upstream-Id` and
    `X-Upstream-Service` from the call's context to every host, through the `"correlation"` filter at
    `Order.CORRELATION` (ADR-0043): by default under Node, Deno, Bun and edge runtimes, elsewhere only
    with `.correlationHeaders(true)`; OAuth2 token requests carry them too. `./otel`'s
    `clientSpanFilter()` (at `Order.TRACING`) opens one client span per call and owns `traceparent`
    and `tracestate`, without making the span active or putting it on the context; `@opentelemetry/api`
    is an optional peer needed only for `./otel`. `HttpStatusError` and `HttpConfigError` come from `./errors`, each
    with an `http.<kind>` `code` and a guard (ADR-0029). The resilience filters (`retryFilter`,
    `circuitBreakerFilter`, `rateLimiterFilter`, `timeoutFilter`, `bulkheadFilter`) wrap the policies of
    `@vipengele/ts-core-resilience` at the `Order` bands; `resilienceFilters` and
    `HttpClient.builder().resilience(registry, name)` build them from a registry's `kinds()`, each retry
    attempt runs on a fresh context, `defaultIsFailure` (thrown, 5xx, 408, 429) and `defaultRetryPredicate`
    decide what to retry (an idempotent method, or the `RetryNonIdempotent` attribute or an
    `Idempotency-Key` header; `Retry-After` honoured up to `maxRetryAfterMs`), and
    `HttpResilienceAttributes` names the attributes they record (ADR-0030). `oauth2Filter` (at
    `Order.AUTH`, `HttpClient.builder().oauth2()`, which authorizes only the `baseUrl` origin unless given `authorize`) sends a bearer token from an `OAuth2TokenSource`
    (`clientCredentials` and `sameOriginRefreshTokenSource`, a cookie refresh token on the page origin, ADR-0034, are the built-in ones) kept in an `OAuth2TokenStore`, refreshes it single-flight
    with a deadline and replays a 401 once, never a one-shot body; `OAuth2TokenRefusedError` and
    `OAuth2TokenError` (`timedOut` for a deadline, `unreachable` for a token request whose `fetch` threw a `TypeError`) come from `./errors` with guards (ADR-0031). `createTokenCoordinator({ scope, source })`
    shares one token between every tab of a scope over Web Locks and a `BroadcastChannel` (falling back to
    in-realm single flight where the runtime has neither), and `oauth2Filter` and `.oauth2()` take it as
    `coordinator` in place of `source`: a 401 on a generation a sibling superseded replays with the current
    token, a second refused refresh signs every tab out, and `signOut()`/`signedOut`/`resume()` end and
    restart the session, with waiters rejecting with `OAuth2SignedOutError` (ADR-0033). `./logging` holds `loggingFilter`
    (at `Order.OBSERVABILITY`, one `"http request"` or `"http request not sent"` record per call through the
    observability logger, level by final outcome (a 4xx is `info`), the Go client's field names
    (`http.method`, `http.host`, `http.path`, `http.status`, `http.elapsed`, `http.sends`), a thrown error
    described by `error.type`/`error.code`/a redacted `error.message`, a response's valid `X-Request-Id` as
    `downstream_request_id`, headers only with `headers: true`, redacted JSON and form bodies up to 64 KiB or
    their sizes only with `bodies: true`) and `logCircuitTransitions(events, logger?)`;
    `@vipengele/ts-core-observability` is an optional peer needed only for `./logging` (ADR-0032).
    `responseCacheFilter` (`./response-cache`, at `Order.RESPONSE_CACHE`, 150, outside `Order.AUTH`) keeps a GET or
    HEAD `200` in a `ResponseStore` (`memoryResponseStore`, `indexedDbResponseStore`, composed with
    `fallbackResponseStore`) under a required Partition and revalidates every read, serving a stored
    response with an `Age` header and the `304`'s `X-Request-Id` alone, never in place of a failure (ADR-0035).
  - `packages/auth` — `@vipengele/ts-core-auth`: verification of the identity tokens callers present
    to an application, one sub-path per provider. `./google`'s `createGoogleIdTokenVerifier` takes
    required, non-empty `audiences` and `allowedEmails` (strings or regular expressions matching the
    whole address, ignoring case), with `fetch` and `clock` as the only other options, and `verify`
    resolves to the token's claims or a `Refusal` with a `reason` (`keys-unavailable` when Google's
    keys cannot be fetched). Keys past their cache lifetime are never used, and only fetched keys are
    cached, never a fetch in flight. The root exports the `Refusal` types, `AuthConfigError`
    (`code` `auth.config`) and `isAuthConfigError`. Its only runtime dependency is
    `@vipengele/ts-core-common`, and the umbrella does not re-export it (ADR-0042).
  - `packages/openapi-client` — `@vipengele/ts-core-openapi-client`: calls an API through types the
    application generated from its OpenAPI 3.1 document, one root entry point (ADR-0046).
    `createOpenApiClient<Api>(http, options?)` wraps an `HttpClient` the application built, with no
    `fetch` or filters of its own; `Api` is an `ApiShape`, which `FromOpenApiTypescript` maps from
    openapi-typescript 7's `paths`. An immutable request builder takes `path`, `query`, `header`,
    `body`, `handle` (the non-2xx statuses to return) and `accept` (an answer that is not JSON), and
    `send(ctx)` is callable only once every required part is given. `options.styles` states the
    parameters not in OpenAPI's default style. `OpenApiRequestError` (`openapi-client.request`)
    rejects a parameter that cannot be written, a path segment that would be empty, `.` or `..`
    included, before anything is sent; `OpenApiUnexpectedAnswerError`
    (`openapi-client.unexpected-answer`) keeps `problem` and `headers` non-enumerable. Nothing checks
    an answer against its type. It depends on `@vipengele/ts-core-common` and
    `@vipengele/ts-core-http`.
  - `packages/config` — `@vipengele/ts-core-config`: typed configuration built once from layers
    (ADR-0047). `loadConfiguration(defaults, ...layers)` takes its keys and types from the defaults,
    lets a later layer win key by key, and returns the deeply frozen `value` with the `sources` of
    its keys; every problem of every layer is in one `ConfigurationError` (`code` `config.invalid`,
    `isConfigurationError`), and only text that is not of the key's number or boolean type is
    quoted. `environmentLayer(prefix, variables)` reads `server.max_retries` from
    `PREFIX_SERVER_MAX_RETRIES`, `argumentsLayer(args, { aliases })` reads `--key=value`,
    `--key value` and a bare boolean `--key`, and `./file`'s `yamlFileLayer(path)` reads a YAML file, or
    reports that files cannot be read where there is no file system. The package never reads
    `process.env` or `process.argv`. It depends on `@vipengele/ts-core-common` and on `yaml`, which
    only `./file` imports and which is the first third-party runtime dependency in `source/core`.
    The umbrella does not re-export it.
  - `packages/host` — `@vipengele/ts-core-host`: one Host per service that loads its configuration,
    sets up logging, starts the Root Context and runs its Hosted Services (ADR-0047).
    `Host.create` sets up at once: `defaults`, a `file` layer, the environment under `envPrefix` and
    the arguments, a later one winning, with `logging.level` (`info`) and `logging.format` (`auto`,
    `text`, `json`), also `--log-level` and `--log-format`; then `ExecutionContext.start` runs
    `initialise` and configures the logger, so a failed set-up leaves logging untouched. `VPG_LOG`
    from the Host's environment is applied last, and a `logging(builder, { configuration,
    consoleSink })` callback adds every sink. `default: false` gives the Host a provider of its own
    and leaves the root alone. `add(service)` and `run()` start each `Service` (`name`, `start`,
    `done`, `stop(forced)`) in order and stop them in reverse within `gracePeriodMs` on a failure,
    SIGINT or SIGTERM, then flush the sinks that have a `flush` for up to 2 seconds; the Host never
    ends the process. `Host.forWorker` sets up on the first `handle(bindings, next)`, answers a
    detail-free 500 when that fails, and flushes nothing. `HostError` (`host.not-ready`,
    `host.no-service`, `host.already-running`, `host.grace-expired`, `host.interrupted`) has
    `isHostError`. It depends on `@vipengele/ts-core-common`, `@vipengele/ts-core-config` and
    `@vipengele/ts-core-observability`, and the umbrella does not re-export it.
  - `packages/jsonschema` — `@vipengele/ts-core-jsonschema`: a JSON Schema 2020-12 validator, one root
    entry point (ADR-0050). `compileSchema(schema)` compiles one parsed schema and throws
    `JsonSchemaError` (`jsonschema.invalid`, `isJsonSchemaError`) listing every problem;
    `resolveSchemas(document, places, report)` and `compileSchemas(found, report)` do so for the schemas
    at several places of a document. `readJson(text, maxDepth)` reads a text into a `JsonNode`, refusing a
    repeated name, and `judge(schema, node, { allErrors })` gives the first failure found, or up to 100,
    each with a JSON Pointer. The work grows no faster than linearly with the value and never exponentially:
    verdicts are remembered, and a `pattern` is matched by the package's own linear-time matcher, which
    takes no lookaround, backreferences, inline modifiers or more than 1,000 copies by counted repeats.
    `$dynamicRef` and references to other documents are refused. It depends on `@vipengele/ts-core-common`
    alone, holds nothing of OpenAPI, and the umbrella does not re-export it.
  - `packages/httpserver` — `@vipengele/ts-core-httpserver`: an HTTP server that binds OpenAPI 3.1
    documents to handlers and serves their operations and its health endpoints, nothing else
    (ADR-0044, ADR-0047).
    `HttpServer.builder()` takes already parsed `documents`, decorated `controllers` (`GET` through
    `OPTIONS`, both decorator dialects), `handler(method, path, fn)`, `catchAll`, `liveness` and
    `readiness` checks, `maxBodyBytes` (1 MiB by default), `bodyTimeoutMs` (30 s by default), `allowedHosts`, `allowedOrigins`, `cors`, `authenticator`, `authorizer`,
    `logger` and `tracing`; `build()` throws `HttpServerStartupError`
    (`httpserver.startup`) listing every problem of the documents and handlers, among them an `unbounded_schema`
    for each schema of a parameter or a JSON request body with the type `string` or a `pattern`
    and no `maxLength`, with the type `array`, or no type and a keyword for items, and no `maxItems`, or with a
    `patternProperties` and no `propertyNames` that bounds the names (an `enum`, a `const` or, for an array,
    `items: false` bounds it too), unless
    `allowUnboundedSchemas()` is called, and builder misuse is
    `HttpServerConfigError` (`httpserver.config`). `handle({ method, target, headers, body, waitUntil })` is what
    a host adapter calls. A handler takes an `ExecutionContext` and the request, whose declared parameters
    are converted to their schemas' types and whose body is the value of a JSON one or the bytes of any
    other, and refuses by throwing `RequestRefusedError`, answered as problem details. A request that does
    not match its operation is a 400 listing the errors, a 408, a 413 or a 415, and a response that does not is a
    500 with one `http response refused` record. `@vipengele/ts-core-jsonschema`
    compiles the documents' schemas in `build()`, which reports `invalid_schema` problems, and judges by them.
    Every request is checked first: a host other than `localhost`, an IP literal or one in `allowedHosts` is a
    421 `misdirected_request`, so an application on a named host answers 421 until that host is allowed, and an
    `Origin` not in `allowedOrigins` is a 403 `forbidden_origin`; CORS is answered only with `cors`. An operation
    with declared `security` runs only for a caller the `Authenticator` (`bearerAuthenticator` is built in)
    establishes and the `Authorizer` answers `true` for: a 401 to a caller without credentials, or to everybody
    where either is missing, and a 403 `forbidden` otherwise. With an authenticator or any secured operation,
    unknown paths and undeclared methods are 401 to a caller without credentials. `/livez` and `/readyz` need no credentials. Each request has a Unit of Work continuing the
    three inbound correlation headers, a Request ID and one `info` access record. `./cloudflare`'s
    `toWorker(server)` returns `{ fetch }`; `./fastify`'s `toFastify(server, options?)` returns a Fastify instance
    that hands every request, its URL as sent, to the server, so a route, a body parser or a hook that runs before a
    handler (from `onRequest` on) added to it never runs, while `onResponse` and `onRequestAbort` (which see the URL
    `/`) and the application hooks (`onReady`, `onListen`, `preClose`, `onClose`) do, and the application calls
    `listen` and `close`; `fastify` (^5) is an optional peer. `fastifyBuilder(server,
    options?).hostedBy(nodeHost).listen({ port, host? }).build()` and
    `workerBuilder(server).hostedBy(workerHost).build()`, each with an optional `logger(l)`, run the server under a
    `@vipengele/ts-core-host` Host, an optional peer those two sub-paths never import, declaring the types they need of it. The logger given
    to the adapter builder wins over the server's, which wins over the Host's. A hosted Fastify server listens on
    one address of `localhost` unless given a `host`, and when stopped answers the requests in flight and
    runs none that arrives later, until the Host forces its connections closed (`forceCloseConnections: true` cuts them instead). A
    hosted Worker answers every request through `host.handle`. `./otel`'s `serverTracing()` opens one server span per
    request, in a new trace linked to the caller's unless `continueTrace` is set, with
    `@opentelemetry/api` an optional peer. Its contract cases in `src/contract/` are
    copied from the Go server and changed in both repositories together. The copies currently differ from the Go
    server's, in the `unbounded_schema` rule and what the package's `AGENTS.md` lists beside it, so do not
    refresh them from there. It depends on
    `@vipengele/ts-core-common`, `@vipengele/ts-core-jsonschema`, `@vipengele/ts-core-observability` and
    `@vipengele/ts-core-redaction`, and the umbrella does not re-export it.
  - `packages/ts` — `@vipengele/ts`, the framework's batteries-included umbrella package. Its name is a
    deliberate exception to the `@vipengele/ts-<project>-<package>` convention (ADR-0003). It
    depends on `@vipengele/ts-core-common`, `@vipengele/ts-core-redaction`, `@vipengele/ts-core-http`,
    `@vipengele/ts-core-resilience` and `@vipengele/ts-core-openapi-client`, and re-exports `Numeric`
    from `@vipengele/ts-core-common`'s `./types/numeric` sub-path, `Locale` (with `HourCycle`,
    `IsoWeekday`, `NameStyle`) from its `./locale` sub-path, `LocalDate`, `LocalTime`,
    `LocalDateTime`, `Instant`, `ZoneId` and `ZonedDateTime` (with their errors, guards,
    `ZoneResolutionError` and `DateSegment`, `DateSegmentType`, `DateTimeSegment`, `DateTimeSegmentType`, `TimeSegment`, `TimeSegmentType`, `DateTimeTryParseResult`,
    `Disambiguation`, `IsoDayOfWeek`, `ZonedDateTimeOptions`) from its `./types/date-time` sub-path, the types `Breadcrumb` and
    `BreadcrumbInput`, `Scope` from its `./scope` sub-path, and every public name of its `./execution-context`
    sub-path (all but the framework-internal `contextProperties`, `contextBreadcrumbs` and header names), and `redact`,
    `secretKeys`, `composePolicies`, `redactUrl`, `redactQueryString`, `redactHeaders`, `maskKeepLast` and `pseudonymize`, the value
    detectors `valueDetectors`, `jwt`, `bearerToken`, `creditCard`, `email`, `awsAccessKey`,
    `githubToken` and `stripeKey` (with `RedactionPolicy`, `KeyMatcher`, `Detector`, `RedactOptions`,
    `RedactStringOptions`, `MaskOptions`, `PseudonymizeOptions`, `Replacement`) from
    `@vipengele/ts-core-redaction`, and every name on the root of `@vipengele/ts-core-http`, of
    `@vipengele/ts-core-resilience` and of `@vipengele/ts-core-openapi-client`, named individually and not aliased (ADR-0036); their `./logging`,
    `./otel` and `./response-cache` sub-paths are not re-exported.
- A sub-path of `@vipengele/ts-core-common` needs both a `tsup.config.ts` entry and a
  `package.json` `exports` key; `src/package-exports.test.ts` fails when either is missing.
- `.github/actions/changed-projects` — the projects a change affects; CI builds only those.
- `docs/adr/` — architecture decision records. Read before revisiting a decision recorded there.
- `docs/ARCHITECTURE.md` and `docs/THREAT_MODEL.md` — module boundaries and invariants, and the trust
  and logging rules. Read before work that touches either.
- `docs/guides/` — usage guides, per package or per subject.
- `docs/release-notes/` — the notes of the versions released together, up to 0.3.0 (ADR-0049). A
  later release is in the package's `CHANGELOG.md`, which toleo writes.

## Commands (run from `source/<project>`)

```bash
pnpm build          # turbo run build — tsup bundles, tsc emits declarations, in dependency order
pnpm type-check     # turbo run type-check
pnpm test           # turbo run test — vitest under Node and Chromium, 100% v8 coverage, gated by lydite
pnpm lint           # biome lint . --error-on-warnings
pnpm format:check   # biome format .
```

The browser half of the suite needs Chromium once: `pnpm exec playwright install chromium`.

## Runtimes

Every package runs unchanged in the browser and in Node 24+. `vitest.shared.ts` runs each
`*.test.ts` in both a `node` and a `chromium` Vitest project; a suite that only makes sense in one
runtime is named `*.node.test.ts` or `*.browser.test.ts`. Coverage is the union of both runs.
Runtime-specific code is chosen by feature detection or conditional `exports`, never by assuming
`window` or `process` exists. workerd is exercised for `ts-core-auth`, `ts-core-host`,
`ts-core-httpserver` and `ts-core-observability` alone, each by a `*.node.test.ts` test that runs the
built package in the `workerd` binary. `ts-core-jsonschema` runs there too, bundled from its source.
`@vipengele/ts-core-common/runtime` (`detectRuntime`,
`detectCapability`) is where that detection lives.

Shipped `src/` never imports a `node:` specifier outside `import type`: a Biome grit plugin
(`source/<project>/biome/no-node-imports.grit`, run by `pnpm lint` and checked against its
fixtures by `biome/check-node-import-ban.mjs`) rejects it, and a Node built-in is reached through
`process.getBuiltinModule("node:…")` (ADR-0004). Test files are exempt.

## Packages

ESM only, `"sideEffects": false`, `files: ["dist"]`, zero runtime dependencies outside the
framework unless a package says why. `@opentelemetry/api` is an optional peer where trace
correlation needs it — a consumer without OpenTelemetry pays nothing. A custom error extends
`VipengeleError` and ships with a `code` and a type-guard, never a bare class a caller checks with
`instanceof` (`agentic/rules/custom-errors-carry-a-code-and-a-type-guard.md`, ADR-0002).

## Workspace and dependency policy

- `@vipengele/*` packages publish to the public npm registry; installing and building need no token.
- A project's `pnpm-workspace.yaml` enforces `minimumReleaseAge`, `trustPolicy: no-downgrade`, and
  `blockExoticSubdeps: true` for supply-chain hygiene, plus `overrides` for specific
  provenance-driven pins (see the comments in that file before touching `overrides`).
- New dependencies with a postinstall script need an entry in the project's `pnpm-workspace.yaml`
  `allowBuilds`, or pnpm silently skips the script.

## CI

- `.github/actions/changed-projects` lists the `source/` projects a diff touches. A change to a shared CI file (`ci-*.yml`, that action, `.lydite/`)
  selects every project; a change that touches no project (docs, agentic instructions) selects
  none and the stages skip.
- `ci-build.yml` runs, per affected project, `pnpm lint`, `pnpm format:check`, `pnpm build`,
  `pnpm type-check`.
- `ci-test.yml` installs Chromium and runs `pnpm test` per affected project. The `lydite` stage
  gates coverage separately, running each `.lydite/components.yml` component's suite itself.

## Release

Every published package is released by toleo on its own version (ADR-0049), and merging the release
pull request `toleo release` opens is the release. Nobody pushes a tag. The `release` skill walks the
whole sequence.

- `.toleo.yaml` lists the packages. `toleo repo sync` renders `.github/workflows/toleo.yml` and
  `.github/actions/toleo` from it, so run it after changing the list or a dependency between packages.
- `toleo-build.yml` holds no credentials and hands `dist/` on as an artifact; `toleo-ship.yml` holds
  the OIDC token and publishes with provenance through npm trusted publishing. Publishing is
  idempotent, so a re-run finishes a partial release rather than failing on what already landed.
- A pull request title is a Conventional Commit, and it is the changelog line and the version bump of
  every package the change touches.
- A brand-new package name must be created by a one-time manual publish before a trusted publisher
  can be enrolled on it.
