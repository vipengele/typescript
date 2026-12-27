---
about: "re-check of new-log-record-field-must-be-copied-in-processor-rebuild"
saw:
  - source/core/packages/observability/src/logger/emit.ts
targets: new-log-record-field-must-be-copied-in-processor-rebuild
verdict: now-false
---

acceptProcessorOutput is emit.ts:257 and acceptNormalized :300. Both now spread the previous record minus error, so context fields, trace and downstream_request_id are carried; a NEW field is therefore kept from previous rather than dropped.
