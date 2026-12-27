---
about: "Any enumerable member added to HttpStatusError is written into logs and Error Events as error data; only response is hidden from them"
saw:
  - source/core/packages/http/src/errors/http-errors.ts
  - source/core/packages/common/src/serialization/serialize-error.test.ts
---
`serializeError` takes an error's own enumerable properties as `data` (test "takes own enumerable properties",
`serialize-error.test.ts`), redacted by key only. `HttpStatusError` defines `response` as non-enumerable for
that reason (`http-errors.ts`). A response body or problem-details field assigned as a plain class field would
reach every Sink and Transport, free text and personal data included.
