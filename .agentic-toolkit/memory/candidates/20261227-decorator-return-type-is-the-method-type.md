---
about: "A dual-dialect method decorator has to be generic in the method's own type, or a decorated method without a return annotation fails with TS1270"
saw:
  - source/core/packages/httpserver/src/decorators.ts
---

`OperationDecorator` takes and returns `M extends Method<This>` in both call signatures
(`decorators.ts`, the interface's two overloads). Returning a fixed method type makes the compiler
compare the replacement with the method's inferred type and reject a method whose return type is
inferred. The test transform leaves `@` syntax untouched, so a suite that applies decorators by hand
does not see it; only a type-check of `@` syntax does.
