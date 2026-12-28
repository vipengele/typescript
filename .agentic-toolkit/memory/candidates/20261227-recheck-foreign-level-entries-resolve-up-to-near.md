---
about: "re-check of foreign-level-entries-resolve-up-to-nearest-known-level"
saw:
  - source/core/packages/observability/src/logger/slots.ts
targets: foreign-level-entries-resolve-up-to-nearest-known-level
verdict: still-true
---

normalizeEntry is slots.ts:91-104 and FALLBACK_LEVEL :22; let warnTarget is now logging.ts:78. logging.test.ts not re-read.
