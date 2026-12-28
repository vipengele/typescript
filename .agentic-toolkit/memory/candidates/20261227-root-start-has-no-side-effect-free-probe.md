---
about: "the public ExecutionContext API cannot tell whether the root has started without starting it or writing to it"
saw:
  - source/core/packages/common/src/execution-context/root.ts
  - source/core/packages/common/src/execution-context/node.ts
  - source/core/packages/common/src/execution-context/index.ts
---

`hasFrozenProperties` (`node.ts`) is not exported from `execution-context/index.ts`. `start()` freezes on
success, and `root().set` writes when not started. So a caller that starts the root and then fails a later
set-up step gets `RootContextStartedError` on retry, unless it remembers that it started (`root.ts`, `start`).
