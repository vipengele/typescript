# Threat model

Read this before writing, reviewing or triaging code that touches access, secrets, personal data,
logging, untrusted input or network exposure. To report a vulnerability, see
[SECURITY.md](../SECURITY.md).

Package paths are under `source/core/packages/`. ADR numbers refer to [adr/](adr/).

## What this is and where it runs

A set of TypeScript libraries published to the public npm registry. They run
inside somebody else's application, in a browser page or worker, in Node and in workerd, with whatever
that process or page can already do. Nothing here is deployed. `httpserver` answers the requests an
application's host hands it, so in such an application anyone who can reach the host reaches it (see
[The HTTP server's trust boundary](#the-http-servers-trust-boundary)). The
repository also holds the workflow that publishes the packages.

## What we protect

1. The published packages: a release runs in every application that installs it.
2. The access decision of `@vipengele/ts-core-auth`, which can be an application's whole access control,
   and that `@vipengele/ts-core-httpserver` runs the handler of an Operation that declares security only for a
   caller its authenticator establishes and its authorizer allows.
3. The credentials applications hand to the HTTP client: OAuth2 client secrets, access tokens and
   refresh cookies.
4. Secrets and personal data in what the logger, the reporter and the tracing helpers write or send.
5. The separation of one user's stored responses, and one request's log context, from another's.

## Who is trusted

- **The application that uses a package**, with everything it configures: options, policies, processors,
  detectors, an injected `fetch`, a server's documents, handlers, health checks, authenticator, authorizer
  and allowed hosts and origins. So is every script on its page and all code in its process, which share
  the global object, the browser storage and the channel between tabs with these packages.
- **The application, to choose which hosts are called.** The HTTP client sends a request to the address it
  is given. What it guarantees is that a bearer token stays on the configured origin.
- **The repository's maintainers, and the operator** who runs and configures the application. The
  environment, arguments and Worker bindings a Host reads are the operator's: `handle` is given the
  bindings, and nothing of the request.
- **The owner's own tools** in CI: `gt`, `toleo`, `lydite` and `agentic-toolkit`.

Pull request content, forks, issue text, anything fetched from the network and every request an HTTP
server receives are not trusted. Trust in a
party does not extend to the content of a change under review. That is untrusted whoever wrote it.

## Untrusted input

| Input | Enters at | Before it is used |
|---|---|---|
| An identity token a caller presents | `auth/src/google/id-token-verifier.ts` | accepted only when every check passes; no option skips one (ADR 0042) |
| Correlation and upstream IDs from a caller | `common/src/execution-context/validation.ts` | a malformed value is ignored; they are labels a caller claims and never decide access (ADR 0043) |
| The target and method of a request to an HTTP server | `httpserver/src/pipeline.ts`, `httpserver/src/routing/` | the path is matched against the declared ones in linear time and decoded after matching; a broken escape is 400; an undeclared path is 404 and an undeclared method 405, or, where the server has an authenticator or any operation is secured, both are the 401 of a secured operation to a caller without valid credentials, so that it cannot map which paths exist. The parameters in the path and the query are read only for an operation that is served: each is converted to a type its schema allows and judged by that schema, a number that JavaScript rounds both as written and as rounded, an undeclared query parameter is refused (one an `apiKey` security scheme in effect names counts as declared and is given to no handler), and a handler gets the declared ones alone (`httpserver/src/parameters/`). Only the host bounds the length of the target |
| `X-Correlation-Id`, `X-Upstream-Id`, `X-Upstream-Service` and `X-Request-Id` of such a request | `httpserver/src/request-context.ts` | a malformed value is ignored, and a new Request ID drawn; they are labels and never decide access |
| `traceparent`, `tracestate` and whatever else the application's propagator reads, with `./otel` | `httpserver/src/otel/server-tracing.ts` | the server span starts a new trace and only links to the caller's span, when that is valid, so a caller chooses neither the trace nor its sampling; `continueTrace`, off by default and for servers only trusted callers reach, continues the caller's trace, sampling flag included; the caller's baggage is dropped either way; headers the propagator throws on are ignored; they are not read when a span is active already |
| `Host`, or the authority of an absolute target, of such a request | `httpserver/src/boundary/hosts.ts` | a request for a host that is not `localhost`, an IP literal or allowed is a 421 before anything else reads it; one that names no host passes, since a browser always names one |
| `Origin` of such a request, and the headers of a CORS preflight | `httpserver/src/boundary/origins.ts`, `httpserver/src/boundary/cors.ts` | an `Origin` that is not allowed is a 403, compared whole and ignoring case, with no wildcard; a request without one is served. CORS is off unless configured, and only an allowed origin is echoed in `Access-Control-Allow-Origin` |
| `Authorization`, `Cookie` and whatever else holds a credential of such a request | `httpserver/src/security/access.ts` | only the application's authenticator judges it, for a secured operation and for an undeclared path or method. `bearerAuthenticator` hands over a token only from a header that is one well-formed `Bearer` value. `undefined`, a throw and an invalid principal are all the same 401 |
| Any other header of such a request | `httpserver/src/parameters/`, `httpserver/src/body.ts` | a header or cookie the operation declares as a parameter is converted, judged by its schema and given to the handler, but for `Accept`, `Content-Type` and `Authorization`; an undeclared one is given to no handler. `Content-Type`, `Content-Encoding` and `Content-Length` decide how the body is read. An authenticator and a `Tracing` given to the builder receive them all. Only the host bounds their length |
| The body of such a request | `httpserver/src/body.ts` | read only after authorization, and refused past `maxBodyBytes`, 1 MiB by default, as it arrives; one of an undeclared media type is 415, and so is one with a `Content-Encoding` other than `identity` unless the operation declares that header: the server decodes nothing, so `maxBodyBytes` bounds the bytes as sent, and a handler that decodes them bounds the result itself. A body that has not arrived whole after `bodyTimeoutMs`, 30 seconds by default, is refused with a 408, so one that stalls holds its request no longer than that and has an access record. A JSON body is refused when it is malformed, repeats a name, nests more than 100 levels, holds a whole number written with digits only that a JavaScript number would round, or a number in any notation too large for one to be finite, or fails its schema, by which it is judged as written and, where JavaScript rounds a number in it, once more with the rounded numbers that the handler gets (`httpserver/src/rounding.ts`). A handler gets any other as bytes that nothing has checked |
| A JSON text and the value in it that an application judges by a schema | `jsonschema/src/json/reader.ts`, `jsonschema/src/schema/evaluate.ts` | the text is refused when it is malformed, repeats a name or is nested deeper than the caller allows; the work of judging grows with the size of the value times that of the schema, except that on values that hold no other it can grow with the square of the schema's size (never faster than linearly with the value, never exponentially), the call stack with neither, and a `pattern` never runs on a `RegExp`. Only the caller bounds the length of the text (ADR 0050) |
| Text and values an application logs, reports or redacts | `observability/src/logger/emit.ts`, `observability/src/errors/pipeline.ts`, `redaction/src/` | bounded, made JSON-safe and redacted; a string cannot make a built-in detector backtrack without limit (ADRs 0007, 0014) |
| A value an application puts in a path parameter of the OpenAPI client | `openapi-client/src/parameters.ts` | percent-encoded, and a segment it would leave empty, `.` or `..` is refused before anything is sent, so it cannot change the route |
| A problem body a server answers the OpenAPI client with | `openapi-client/src/answer.ts` | kept only when it parses to a JSON object, in a non-enumerable `problem` of the error, so it is in neither the message nor what logging or serializing the error writes (`openapi-client/src/errors.ts`); the HTTP client's body logging, when the application turns it on, redacts it like any body (ADR 0032) |
| Log text on its way to a console | `observability/src/logger/formatters/` | never placed in the console's format string (ADR 0018) |
| A token endpoint's answer | `http/src/auth/token-support.ts` | shape and lifetime checked, and the token checked against the bearer charset before it is stored or sent (ADR 0031) |
| Artifacts of the release build, which runs third-party install scripts | `.github/workflows/toleo-ship.yml` | unpacked apart from the checkout, refused when they hold anything but files and directories, and copied only to the package's `dist/` |

## The HTTP server's trust boundary

The boundary is `HttpServer.handle`: everything in a request is the caller's, and the documents, handlers,
authenticator, authorizer and allowed hosts and origins are the application's. A request passes the host check,
the origin check, authentication and authorization, in that order, before its parameters or body are read
(`httpserver/src/pipeline.ts`). The host and origin checks hold back browsers, against DNS rebinding and
cross-site requests; any other client sends the values it likes, so only authentication says who a caller is.
A browser sends no `Origin` with a plain cross-site `GET`, so an application that tells its callers by a cookie
changes nothing in a `GET`.

What a refusal tells a caller:

| Answer | Who gets it | What it tells |
|---|---|---|
| 421 `misdirected_request` | any caller naming a host that is not served | that host is not served |
| 403 `forbidden_origin` | any caller sending an `Origin` that is not allowed | that origin is not allowed |
| 204 to a preflight | any caller sending an allowed origin | the configured CORS methods and headers, the same for every path, so nothing of which paths exist |
| 400 `bad_request` for a broken escape | any caller | the target is malformed |
| 401 `unauthorized` | a caller without valid credentials, and every caller of a secured operation on a server that lacks an authenticator or an authorizer | credentials are needed, and the authenticator's challenge. It is the same for a secured operation, an unknown path, an undeclared method, a failing authenticator and such a server |
| 403 `forbidden` | an authenticated caller the authorizer refuses | the operation exists |
| 404 and 405 | an authenticated caller, or any caller of a server with no authenticator and no secured operation | which paths and methods exist |
| 400, 408, 413, 415 | a caller let through to the operation | what of its own request does not match |

Open operations and the health endpoints answer anyone who passes the host and origin checks.

## Logs, errors and telemetry

- Opaque internal IDs may be logged. A request or user object may be logged only when redacted.
  Credentials, session and reset tokens, and contact details, email addresses included, never are, except
  where a caller put one in the path of a request an HTTP server receives, as the rule on request paths
  below says. An IP address may appear in a server log or an audit record.
- **Every API method that takes an ID assumes it receives an opaque ID, so that ID is safe to log.**
  Passing an email address, a name or another contact detail as an ID is the caller's error. The user ID
  given to `userPrincipal` is one such ID: it is on every record and event of its execution, unredacted
  (`observability/src/context-fields.ts`).
- **The path of a request an HTTP server receives is logged and traced as sent, path parameter values
  included.** HTTP servers and proxies are assumed to log the URLs they handle, so an API that takes a
  credential, a reset token or a contact detail in its URL is the defect, and the record that shows the
  path is not.
- Attributes and an error's structured data are redacted by key with `secretKeys` before any processor,
  sink or transport sees them, and an error event's breadcrumbs before any processor or transport does
  (ADRs 0007, 0011, 0017, 0027). An application can replace the policy or switch it off.
- A processor that throws, or returns something malformed, drops the log record. It never lets the
  record through (ADR 0017).
- No error message, `cause` or log line of the HTTP client carries a token, a client secret or a token
  endpoint's response, and a URL in one passes through `redactUrl` (ADRs 0031, 0034).
- A request or response body is logged only when the application asks for bodies, and is reduced to its
  size when it cannot be parsed and redacted (ADR 0032).
- URLs in free text are redacted before the text is truncated and before value detectors run over it. A
  cut or a detector that comes first can hide a password from the scan.
- A verifier's refusal reason is for the application's log, never for the caller.
- A configuration error quotes only text that is not of the key's number or boolean type,
  JSON-escaped and cut to its first 100 characters. A URL in it is quoted as it is written, its
  credentials included, and the rule on URLs in free text above does not apply: logging a URL is
  accepted practice, and a password does not belong in one. A name the defaults do not declare may
  be a secret written in the wrong place, so it is never printed: the error gives its file and line,
  the position of the argument or the layer's `source`, and the nearest declared section around it.
  Only a declared key, section or argument alias is named. What a layer of the application's own
  puts in a `source` or a problem is printed as it is (`config/src/keys.ts`,
  `config/src/load-configuration.ts`, ADR 0047).
- A Worker's Host that cannot set up, and a Host whose log sink fails to flush, log the thrown error
  through a logger provider that writes to the console alone, bounded and escaped like any other record.
  The application's redaction and processors do not apply, so the record holds nothing they could mask
  by key but an error's `code`: of each error in the chain it has the type, code, message and stack,
  and it leaves out every other property, the content of a thrown value that is not an `Error`, and the
  Root Context's properties. Error messages and stacks are not scanned, a configuration error's quoted
  text included. The Worker's caller gets a 500 with
  `type`, `title` and `status` alone (`host/src/console-logger.ts`, `host/src/set-up.ts`,
  `host/src/host.ts`, `host/src/flush-sinks.ts`).
- An HTTP server's access record holds the method, the path without the query and with the secrets of any
  URL inside it redacted, the status and the duration, beside the context's Request ID, correlation and
  upstream IDs, execution and principal fields and, redacted, its properties. The path is the
  one sent, decoded, with the values of its parameters (`httpserver/src/access-log.ts`).
- A server's span holds the method, the same path, the path template and the status, and the thrown error
  of a request that failed with a server error, redacted, URLs in its message and stack included, with
  the policy given to `serverTracing`: `secretKeys` by default, none with `null`. That policy redacts the
  URLs inside the path too, on top of `secretKeys`. Of the request's headers it holds the caller's trace
  context alone, as its link or parent, and of the query nothing
  (`httpserver/src/otel/server-tracing.ts`).
- A request an HTTP server's authenticator establishes no caller for is one record, with the method, the
  path as the access record has it and the reason: at `debug` when the authenticator resolved to
  `undefined`, and at `warn`, which the default level writes, with the error when it threw or gave an
  invalid principal. The error's message must hold no credential (`httpserver/src/security/access.ts`).
- The text of an unexpected error of a handler is logged and never answered. A `RequestRefusedError`'s
  `message` and `errors` are answered, its `cause` is not (`httpserver/src/pipeline.ts`).
- A failure of the schema validator quotes no value it judged, and its JSON Pointer holds the member names
  that lead to what is refused, which the author of the value chose. A problem of a schema quotes neither the
  schema nor a `$ref`, which can hold credentials (`jsonschema/src/schema/evaluate.ts`, `jsonschema/src/errors.ts`).
- The errors of a request an HTTP server refuses are answered and not logged. They hold the names and
  JSON Pointers the request sent, and quote none of its values (`httpserver/src/request-shape.ts`).
- The record of a response an HTTP server refuses holds the method, the path as the access record has it,
  the operation's id, the keyword that refused the response and the JSON Pointer of what it refused. It
  holds no value of the response, and a member name of the pointer that the document does not declare in
  `properties`, `required` or `dependentRequired` is `*`
  (`httpserver/src/response-shape.ts`, `httpserver/src/pipeline.ts`).
- The health endpoints are open to anyone, and probes share the runs of the checks. After the first run, a
  server instance starts another run of a check only when the last one settled at least the reuse time
  ago, or had not settled 3 seconds after it started, however many callers there are. A check which
  ignores its `AbortSignal` can leave unfinished work behind after any run, and the server does not limit
  how much of it accumulates (ADR 0048). A failed check's name and error are logged, and the answer is one
  word (`httpserver/src/health/health.ts`).

## Mechanisms to reuse

- **Redaction**: `@vipengele/ts-core-redaction`. `redact` for structured values, `redactUrl`,
  `redactQueryString` and `redactHeaders` for text in transit, `redactUrlsInText` for free text. The
  observability package applies them through `observability/src/redaction.ts`.
- **Request URLs**: `resolveUrl` (`http/src/url.ts`) refuses a URL that carries credentials.
- **Tokens**: `http/src/auth/token-support.ts` parses a token response and checks the token. A bearer
  token goes only to the origin of the client's `baseUrl` unless the application passes `authorize`
  (ADR 0031).
- **A cookie-bound endpoint** is held to the page's origin and follows no redirect
  (`http/src/auth/same-origin-refresh-token.ts`, ADR 0034).
- **Values copied under a key somebody else chose** are defined as own properties or kept in an object
  without a prototype, so a key named `__proto__` stays data (`redaction/src/redact.ts`,
  `observability/src/logger/settings.ts`).
- **Publishing** holds no npm secret. The job that installs and builds has no publishing credential, and
  the job that has one runs no install script (`.github/workflows/toleo-build.yml`,
  `.github/workflows/toleo-ship.yml`).
- **Dependencies** wait seven days after publication, may not lose provenance, and run an install script
  only when it is listed (`pnpm-workspace.yaml` of each project).

## Secrets and releases

- **A stored secret is allowed only through a GitHub environment, and only when that environment is
  protected to the `main` branch.** A tag is no exception. The per-job `GITHUB_TOKEN` is not a stored
  secret.
- **Every repository releases through toleo**: merging the release pull request on `main` is the release,
  and no workflow releases from a pushed tag. (ADR 0049,
  `.github/workflows/toleo.yml`)

## Accepted risks

| Risk | Why it is accepted | Holds as long as |
|---|---|---|
| A secret written into a log message, or into the message or stack of an `Error`, reaches the sink as written | redaction works on keys and structure, and keeping secrets out of free text is the caller's (ADRs 0007, 0014) | the package README says so |
| A secret set under a configuration key of another type appears in the start-up error | a type error quotes the offending value, as in vipengele/go, so the wrong setting can be seen (ADR 0047) | only text that is not of the key's number or boolean type is quoted, cut to its first 100 characters |
| A password written in a URL that is set under a configuration key of another type appears in the start-up error | URLs are logged as a matter of course, so a password in one is the mistake of whoever wrote it, and the package does not mask it | the URL comes from the operator's own configuration |
| A credential, token or contact detail that an API takes in a request path is in the HTTP server's access record, error record and span | every server and proxy on the way is assumed to log URLs, so the defect is an API that puts one there | the query is not logged, and the secrets of a URL inside the path are redacted |
| Matching a `pattern` costs the length of the text times the size of the pattern, its counted repeats written out, and never more. One counted part of 1,000 copies can take 3 to 13 seconds on one text of 1 MiB, and counted parts one after another add up without a limit, so a pattern can take minutes, in which its thread does nothing else | the schema is the application's, and its author can put a `maxLength` beside a pattern, which is checked first, and a `maxItems` on an array of such strings, since a `maxLength` bounds one string only (ADR 0050) | the caller bounds the length of the text, and the member names that `patternProperties` matches are judged by `propertyNames` first, so that a `maxLength` there bounds them (`jsonschema/src/schema/evaluate.ts`); compiling refuses more than 1,000 copies of a part by counted repeats, nested counts multiplied (`jsonschema/src/schema/pattern.ts`); the HTTP server bounds a request body by `maxBodyBytes`, 1 MiB by default (`httpserver/src/body.ts`), and by default refuses to start when a schema of a parameter or a JSON request body has the type `string` or a `pattern` without a `maxLength`, has the type `array`, or no type and a keyword for items, without a `maxItems`, or has a `patternProperties` without a `propertyNames` that bounds the names (an `enum`, a `const` or, for an array, `items: false` bounds it too) (`httpserver/src/document/check-bounds.ts`), and it judges a request only up to its first failure, so that no pattern runs on a string over the `maxLength` beside it, nor on the items of an array parameter over its `maxItems` (`httpserver/src/parameters/read-parameters.ts`); a request with a number that JavaScript rounds is judged twice, which at most doubles the time (`httpserver/src/rounding.ts`). What is left to the body limit, and to its host for the query and the headers, is a string or a member name that a pattern under `not` matches where the schema around it has no type and no such bound, the sum of many strings that are each within their bound, and every string once the application calls `allowUnboundedSchemas`; nothing bounds the body of a response, which the application writes |
| With the default `maxBodyBytes` of 1 MiB, one JSON body of very small values can take over 100 MB of memory while it is checked, close to the 128 MB of a Worker: up to 111 MB was measured in Node, and workerd answered such a body with a heap of 80 MB. The figure is for one body, and bodies held at the same time in one isolate add up | a value keeps its place and its text so that a refusal can name it and a number is judged as written, and an application can lower the limit (ADR 0050); the owner confirmed the default of 1 MiB | a body past `maxBodyBytes` is refused as it arrives (`httpserver/src/body.ts`), the memory grows no faster than linearly with the body, and the guide tells an application on a small host to lower `maxBodyBytes` (`docs/guides/httpserver.md`) |
| `secretKeys` misses plurals and run-together names such as `apikey` | whole-word matching gives the default a meaning that can be stated; an application adds its own spellings (ADR 0011) | an application can add to the policy |
| With body logging on, a secret under an unlisted key and in no known shape is written | bodies are what a failed exchange is diagnosed from (ADR 0032) | body logging is off by default |
| A console breadcrumb holds the logged text unredacted in memory, where a `beforeBreadcrumb` hook sees it | the text is redacted when an event attaches it (ADR 0028) | redaction runs before any transport |
| On a server, correlation IDs and the service name go to every host the client calls, third parties included | one ID follows an operation across services (ADR 0043) | the values grant no access, and a client can switch them off |
| `..` in a request path can climb above the path of `baseUrl` | the path comes from the caller's own code, and the client cannot tell which part of the base is a boundary (ADR 0029) | the behaviour is documented |
| Concurrent token verifications without a usable key each fetch Google's keys, and a long outage there refuses everybody | workerd cannot share a fetch between requests, and an expired key may have been withdrawn (ADR 0042) | verification fails closed |
| Callers that reach many Worker isolates cause one run of a health check in each | the bound is per server instance, and isolates share no memory (ADR 0048) | each instance starts another run of a check only when the last one settled at least the reuse time ago, or had not settled 3 seconds after it started, whatever the number of callers |
| A health check that ignores its `AbortSignal` can leave unfinished work behind after every run, and the server does not limit how much accumulates | waiting for a run that timed out would keep a recovered server down (ADR 0048) | the README tells authors to pass the signal on, and each instance starts another run of a check only when the row above allows it, whatever the number of callers |
| `@vipengele/*` packages skip the seven-day wait | they are published from this organisation's repositories, with provenance, by trusted publishing (`pnpm-workspace.yaml`) | they are published that way |
| The owner's own tools, such as the `gt` workflows, run in CI at a moving version | their owner is this repository's owner | the owner is the same, and every third-party action or download is pinned |
| Dependabot's minor and patch updates merge without a person reading them | the waiting period gives a bad release time to be found | the waiting period and passing checks stay, and a major update needs a person |
| Once added, a dependency is trusted in every job, its install scripts included, even where a job publishes or signs | adding a dependency means vetting it | it was vetted when it was added |

## Out of scope

- A hostile script on the application's own page, or other code in its process. It can read or change what
  the packages keep in memory, in browser storage and between tabs. One user's data reaching another user
  is still a finding.
- Which hosts an application lets its users make it call.

## Judging a finding

1. Does the attacker it needs already hold a trusted position above, without going through a change
   under review? Then it is a correctness bug at most, not a vulnerability.
2. Does untrusted input reach something it can harm, without the handling stated above? Then it is a
   vulnerability.
3. Is its whole harm an accepted risk, under the stated condition? Then it is settled.
4. Is it not covered here? Say so, and judge it on its own.
