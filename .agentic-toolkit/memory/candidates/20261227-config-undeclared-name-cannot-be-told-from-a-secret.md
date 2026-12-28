---
about: "ts-core-config never prints a name the defaults do not declare, because no test on the text tells a typo from a secret written where a name belongs"
saw:
  - source/core/packages/config/src/keys.ts
  - source/core/packages/config/src/file/yaml-file-layer.ts
  - source/core/packages/config/src/undeclared-names.test.ts
---

In a YAML flow mapping a colon with no space after it does not end the key: `{password:x}` is one key
with no value, and `{password:x port: 1}` is the key `password:x port`. An alias used as a key takes the
anchored value as its name. On a command line `--password:x`, `-password --x` and `--password= --x` put
the secret where a name is read.

Rules that decide from the text or its neighbours whether a name is safe (allowed characters, "a value
is expected here", "nested under a value key") each left one of these cases open. `keyMatcher` therefore
returns only declared canonical names (`keys.ts`, `KeyMatch.name`), and `unknownKeyAt` gives the
location and the nearest declared section. `undeclared-names.test.ts` holds the cases.

A custom layer's own `source` and problems are printed as they are.
