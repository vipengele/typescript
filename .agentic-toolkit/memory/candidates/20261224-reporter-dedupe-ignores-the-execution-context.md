---
about: "the reporter's deduplication ignores the execution context, so a repeat of one error from another request is dropped and the sent event names only the first"
saw:
  - source/core/packages/observability/src/errors/dedupe.ts
---
`createDeduper` (`source/core/packages/observability/src/errors/dedupe.ts`) compares events without
their context fields.
