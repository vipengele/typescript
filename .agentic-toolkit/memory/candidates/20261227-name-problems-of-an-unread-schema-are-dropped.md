---
about: "A duplicate or malformed $id or anchor goes unreported when a read schema reaches it only through a $ref into a part of the document the server does not read"
saw:
  - source/core/packages/httpserver/src/document/walk.ts
  - source/core/packages/httpserver/src/document/schema-resources.ts
---

The pass that registers names (`walk.ts`) follows no `$ref` and marks `components.headers`, `webhooks` and
`callbacks` as unread, where it drops name problems. The second pass follows the `$ref` and compiles the same
schema as read. A URI that two schemas share then resolves to the first one registered (`schema-resources.ts`).
