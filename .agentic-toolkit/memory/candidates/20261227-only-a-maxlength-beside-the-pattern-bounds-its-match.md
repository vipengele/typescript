---
about: "Only a maxLength in the same schema object as a pattern bounds the text it is matched against, and V8 can throw a RangeError on a very long one, so a caller that judges request text has to bound it first"
saw:
  - source/core/packages/httpserver/src/schema/evaluate.ts
  - source/core/packages/httpserver/src/schema/pattern.ts
  - source/core/packages/httpserver/src/json/reader.ts
---

`brokenStringAssertion` (`evaluate.ts`) checks the length before `pattern`, for the keywords of one schema object.
A `maxLength` in a sibling subschema (`$ref`, `allOf`) does not stop the `pattern` of another, and
`patternProperties` matches every member name whatever `propertyNames` or `maxProperties` say (read, not run).
`compilePattern` accepts patterns with a power of the length to try, such as `.*x.*x.*y`. An accepted repeated group
such as `(a|b)*` matched against 5 million characters throws `RangeError` (1 million is fine), and `judge` does not
catch it. The `NUMBER` expression of `readJson` (`reader.ts`) is also greedy over text of any length; that one was not
run. No shipped code calls `judge` or `readJson`, which is why none of this is reachable.
