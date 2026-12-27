---
about: "RequestBuilder.query() re-encodes the URL's whole existing query as form data, and a path value of . or .. collapses the path even when percent-encoded"
saw:
  - source/core/packages/http/src/request-builder.ts
  - source/core/packages/http/src/url.ts
---
`query()` calls `url.searchParams.append` (`request-builder.ts`, `Builder.query`), which rewrites every parameter
already in the URL with `application/x-www-form-urlencoded` rules. `node -e` on
`https://h/api/x?f=a%20b&r=a/b&e` plus one append gives `?f=a+b&r=a%2Fb&e=&q=x+y`. A caller that pre-encodes a
query (OpenAPI `allowReserved`, `%20` for space) loses that encoding once it calls `query()`.

There are no path parameters: the path is one string that `resolveUrl` hands to `new URL` (`url.ts`). The parser
resolves `..` and `%2E%2E` alike (`/api/a/%2E%2E/b` -> `/api/b`), and `encodeURIComponent("..")` is `..`, so
encoding a substituted value does not stop it from changing the path.
