---
about: "identity fields, principal_id included, sit outside redaction by design, and processors and beforeSend cannot change them"
saw:
  - source/core/packages/observability/src/context-fields.ts
  - source/core/packages/observability/src/errors/pipeline.ts
---
`readContextFields` (`source/core/packages/observability/src/context-fields.ts`) copies the fields
outside redaction, and `withIdentity` (`source/core/packages/observability/src/errors/pipeline.ts`)
puts them back after every processor and `beforeSend`.
