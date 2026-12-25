---
about: "redactUrlsInText redacts URLs in free text with two passes, because neither a whole-run nor a cut-at-next-scheme reading is enough alone"
saw:
  - source/core/packages/redaction/src/urls-in-text.ts
  - source/core/packages/http/src/logging/logging-filter.test.ts
  - source/core/packages/redaction/src/url.ts
---
`redactUrlsInText` (`source/core/packages/redaction/src/urls-in-text.ts`), used by the HTTP logging filter and `runInSpan`, is `redactUrlRuns(redactUrlRuns(text, false), true)`.
`redactUrl` (`source/core/packages/redaction/src/url.ts`) reads one URL as text, so it only redacts
userinfo at the start of the authority and parameters after a `?`.

- Reading the whole whitespace-bounded run as one URL (`false`) redacts query parameters that follow a nested URL
  (`?next=https://b/&token=s`) and a `://` inside a password, but misses the userinfo of a nested or glued URL
  (`'u1','u2'`, `u1(u2)`).
- Cutting the run at every next `scheme://` (`true`) redacts nested and glued userinfo, but cuts a nested
  query so the token after it becomes path text, and splits a password that holds `://`.

Either reading alone leaks one of these shapes; the union of both redacts them. Both passes are linear: a
regex for the scheme or for trailing punctuation backtracks quadratically on a long message, so the scan uses
`indexOf("://")` and bounded back-walks (tests with 200k-character messages in `logging-filter.test.ts`).
Known limits: a nested URL after a query whose password holds a raw `://` still leaks, and so does a nested URL that is percent-encoded in a query value, since it holds no `://`.
