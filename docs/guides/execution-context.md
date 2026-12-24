# Using the execution context

An `ExecutionContext` stands for one execution — a request, a job, a start-up — and is passed as an
argument to the code that runs it. Nothing reads it from ambient state, so it is not lost at an
`await` and not picked up from another request.

It is exported by `@vipengele/ts-core-common/execution-context` and by the umbrella `@vipengele/ts`.
Every logger call and error capture of `@vipengele/ts-core-observability` takes one first, and the
record or event carries its properties, identity, breadcrumb trail and span. The HTTP client sends its
correlation and upstream IDs as headers; a server reads them itself and passes them to
[`continueFrom`](#continue-from-a-caller).

## Logging and reporting

```ts
import { contextKey, ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { createConsoleTransport, createReporter } from "@vipengele/ts-core-observability/errors";
import { Logging } from "@vipengele/ts-core-observability/logger";

const orderId = contextKey<string>("order_id");
const log = Logging.logger("app.checkout");
const reporter = createReporter((builder) => builder.transport(createConsoleTransport()));

function checkout(context: ExecutionContext) {
  context.set(orderId, "o-9");
  log.warn(context, "checkout is slow"); // attributes: { order_id: "o-9" }
  reporter.captureMessage(context, "checkout started", "info");
}

checkout(ExecutionContext.root().newUnitOfWork("POST /checkout"));
```

A record and an Error Event carry `execution_context` (`id`, `chain` joined by `,`, `entry_point`),
`correlation_id`, `request_id`, `upstream_id`, `upstream_service` and `security_context`, each where
the context has it, beside `attributes` and never redacted. No processor can remove or change them.
Work with no execution of its own passes `ExecutionContext.root()`.

## The root

Each realm (a process, a page, a Worker isolate) has one Root Context, shared by every copy of the
package loaded into it. Every other context is derived from it.

```ts
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";

const root = ExecutionContext.root();

root.entryPoint; // "root"
root.correlationId; // undefined
root.chain; // [root.id]
```

The root is created on first use, never at import, because a Worker forbids random values at module
scope. An ID is 32 lowercase hexadecimal characters.

## Start

`ExecutionContext.start` is where an application writes what is true of the whole process. It runs the
initialiser with the root, then freezes the root's properties.

```ts
import { contextKey, ExecutionContext, isRootContextStartedError } from "@vipengele/ts-core-common/execution-context";

const region = contextKey<string>("region");

const root = ExecutionContext.start((context) => context.set(region, "eu-west"));

try {
  root.set(region, "us-east");
} catch (error) {
  isRootContextStartedError(error); // true
}
```

`start` runs once per realm: a second call throws a `RootContextStartedError`, as does `set` on the
root afterwards. The initialiser is synchronous, so a `set` it makes after an `await` finds the root
frozen. If it throws, the root stays writable. Derived contexts and the root's breadcrumb trail are
unaffected by the freeze. A process that never calls `start` has a usable, writable root.

A test that calls `start` more than once resets the root between calls with `resetRootContext` from
`@vipengele/ts-core-common/testing`. Contexts derived before the reset keep the root they came from.

## Child

`child` continues the Unit of Work: the same correlation ID, breadcrumb trail and held span, with an
ID of its own.

```ts
import { contextKey, ExecutionContext } from "@vipengele/ts-core-common/execution-context";

const orderId = contextKey<string>("order_id");

const request = ExecutionContext.root().newUnitOfWork("GET /orders");
const query = request.child("load order");

query.entryPoint; // "load order"
query.correlationId === request.correlationId; // true
query.chain.length; // 3: the root, the request, the query
```

The entry point is a non-empty string naming what the execution is; anything else throws an
`InvalidEntryPointError`. A child of the root has no correlation ID, since the root has none.

`child`, `newUnitOfWork` and `continueFrom` each take `{ serviceName }`, for a process that runs
several daemons or commands. Descendants inherit it. A name that `isValidServiceName` refuses (1 to 64
of `A-Z a-z 0-9 . _ -`) is ignored, and the Resource is unaffected.

## Unit of Work

`newUnitOfWork` begins a request, job or message: a new correlation ID and no span. It descends from
the context it is called on, so it inherits its chain, properties and Security Context.

```ts
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";

const worker = ExecutionContext.root().child("worker", { serviceName: "billing" });

const first = worker.newUnitOfWork("invoice");
const second = worker.newUnitOfWork("invoice");

first.correlationId === second.correlationId; // false
first.serviceName; // "billing"
```

## Continue from a caller

`continueFrom` begins a Unit of Work that carries on the operation of the service that called.

```ts
import { ExecutionContext, upstreamIdKey, upstreamServiceKey } from "@vipengele/ts-core-common/execution-context";

function fromRequest(headers: Headers): ExecutionContext {
  return ExecutionContext.root().continueFrom(
    {
      correlationId: headers.get("x-correlation-id") ?? undefined,
      upstreamId: headers.get("x-upstream-id") ?? undefined,
      upstreamService: headers.get("x-upstream-service") ?? undefined,
    },
    "GET /orders",
  );
}

const context = fromRequest(
  new Headers({ "x-correlation-id": "op-7f3a", "x-upstream-id": "caller-1", "x-upstream-service": "gateway" }),
);

context.correlationId; // "op-7f3a"
context.chain.length; // 3: the root, the upstream ID, this context
context.get(upstreamIdKey); // "caller-1"
context.get(upstreamServiceKey); // "gateway"
```

Each received value is used only when valid and is otherwise ignored, never thrown for. A correlation
ID and an upstream ID are 1 to 128 of `A-Z a-z 0-9 . _ -` (`isValidCorrelationId`), an upstream service
is a valid service name, and a missing or invalid correlation ID is replaced by a new one. These are
labels a caller claims, never grounds for access.

The HTTP client of `@vipengele/ts-core-http` sends these headers from the context a call is given: by
default under Node, Deno, Bun and edge runtimes, and in a browser only with
`.correlationHeaders(true)`. It sends them to every host, third parties included (see the
[HTTP guide](http.md#correlation-headers)). Over any other transport, the headers for an outgoing call
are the context's own values:

```ts
import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";

function outgoingHeaders(context: ExecutionContext): Headers {
  const headers = new Headers({ "x-upstream-id": context.id });
  if (context.correlationId !== undefined) {
    headers.set("x-correlation-id", context.correlationId);
  }
  if (context.serviceName !== undefined) {
    headers.set("x-upstream-service", context.serviceName);
  }
  return headers;
}
```

## Properties

A property is named by a `ContextKey<T>`, which gives `set` and `get` their type. `get` returns the
value of the context itself or of its nearest ancestor holding the key, read at call time.

```ts
import { contextKey, ExecutionContext } from "@vipengele/ts-core-common/execution-context";

const tenant = contextKey<string>("tenant");

const request = ExecutionContext.root().newUnitOfWork("GET /orders");
const query = request.child("load order");

request.set(tenant, "acme");
query.get(tenant); // "acme"

query.set(tenant, "globex");
query.get(tenant); // "globex"
request.get(tenant); // "acme"
```

A key's name is its whole identity: two keys with one name are one property. Values are stored as
given. `contextKey` throws an `InvalidContextKeyError` for an empty name, a Resource key, a name the
framework writes itself (`request_id`, `upstream_id`, `upstream_service`, `correlation_id`,
`downstream_request_id`) and a name whose first dot segment is `execution_context` or
`security_context`. The framework's own keys are `requestIdKey`, `upstreamIdKey` and
`upstreamServiceKey`.

## Security context

`authenticate` records who the execution runs as. Call it where the identity has just been verified:
it takes the principal as given and verifies nothing.

```ts
import { ExecutionContext, systemPrincipal, userPrincipal } from "@vipengele/ts-core-common/execution-context";

const consumer = ExecutionContext.root().child("consumer");
consumer.authenticate(systemPrincipal("billing"));

const message = consumer.newUnitOfWork("invoice.requested");
message.security?.principal_kind; // "system", inherited

message.authenticate(userPrincipal("u-42"));
message.security?.principal_id; // "u-42"
consumer.security?.principal_id; // "billing"
```

`security` is a frozen `SecurityContext`: its own `id`, `principal_kind`, `principal_id` and the
`executionContextId` of the context `authenticate` was called on. Descendants inherit it.

`authenticate` throws a `SecurityContextError` on the root, on a context that has its own Security
Context, beneath a user principal, and for a user principal on a context with a descendant that has
authenticated. Only a system principal can have another established beneath it, so a system principal
is accepted above an authenticated descendant. An invalid ID throws an `InvalidPrincipalError`: a user ID is 1 to 256 bytes of UTF-8 with no
control character, and a system ID is a valid service name.

## Spans and breadcrumbs

`withSpan(span)` returns the same execution holding a span; any OpenTelemetry `Span` satisfies
`SpanLike`. Both views share their properties, Security Context and breadcrumb trail, so a `set` on
either is seen by both.

The span a context holds is the only source of a record's or an event's `trace`; a span that is only
active in OpenTelemetry is not read.

`runInSpan(context, name, fn)` from `@vipengele/ts-core-observability/otel` starts a span as a child of
the one `context` holds and calls `fn` with a context holding the new one. It needs the optional peer
`@opentelemetry/api`:

```ts
import { runInSpan } from "@vipengele/ts-core-observability/otel";

await runInSpan(context, "load order", async (inner) => {
  log.info(inner, "loading"); // the record carries the new span's IDs
});
```

`addBreadcrumb` records into the trail of the context's Unit of Work, which keeps the newest 100. In a
browser page or web worker every context shares one trail; elsewhere `newUnitOfWork` and
`continueFrom` begin a new one. The error reporter attaches the trail of the context it captures
under. Automatic breadcrumbs record into the Root Context's trail. On a server that trail is shared by
every concurrent request, so `autoBreadcrumbs` records console, `fetch` and XHR breadcrumbs by default
only in a browser page or a worker. Switching one on elsewhere, as in
`autoBreadcrumbs({ console: true })`, lets an event captured under the root carry other requests'
messages and URLs. Record per-request steps with `context.addBreadcrumb`.

## Recognising a context

`isExecutionContext` is true for a context created by any copy of the package, and false for
Cloudflare's `ExecutionContext`, the `waitUntil` handle. Each error has a guard
(`isRootContextStartedError`, `isInvalidContextKeyError`, `isInvalidEntryPointError`,
`isInvalidPrincipalError`, `isSecurityContextError`) that matches on its `code`.
