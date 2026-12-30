# Architecture

Read this before moving a module boundary, adding a dependency between packages or adding a package.
Terms in bold are defined in [CONTEXT.md](../CONTEXT.md), and the reasons are in [adr/](adr/).

## Overview

A framework of small libraries that behave the same in the browser and in Node. Each **Project** is a
pnpm workspace under `source/`, and each package has its own version. `source/core`
holds the libraries and `@vipengele/ts`, the umbrella most applications import. An
application passes an **Execution Context** to whatever logs, reports or calls out, and that value is
where records and requests get their identity.

## Code map

```mermaid
flowchart LR
  ts["ts (umbrella)"] --> openapi["openapi-client"] & http & resilience & redaction & common
  openapi --> http & common
  httpserver --> jsonschema & observability & redaction & common
  httpserver -. "./cloudflare and ./fastify, by shape only" .-> host
  jsonschema --> common
  http --> resilience & redaction & common
  http -. "./logging only" .-> observability
  observability --> resilience & redaction & common
  resilience --> common
  auth --> common
  config --> common
  host --> config & observability & common
```

| Where | Purpose | Depends on |
|---|---|---|
| `source/core/packages/common` | errors, levels, clock and scheduler, runtime detection, **Execution Context**, **Resource**, serialization, dates, numbers and locales | nothing |
| `source/core/packages/redaction` | **Redaction Policy**, **Detector**s, and helpers for URLs, headers and free text | nothing |
| `source/core/packages/resilience` | retry, timeout, circuit breaker, rate limiter, bulkhead, and their **Resilience Registry** | `common` |
| `source/core/packages/observability` | `./logger`, `./errors` and `./otel`; `src/delivery` and `src/otlp` are internal and shared by the first two | `common`, `redaction`, `resilience` |
| `source/core/packages/http` | the client and its **Filter Chain**, OAuth2 in `src/auth`, `./response-cache`, `./logging` and `./otel` | `common`, `redaction`, `resilience`; `observability` as an optional peer |
| `source/core/packages/auth` | verification of incoming identity tokens, one sub-path per provider | `common` |
| `source/core/packages/config` | typed configuration from defaults, the environment and arguments; `./file` adds a YAML file | `common`; `yaml`, from `./file` only |
| `source/core/packages/host` | the **Host**: configuration, logging, the Root Context and **Hosted Service**s, for a Node process or a Worker | `common`, `config`, `observability` |
| `source/core/packages/openapi-client` | the **OpenAPI Client**: the **API Shape** types, their openapi-typescript adapter and the request builder over an application's `HttpClient` | `common`, `http` |
| `source/core/packages/jsonschema` | the **Schema Validator**: reading JSON text, compiling JSON Schema 2020-12 and judging by it | `common` |
| `source/core/packages/httpserver` | the **HTTP server** of OpenAPI **Operation**s: document reading, routing, refusals, health, `./cloudflare`, `./fastify` and `./otel` | `common`, `jsonschema`, `redaction`, `observability`; `host` as an optional peer of `./cloudflare` and `./fastify` |
| `source/core/packages/ts` | re-exports, and no code of its own | `common`, `redaction`, `resilience`, `http`, `openapi-client` |

`@opentelemetry/api` is an optional peer of `http`, `httpserver` and `observability`, and `fastify` and
`host` of `httpserver`. `yaml` is a
dependency of `config`, and the first third-party runtime dependency in `source/core`. No package has
another. (ADR 0047)

A log call goes from `observability/src/logger/logger.ts` (level, sinks, sampling, rate limit) to
`emit.ts`, which builds, redacts and freezes the **Log Record** and hands it to each **Sink**. A captured
error goes through the stages of `observability/src/errors/pipeline.ts` to a **Transport**. A request
goes from `http/src/request-builder.ts` through the sorted filters of `chain.ts` to `dispatch.ts`, the
only place that sends it. A request to a server goes from a host adapter (`httpserver/src/cloudflare`,
`httpserver/src/fastify`) through the stages of `httpserver/src/pipeline.ts`: context and Request ID, host, origin, CORS preflight,
hardening, health, authentication, routing, authorization, request shape, handler, response shape, then the
access record. The host, origin and CORS stages are in `httpserver/src/boundary`, and authentication and
authorization in `httpserver/src/security`, which ask the application's **Authenticator** and
**Authorizer**.

## Invariants

- **Invariant:** everything that builds, tests or ships is in a project under `source/`; the root holds
  only what crosses projects. (`.agentic-toolkit/definitions/rules/all-code-lives-under-source.md`)
- **Invariant:** a package depends on a sibling by `workspace:*`, and no package depends on another
  project's: toleo orders and cascades releases only within one workspace. (ADR 0049)
- **Invariant:** shipped source imports a `node:` specifier only with `import type`, and an `exports`
  target has no `node` or `browser` condition. Runtime differences are detected when first needed.
  (ADR 0004, `biome/no-node-imports.grit`)
- **Invariant:** an optional peer is imported only by the entry point that exists for it, and the root
  does not re-export that entry point.
  (`.agentic-toolkit/definitions/rules/optional-peer-is-imported-only-by-its-own-entry-point.md`, the
  `isolation.node.test.ts` suites)
- **Invariant:** `redaction` has no dependency, `common` included. (ADR 0039)
- **Invariant:** `observability` never depends on `http`. Its transports call `fetch` themselves.
  (ADR 0032)
- **Invariant:** `./logger` never imports from `./errors`, and `./errors` takes only types from
  `./logger`. (`no-errors-import.node.test.ts` holds the first half)
- **Invariant:** an HTTP server exposes the Operations of its documents and its health endpoints, and
  nothing else. (ADR 0044)
- **Invariant:** every rule about a request is in the core of `httpserver`. A host adapter translates
  requests and responses and, under a Host, also starts, drains and stops the platform's server.
  (ADRs 0044, 0047)
- **Invariant:** an HTTP server instance starts another run of a health check only when the last one
  settled at least the reuse time ago, or had not settled 3 seconds after it started, whatever the
  number of probes; at most one run is inside its time limit. (ADR 0048)
- **Invariant:** nothing at module scope of `httpserver`, or in building a server, draws a random value
  or starts a timer, which workerd refuses there. (`httpserver/src/cloudflare/workerd.node.test.ts`)
- **Invariant:** `auth` depends only on `common`, and the umbrella does not re-export it. (ADR 0042)
- **Invariant:** `jsonschema` depends only on `common` and holds nothing of OpenAPI, and the umbrella does
  not re-export it. (ADR 0050)
- **Invariant:** the work of `judge` grows no faster than linearly with the size of the value, and never
  exponentially: with the value's size times the schema's for arrays and objects that hold something, and at
  most with the square of the schema's for other values. The call stack grows with neither size. (ADR 0050,
  `jsonschema/src/schema/evaluate.test.ts`)
- **Invariant:** `config` never reads `process.env` or `process.argv`, and only its `./file` imports
  `yaml`. (ADR 0047, `config/src/file/isolation.node.test.ts` holds the second half)
- **Invariant:** `host` depends on no server and no **Server Adapter**. An adapter that runs a server
  under a Host depends on `host`, by the shape of its types alone, never the reverse, and the core of
  `httpserver` depends on neither.
  (ADR 0047, `adr/0047-a-host-runs-a-service-and-a-worker-host-sets-up-on-its-first-request.md`)
- **Invariant:** the umbrella lists each name it re-exports, never `export *`. (ADR 0036)
- **Invariant:** state every copy of a package must share is behind a `Symbol.for` slot on
  `globalThis`, and an object another copy may touch keeps its state under `Symbol.for` keys.
  (`.agentic-toolkit/definitions/rules/shared-realm-state-lives-behind-a-globalthis-symbol-slot.md`,
  `.agentic-toolkit/definitions/rules/cross-copy-object-state-lives-under-symbol-for-keys.md`)
- **Invariant:** there is no ambient scope. A logger call, an error capture and a request each require an
  Execution Context argument, and trace IDs come only from the span it holds. (ADRs 0043 and 0045)
- **Invariant:** redaction is the first stage a finished log record goes through, ahead of every
  processor. (ADR 0017)
- **Invariant:** a transport's `send` returns at once and never throws. The reporter decides whether an
  event is sent, and the transport whether it can be delivered. (ADRs 0010 and 0020)

## Boundaries

The libraries meet the outside at `fetch` (`http/src/dispatch.ts`, the token sources in `http/src/auth`,
the transports and `delivery` of `observability`, and Google's signing keys in `auth`), at the console,
at IndexedDB (the **Offline Queue** and the **Response Store**), at `localStorage`, the page URL and
`VPG_LOG` for log levels, at `BroadcastChannel` and Web Locks between tabs, and at the globals that
automatic breadcrumbs wrap. Requests come in at `HttpServer.handle` (`httpserver/src/pipeline.ts`).
`config` meets the outside at the YAML file its `./file` reads through
`process.getBuiltinModule("node:fs")`, and at the environment and command-line arguments, which the
application reads and hands to a layer. `host` reads the environment and arguments of a Node process,
listens for its SIGINT and SIGTERM, and takes a Worker's bindings from `handle`. What crosses each is
in the [threat model](THREAT_MODEL.md).

## Cross-cutting concerns

- **Errors** extend `VipengeleError`, carry a `code` and ship with a type guard. A caller never checks
  the class, because two copies of a package have two classes. (ADR 0002)
- **Time** is read through an injected `Clock` and waited on through an injected `Scheduler` where code
  is tested against time; `common`'s `./testing` has a virtual pair.
- **Entry points** are declared twice, in `tsup.config.ts` and in `package.json`. Each package with
  sub-paths has a `package-exports.test.ts` that fails when they differ.
- **Tests** run in Node and in Chromium unless the file is named `*.node.test.ts` or
  `*.browser.test.ts`. A package resolves its siblings through their built `dist/`, so they build first.
- **Releases** go through toleo: merging its release pull request on `main` publishes each planned package
  at its own version, dependencies first. (ADR 0049, `.github/workflows/toleo.yml`)

## What this is not

- Not an OpenTelemetry SDK: it reads a span the application gives it and can export over OTLP.
- Not an HTTP cache: the **Response Cache** asks the server on every normal read. (ADR 0035)
- Not an authorisation layer: `auth` says who a caller is and grants nothing.
