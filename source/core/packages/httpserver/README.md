# @vipengele/ts-core-httpserver

An HTTP server that binds OpenAPI 3.1 documents to handlers. It routes each request to the handler of
the operation its document declares, authenticates and authorizes callers of the secured ones, checks
the request and the response against that operation, answers health probes, and refuses everything else.
It refuses to build when the documents and the handlers disagree. The
[guide](https://github.com/vipengele/typescript/blob/main/docs/guides/httpserver.md) goes from a document to a running Worker or Fastify instance.
[`@vipengele/ts-core-host`](https://github.com/vipengele/typescript/blob/main/docs/guides/host.md) can run either.

**An application on a named host answers 421 until that host is given to `allowedHosts`.** Only
`localhost` and IP literals are served without it.

```sh
pnpm add @vipengele/ts-core-httpserver
```

ESM only, side-effect free. It runs in Node 24+, the browser and workerd (without `nodejs_compat`).

| Entry point | What it holds |
|-------------|---------------|
| `@vipengele/ts-core-httpserver` | `HttpServer`, the decorators, the request, response and tracing types, the errors and their guards |
| `@vipengele/ts-core-httpserver/cloudflare` | `toWorker` and `workerBuilder`, for Cloudflare Workers |
| `@vipengele/ts-core-httpserver/fastify` | `toFastify`, `fastifyBuilder` and `ToFastifyOptions`, for Node with Fastify, which needs the optional peer `fastify` 5 |
| `@vipengele/ts-core-httpserver/otel` | `serverTracing`, which needs the optional peer `@opentelemetry/api` |

## Usage

```ts
import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { GET, type HttpRequest, HttpServer, RequestRefusedError } from "@vipengele/ts-core-httpserver";
import { toWorker } from "@vipengele/ts-core-httpserver/cloudflare";
import { serverTracing } from "@vipengele/ts-core-httpserver/otel";
import { createConsoleSink, Logging } from "@vipengele/ts-core-observability/logger";

Logging.configure((logging) => logging.addSink(createConsoleSink()).addLevels({ "vipengele.httpserver": "info" }));

const document = {
  openapi: "3.1.0",
  info: { title: "pets", version: "1" },
  paths: {
    "/pets/{id}": {
      get: {
        operationId: "getPet",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", maxLength: 40 } }],
        responses: {
          200: {
            description: "The pet.",
            content: { "application/json": { schema: { type: "object", properties: { name: { type: "string" } } } } },
          },
        },
      },
    },
  },
};

class Pets {
  readonly #names = new Map([["1", "Rex"]]);

  @GET("/pets/{id}")
  async get(_ctx: ExecutionContext, { path }: HttpRequest<{ path: { id: string } }>) {
    const name = this.#names.get(path.id);
    if (name === undefined) {
      throw new RequestRefusedError({ status: 404, code: "pet_not_found", message: "no such pet" });
    }
    return { body: { name } };
  }
}

const server = HttpServer.builder()
  .documents(document)
  .controllers(new Pets())
  .allowedHosts("pets.example.com")
  .readiness("database", async (_ctx, signal) => {
    // `database` is the application's own client. A rejection fails the check.
    await database.query("select 1", { signal });
  })
  .tracing(serverTracing())
  .build();

export default toWorker(server);
```

## Fastify

`toFastify(server, options?)` returns a Fastify instance that serves the server a Worker would get from
`toWorker`. The application calls `listen` and `close`:

```ts
import { toFastify } from "@vipengele/ts-core-httpserver/fastify";

const app = toFastify(server);
await app.listen({ port: 3000, host: "0.0.0.0" });
```

Every request goes to the server, its URL as sent, so routes, body parsers and the hooks that run before a
handler (from `onRequest` on) added to the instance never run. `onResponse` and `onRequestAbort` run, and see the
URL `/`, and so do the application hooks `onReady`, `onListen`, `preClose` and `onClose`. The [guide](https://github.com/vipengele/typescript/blob/main/docs/guides/httpserver.md#fastify)
has the options, and what Node and Fastify answer before the server sees a request.

## Under a Host

`fastifyBuilder` and `workerBuilder` run the server under a
[`@vipengele/ts-core-host`](https://github.com/vipengele/typescript/blob/main/docs/guides/host.md) Host, an
optional peer. The declarations of `./cloudflare` and `./fastify` name its types, so an application that
type-checks with `skipLibCheck: false` needs it installed even if it calls only `toWorker` or `toFastify`.

```ts
import { Host } from "@vipengele/ts-core-host";
import { fastifyBuilder } from "@vipengele/ts-core-httpserver/fastify";

const host = Host.create({ defaults: {}, envPrefix: "APP" });
fastifyBuilder(server).hostedBy(host).listen({ port: 3000, host: "0.0.0.0" }).build();
await host.run();
```

```ts
import { Host } from "@vipengele/ts-core-host";
import { workerBuilder } from "@vipengele/ts-core-httpserver/cloudflare";

const host = Host.forWorker({ defaults: {}, envPrefix: "APP" });
export default workerBuilder(server).hostedBy(host).build();
```

- Both builders take `logger(logger)`. It wins over the server's `logger`, which wins over the Host's logger for
  `vipengele.httpserver`. The Host configures logging, so do not call `Logging.configure` beside it.
- `fastifyBuilder(server, options?)` takes the options of `toFastify`. `hostedBy` needs `listen({ port, host? })`
  and the other way round. `host` is `localhost` unless given, which no other machine reaches: set it in a
  container. The Host's `run` starts the server, and the instance's own `listen` throws.
- A Fastify server that the Host stops answers the requests in flight, the last on each connection with
  `Connection: close`, and closes every other connection, until the Host forces them all closed. A request arriving
  after the stop on an open connection is dropped without being run. A request whose headers have not fully arrived
  is closed unanswered, and one whose body has not can hold the stop until then. The instance's own `close` drains
  it the same way.
  `forceCloseConnections: true` cuts the requests in flight instead.
- A Worker answers every request through `host.handle`, so a failed set-up is a 500 for all of them.

The [guide](https://github.com/vipengele/typescript/blob/main/docs/guides/httpserver.md#under-a-host) has the
whole behaviour.

## The builder

| Method | Meaning |
|--------|---------|
| `documents(...parsed)` | OpenAPI 3.1 documents, each an already parsed object: the package reads no JSON or YAML text. |
| `controllers(...instances)` | Registers the decorated methods of each instance, called with it as `this`. |
| `handler(method, path, fn)` | Registers one handler: the method in upper case, the path as its document writes it. |
| `catchAll(fn)` | Serves every declared operation that has no handler of its own. |
| `liveness(name, check, options?)`, `readiness(name, check, options?)` | Adds a health check. A name is used once across both. `options.reuseMs` is how long an outcome answers further probes, 1000 by default. |
| `maxBodyBytes(bytes)` | The largest request body, in bytes: 1 MiB (1048576) by default. A positive safe integer. |
| `bodyTimeoutMs(ms)` | How long a request body may take to arrive whole, in milliseconds: 30 seconds (30000) by default. A positive integer of at most 2147483647. |
| `allowedHosts(...hosts)` | [Hosts](#hosts-origins-and-cors) served beside `localhost` and IP literals, each a name with or without a port. |
| `allowedOrigins(...origins)` | The origins whose pages may send requests, each as a browser sends it. A request with any other `Origin` is refused. |
| `cors(options)` | Lets the pages of the allowed origins read the answers: `methods`, and optionally `headers`, `exposeHeaders`, `credentials` and `maxAgeSeconds`. |
| `authenticator(authenticator)` | Says who the caller is, such as `bearerAuthenticator(verify)`. One at most. |
| `authorizer(fn)` | Says whether the caller may run a secured operation. One at most. |
| `allowUnboundedSchemas()` | Has `build()` accept strings, arrays and names for `patternProperties` without a bound in what a caller sends. They are an `unbounded_schema` problem by default. |
| `logger(logger)` | The logger the records go to, in place of the category `vipengele.httpserver`. |
| `tracing(tracing)` | What traces the requests, such as `serverTracing()`. |
| `build()` | Returns the `HttpServer`. |

The decorators `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD` and `OPTIONS` work under the standard
dialect and under `experimentalDecorators`. A static or private method cannot be decorated. A route
decorator goes outermost, above any decorator that replaces the method: it marks the function it
receives, so a wrapper made outside it hides the mark, and the operation silently goes to `catchAll`,
or is a `missing_handler` problem without one.

`server.handle({ method, target, headers, body, waitUntil })` answers one request, as `toWorker` and `toFastify` do
with each. `target` is the request target as the host received it. `waitUntil(work)` keeps `work` alive
after the request ends: a host that can end a request early must pass it, or a health check run can stop
with the request that started it and delay other probes.

## Start-up errors

`build()` throws `HttpServerStartupError` (`code` `httpserver.startup`, guard
`isHttpServerStartupError`), listing every problem in its message and in `problems`, each with a
`kind`, the index of the `document`, a JSON Pointer and a message.

| `kind` | The problem |
|--------|-------------|
| `invalid_document` | A document is not valid OpenAPI 3.1, in the parts the server reads. |
| `invalid_schema` | A JSON Schema does not compile: a keyword holds a value it cannot have, an `$id` has a fragment or an anchor is malformed, a `pattern` or a name in `patternProperties` is refused, two schemas share an `$id` or an anchor, or a schema refers back to itself without going into the value. |
| `duplicate_operation` | One method and path is declared twice, the names of path parameters aside. |
| `dynamic_ref`, `external_ref` | A use of `$dynamicRef`, or a `$ref` that leaves its document. |
| `reserved_path` | A document declares `/livez` or `/readyz`. |
| `unsupported_style` | A parameter is written in a style other than `simple` (path, header) or `form` (query, cookie), is described by `content`, is an array in a cookie without `explode: false`, has a schema that allows only objects, or can be more than 16 arrays with different items. |
| `unbounded_schema` | A schema of a parameter or of a JSON request body, or one it leads to, has the type `string` or a `pattern` without a `maxLength`, has the type `array`, or no type and a keyword for items, without a `maxItems`, or has a `patternProperties` without a `propertyNames` that bounds the names. An `enum`, a `const` and, for an array, `items: false` bound a value too. The [guide](https://github.com/vipengele/typescript/blob/main/docs/guides/httpserver.md#bounds-on-strings-and-arrays) has the whole rule. |
| `missing_handler` | A declared operation has no handler, and there is no `catchAll`. |
| `unknown_operation`, `duplicate_handler` | A handler names no declared operation, or one that has a handler. |

The schemas of a document are compiled only when it has no `invalid_document` or `external_ref` problem, so their
`invalid_schema` and `unbounded_schema` problems can appear once those are fixed.

A pattern is an ECMAScript regular expression with the flag `u`, which refuses an escape such as `\_`. The
[schema validator's README](https://github.com/vipengele/typescript/blob/main/source/core/packages/jsonschema/README.md#patterns) lists what else is refused.
Keep the `maxLength` beside one with a large counted repeat small
([guide](https://github.com/vipengele/typescript/blob/main/docs/guides/httpserver.md#patterns)).

A misused builder method throws `HttpServerConfigError` (`code` `httpserver.config`, guard
`isHttpServerConfigError`), as `build()` does for `cors` without an allowed origin.

## Hosts, origins and CORS

Every request, health probes included, is checked first:

- **Host.** `localhost` and IP literals are served on every port, and any other host only when
  `allowedHosts` lists it: without a port it is served on every port, with one only when the request names
  that port. There are no wildcards. The host is the authority of an absolute request target, else the
  `Host` header. A request that names no host passes, since a browser always names one. Any other is a 421
  `misdirected_request`.
- **Origin.** A request with an `Origin` that `allowedOrigins` does not list is a 403 `forbidden_origin`,
  the server's own origin included, so add it when the server's own pages send requests. A request without
  an `Origin` is served: the check holds browsers back, and is no authentication.
- **CORS** is off until `cors(options)` is given. With it, an `OPTIONS` request with `Origin` and
  `Access-Control-Request-Method` from an allowed origin is a 204 for any path, without credentials, and
  every response to an allowed origin names it in `Access-Control-Allow-Origin`, with `Vary: Origin`. No
  list takes `*`. The server replaces the `Access-Control-Allow-Origin`, `Access-Control-Allow-Credentials`
  and `Access-Control-Expose-Headers` a handler sets.

## Authentication and authorization

An operation whose effective `security` is neither absent nor `[]` is secured. Its handler runs only when
the authenticator establishes a caller and the authorizer answers `true`. An open operation is run for
anybody, and neither is asked about it.

```ts
import { userPrincipal } from "@vipengele/ts-core-common/execution-context";
import { bearerAuthenticator } from "@vipengele/ts-core-httpserver";

builder
  .authenticator(
    bearerAuthenticator(async (_ctx, token, signal) => {
      const userId = await sessions.userOf(token, { signal }); // the application's own
      return userId === undefined ? undefined : userPrincipal(userId);
    }),
  )
  .authorizer((_ctx, principal, operation) => operation.method === "GET" || admins.has(principal.id));
```

- An `Authenticator` is `{ challenge, authenticate(ctx, { method, target, headers, signal }) }`. `challenge` is
  the `WWW-Authenticate` of a 401. `authenticate` resolves to a principal or `undefined`; `undefined` and
  a throw are both a 401. The server gives the principal to `ctx.authenticate`, so it is the context's
  Security Context and is on every record. Its ID is logged, so make it an opaque one.
- `bearerAuthenticator(verify)` reads `Authorization: Bearer <token>` and calls `verify(ctx, token, signal)`
  for a request that has one.
- The authenticator, `verify` included, has 15 seconds. One that has not settled by then is a 401 with a
  `warn` record, and a principal it resolves to later is ignored. `signal` is aborted when the outcome
  settles, the time limit included: pass it on, or the work goes on past the limit.
- An `Authorizer` is `(ctx, principal, operation, signal) => boolean | Promise<boolean>`. Only `true` lets the
  request through: anything else is a 403, and a throw a 500. It is asked before the parameters and the
  body are read. The server gives `operation.security`'s schemes and scopes no meaning of its own.
- The authorizer has 15 seconds too. One that has not settled by then counts as a throw: a 500 with an
  `http handler error` record, and an answer it gives later is ignored. `signal` is aborted when the outcome
  settles, the time limit included: pass it on, or the work goes on past the limit.
- A query parameter that an `apiKey` security scheme in effect names counts as declared, and is not given
  to the handler. The authenticator reads it from `target`.
- A secured operation of a server that lacks an authenticator or an authorizer is a 401 to everybody, and
  the first request logs a warning that says so.
- With an authenticator, or with any secured operation, an unknown path and an undeclared method are a 401
  to a caller without valid credentials, so that it cannot map which paths exist.

## Requests

- Paths are matched as the document writes them, segment by segment; its `servers` are not read. Of the
  paths that match, the one with more literal text at the first segment where they differ wins.
- `HEAD` is served by the `GET` handler where the path declares no `HEAD`.
- A handler is given the declared parameters in `path`, `query`, `header` and `cookie`, converted to the
  types of their schemas, the `body`, and `operation`: the id, method, path, declared security and
  response examples. The body is the value of a JSON one, and the bytes of any other.
- A request that does not match its operation is refused before the handler runs. A JSON body is checked
  against its schema, of any other only the media type. The body of a request to a secured operation is
  read only after the authorizer lets the caller through.
- No body is decoded. One with a `Content-Encoding` other than `identity` is refused, unless the operation
  declares `Content-Encoding` as a header parameter; the handler then gets the bytes as they were sent.
- A body is held in memory whole, up to `maxBodyBytes`. The query and the headers are bounded by the host
  alone.
- A body has to arrive whole within `bodyTimeoutMs`, counted from when the server starts to read it, so one that
  stalls is refused with a 408 and has an access record.
- A handler's request and response types are its author's claim: nothing checks them against the document.
- Every response has `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store` unless its handler gives
  another in the `headers` of that response. A shared cache can give what it stored to any caller, so a handler
  allows it only for an answer that is the same for everybody and sets no cookie. A refusal keeps `no-store` unless
  its own `headers` give a `Cache-Control`, which a refusal with a 3xx status does not send.

A handler returns `{ status?, headers?, body? }`, with status 200 by default and the body sent as JSON,
or a `Response`. Either has to match the operation: a declared status, a declared `Content-Type`, and a JSON
body valid by its schema. Problem details with a status of 400 or above pass undeclared. Anything else is
answered 500 `internal_error`. A JSON body is held in memory to be checked, and any other streams through.
No response is decoded, so a JSON body has to be uncompressed: one the handler compressed is a 500, with the
keyword `utf-8` in its record.
An answer of a declared `HEAD` operation may have no body and no `Content-Type`; a `Content-Type` it gives
still has to be a declared one.

## Refusals

A handler refuses a request by throwing `RequestRefusedError` (`status`, `code`, `message`, and
optionally `headers` and `errors`, with a `cause` for the logs; guard `isRequestRefusedError`). The
answer is `application/problem+json` (RFC 9457), with `type`, `title`, `status`, `detail` (the
message), `instance` (the decoded path), `code`, `request_id` and `errors`. `message` and `errors` reach
the client. A refusal is not checked against the operation. The server's own refusals have the same shape:

| Status | `code` | When |
|--------|--------|------|
| 400 | `bad_request` | An escape in the path is broken, the body does not arrive whole, or the parameters or the body do not match the operation. For the last `errors` lists the failures of the parameters and the first one found in a body its schema refuses, at most 100, each with `in`, `path` and `message`, which quotes no value of the request. |
| 401 | `unauthorized` | No valid credentials for a secured operation, or for an undeclared path or method where the server has an authenticator or any operation is secured. `WWW-Authenticate` is the authenticator's `challenge`, when there is one. |
| 403 | `forbidden` | The authorizer does not let the caller run the operation. |
| 403 | `forbidden_origin` | The request has an `Origin` that is not allowed. |
| 404 | `not_found` | The path is not declared, to an authenticated caller, or on a server with no authenticator and no secured operation. |
| 405 | `method_not_allowed` | The path does not declare the method, to the same callers as a 404. `Allow` lists those it does. |
| 408 | `request_timeout` | The body does not arrive whole within `bodyTimeoutMs`. |
| 413 | `body_too_large` | The body is larger than `maxBodyBytes`. |
| 415 | `unsupported_media_type` | The operation declares no body of that media type. A type matched only by a range such as `image/*` whose schema states a rule is refused too, unless it is JSON, since nothing would check the rule. So is a body with a `Content-Encoding` other than `identity`, unless the operation declares that header. |
| 421 | `misdirected_request` | The request is for a host that is not served. |

Anything else a handler throws is logged and answered 500 `internal_error`, with nothing of the thrown
value in the answer.

## Health

`/livez` answers by the liveness checks and `/readyz` by all checks, run in parallel, each with a
2 second limit. A check fails by throwing, rejecting or running out of time. The answer is one line of
`text/plain`: `ok` with 200, or `down` (a liveness check failed) or `unready` (a readiness check
failed) with 503. A failed check is logged as a warning and nothing of its error is answered. Another
method is answered 405 in plain text, not problem details. No credentials are asked for, and the
[host and origin checks](#hosts-origins-and-cors) apply.

The endpoints are open to anyone, so probes share the runs, which the server owns. It has at most one
run of a check inside its time limit: a probe that finds neither a run nor a fresh outcome starts one,
and every other probe waits for that run and gets its outcome. A finished outcome, pass or failure,
answers further probes for 1 second, or for the `reuseMs` of the check, a finite number above 0. An
answer can be that much out of date:

```ts
builder.readiness("search", check, { reuseMs: 10_000 });
```

A run that has not settled 3 seconds after it started, because its host stopped it, is replaced. The
bound is per server instance: each Worker isolate runs its own checks.

A check is called with the context of the request that started the run, under which a failure is
logged, and an `AbortSignal`, which is aborted when the outcome settles, the time limit included. A
check that waits on something must pass the signal on, or its work outlives the limit while the next
run starts:

```ts
builder.readiness("search", async (_ctx, signal) => {
  const response = await fetch("https://search.internal/ping", { signal });
  if (!response.ok) {
    throw new Error(`search answered ${response.status}`);
  }
});
```

## Records and request IDs

Each request runs in an `ExecutionContext` of its own, which continues the caller's `X-Correlation-Id`,
`X-Upstream-Id` and `X-Upstream-Service` when they are well formed. Its Request ID is the inbound
`X-Request-Id` when well formed, else a new one, and is on every response.

Nothing is written until logging is configured with a sink, the warning about secured operations
included. Each request writes one `http request` record at `info`, below the default level `warn`, so
the category `vipengele.httpserver` needs the level `info` as in the usage example. The record has
`method`, `path` (no query, the secrets of any URL inside it redacted), `status` and `duration` in
nanoseconds, which can be 0 on Workers, beside the context's `request_id`, `correlation_id` and other
identity fields. A path parameter's value is in the path, decoded and unmasked: every
server and proxy on the way can log a URL, so do not declare one that takes a credential, a reset token
or a contact detail.

A request the authenticator establishes no caller for is one `http request unauthenticated` record, with
`method`, `path` and `reason`. It is at `debug` when the authenticator resolved to `undefined`, and at
`warn`, with the error, when it threw, gave an invalid principal or ran out of time, so an error message of an
authenticator must hold no credential.

A thrown error that is not a refusal is one `http handler error` record more, at `error`, as is the
`cause` of a refusal whose status is 500 or more. An `Error`'s message and stack are written as thrown.

A response that does not match its operation is one `http response refused` record more, at `error`, with
`method`, `path`, `operation_id` when there is one, `keyword`, which is the schema keyword that refused it or
`status`, `content`, `content-type`, `utf-8`, `json`, `repeated-name` or `depth`, and `location`, the JSON
Pointer of the value in the body. It holds no value of the response. In the pointer, a member name that no
`properties`, `required` or `dependentRequired` of the document declares is `*`, as in `/users/*/age`.

## Tracing

`tracing(serverTracing())` opens one server span per request, health paths excepted, named by the
method and the path template. The request's context holds the span. The package registers no provider,
exporter or propagator.

When the active span is a server span already, it is annotated and no second one opens. Under any other
active span, one whose kind cannot be read included, the server span opens as its child and the active
span is not written to. With a span active, the request headers are not read, so `continueTrace` has no
effect and no link is made.

With no span active, the server span starts a new trace, with a link to the caller's span when the application's registered
OpenTelemetry propagator reads a valid one from the request headers. A caller so decides neither which
trace the span joins nor whether it is sampled. On a server that only trusted callers can reach,
`serverTracing({ continueTrace: true })` continues the caller's trace instead. The caller's baggage is
dropped either way.

The thrown error of a request that failed with a server error, and `url.path`, are redacted with
`secretKeys`, which misses names such as `apikey`. Pass a policy of your own, or `null` for none; the
logger's policy is not picked up, and `url.path` keeps its `secretKeys` redaction either way. Composing
needs `@vipengele/ts-core-redaction` as a dependency of the application.

```ts
import { composePolicies, secretKeys } from "@vipengele/ts-core-redaction";

serverTracing({ redaction: composePolicies(secretKeys, { keys: ["apikey"] }) });
```
