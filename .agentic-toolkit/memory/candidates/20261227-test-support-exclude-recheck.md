---
about: "http and openapi-client tsconfig.build.json exclude test-support files too, so observability is not the only package that does"
saw:
  - source/core/packages/openapi-client/tsconfig.build.json
  - source/core/packages/observability/tsconfig.build.json
targets: test-support-suffix-keeps-helpers-out-of-dist
verdict: now-false
---

`grep -n '"exclude"' source/core/packages/*/tsconfig.build.json`: http, observability and openapi-client exclude `src/**/*.test-support.ts`; auth, common, redaction and resilience exclude `src/**/*.test.ts` alone. The rule (a new package with a test-support helper must extend `exclude`) still holds; only the "only observability" sentence is false.
