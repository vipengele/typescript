---
about: "ExecutionContext.authenticate checks only the context and its ancestors, so the user-never-changes rule depends on top-down call order"
saw:
  - source/core/packages/common/src/execution-context/node.ts
  - docs/guides/execution-context.md
---
`authenticate` (`source/core/packages/common/src/execution-context/node.ts`) refuses a context that
has its own Security Context or inherits a `user` principal, and never looks at descendants. A child
that authenticates before its parent authenticates as a user keeps its own principal beneath that
user, and nothing throws. The documented examples (`docs/guides/execution-context.md`) authenticate
where identity is verified, then derive.
