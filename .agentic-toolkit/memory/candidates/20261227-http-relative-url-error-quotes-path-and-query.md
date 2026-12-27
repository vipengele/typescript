---
about: "HttpClient without a baseUrl quotes the whole relative URL in its HttpConfigError, so a caller that fills parameters resolves the template first"
saw:
  - source/core/packages/http/src/url.ts
  - source/core/packages/openapi-client/src/request.ts
---
`resolveUrl` (`http/src/url.ts`) throws `Relative URL "<input>" needs a baseUrl` with `redactUrl(input)`, which masks
only query parameters with secret-looking names: a path value or an `owner=` query value stays readable in the message.
`openapi-client` calls `http.request(method, path)` with the unfilled template and discards the result before
`writeParameters` (`send` in `request.ts`), so the error can only quote the template. Removing that call looks
harmless and leaks parameter values; `client.test.ts` "rejects with what the HTTP client throws for a missing base URL" pins it.
