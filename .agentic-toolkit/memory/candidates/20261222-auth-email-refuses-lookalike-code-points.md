---
about: "the Google verifier refuses an email holding a control character, a line break, U+017F or U+212A before matching it"
saw:
  - source/core/packages/auth/src/google/id-token-verifier.ts
---
`refusalOfClaims` (`source/core/packages/auth/src/google/id-token-verifier.ts`) answers
`email-not-allowed` for an email matching `NEVER_IN_EMAIL` before any matcher runs. `toLowerCase()`
folds U+212A KELVIN SIGN onto `k`, and the `i` flag with `u` or `v` folds U+212A onto `k` and U+017F
onto `s`; these are the only non-ASCII code points that fold onto a single ASCII letter. A negated
class such as `[^@]+` matches a line break. Refusing the code points covers the string and the
regular expression branch at once, where ASCII-only folding of the string branch leaves the `u`-flag
branch open, and listed addresses with other non-ASCII letters still match ignoring case.
