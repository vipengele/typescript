---
about: "Cancelling the body of response.clone() returns a promise that settles only once the original body is cancelled too, so it is never awaited"
saw:
  - source/core/packages/http/src/logging/bodies.ts
  - source/core/packages/http/src/logging/bodies.test.ts
---
`clone()` tees the body, and one branch's `cancel` resolves only when both branches are cancelled. The caller
keeps the other branch, so awaiting it hangs the call for good. `readWithin`
(`source/core/packages/http/src/logging/bodies.ts`) calls `reader.cancel()`, swallows its rejection and moves on;
the cancel still ends a pending `read` on that reader at once, which is how the one-second limit and the caller's
abort stop a stalled body. The caller's branch stays readable whole afterwards.
