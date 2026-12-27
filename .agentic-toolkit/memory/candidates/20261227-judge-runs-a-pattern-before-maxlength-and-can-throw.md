---
about: "judge matches a string against pattern before it checks maxLength, and V8 can throw a RangeError on a very long one, so a caller that judges request text has to bound it first"
saw:
  - source/core/packages/httpserver/src/schema/evaluate.ts
  - source/core/packages/httpserver/src/schema/pattern.ts
  - source/core/packages/httpserver/src/json/reader.ts
---

`brokenStringAssertion` (`evaluate.ts`) runs `pattern` and `format` before `brokenSize`, so a `maxLength` beside
a pattern such as `.*x.*x.*y`, which `compilePattern` accepts, does not limit its backtracking. An accepted
repeated group such as `(a|b)*` matched against 5 million characters throws `RangeError` (1 million is fine), and
`judge` does not catch it. The `NUMBER` expression of `readJson` (`reader.ts`) is also greedy over text of any
length; that one was not run. No shipped code calls `judge` or `readJson`, which is why none of this is reachable.
