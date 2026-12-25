---
about: "Node and Chromium fetch network errors do not quote the request URL, but an injected fetch can, so error text is still scanned"
saw:
  - source/core/packages/observability/src/otel/run-in-span.ts
  - source/core/packages/http/src/dispatch.ts
  - source/core/packages/http/src/url.ts
---
Probed on Node 24 and 26 and on Chromium: DNS, refused connection, bad port, abort and header errors from the
default `fetch` name no URL. Only credentialed or unparseable URLs are quoted, and the client rejects those first
(`source/core/packages/http/src/url.ts`). `source/core/packages/http/src/dispatch.ts` passes the URL with its query
to whatever fetch is configured, so an injected one can quote it in the error that `runInSpan` records; that is why
`describeFailure` passes message and stack through `redactUrlsInText`.
