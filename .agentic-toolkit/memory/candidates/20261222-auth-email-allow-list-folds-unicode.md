---
about: "the Google verifier's email matching folds Unicode case, kept because nothing shows Google can issue such an address"
saw:
  - source/core/packages/auth/src/google/id-token-verifier.ts
---
`emailMatcher` (`source/core/packages/auth/src/google/id-token-verifier.ts`) compares string entries
with `toLowerCase()` and adds the `i` flag to regular expressions, so U+212A KELVIN SIGN matches `k`
in a string entry and in a `u`-flag expression. The address reaching it is only ever the `email` of a
Google-signed payload with `email_verified: true`, and nothing shows Google can issue one holding such
a code point. ASCII-only folding of the string branch alone leaves the `u`-flag branch open.
