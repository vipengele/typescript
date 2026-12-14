---
about: "the logging filter redacts URLs in an error message with two passes, because neither a whole-run nor a cut-at-next-scheme reading is enough alone"
saw:
  - source/core/packages/http/src/logging/logging-filter.ts
  - source/core/packages/http/src/logging/logging-filter.test.ts
  - source/core/packages/redaction/src/url.ts
---
`redactUrlsInText` (`source/core/packages/http/src/logging/logging-filter.ts`) is `redactUrlRuns(redactUrlRuns(message, false), true)`.
`redactUrl` (`source/core/packages/redaction/src/url.ts`) reads one URL as text, so it only redacts
userinfo at the start of the authority and parameters after a `?`.

- Reading the whole whitespace-bounded run as one URL (`false`) redacts query parameters that follow a nested URL
  (`?next=https://b/&token=s`) and a `://` inside a password, but misses the userinfo of a nested or glued URL
  (`'u1','u2'`, `u1(u2)`).
- Cutting the run at every next `scheme://` (`true`) redacts nested and glued userinfo, but cuts a nested
  query so the token after it becomes path text, and splits a password that holds `://`.

Each reading alone leaked a secret under a reviewer's trace; the union closes both. Both passes are linear: a
regex for the scheme or for trailing punctuation backtracks quadratically on a long message, so the scan uses
`indexOf("://")` and bounded back-walks (tests with 200k-character messages in `logging-filter.test.ts`).
Known limit: a nested URL after a query whose password holds a raw `://` still leaks, and `url.full` runs only
`redactUrl`, so nested userinfo in a query value reaches it unredacted.
