---
about: "Only a maxLength in the same schema object as a pattern bounds the text the pattern is matched against"
saw:
  - source/core/packages/jsonschema/src/schema/evaluate.ts
---

`brokenStringAssertion` (`evaluate.ts`) checks the length before `pattern`, for the keywords of one schema object.
A `maxLength` in a sibling subschema (`$ref`, `allOf`) does not stop the `pattern` of another. The match is linear
in the text times the size of the pattern (`matcher.ts`), so an unbounded text costs time, not an exponential blow-up.
