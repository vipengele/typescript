---
about: "The http timeout filter ends when the Response arrives, so nothing bounds a read of its body but the caller's signal"
saw:
  - source/core/packages/http/src/resilience/timeout-filter.ts
  - source/core/packages/openapi-client/src/answer.ts
---
`timeoutFilter` runs `next(ctx)` inside `policy.execute` and restores the caller's signal when the Response arrives
(`timeout-filter.ts`). A consumer that then waits on the body, even for one byte, can wait for ever.
This is why `readAnswer` (`openapi-client/src/answer.ts`) rejects `text/event-stream` before anything reads it,
accepted or not: an open stream may send nothing.
