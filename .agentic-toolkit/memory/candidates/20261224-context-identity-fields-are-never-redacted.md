---
about: "identity fields, principal_id included, are never redacted: an ID is logged as given, by the owner's decision"
saw:
  - source/core/packages/observability/src/context-fields.ts
  - source/core/packages/observability/src/errors/pipeline.ts
---
`readContextFields` (`source/core/packages/observability/src/context-fields.ts`) copies the fields
outside redaction, and `withIdentity` (`source/core/packages/observability/src/errors/pipeline.ts`)
puts them back after every processor and `beforeSend`. The owner holds that what an application uses
as an ID is its own choice, so masking IDs is not a defect to raise or fix.
