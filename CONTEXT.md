# Vipengele TypeScript

The TypeScript framework of the vipengele platform: runtime-agnostic libraries for the browser and
Node.

## Language

**Project**:
A self-contained pnpm workspace under `source/<project>/`. Its packages are
released one by one, each on its own version (ADR-0049). `core` is the first.
_Avoid_: package (a project holds several), module, repo

**Package**:
One published npm package inside a project, named `@vipengele/ts-<project>-<name>`. The umbrella
`@vipengele/ts` is the one exception (ADR-0003).
_Avoid_: library (ambiguous between package and project)

**Runtime**:
An environment a package must work in unchanged. The first-class runtimes are the browser
(exercised in Chromium) and Node 24+; every suite runs in both unless it is named
`*.node.test.ts` or `*.browser.test.ts`.
_Avoid_: platform (vipengele is the platform), environment (that is `production`, `staging`, …)

**Redaction**:
Removing or masking secrets and personal data from a structured value before it leaves the
process. Owned by `@vipengele/ts-core-redaction`.
_Avoid_: scrubbing, sanitizing (sanitizing also means escaping for output)

**Redaction Policy**:
What to redact and how: a set of Key Matchers, optionally a set of exceptions (Key Matchers whose
keys are never redacted, even when a rule matches them), optionally a set of Detectors, and the
Replacement applied where a rule or a Detector matches. Composable presets are
`@vipengele/ts-core-redaction`'s own concern to add on top, not a separate glossary term: a preset
is a Redaction Policy.

**Key Matcher**:
One rule a Redaction Policy tests an object key against: an exact string, a regular expression,
either compared case-insensitively, or a word-segment match that finds whole words in a key
regardless of its casing or separators (`api key` matches `APIKey` and `x-api-key`, and `token`
matches `csrfToken` but not `tokenizer`).

**Detector**:
One rule a Redaction Policy tests the text of a string value against, however the value is keyed: a
pattern, optionally a check that confirms a candidate match. Only the span a Detector matches is
replaced; the rest of the string is kept. Built-in Detectors cover secrets and personal data that
have a recognizable shape, such as a JWT, a card number or an email address.
_Avoid_: scanner, pattern (a Detector may confirm a match as well as find one)

**Replacement**:
What a matched Key Matcher's value, or a Detector's matched span, becomes: `"[REDACTED]"` by
default, or a caller-supplied function of the matched value and key, so partial masking and
pseudonymization are additional Replacements, not a different mechanism.

**JSON-safe**:
Describes a value that survives `JSON.stringify` unchanged in meaning and is bounded in size: no
cycles, no `bigint`, `Map`, `Set`, function or symbol, and capped depth, breadth and string length.
Every value a Sink or Transport receives is JSON-safe. Owned by `@vipengele/ts-core-common`.
_Avoid_: serialized (that is a value already turned into text), sanitized

**Logger**:
A handle bound to one Category that emits Log Records. Obtained from
`@vipengele/ts-core-observability/logger`. `with` derives a Logger that carries Bindings, and every
record also carries the properties of the Execution Context it was written under.

**Binding**:
An attribute a Logger carries from `with` and puts on every record it emits. It lies over the
Execution Context's properties and beneath the attributes a call passes.
_Avoid_: context, default attributes

**Logger Provider**:
The level configuration and Sinks a set of Loggers share. The process has one default provider,
shared by every copy of the package loaded into it; an isolated provider serves tests and hosts
that keep tenants apart.
_Avoid_: logging platform (vipengele is the platform), logger factory, settings

**Category**:
A dotted name (`services.editing`) identifying where a record comes from. Levels are configured per
category prefix, and the longest matching prefix wins.

**Level Spec**:
A short string of `category:level` entries naming how verbose each Category is
(`*:warn,react:debug`). A bad entry is skipped with a warning rather than failing the rest.
_Avoid_: settings, filter string

**Level Source**:
A place a Level Spec is read from: the Node environment (the operator's last word, always applied
last), the page URL, or browser storage (the last two opt-in, never read by a library on its own).
Distinct from a Sink, which is where records go.

**Console Handle**:
A function the application installs on the global object so a developer can change Levels live from
a browser or Node console. It confirms every change with a Log Record of its own, and says when a
Level Source with higher precedence holds a Category's Level.

**Log Record**:
One structured log entry: time, level, category, message, attributes, the identity of the Execution
Context it was written under, and optionally an error.
_Avoid_: line, log line (a record is not text until a Formatter makes it so)

**Trace Correlation**:
Tying a Log Record to the OpenTelemetry span its Execution Context holds, so a backend can join the
record to its trace. A record whose context holds no span carries no correlation.
_Avoid_: tracing (that is opening spans), context (see Scope's own _Avoid_)

**Sink**:
Where Log Records go: the console, a stream, a buffer, an exporter. A logger configuration may
hold several.

**Batch Sink**:
A destination that takes many Log Records at once, each with the Resource it was written under. A
Batching Sink feeds one; on its own it is not a Sink.
_Avoid_: bulk sink, exporter

**Batching Sink**:
A Sink that holds Log Records and hands them on in batches — when enough have gathered, when an
interval passes, when asked to flush or close, and when the page hides or, if chosen, the process
exits. It drops a record only when it cannot hold or hand it on.
_Avoid_: buffered sink, async sink, queue

**Formatter**:
Turns a Log Record into what a console prints. It decides how a record looks, never where it goes:
the Sink that holds it picks the destination.
_Avoid_: serializer, renderer, layout

**Log Processor**:
A step that sees a Log Record before a Sink does and returns it, a replacement, or nothing to drop
it. A processor registered on the configuration runs ahead of every Sink; one registered with a Sink
runs ahead of that Sink alone.
_Avoid_: filter, middleware, interceptor

**Reporter**:
The error reporter from `@vipengele/ts-core-observability/errors`: captures errors, normalizes
them into Error Events and hands them to a Transport.

**Error Event**:
One captured error after normalization and enrichment: the exception chain with parsed stack
frames, its mechanism (handled or unhandled, and what caught it), its attributes and the identity of
the Execution Context it was captured under.
_Avoid_: exception (that is one link of the chain), issue (a grouping on the backend)

**Error Event Processor**:
A step that sees an Error Event before the Transport does and returns it, a replacement, or nothing
to drop it. A Reporter runs its processors in the order added, then one last processor that has the
final word on what is sent.
_Avoid_: filter, middleware, interceptor

**Sampling**:
Keeping only a chosen fraction of Error Events or Log Records, picked at random, before any work is
spent on the rest. A decision of the Reporter or the Logger, never of a Transport or a Sink. A
sampling rule on the Logger applies to `trace`, `debug` and `info` by default; `warn` and above
always pass, the counterpart of the Reporter letting an unhandled Error Event through.
_Avoid_: rate limiting (a Rate Limit caps volume; Sampling keeps a fraction of any volume)

**Deduplication**:
Dropping an Error Event that repeats the one the Reporter last let through, so an error raised over
and over in a loop is reported once per unbroken run of repeats. An unhandled Error Event is never
deduplicated.
_Avoid_: grouping (the backend groups events into issues)

**Rate Limit**:
A cap on how many Error Events a Reporter sends, or Log Records a Logger writes, over time,
allowing a short burst. On the Reporter it protects the backend from a flood of reports, not the
process from the work of building them, and never holds back an unhandled Error Event. On the Logger
it also saves the work of building the record, and by default holds back only `trace`, `debug` and
`info`; `warn` and above always pass.
_Avoid_: throttling, sampling (Sampling keeps a fraction regardless of volume)

**Frame**:
One parsed entry of an Error Event's exception stack: a function, a file, a line and a column, each
present only when the engine reported it. Frames are ordered as the engine prints them, so the
first is the throw site.
_Avoid_: stack line (a frame is parsed, not text), call site

**In-app**:
Describes a Frame that is the application's own code, as opposed to a dependency, a runtime builtin
or a file the engine did not name. Which code counts as the application's is configured per Reporter
by its project root; with none set, every Frame that is not a dependency or a builtin is in-app.
_Avoid_: first-party, user code

**Runtime identity**:
The family `detectRuntime` from `@vipengele/ts-core-common/runtime` reports code is executing in:
`browser`, `worker`, `node`, `deno`, `bun`, `edge` or `unknown`. Wider than the two tested
Runtimes — Node and Chromium — which are the only ones every suite runs in; the rest are detected
and branched on, not exercised by the suites. workerd is exercised for `ts-core-auth`,
`ts-core-host`, `ts-core-httpserver`, `ts-core-jsonschema` and `ts-core-observability` alone.
_Avoid_: platform, environment

**Scope**:
The attributes a Log Record and an Error Event are enriched from: the properties of an Execution
Context and of its ancestors, the innermost value winning, passed with the context and never read
from ambient state. A property can never take the name of a Resource key. In code, the name `Scope`
covers only the reading and writing of the Resource.
_Avoid_: request context, MDC-style ambient data

**Execution Context**:
The Scope that stands for one execution — a request, a job, a start-up — and is passed explicitly to
everything that logs, reports or calls out. Written `ExecutionContext`. It has an Execution ID and
a chain of the IDs above it, and it is required wherever something is logged or reported.
_Avoid_: request context, context (alone), Cloudflare's `ExecutionContext` (the `waitUntil` handle)

**Root Context**:
The one Execution Context each realm (a process, a page, a Worker isolate) starts with. Every other
context descends from it, and a source that has no context to take records under it.
_Avoid_: default scope, global context

**Execution ID**:
The identifier of one Execution Context. It crosses services as the Upstream ID, so the callee's
chain continues the caller's.
_Avoid_: Correlation ID, Request ID

**Correlation ID**:
The identifier of one operation across every service that takes part in it. It is started once, by an
explicit call, and everything beneath inherits and forwards it unchanged. The Root Context has none.
_Avoid_: Execution ID, trace ID (that is OpenTelemetry's)

**Upstream**:
The service that calls us; **downstream** is the service we call. The Upstream ID is the Execution ID
of the context that sent the call, and the upstream service is its service name. Both are labels a
caller claims, never grounds for access.
_Avoid_: caller, parent (a parent is a context in the same chain)

**Request ID**:
The identifier of one inbound HTTP request at one server, returned to the caller on the response.
_Avoid_: Execution ID, correlation id

**Security Context**:
Who an execution runs as: a principal established by the code that authenticated it, written on
every Log Record of that execution. An Execution Context's own is never changed; one derived from it
inherits it, and may establish another only when the inherited principal is the system.
_Avoid_: user (a principal may be a system), session

**Operation**:
One method and path an OpenAPI document declares. An HTTP server exposes its Operations and its
health endpoints and nothing else; anything else is not found. An OpenAPI Client calls them by
method and path.
_Avoid_: route, endpoint

**OpenAPI Client**:
What a program calls the Operations of one API through, checked by the type checker against an API
Shape. It sends every call through an HTTP client the application built, and never sees the document
itself.
_Avoid_: SDK, generated client (nothing is generated by the framework), HTTP client (the one beneath it)

**API Shape**:
What the types of a program say of an API's Operations: their parameters, bodies and Answers. The
application generates it from its OpenAPI document, and it exists only while type checking.
_Avoid_: schema (that is a part of the document), contract

**Answer**:
What an Operation returned, with its body typed by its status. A call receives the successful
Answers and those of the other statuses it names.
_Avoid_: result, reply, Http Response (one read without types)

**Unexpected Answer**:
A response a call did not name: another status, another media type or a body that cannot be read. It
is raised as an error, which carries the status and any problem details.
_Avoid_: undeclared answer (a call cannot tell what the document declares)

**Schema Validator**:
What decides whether a value satisfies a JSON Schema: `@vipengele/ts-core-jsonschema`. An HTTP server
compiles the schemas of its OpenAPI documents with it, the same on every host.

**Authenticator**:
What says who the caller of an HTTP server is, from the request's credentials. Its principal becomes
the Security Context of the request. It grants nothing.
_Avoid_: ID Token Verifier (that judges one kind of token; an Authenticator may use one), auth

**Authorizer**:
What the application decides with whether an authenticated caller may run an Operation. It is given
the Operation with the security the document declares; the server interprets none of it.
_Avoid_: permissions, scopes (one thing an Authorizer may look at)

**Carrier**:
What actually threads a value across an async call chain on one runtime: `AsyncLocalStorage` on
Node, a native `AsyncContext.Variable`, or a synchronous stack as the universal fallback, tried in
that fixed order (ADR-0004).
_Avoid_: context (OpenTelemetry's word for its own propagation object)

**Resource**:
What a process says of itself: which service, release, environment and runtime is
emitting. Set through `Scope.setResource`, and sent once alongside Log Records and Error Events
(a Sink's and a Transport's second argument), never repeated inside each one. It holds eleven
reserved keys: the service's name, version, dist and deployment environment, which the application
sets, and the runtime, operating system, browser and device, which a Reporter detects into any key
still unset.
_Avoid_: global tags, global context

**Release**:
The version of the application that is running, held in the Resource as `service.version`. Set once
through `Scope.setResource`, so the Logger and every Reporter report the same one. Bugsnag and Sentry
call it `release`.

**Environment**:
The deployment an application runs in (`production`, `staging`), held in the Resource as
`deployment.environment.name`. A Reporter can be limited to an allow-list of them. Bugsnag calls it a
release stage.
_Avoid_: Runtime (the Runtimes are Node and the browser), stage

**Dist**:
A build distinguisher within one Release, held in the Resource as `service.dist`. A vipengele
extension to OpenTelemetry's names; Sentry calls it `dist`.

**Unit of Work**:
One request, job or message handled end to end — the span of work whose Breadcrumbs belong
together, and that shares one Breadcrumb trail. An Execution Context either continues the Unit of
Work it was derived from or begins a new one. In the browser the page is the only unit of work.

**Breadcrumb**:
A timestamped entry — a message, optionally a category, level and data — recording something that
happened in a Unit of Work (a request, a click, a Log Record). The recent entries of a Unit of Work
form a bounded trail, oldest dropped first, and an Error Event carries the trail as it stood when it
was raised. An Execution Context's entry point is only its label, not a Breadcrumb.

**Instrumentation**:
A source that records Breadcrumbs from a runtime global (`console`, `fetch`, `XMLHttpRequest`,
`history`, `document`) by wrapping it. Each global is wrapped at most once per realm, however many
Reporters ask for it, and the original is put back when the last one lets go (ADR-0028). Added to a
Reporter as an Integration (`autoBreadcrumbs`).
_Avoid_: auto-instrumentation, monkey patch

**Transport**:
What delivers Error Events (and exported Log Records) out of the process: console, HTTP JSON, OTLP.
Owns batching, retry, `flush()` and `close()`. It drops an Error Event only when it cannot deliver
it; whether an event is reported at all is the Reporter's decision.
_Avoid_: exporter (OTel's word; use it only for OTLP specifically)

**Offline Queue**:
The IndexedDB store a Transport or Sink writes to when it cannot deliver a batch, and replays when
it is created and when the network returns. It is opt-in, bounded, and keeps what it holds over what
arrives.

**Response Cache**:
The Filter that keeps an HTTP response next to its validator (`ETag` or `Last-Modified`) and, on the
next identical read, asks the server whether it changed and answers from what it kept when it did
not. It decides no freshness of its own, and a refresh that fails is returned as a failure, never
replaced by what it kept; a caller who wants the kept response asks for it instead of refreshing.
_Avoid_: HTTP cache (it is private to one user and one Partition), token cache (a Token Store holds
tokens)

**Response Store**:
Where a Response Cache keeps its entries: in memory, or in IndexedDB bounded by size. A store that
cannot open, read or write makes that call a bypass and reports it; it never fails a request.
_Avoid_: Token Store (holds OAuth2 tokens), Offline Queue (holds undelivered bodies)

**Partition**:
The name a Response Cache keys every entry under, standing for whose requests they are. A request
with no Partition is neither served from the store nor written to it. Entries of two Partitions never
meet.
_Avoid_: tenant, namespace, user id (what a Partition stands for is the caller's choice)

**Locale**:
The language-and-region convention a number or a date is read and written in. Defaults to the
Runtime's own and can be constructed to override it. One value serves numbers and dates, so the two
in one application follow the same convention.
_Avoid_: language (a locale also fixes region-specific conventions), culture

**Local Value**:
A date, a time or a date and time with no time zone: `LocalDate`, `LocalTime`, `LocalDateTime`.
It names a point on a calendar or a clock face, not an instant. The zone is consulted only to
read the current moment (`now()`), never to build, compare or format one. Owned by
`@vipengele/ts-core-common`.
_Avoid_: timestamp, instant (an Instant is the term for a point on the timeline), `Date` (carries
an implicit zone)

**Instant**:
A point on the UTC timeline, to the nanosecond, independent of any calendar or zone. It becomes a
Local Value only by being read in a Zone. Owned by `@vipengele/ts-core-common`.
_Avoid_: timestamp, `Date` (millisecond-only, and carries an implicit zone)

**Zone**:
A named IANA time zone, such as `Europe/Berlin`, whose rules fix the UTC offset at each Instant. A
UTC offset like `+05:30` is not a Zone: it has no rules of its own. Represented by `ZoneId`.
_Avoid_: timezone (write "time zone" in prose; `ZoneId` is the type), offset

**Zoned value**:
A Local Value of date and time paired with a Zone, which together fix exactly one Instant. Where
the zone's rules make a local time ambiguous or nonexistent, the pairing is what resolves it.
Represented by `ZonedDateTime`, which also holds the offset the date and time read in.
_Avoid_: datetime with offset, timestamp

**Disambiguation**:
The mode that settles a Gap or an Overlap when a local value is resolved in a Zone: `compatible`
(the default, as in `java.time`), `earlier`, `later` or `reject`. Passed as the `disambiguation`
option wherever a local value meets a zone.
_Avoid_: resolver, strategy, policy (a Redaction Policy and a Resilience Policy are unrelated)

**Gap**:
A span of local time a Zone skips when its offset moves forward, such as 02:00 to 03:00 on a
spring-forward night. A local value in it names no Instant.
_Avoid_: DST hole, nonexistent time

**Overlap**:
A span of local time a Zone reads twice when its offset moves back, such as 02:00 to 03:00 on a
fall-back night. A local value in it names two Instants.
_Avoid_: ambiguous time, repeated hour

**Integration**:
A piece a Reporter installs when it is created and removes when it is closed, such as a listener on
global state. Added to the builder by `name`; adding the same name again replaces the earlier one.

**Global Handler**:
The Integration that captures the errors nothing else caught: the uncaught exceptions and unhandled
rejections of a Node process, the `error` and `unhandledrejection` events of a browser page.
Its events are always unhandled.

**Exit Policy**:
What a Node process does after a Global Handler captures an error: `"exit"` or `"continue"`. The
caller chooses each one; there is no default.

**Filter**:
One step of an HTTP client's Filter Chain. It has a name and an order, receives the Http Context and
a `next` that runs the rest of the chain, and returns the response, so it can change the request,
change the response, repeat the call or stop it. Unlike a Log Processor, which sees one Log Record
on its way to a Sink, a Filter wraps a whole request and its response.
_Avoid_: interceptor, middleware, processor

**Filter Chain**:
The Filters of one HTTP client sorted by ascending order, lowest outermost, in front of the dispatch
that calls `fetch`. Two Filters share an order only when every Filter at that order allows the tie.
_Avoid_: pipeline, interceptor stack

**Order**:
The number that places a Filter in the Filter Chain; lower runs outermost. Named bands (observability,
response cache, auth, then the resilience Filters, then attempt) fix where each kind of Filter sits,
and a Filter outside the retry band runs once per call while one inside it runs once per Attempt.
_Avoid_: priority, position, band (a band is a named range of orders)

**Attempt**:
One dispatch of a request through the Filters inside the retry band. The first dispatch is attempt
1; each retry is the next. Attempts of one call share its attributes but not its request.
_Avoid_: try, retry (a retry is every Attempt after the first)

**Replay**:
The second send of a request that an authorizing Filter makes after a 401 with a fresh token. It
re-enters every Filter inside the auth band once, with a fresh retry budget, and is never made for a
one-shot body.
_Avoid_: retry (that belongs to an Attempt)

**Request Builder**:
The immutable value an HTTP client hands out to describe one request; each step returns a new
builder, and a terminal (`send`, `exchange`, `json`, `text` or `void`) dispatches it.
_Avoid_: request object, fluent client

**Terminal**:
A Request Builder method that sends the request and chooses what comes back: the raw response, an
Http Response, parsed JSON, text or nothing.
_Avoid_: executor, finisher

**Resilience Policy**:
A reusable guard around an async call: retry, timeout, circuit breaker, rate limiter or bulkhead. A
policy wraps one call and can be composed with others, first outermost. It is unrelated to a
Redaction Policy or an Exit Policy.
_Avoid_: strategy, handler

**Resilience Registry**:
The holder of named Resilience Policies, one per kind and name, built from layered configuration
(built-in defaults, then the registry's defaults, then per-name configuration, then the creating
call's own). It also reports every policy's events and composes a name's policies in a fixed order.
_Avoid_: container, factory

**Scheduler**:
The injected way to wait and to set timers, so code that depends on time can be driven by a virtual
one in a test. The system one is `systemScheduler`.
_Avoid_: timer, sleeper

**Clock**:
The injected source of the current time, so code that reads the time can be given a fixed or virtual
one in a test.
_Avoid_: now function, time provider

**Http Context**:
The state one attempt of one request carries through the Filter Chain: the request, the attributes
filters hand each other, the attempt number and the `fetch` to dispatch through. Each Attempt gets a
context built from the call's base context, and every context of a call shares its attributes; the
Replay after a 401 runs on a fork of the context the authorizing Filter received. Which one-shot bodies have been sent
is recorded realm-wide, not per context, so no call, attempt or builder can send the same one twice.
_Avoid_: request context, exchange

**Http Response**:
A response read without status conversion, returned by `exchange()`: its status, headers and the raw
`Response`, with `json`, `text` and `discard` to read or drop the body.
_Avoid_: result, reply

**Token Source**:
What acquires an OAuth2 access token for the HTTP client when it holds none it can use, such as by
the client-credentials grant. It says when the token it returns stops being valid, and why a new one
is wanted is passed to it.
_Avoid_: token provider, token manager

**Token Store**:
Where the HTTP client keeps the access token it holds between requests. The default belongs to one
filter; a caller can supply one to share a token or keep it elsewhere.
_Avoid_: token cache

**Token Coordinator**:
What lets every tab of one origin share a single OAuth2 access token: one tab refreshes at a time,
the others adopt the result, and a sign-out reaches all of them. It wraps a Token Source and is
named by a Coordination Scope.
_Avoid_: token manager, session

**Coordination Scope**:
The explicit name under which tabs share one Token Coordinator. Two clients on one origin share a
token only when they name the same scope; it is never derived from a URL.
_Avoid_: namespace, channel name

**Token Generation**:
One number, shared by every tab of a Coordination Scope, that rises each time a new access token
replaces the last. A request sent with an older generation than the current one failed on a token
that has since been replaced.
_Avoid_: token version, epoch

**ID Token Verifier**:
What decides whether an identity token presented to an application is one it accepts: issued by the
provider, meant for this application, unexpired and naming an allowed email. It authenticates an
incoming caller; a Token Source acquires a token for outgoing calls.
_Avoid_: authorizer (it grants no permissions), authenticator, token validator

**Refusal**:
An ID Token Verifier's answer that it does not accept a token, with the reason. It is for the
application to act on and log, never to show the caller. Keys that cannot be fetched are a reason of
their own, distinct from anything wrong with the token.
_Avoid_: error, rejection (that is a promise failing)

**Host**:
The one object a service creates to read its Configuration, set up logging, start the Root Context
and run its Hosted Services. It is passed to what needs it and never looked up. A Worker's Host has
nothing to run and sets itself up on the first request.
_Avoid_: application, container, server; a runtime such as Fastify or Workers (see Server Adapter)

**Hosted Service**:
Something a Host starts, waits on and stops, such as an HTTP server. Finishing without an error is
not a failure.
_Avoid_: daemon, worker, job, service (alone, that is the whole program)

**Grace Period**:
The time all the Hosted Services of a Host share to stop once it has been told to end. Past it, what
is left is closed by force and the run has failed.
_Avoid_: timeout, drain delay

**Server Adapter**:
The package that puts the HTTP server on one platform, such as Fastify or Cloudflare Workers.
_Avoid_: host (that is what runs the server), driver

**Configuration**:
The typed settings of a service, built from Configuration Layers once at start-up. Its defaults
declare every key and the type of each.
_Avoid_: options (arguments given in code), settings

**Configuration Layer**:
One place Configuration values come from: the defaults, a file, the environment or the command line.
A later layer wins over an earlier one, key by key.
_Avoid_: provider, Level Source (that is for logging alone)

**App credential**:
What a GitHub App authenticates with: its private key, exchanged for an Installation Token. Code
that only uses a token never needs it.
_Avoid_: App token, machine token

**Installation**:
One GitHub account's install of a GitHub App, which the App acts on with an Installation Token.
_Avoid_: tenant, connection

**Installation Token**:
The short-lived token GitHub gives for one Installation, narrowed, when asked, to named
repositories and permissions.
_Avoid_: App token, session token
