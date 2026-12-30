# Using `@vipengele/ts-core-httpserver`

A guide to serving an OpenAPI 3.1 document from a Cloudflare Worker or a Fastify instance. The server answers the operations the document
declares and its two health paths, refuses every request the document does not allow, and turns every
response the document does not allow into a 500. The
[package README](../../source/core/packages/httpserver/README.md) is the reference for every option,
start-up problem and record. [Under a Host](#under-a-host) runs the server under `@vipengele/ts-core-host`.

**An application on a named host answers 421 to every request until that host is allowed**, its health probes
included: `.allowedHosts("pets.example.com")`. Only `localhost` and IP literals are served without it. See
[Hosts and origins](#hosts-and-origins).

```sh
pnpm add @vipengele/ts-core-httpserver
```

## The document

`document.ts`. The server takes parsed objects and reads no JSON or YAML text:

```ts
export const document = {
  openapi: "3.1.0",
  info: { title: "Pets", version: "1" },
  paths: {
    "/pets": {
      get: {
        operationId: "listPets",
        parameters: [
          { name: "tag", in: "query", schema: { type: "array", maxItems: 10, items: { type: "string", maxLength: 40 } } },
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100 } },
        ],
        responses: {
          200: {
            description: "The pets.",
            content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Pet" } } } },
          },
        },
      },
      post: {
        operationId: "addPet",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/NewPet" } } },
        },
        responses: {
          201: { description: "Added.", content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } } },
        },
      },
    },
    "/pets/{id}": {
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
      get: {
        operationId: "getPet",
        responses: {
          200: { description: "The pet.", content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } } },
        },
      },
    },
    "/pets/{id}/photo": {
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
      put: {
        operationId: "storePhoto",
        requestBody: { required: true, content: { "image/*": {} } },
        responses: { 204: { description: "Stored." } },
      },
    },
  },
  components: {
    schemas: {
      NewPet: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 80 },
          tags: { type: "array", maxItems: 10, items: { type: "string", maxLength: 40, pattern: "^[a-z]+(-[a-z]+)*$" } },
        },
        additionalProperties: false,
      },
      Pet: {
        type: "object",
        required: ["id", "name"],
        properties: { id: { type: "integer" }, name: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
      },
    },
  },
};
```

## The handlers

A handler takes an `ExecutionContext` and the request. A decorated method serves the operation it names, by
the method and the path as the document writes them. `pets.ts`:

```ts
import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { GET, type HttpRequest, POST, RequestRefusedError } from "@vipengele/ts-core-httpserver";

type NewPet = { readonly name: string; readonly tags?: readonly string[] };
type Pet = NewPet & { readonly id: number };

export class Pets {
  readonly #pets = new Map<number, Pet>([[1, { id: 1, name: "Rex", tags: ["good-dog"] }]]);

  @GET("/pets")
  async list(_ctx: ExecutionContext, { query }: HttpRequest<{ query: { tag?: string[]; limit?: number } }>) {
    const { tag = [], limit = 20 } = query;
    const found = [...this.#pets.values()].filter(({ tags = [] }) => tag.every((name) => tags.includes(name)));
    return { body: found.slice(0, limit) };
  }

  @POST("/pets")
  async add(_ctx: ExecutionContext, { body }: HttpRequest<{ body: NewPet }>) {
    const pet = { ...body, id: this.#pets.size + 1 };
    this.#pets.set(pet.id, pet);
    return { status: 201, body: pet };
  }

  @GET("/pets/{id}")
  async get(_ctx: ExecutionContext, { path }: HttpRequest<{ path: { id: number } }>) {
    const pet = this.#pets.get(path.id);
    if (pet === undefined) {
      throw new RequestRefusedError({ status: 404, code: "pet_not_found", message: "no such pet" });
    }
    return { body: pet };
  }
}
```

The types in `HttpRequest<…>` are the author's claim. The server checks each request against the document,
and nothing checks the claim against it.

- The decorators `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD` and `OPTIONS` work with and without
  `experimentalDecorators`. Put them above any other decorator of the method: one that wraps the method from
  outside hides them.
- `handler(method, path, fn)` registers one function, as below.
- `catchAll(fn)` serves every declared operation without a handler. It serves nothing the document does not
  declare.

`GET` also answers `HEAD` where the path declares no `HEAD`.

## The server

The server is the same on both platforms. `server.ts`:

```ts
import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { type HttpRequest, HttpServer } from "@vipengele/ts-core-httpserver";
import { createConsoleSink, Logging } from "@vipengele/ts-core-observability/logger";
import { document } from "./document";
import { Pets } from "./pets";

Logging.configure((logging) => logging.addSink(createConsoleSink()).addLevels({ "vipengele.httpserver": "info" }));

const photos = new Map<number, Uint8Array>();

async function storePhoto(_ctx: ExecutionContext, { path, body }: HttpRequest<{ path: { id: number }; body: Uint8Array }>) {
  photos.set(path.id, body);
  return { status: 204 };
}

export const server = HttpServer.builder()
  .documents(document)
  .controllers(new Pets())
  .handler("PUT", "/pets/{id}/photo", storePhoto)
  .allowedHosts("pets.example.com")
  .build();
```

`build()` throws an `HttpServerStartupError` that lists every problem of the documents and handlers, such as
an operation without a handler. With several documents, `documents(a, b)` serves the operations of all.

## The Worker

`worker.ts` is the entry point of the Worker:

```ts
import { toWorker } from "@vipengele/ts-core-httpserver/cloudflare";
import { server } from "./server";

export default toWorker(server);
```

## Fastify

`toFastify` needs the optional peer `fastify`, version 5:

```sh
pnpm add fastify
```

`main.ts` is the entry point of the process. The application calls `listen` and `close`:

```ts
import { toFastify } from "@vipengele/ts-core-httpserver/fastify";
import { server } from "./server";

const app = toFastify(server, { requestTimeout: 60_000, keepAliveTimeout: 10_000 });

process.once("SIGTERM", () => void app.close());
await app.listen({ port: 3000, host: "0.0.0.0" });
```

The second argument holds Fastify's options, without `rewriteUrl` and `return503OnClosing`, which the adapter
sets. The timeouts that apply are `requestTimeout`, `connectionTimeout` and `keepAliveTimeout`. `handlerTimeout`
is not accepted, because the server, not Fastify, answers. `https` serves HTTP/1.1 over TLS. The adapter does
not serve HTTP/2.

```ts
const app = toFastify(server, { https: { key, cert } });
```

- Every request goes to the server. Routes, body parsers and the hooks that run before a handler (from
  `onRequest` on) added to the instance never run, so `maxBodyBytes` limits a body, not Fastify's `bodyLimit`.
  `onResponse` and `onRequestAbort` run, and see the URL `/`. So do the application hooks `onReady`, `onListen`,
  `preClose` and `onClose`.
- With Fastify's logger on (`logger: true`), its request log shows every URL as `/`. The server's own
  [`http request` record](#logs-and-traces) has the path. A failure to send an answer goes to the server's
  logger too, not Fastify's.
- The URL reaches the server as sent: a path is matched as written, not normalized, so `/a/../b` names no path
  of a document that declares `/b`. Where a Cloudflare zone's URL normalization applies before a Worker runs,
  the Worker may see another URL (not verified).
- What is left of a request body after the answer, as when a body is refused as too large, is read and discarded
  so that the client gets the answer. A connection that is to close closes only then, and any other closes when
  that takes over 16 MiB or 5 seconds. A client whose answer ends with the close of the connection, over
  HTTP/1.0 without a length, waits for that.
- The adapter frames the answer itself. A body goes out chunked, and a handler's `Content-Length` is not sent, so
  the client of a streamed download is not told its size. The length is sent in an answer to `HEAD`, in a 304 and
  to an HTTP/1.0 client, which takes no chunks. A body to HTTP/1.0 that is longer or shorter than its
  `Content-Length` is cut off, with the connection closed and an error record. With a `Content-Encoding`, or
  without a `Content-Length`, the close of the connection ends it, and that client cannot tell a body that failed
  part way from a whole one. The connection-level headers `Connection`, `Keep-Alive`, `Proxy-Connection`,
  `Transfer-Encoding`, `Trailer` and `Upgrade` of a response are left out.

### What the host answers itself

Node and Fastify answer some requests themselves. Such an answer is not problem details and carries no Request
ID. It leaves no access record, except for one sent after the headers have arrived, a 408 or the 400 for a
malformed chunk of the body, where the server has the request already:

| Request | Status | Body |
|---|---|---|
| A method the parser does not know, or one in lower case | 400 | `{"error":"Bad Request","message":"Client Error","statusCode":400}` |
| A space in the target | 400 | The same. |
| Both `Content-Length` and `Transfer-Encoding: chunked` | 400 | The same. |
| A malformed chunk in a chunked body | 400 | The same. |
| Headers over 16 KiB | 431 | `{"error":"Request Header Fields Too Large","message":"Exceeded maximum allowed HTTP header size","statusCode":431}` |
| No `Host` | 400 | Empty. |
| An `Expect` other than `100-continue` | 417 | Empty. |
| `CONNECT` | none | The connection closes with no answer. |
| Headers slower than Node's `headersTimeout`, or a request slower than `requestTimeout` | 408 | `{"error":"Request Timeout","message":"Client Timeout","statusCode":408}` |

Keep `requestTimeout` above the server's [`bodyTimeoutMs`](#body-size-and-time), so that a slow body gets the
server's 408, with problem details and a Request ID. Fastify's default `requestTimeout`, 0, sets no limit on the
whole request. Node swaps the two limits when `requestTimeout` is below `headersTimeout`, 60 seconds by default:
the headers then have `requestTimeout`, and the whole request `headersTimeout`.

## Under a Host

[`@vipengele/ts-core-host`](host.md) loads the configuration, sets up logging and starts the Root Context for a
service. `fastifyBuilder` and `workerBuilder` run the same server under its Host. It is an optional peer:

```sh
pnpm add @vipengele/ts-core-host
```

The declarations of `./cloudflare` and `./fastify` name its types, so an application that type-checks with
`skipLibCheck: false` needs it installed even if it calls only `toWorker` or `toFastify`.

The Host configures logging, so leave the `Logging.configure` line out of `server.ts`. The server's records go
to the first of these:

1. the logger given to the adapter builder's `logger(logger)`
2. the logger given to `HttpServer.builder().logger(logger)`
3. with `hostedBy`, the Host's logger for the category `vipengele.httpserver`
4. the default provider's logger for that category

### A Node process

`main.ts`:

```ts
import { Host } from "@vipengele/ts-core-host";
import { fastifyBuilder } from "@vipengele/ts-core-httpserver/fastify";
import { server } from "./server";

const host = Host.create({ defaults: { server: { port: 3000 } }, envPrefix: "APP" });

fastifyBuilder(server, { keepAliveTimeout: 10_000 })
  .hostedBy(host)
  .listen({ port: host.configuration().server.port, host: "0.0.0.0" })
  .build();

await host.run();
```

`build()` returns the Fastify instance and adds it to the Host as the service `http`. `run()` binds the port, and
the instance's own `listen` throws an `HttpServerConfigError`. `hostedBy` and `listen` go together: one without
the other throws the same error. `build()` after `run()` throws a `HostError` with code `host.already-running`.
A port that cannot be bound rejects `run()`.

`listen` takes `{ port, host? }`, and port 0 takes a free one. **`host` is `localhost` unless given, which no
other machine reaches, so set it in a container.** A name is bound on the first address it resolves to, and only
that one: `localhost` is `127.0.0.1` or `::1`, not both.

On SIGINT, SIGTERM or the failure of a service, the Host drains the server, and so does the application's own
`close` of the instance:

- no new connection is accepted, and one without a request in flight is closed;
- a request whose headers have not fully arrived is closed unanswered, and so is a TLS handshake that has not ended;
- a request in flight is answered, requests pipelined on one connection each in turn. The last answer says
  `Connection: close`, unless its headers were already sent, and the connection is closed after it;
- a request arriving after the stop on an open connection is dropped without being run, and its client sees the
  connection close. A client that keeps sending may have the connection reset and lose the end of its last answer;
- an answer that a client is slow to read is sent whole, and holds the drain until it is;
- a request body sent only in part holds the drain until the server's [`bodyTimeoutMs`](#body-size-and-time) or
  until the Host forces, whichever comes first. The rest of a body that was answered early is awaited for up to
  5 seconds;
- at the end of the Host's grace period, or on a second signal, every connection is closed and `run()` rejects.

Fastify's option `forceCloseConnections: true` cuts the requests in flight instead of answering them.

### A Worker

`worker.ts`:

```ts
import { Host } from "@vipengele/ts-core-host";
import { workerBuilder } from "@vipengele/ts-core-httpserver/cloudflare";
import { server } from "./server";

const host = Host.forWorker({ defaults: {}, envPrefix: "APP" });

export default workerBuilder(server).hostedBy(host).build();
```

Every request, health probes included, goes through `host.handle` with the Worker's bindings. When set-up
fails, each is answered 500 and the next one tries again.

## Hosts and origins

`allowedHosts` names the hosts the server is reached by, a Worker's `workers.dev` name included:

```ts
HttpServer.builder().allowedHosts("pets.example.com", "pets.example.workers.dev");
```

A host without a port is served on every port, and one with a port only when the request names that port, which
a browser leaves out when it is the default one. There are no wildcards. A request for any other host is a 421
`misdirected_request`. This keeps a web page from reaching the server through a DNS name of its own.

`allowedOrigins` names the web origins that may send requests:

```ts
HttpServer.builder().allowedOrigins("https://app.example.com", "https://pets.example.com");
```

A request with any other `Origin` is a 403 `forbidden_origin`. A browser sends `Origin` with a same-origin
`POST` too, so list the server's own origin when its own pages call it. A request without an `Origin` is served:
clients that are no browser send none, or any they like, so the check is no authentication. A browser sends
none with a plain cross-site `GET`, such as an image or a link, so a `GET` that changes something is open to
those where the caller is told by a cookie.

## CORS

Pages of another origin than the server's can read an answer only with `cors`, which needs an allowed origin:

```ts
HttpServer.builder()
  .allowedOrigins("https://app.example.com")
  .cors({
    methods: ["GET", "POST", "PUT"],
    headers: ["Authorization", "Content-Type"],
    exposeHeaders: ["X-Request-Id"],
    maxAgeSeconds: 600,
  });
```

A preflight from an allowed origin is a 204 for any path, without credentials. `headers` and `exposeHeaders`
name those that need a permission, `credentials: true` lets a page send cookies and read the answer, and no
list takes `*`.

## Authentication

An operation with `security` in effect runs only for a caller the authenticator establishes and the authorizer
lets through. The document declares it:

```ts
const secured = {
  components: { securitySchemes: { google: { type: "http", scheme: "bearer" } } },
  security: [{ google: [] }], // every operation; `security: []` on one opens it
};
```

`bearerAuthenticator` reads the token of `Authorization: Bearer <token>`. With
[`@vipengele/ts-core-auth`](auth.md), which the application adds as a dependency of its own, the token is a
Google ID token:

```ts
import { createGoogleIdTokenVerifier } from "@vipengele/ts-core-auth/google";
import { userPrincipal } from "@vipengele/ts-core-common/execution-context";
import { bearerAuthenticator, HttpServer } from "@vipengele/ts-core-httpserver";
import { Logging } from "@vipengele/ts-core-observability/logger";

const google = createGoogleIdTokenVerifier({
  audiences: ["1234.apps.googleusercontent.com"],
  allowedEmails: [/[^@]+@example\.com/],
});
const logger = Logging.logger("pets.auth");

const authenticator = bearerAuthenticator(async (ctx, token) => {
  const result = await google.verify(token);
  if (!result.ok) {
    logger.warn(ctx, "token refused", undefined, { reason: result.reason });
    return undefined;
  }
  // `sub` is an opaque ID. It is on every record of the request, so an email address does not belong here.
  return userPrincipal(result.claims.sub);
});
```

A request without a valid token is a 401 `unauthorized` with `WWW-Authenticate: Bearer`, and so is one whose
verification throws: the caller cannot tell an outage from a refusal. For another scheme, such as an API key,
give an `Authenticator` of your own: `{ challenge, authenticate(ctx, { method, target, headers, signal }) }`.

An authenticator has 15 seconds. One that has not settled by then is a 401 logged at `warn`, and a principal it
resolves to later is ignored. `signal` is aborted when the outcome settles, the time limit included. Pass it on,
as to `fetch`, or the work goes on past the limit. `bearerAuthenticator` hands it to `verify` as the third
argument.

## Authorization

The authorizer says whether the caller may run the operation. It is given the principal and the operation, with
the `security` the document declares, of which the server interprets nothing:

```ts
const editors = new Set(["10769150350006150715113082367"]);

HttpServer.builder()
  .authenticator(authenticator)
  .authorizer((_ctx, { id }, { method }) => method === "GET" || editors.has(id));
```

Only `true` lets the request through. Anything else is a 403 `forbidden`, and a throw a 500. It is asked before
the parameters and the body are read. A handler reads the caller from `ctx.security`.

An authorizer has 15 seconds. One that has not settled by then counts as a throw, so it is a 500 with an
`http handler error` record, and an answer it gives later is ignored. Its fourth argument is a `signal`, aborted
when the outcome settles, the time limit included. Pass it on, or the work goes on past the limit.

Authentication and authorization both have to be given: without either, a secured operation is a 401 to
everybody. With an authenticator, a caller without valid credentials gets a 401 for an unknown path too.

## What a handler receives

| Member | Holds |
|---|---|
| `path`, `query`, `header`, `cookie` | The declared parameters, converted to the types of their schemas, by the names the document gives them. One the request leaves out has no member; its `default` is not filled in. |
| `body` | The value of a JSON body (`application/json` or `+json`), and a `Uint8Array` for any other media type. `undefined` without a body. |
| `operation` | The id, method, path, security and response examples the document declares. |

A JSON body is checked against its schema. For any other type only the media type is checked, so the handler
checks the bytes. An undeclared header or cookie is ignored, and the handler is not given it.

The server decodes no body: one sent with a `Content-Encoding` other than `identity`, such as `gzip`, is a 415.
To take compressed bytes, declare `Content-Encoding` as a header parameter of the operation, with a media type
that is not JSON. The handler gets the bytes as they were sent and decodes them, and has to limit the decoded
size itself: `maxBodyBytes` counts the bytes as sent.

### Parameters

A text becomes the number, boolean, string or array its schema names. `GET /pets?tag=small&tag=brown&limit=5`
gives `{ tag: ["small", "brown"], limit: 5 }`.

- Only the default styles are served: `simple` in the path and headers, `form` in the query and cookies.
  Another style fails start-up, as does a parameter described by `content` or one whose schema allows only
  objects.
- An array in a cookie needs `explode: false`.
- The `anyOf` and `oneOf` of one parameter can allow at most 16 arrays with different items. One with more items
  than its `maxItems` is passed over before an item is checked.
- A query parameter the operation does not declare is a 400.
- Where commas separate the items of an array, write a comma inside an item as `%2C` in the path or the
  query. In a header or a cookie an item cannot hold one.
- A parameter that can be an array or a string is never a plain string when it has a comma: `a,b` is an
  array.
- Header parameters named `Accept`, `Content-Type` or `Authorization` are ignored, as OpenAPI says.

### Large integers

Send integers beyond 2^53 as strings, and declare them `type: string`. **Always give an ID parameter whose values can exceed 2^53
`type: string`.**

In a JSON body, a whole number written with digits only that a JavaScript number cannot hold exactly, such as
`9007199254740993`, is a 400, even where the schema allows it. So is a number too large to be finite, such as
`1e400`.

A parameter with such a number is the string as sent if its schema has the type `string`, or an `enum` or a
`const` that holds that string. A schema that names no type and implies none, such as `{}` or `{ maxLength: 20 }`,
gives every number as a string, but only within the signed 64-bit range and with an exponent of at most three
digits: `9007199254740993` is kept, and `9223372036854775808` and `1e400` are a 400. Under any other schema the
number is a 400.

Any other number written with an exponent or a fraction, such as `9007199254740993.0`, is rounded where it is
taken as a number.

### Rounded numbers

A number is checked as it is written, and where JavaScript rounds it, a second time as the handler gets it. Both
have to satisfy the schema: `1e-400` is above an `exclusiveMinimum` of 0 but arrives as 0, so it is a 400, and so
is `0.99999999999999999999` under an `exclusiveMaximum` of 1. Two items that round to the same number are
duplicates under `uniqueItems`. A parameter whose schema also has the type `string` is then the string. Checking a
request with a rounded number takes up to twice as long.

### Body size and time

`maxBodyBytes(bytes)` sets the largest request body, 1 MiB by default. The body is held in memory whole
before the handler runs, so a handler cannot stream it.

`bodyTimeoutMs(ms)` sets how long the body may take to arrive whole, 30 seconds by default. The time counts from
when the server starts to read the body, and a chunk that arrives does not extend it. A client that stops halfway
gets a 408, and the request its access record. Set a higher limit where large bodies come over slow connections.

Checking a JSON body takes far more memory than its bytes: one of 1 MiB made of very small values can take
over 100 MB, close to the 128 MB of a Worker. That is for one body: those held at the same time in one isolate
add up. Set a lower limit where the bodies are small.

```ts
HttpServer.builder().maxBodyBytes(5 * 1024 * 1024).bodyTimeoutMs(60_000);
```

### Bounds on strings and arrays

`build()` refuses a document that lets a caller send a string or an array of any size, with an
`unbounded_schema` problem at each such schema. In the parameters and the JSON request bodies:

- a schema whose `type` is or lists `string` needs a `maxLength`, and so does one with a `pattern`, whatever its
  `type`;
- one whose `type` is or lists `array` needs a `maxItems`, or `items: false`, which ends the array after its
  `prefixItems`. So does one without a `type` that has `items`, `prefixItems`, `contains`, `uniqueItems` or
  `unevaluatedItems`;
- one with `patternProperties` needs a `propertyNames` with a `maxLength`, an `enum` or a `const`;
- an `enum` or a `const` bounds the value by itself.

Write the bound in the same schema as what needs it: one beside a `$ref`, or in another branch of an `allOf`, does
not count. Every schema that these lead to is checked, `if` included. Give the `maxLength` in an `if` the value
it has outside, or a longer string takes the `else`.

Not checked, so nothing but the size of the body or the host's limits bounds them:

- a schema without a `type` and without a keyword named above, such as `{}` or `{ minLength: 1 }`, which accepts
  strings and arrays too;
- what is under `not`, where a bound would let longer values pass: put the `maxLength` of a `pattern` in there
  beside the `not`;
- how many members an object has, and the length of their names where no `patternProperties` matches them;
- a body that is not JSON, and the schema of a range such as `image/*` that states no rule, so that it takes
  bytes: `type: string` with `format: binary`, for one.

Responses are not checked: the caller does not write them. To start with a document you cannot change, turn the
check off:

```ts
HttpServer.builder().allowUnboundedSchemas();
```

## Refusing a request

Throw `RequestRefusedError`, as `get` does above. The client gets problem details, whatever the operation
declares for that status:

```json
{
  "type": "about:blank",
  "title": "Not Found",
  "status": 404,
  "detail": "no such pet",
  "instance": "/pets/9",
  "code": "pet_not_found",
  "request_id": "0db64c3ea667154a7fcdd20139fb669b"
}
```

`message`, `errors` and `headers` reach the client, and `cause` only the log. Any other error a handler
throws is logged and answered 500 `internal_error`, with nothing of it in the answer.

The server refuses in the same shape, before the handler runs:

| Status | `code` | When |
|---|---|---|
| 400 | `bad_request` | The parameters or the body do not match the operation, and `errors` lists what is wrong. Or the body did not arrive whole, as when the client disconnects. |
| 408 | `request_timeout` | The body did not arrive whole within `bodyTimeoutMs`. |
| 413 | `body_too_large` | The body is larger than `maxBodyBytes`. |
| 415 | `unsupported_media_type` | The operation declares no body of that media type, or no body at all. Or the body has a `Content-Encoding` other than `identity`, and the operation does not declare that header. |

The [README](../../source/core/packages/httpserver/README.md#refusals) lists the others, for a host or an origin
that is not allowed, a caller without credentials or permission, an unknown path and an undeclared method.

`POST /pets` with `{"name":"Rex","tags":["Good Dog"]}` is a 400 with these `errors`:

```json
[
  { "in": "body", "path": "/tags/0", "message": "does not satisfy \"pattern\"" }
]
```

`in` is `path`, `query`, `header`, `cookie` or `body`. `path` is the name of the parameter, or the JSON Pointer
of the value in the body, empty for the whole body. A refusal lists every failure of the parameters, and only the
first one found in a body its schema refuses, so a client that corrects a body can be refused again for the
next. It lists at most 100 errors, and no message quotes a value the client sent.

## Answering

A handler returns `{ status, headers, body }`, with `status` 200 unless given and `body` sent as JSON, or a
`Response`. What it returns has to match the operation:

- the status is declared, by itself, by a range such as `2XX` or by `default`;
- the `Content-Type` is one the document declares for that status;
- a JSON body is valid by its schema, repeats no name and nests at most 1000 levels;
- a status that declares no `content` has no body.

A returned `application/problem+json` answer with a status of 400 or above also passes where the operation
does not declare that status, or declares no content for it.

An answer of a declared `HEAD` operation may have no body and no `Content-Type`; a `Content-Type` it gives
still has to be a declared one.

A response that does not match is not sent. The client gets a 500 `internal_error`, and the log one record,
as [below](#logs-and-traces). These are easy to miss:

- An answer of `{}`, or a `Response` without `Content-Type`, is a 500 for a status that declares JSON. Give
  a `body`.
- An operation without `responses` answers 500 to everything but problem details.
- A redirect or a 304 needs its status in the document too.

The server decodes no response, so a JSON body has to be uncompressed: one the handler compressed, with gzip for
instance, is a 500 whose record has the keyword `utf-8`, whatever its `Content-Encoding`. Leave compression to the
host.

`fetch` decodes a compressed body but keeps the headers that describe the compressed one. A handler that passes
such a `Response` on has to remove `Content-Encoding` and `Content-Length`, in a copy of its headers: a
`Content-Length` left in is [sent over HTTP/1.0](#fastify), and the body is cut off at it.

A JSON body is held in memory to be checked, a `Response` that streams one included. Other media types stream
through unread.

### What the server leaves to you

- `default` values are not filled in.
- `readOnly` and `writeOnly` change nothing: a request can hold a `readOnly` property, and a response a
  `writeOnly` one.
- `Accept` is not read. The handler chooses among the declared media types.
- The headers a response declares are not checked, but for `Content-Type`.

## Patterns

A `pattern`, or a name in `patternProperties`, is an ECMAScript regular expression with the flag `u`. It is
matched in time that grows with the length of the text times the size of the pattern, so `(a+)+` is safe to
use. Start-up refuses:

- lookaround, backreferences and inline modifiers;
- counted repeats that ask for more than 1,000 copies of a part, nested counts multiplied: `a{1000}` is
  accepted, `(a{11}){100}` is not.

A counted repeat counts as if it were written out: `a{1000}` is a thousand times the size of `a`. For a
string of 1 MiB, `a+b` takes about 45 ms, `[a-z]{1,64}@` about 1 s and `a{1000}b` about 13 s, in which the
server answers nobody else. **Keep the `maxLength` beside a pattern with a large counted repeat small.** It is
checked first, and a text over it is never matched. The same holds for the `maxLength` in `propertyNames` and the
names that `patternProperties` matches. [Start-up asks for both](#bounds-on-strings-and-arrays). They bound one
string or name each: an object with many members is matched once for each, so set a `maxProperties` too, or a lower
`maxBodyBytes`.

## Health checks

`/livez` and `/readyz` are always served, and a document cannot declare them:

```ts
HttpServer.builder().readiness("storage", async (_ctx, signal) => {
  const response = await fetch("https://storage.internal/ping", { signal });
  if (!response.ok) {
    throw new Error(`storage answered ${response.status}`);
  }
});
```

Probes need no credentials, and pass the host and origin checks as any request does: one by IP address or
`localhost` is served, and one by name needs that name allowed.

A check fails by throwing or by taking more than 2 seconds. A `liveness` check decides both paths, and a
`readiness` check `/readyz` alone. Pass `signal` on, or the work of a check that timed out goes on. The
[README](../../source/core/packages/httpserver/README.md#health) describes how probes share a run.

## Logs and traces

Nothing is logged until logging has a sink. The records are in the category `vipengele.httpserver`, or go to
the logger given to `logger(logger)`:

| Message | Level | When |
|---|---|---|
| `http request` | `info` | Each request: its `method`, `path`, `status` and `duration` in nanoseconds. The default level is `warn`, so set `info` as above. |
| `http request unauthenticated` | `debug` | The authenticator resolved to `undefined`. |
| `http request unauthenticated` | `warn` | The authenticator threw, gave an invalid principal or ran out of its 15 seconds. It holds the error. |
| `http handler error` | `error` | A handler threw something other than a refusal, or refused with a 5xx that has a `cause`. |
| `http response refused` | `error` | A response did not match its operation. |
| `response body not sent whole` | `error` | Fastify only. The body of a response failed part way. It holds the error. |
| `response body not sent whole` | `info` | Fastify only. The connection closed before the body was sent, as when a client disconnects. |
| `request not answered` | `error` | Fastify only. `handle` rejected, or its response could not be sent. It holds the error. |

The Fastify records are written under the Root Context, with the answer's `request_id` when there is one.

`http response refused` says what to fix:

```json
{ "method": "GET", "path": "/pets/1", "operation_id": "getPet", "keyword": "type", "location": "/name" }
```

`keyword` is the schema keyword that refused the body, or `status`, `content-type`, `content`, `json`,
`utf-8`, `repeated-name` or `depth`. `location` is the JSON Pointer of the value in the body. The record holds
no value, and a member name that no `properties`, `required` or `dependentRequired` of the document declares
is `*` in the pointer: the key of a map keyed by e-mail address is logged as `/users/*/age`. The path is logged with the values of its parameters, so keep those out of paths too.

To trace the requests with OpenTelemetry, add `serverTracing()`. It needs the optional peer
`@opentelemetry/api` and a provider the application registers:

```ts
import { serverTracing } from "@vipengele/ts-core-httpserver/otel";

HttpServer.builder().tracing(serverTracing());
```
