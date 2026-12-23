---
description: An object that another copy of the package may operate on keeps its state under `Symbol.for` keys, never `#private` fields.
---

# Keep the state of an object shared across package copies under `Symbol.for` keys, never `#private` fields

One copy's code reads objects another copy created, for instance anything reachable from a
`globalThis` slot. A `#private` field rejects such an object with a `TypeError`, and a module-level
`Symbol()` is a different key in each copy.

## Applies to

Classes in any `@vipengele/*` package whose instances cross copies, such as `ExecutionContext`
nodes (`source/core/packages/common/src/execution-context/node.ts`) and `Scope` nodes.

## Example

```ts
// ✗ class ContextNode { #state: ExecutionState; }
// ✓ const STATE: unique symbol = Symbol.for("vipengele:execution-context:state");
//   class ContextNode { readonly [STATE]: ExecutionState; }
```
