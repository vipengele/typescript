---
about: "re-check of observability-own-fetch-and-console-calls-are-suppressed"
saw:
  - source/core/packages/observability/src/logger/logging.ts
targets: observability-own-fetch-and-console-calls-are-suppressed
verdict: still-true
---

Non-test suppressBreadcrumbs call sites are in the files the note lists; logger sites are logging.ts:95, console-sink.ts:37, provider.ts:368. Tests not re-read.
