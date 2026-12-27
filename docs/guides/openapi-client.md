# Using `@vipengele/ts-core-openapi-client`

A guide to calling an API through types generated from its OpenAPI 3.1 document. A path, parameter or
body the document does not have does not compile, and each answer is typed by its status. The client
sends through an `HttpClient` the application built, so its filters apply as to any other call; the
[HTTP client guide](http.md) covers them. The package generates no code and never loads the document,
so **nothing checks an answer against its declared type** (ADR
[0046](../adr/0046-the-openapi-client-knows-the-document-only-through-types.md)): an unknown field or
enumeration value reaches the caller.

The umbrella `@vipengele/ts` re-exports everything this package exports. An application that does not
use it depends on `@vipengele/ts-core-openapi-client` and on each package it imports from, such as
`@vipengele/ts-core-http`, `@vipengele/ts-core-common` and `@vipengele/ts-core-resilience`.

The examples call this API, in `api.yaml`:

```yaml
openapi: 3.1.0
info: { title: Executions, version: 1.0.0 }
paths:
  /executions:
    get:
      parameters:
        - name: status
          in: query
          style: pipeDelimited
          explode: false
          schema: { type: array, items: { type: string, enum: [queued, running, done] } }
      responses:
        "200":
          description: The executions.
          content:
            application/json:
              schema: { type: array, items: { $ref: "#/components/schemas/Execution" } }
    post:
      parameters:
        - { name: Idempotency-Key, in: header, schema: { type: string } }
      requestBody:
        required: true
        content:
          application/json:
            schema: { type: object, required: [name], properties: { name: { type: string } } }
      responses:
        "201":
          description: Started.
          content:
            application/json:
              schema: { $ref: "#/components/schemas/Execution" }
  /executions/{id}/cancellation:
    parameters:
      - { name: id, in: path, required: true, schema: { type: string } }
    put:
      requestBody:
        required: true
        content:
          application/json:
            schema: { type: object, required: [reason], properties: { reason: { type: string } } }
      responses:
        "204":
          description: Cancelled.
        "409":
          description: Not cancellable.
          content:
            application/problem+json:
              schema:
                type: object
                required: [code]
                properties: { code: { type: string, enum: [already_finished, already_cancelled] } }
  /executions/{id}/log:
    get:
      parameters:
        - { name: id, in: path, required: true, schema: { type: string } }
      responses:
        "200":
          description: The log.
          content:
            text/csv:
              schema: { type: string }
  /executions/{id}/attachments:
    post:
      parameters:
        - { name: id, in: path, required: true, schema: { type: string } }
      requestBody:
        required: true
        content:
          multipart/form-data:
            schema: { type: object, properties: { file: { type: string, format: binary } } }
      responses:
        "204":
          description: Stored.
components:
  schemas:
    Execution:
      type: object
      required: [id, name]
      properties: { id: { type: string }, name: { type: string } }
```

## Generating the types

[openapi-typescript](https://openapi-ts.dev) 7 writes the types. It needs TypeScript 5 installed
beside it and fails to start on TypeScript 7. A project on TypeScript 7 runs the two together,
outside its own dependencies:

```sh
npx -p openapi-typescript@7.13.0 -p typescript@5.9.3 openapi-typescript api.yaml -o src/api-types.ts
```

Commit the file. In CI, run the same command with `--check`: it writes nothing and exits with a failure
when the file differs from what the document generates. The comparison is of text, so leave the
file out of the formatter.

```sh
npx -p openapi-typescript@7.13.0 -p typescript@5.9.3 openapi-typescript api.yaml -o src/api-types.ts --check
```

`FromOpenApiTypescript` turns the generated `paths` into the **API Shape** the client reads:

```ts
import type { FromOpenApiTypescript } from "@vipengele/ts-core-openapi-client";
import type { paths } from "./api-types";

export type Api = FromOpenApiTypescript<paths>;
```

It leaves out header parameters named `Accept`, `Content-Type` or `Authorization`, in any case, as
OpenAPI says to ignore them. The client writes the first two, and `Authorization` belongs to the HTTP
client's OAuth2 filter.

## Building the client

Build the `HttpClient` first, with the resilience, authentication and logging the API needs, and hand
it to `createOpenApiClient`:

```ts
import { HttpClient } from "@vipengele/ts-core-http";
import { createOpenApiClient } from "@vipengele/ts-core-openapi-client";
import { createRegistry } from "@vipengele/ts-core-resilience";
import type { Api } from "./api";

const registry = createRegistry((builder) =>
  builder.configure("retry", "executions", { maxAttempts: 3 }).configure("timeout", "executions", { durationMs: 2000 }),
);

const http = HttpClient.builder().baseUrl("https://api.example.com").resilience(registry, "executions").build();

export const api = createOpenApiClient<Api>(http, {
  styles: { "GET /executions": { query: { status: { style: "pipeDelimited", explode: false } } } },
});
```

A path of the document is resolved against `baseUrl`, so `baseUrl` holds whatever precedes the paths.
The document's `servers` are ignored.

## Calling an Operation

`get`, `put`, `post`, `patch`, `delete`, `head` and `options` each accept only the paths that declare
that method. A call is built step by step, and each step returns a new request, so a partial one can be
reused.

| Step | What it takes |
|------|---------------|
| `path(values)`, `query(values)`, `header(values)` | the declared parameters of that location, all in one call; a second call replaces the first |
| `body(value)` | the declared `application/json` body; `undefined` sends none, where the body is optional |
| `body(value, mediaType)` | another declared media type: a `+json` type takes its declared value and is sent as JSON, any other takes what the HTTP client sends as it is. Under a declared range, `mediaType` is a concrete type in it |
| `handle(...statuses)` | the statuses besides 2xx to return |
| `accept(mediaType)` | a declared answer that is not JSON |
| `signal(signal)`, `attribute(key, value)` | passed to the HTTP client's request unchanged |
| `send(ctx)` | the `ExecutionContext` of the call |

A JSON body is `body(value)`; `body(value, "application/json")` compiles only where a range
covers that type and the document does not declare it.

`send` is callable only when every required part is given. Until then its type names what is missing,
and calling it fails with an error such as `Type '{ readonly missing: "path"; }' has no call signatures`.

```ts
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { api } from "./client";

const ctx = ExecutionContext.root().newUnitOfWork("executions");

const running = await api.get("/executions").query({ status: ["queued", "running"] }).send(ctx);
running.body; // the declared array; the query is ?status=queued|running

const started = await api.post("/executions").body({ name: "nightly" }).send(ctx);
```

`Content-Type` is the media type of the body as the call gives it, except that a `FormData` body gets
none from the client: the runtime writes it, with the boundary. **A default `content-type` header on the
`HttpClient` is still sent with a `FormData` body and breaks its boundary**, so give the client no such
default.

Where the document declares the body under a range, name the concrete type: `body(png, "image/png")` for
`image/*`, or `body(value, "application/merge-patch+json")` for `application/*+json`. The type given is
sent whatever type a `Blob` carries.

- A type outside the range, and the range itself, do not compile.
- `application/json` or a `+json` type in a range takes the range's declared value and is sent as JSON,
  under `*/*` and `application/*` too. Any other type takes what the HTTP client sends as it is.
- The narrowest declaration gives the value: a type the document also declares exactly takes its own
  value and is written as the document writes it, and `application/*+json` comes before `application/*`.
- A type known only at run time, such as a picked file's, needs an assertion to a template such as
  `` `image/${string}` `` and takes a `Blob` alone, a `File` included; put a string or buffer in one. A
  `Blob` is sent as it is even where its type is JSON. Nothing checks the assertion at run time, so check
  the type before it:

```ts
if (!file.type.startsWith("image/")) {
  throw new Error("Pick an image");
}
await api.put("/avatar").body(file, file.type as `image/${string}`).send(ctx);
```

A `FormData` body:

```ts
import { api } from "./client";

const form = new FormData();
form.set("file", new Blob(["report"]), "report.txt");
await api.post("/executions/{id}/attachments").path({ id }).body(form, "multipart/form-data").send(ctx);
```

## Answers

`send` resolves with `{ status, headers, body }` for a 2xx or a status named by `handle` whose body the
call can read. Every other answer rejects with an `OpenApiUnexpectedAnswerError`. Comparing `status`
narrows `body`.

### `handle`: the refusals a call takes

`handle` accepts the statuses the document declares for the Operation, exactly or through `3XX`,
`4XX`, `5XX` or `default`, and never a 2xx. It replaces any named before.

```ts
import { api } from "./client";

const answer = await api
  .put("/executions/{id}/cancellation")
  .path({ id })
  .body({ reason: "superseded" })
  .handle(409)
  .send(ctx);
if (answer.status === 409) {
  answer.body.code; // "already_finished" | "already_cancelled"
}
```

A named status whose non-empty body is in a media type the call does not read, such as a text or HTML
page for a refusal the document declares without content, still rejects with an
`OpenApiUnexpectedAnswerError` whose `reason` is `"media-type"`. The error's `status` tells which
refusal it is, so handle that case in the `catch`.

`fetch` follows a redirect, a 301, 302, 303, 307 or 308 with a `Location`, so the call gets the target's
answer and a `handle(302)` branch does not run. Such a status is returned only when the `HttpClient` is
built with a `fetch` that sets `redirect: "manual"`, which applies to every request of that client. A
browser then hides the status behind an opaque response, so there a redirect cannot be handled. A 304 is
not a redirect and needs none of this.

### `accept`: an answer that is not JSON

JSON is expected unless `accept` names another declared media type, written as the document writes it,
a range such as `image/*` included. A `text/*`, `application/xml` or `+xml` body is read as a `string`,
and any other as a `Blob`. An Operation whose 2xx content has no JSON cannot be sent without it.
A `string` is decoded by the `charset` of the answer's `Content-Type`, or as UTF-8 when it declares
none. A charset `TextDecoder` does not know rejects with an `OpenApiUnexpectedAnswerError` whose
`reason` is `"media-type"`.

```ts
import { api } from "./client";

const log = await api.get("/executions/{id}/log").path({ id }).accept("text/csv").send(ctx);
log.body; // string
```

With `accept`, a 2xx is read only as that type, and a named refusal as that type or as JSON. An answer
the call cannot read, such as a refusal declared only as CSV in a call without `accept`, is absent from
its answer type. A JSON refusal is parsed whatever `accept` names, so a refusal declared under `*/*` or
`application/*` is typed as its declared value, with or without `accept`. Where that range overlaps the
accepted type, the refusal is typed as a `string` or `Blob` too.

### What the types say and what arrives

- An empty body is `undefined`, whatever its media type, even where the type says otherwise. An event
  stream (`text/event-stream`) is rejected unread, empty or not, whatever `accept` names.
- The `HttpClient`'s timeout ends when the response arrives, so a body the call returns is bounded only
  by `signal` when it stalls. A body the call does not return is read for at most 5 seconds, to tell
  whether it is empty or to report its problem. One that has not ended by then, or an
  `application/problem+json` body longer than 65,536 bytes, is cancelled, and the call rejects with an
  `OpenApiUnexpectedAnswerError` that has no `problem`.
- `HEAD`, 204, 205 and 304 answers have an `undefined` body, and are typed so. The body of an
  Operation declared only by `2XX` or `default` is therefore narrowed by `status`, or checked for
  `undefined`, before use.
- **A 2xx the document does not declare is returned**, typed as one of the declared ones: the running
  client cannot tell them apart. An Operation with no exact 2xx declared types `status` as 200 to 206.
  `2XX` beside an exact status types `status` as that one and 200 to 206, each with its own content
  or else the range's, 204 and 205 excepted. `default` beside an exact 2xx adds no status.
- Nothing else about a body is checked. A JSON body that parses is returned as it is.

## Parameter styles

The client writes OpenAPI's default styles: `simple` in the path and headers, and `form` with
`explode: true` in the query, so a list is `?tag=a&tag=b`. **The generated types carry no `style` or
`explode`, so each exception is stated once in `options.styles`, keyed such as `"GET /executions"`,
then by location and name. A forgotten exception is not noticed**: the call compiles and is sent in
the default style. The names are checked against the document.

Query parameters take `style` (`form`, `spaceDelimited`, `pipeDelimited` or `deepObject`) with
`explode`; path and header parameters take `explode` alone.

- `spaceDelimited` and `pipeDelimited` with `explode: true` or for a primitive value, and `deepObject`
  with `explode: false` or for a value that is not an object, reject with `OpenApiRequestError`:
  OpenAPI's style table leaves them undefined.
- The keys of an object in the default query style become query parameter names. A key equal to another
  parameter in the call is refused with `OpenApiRequestError`. A key naming a parameter that is not in
  the call is still sent. A query parameter or key equal to a name in the query the path template holds,
  such as `action` in `/things?action=list`, is refused too. The comparison is exact: a variant such as
  `Owner` or `owner[]` is sent, and some servers read it as `owner`. **Always allow-list the keys of an
  object that comes from an untrusted source**, whether or not the parameter is in the call.
- `undefined`, `null`, and lists and objects left with nothing are omitted from the query and headers,
  and count as missing in the path.
- Path and query values are percent-encoded. A comma or `|` inside an item is encoded while the
  separator is not, so a server tells them apart only if it splits before decoding. A space inside an
  item of a `spaceDelimited` list is written like the separator and cannot be told from it.
- Header values are not encoded, so a comma inside an item of a header list cannot be told from the
  separator.

## Errors

Check with the guards, which match on `code`.

| Error | `code` | Raised when |
|-------|--------|-------------|
| `OpenApiRequestError` | `openapi-client.request` | a parameter cannot be written; nothing is sent |
| `OpenApiUnexpectedAnswerError` | `openapi-client.unexpected-answer` | the answer is not one the call returns |

`OpenApiRequestError` names the `method`, the `path` template, the `location` and the `parameter`, never
the value. It covers a missing path parameter; a path segment that would be empty, `.` or `..`, which
would change the route; a value no style writes, such as a nested object or a `Date`; a lone surrogate; a
query object key equal to another parameter in the call; a query name the path template's own query
holds; and a header value with a line break inside it or a character outside Latin-1. Whitespace around a
header value, line breaks included, is trimmed instead.

`OpenApiUnexpectedAnswerError` has `status`, `method`, `path` (the template) and `reason`: `"status"`,
`"media-type"` or `"body"` (JSON that does not parse). `headers`, and `problem` when the server sent an
`application/problem+json` object, are non-enumerable, so logging the error writes neither. Nothing has
checked `problem`, so its members are `unknown`.

```ts
import { isOpenApiUnexpectedAnswerError } from "@vipengele/ts-core-openapi-client";
import { api } from "./client";

try {
  await api.get("/executions").send(ctx);
} catch (error) {
  if (!isOpenApiUnexpectedAnswerError(error)) {
    throw error;
  }
  error.status; // 503, say
  error.problem?.code; // unknown
}
```

What the `HttpClient` and its filters throw passes through unchanged: a network failure, an abort, an
`HttpConfigError` for a missing `baseUrl`, a circuit that is open or a timeout.

## Retrying a write

The retry filter repeats only idempotent methods, so a `PUT` is retried and a `POST` is not. A `POST`
that is safe to repeat says so with the `RetryNonIdempotent` attribute, or with an `Idempotency-Key`
header where the document declares one:

```ts
import { RetryNonIdempotent } from "@vipengele/ts-core-http";
import { api } from "./client";

await api.post("/executions").body({ name: "nightly" }).attribute(RetryNonIdempotent, true).send(ctx);
await api.post("/executions").header({ "Idempotency-Key": key }).body({ name: "nightly" }).send(ctx);
```

## A shape written by hand

`createOpenApiClient` takes any `ApiShape`, so another generator needs only a type that maps onto it.
Declare the shape, each `body` and `answers` and the media types in them with `type`: **an `interface`
in any of those places does not satisfy `ApiShape`**, because TypeScript gives an interface no index
signature. The types of the values themselves may be interfaces.

```ts
import type { OpenApiClient } from "@vipengele/ts-core-openapi-client";

type Health = {
  "/health": {
    get: {
      path: Record<never, never>;
      query: Record<never, never>;
      header: Record<never, never>;
      body: Record<never, never>;
      bodyRequired: false;
      answers: { 200: { "application/json": { up: boolean } } };
    };
  };
};

declare const health: OpenApiClient<Health>;
const answer = await health.get("/health").send(ctx);
```

## Testing

Give the `HttpClient` a stand-in `fetch` and answer the requests in the test, with no network:

```ts
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { HttpClient } from "@vipengele/ts-core-http";
import { createOpenApiClient } from "@vipengele/ts-core-openapi-client";
import { expect, test } from "vitest";
import type { Api } from "./api";

test("a finished execution cannot be cancelled", async () => {
  const urls: string[] = [];
  const http = HttpClient.builder()
    .baseUrl("https://api.example.com")
    .fetch(async (url) => {
      urls.push(url);
      return new Response(JSON.stringify({ code: "already_finished" }), {
        status: 409,
        headers: { "content-type": "application/problem+json" },
      });
    })
    .build();

  const answer = await createOpenApiClient<Api>(http)
    .put("/executions/{id}/cancellation")
    .path({ id: "a/1" })
    .body({ reason: "superseded" })
    .handle(409)
    .send(ExecutionContext.root());

  expect(urls).toEqual(["https://api.example.com/executions/a%2F1/cancellation"]);
  expect(answer).toMatchObject({ status: 409, body: { code: "already_finished" } });
});
```

## Limits

- Cookie parameters are not written: a browser does not let code set them.
- The styles `label` and `matrix`, `allowReserved`, parameters declared with `content`, and the method
  `TRACE` are not supported.
- An event stream cannot be accepted, so `accept("text/event-stream")` does not compile; read it with the
  `HttpClient`.
