# @vipengele/ts-core-openapi-client

A client for calling an API through types the application generated from its OpenAPI 3.1 document,
over an `HttpClient` from `@vipengele/ts-core-http`. The package knows the document only through
those types and generates no code.

It exports two errors, each with a type-guard. Both extend `VipengeleError`.

| Error | `code` | Meaning |
|-------|--------|---------|
| `OpenApiRequestError` | `openapi-client.request` | A request cannot be written. It names the method, the path template, the location and the parameter, never the value. |
| `OpenApiUnexpectedAnswerError` | `openapi-client.unexpected-answer` | An answer is not one the call returns. It has `status`, `method`, `path` and `reason`; `problem` and `headers` are non-enumerable, so logging the error writes neither. |

```ts
import { isOpenApiRequestError, isOpenApiUnexpectedAnswerError } from "@vipengele/ts-core-openapi-client";
```

ESM only, side-effect free. It runs in the browser and Node 24+.
