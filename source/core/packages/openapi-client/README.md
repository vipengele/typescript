# @vipengele/ts-core-openapi-client

A client for calling an API through types the application generated from its OpenAPI 3.1 document,
over an `HttpClient` from `@vipengele/ts-core-http`. The package knows the document only through
those types and generates no code, so nothing checks an answer against its declared type.

```ts
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { HttpClient } from "@vipengele/ts-core-http";
import { createOpenApiClient, type FromOpenApiTypescript } from "@vipengele/ts-core-openapi-client";
import type { paths } from "./api-types"; // openapi-typescript 7 writes this from the document

const http = HttpClient.builder().baseUrl("https://api.example.com").build();
const api = createOpenApiClient<FromOpenApiTypescript<paths>>(http);

const answer = await api
  .put("/executions/{id}/cancellation")
  .path({ id: "7f3a" })
  .body({ reason: "superseded" })
  .handle(409)
  .send(ExecutionContext.root().newUnitOfWork("cancel"));
if (answer.status === 409) {
  answer.body.code; // only the codes the document lists
}
```

A wrong path, parameter or body does not compile, and each answer is typed by its status. The
[usage guide](https://github.com/vipengele/typescript/blob/main/docs/guides/openapi-client.md) covers
generating the types, `handle` and `accept`, parameter styles, errors, retries, testing and the limits.

## Exports

`createOpenApiClient`, and the types `ApiShape`, `FromOpenApiTypescript`, `OpenApiAnswer`,
`OpenApiClient`, `OpenApiClientOptions`, `OpenApiRequest`, `OperationShape` and `ParameterStyle`.

It exports two errors, each with a type-guard. Both extend `VipengeleError`.

| Error | `code` | Meaning |
|-------|--------|---------|
| `OpenApiRequestError` | `openapi-client.request` | A request cannot be written. It names the method, the path template, the location and the parameter, never the value. |
| `OpenApiUnexpectedAnswerError` | `openapi-client.unexpected-answer` | An answer is not one the call returns. It has `status`, `method`, `path` and `reason`; `problem` and `headers` are non-enumerable, so logging the error writes neither. |

```ts
import { isOpenApiRequestError, isOpenApiUnexpectedAnswerError } from "@vipengele/ts-core-openapi-client";
```

ESM only, side-effect free. It runs in the browser and Node 24+.
