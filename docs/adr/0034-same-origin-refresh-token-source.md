# A same-origin refresh source binds its URLs to the page origin and refuses only on 401

`sameOriginRefreshTokenSource({ url, logoutUrl?, origin?, headers? })` is an `OAuth2TokenSource`
(`0031-oauth2-filter-single-flight-refresh-and-replay-once.md`) for a browser app whose refresh
token is an `HttpOnly` cookie on the app's own origin (`0033-cross-tab-token-coordination-is-a-standalone-coordinator.md`).
It holds no secret: the browser attaches the cookie, and the endpoint answers with an access token.

## Decisions

1. **Both URLs are bound to one origin, at creation.** `url` and `logoutUrl` accept an absolute URL
   or a root-relative path and resolve through `resolveUrl` against the page origin. An absolute URL
   whose origin differs, a protocol-relative `//host` and userinfo throw `HttpConfigError` before any
   request. The source sends the cookie with `credentials: "same-origin"`, so a URL on another
   origin would otherwise silently send a request without it, or a token request to a host the app
   never meant to trust.

2. **The origin is `globalThis.location.origin` unless the caller passes `origin`.** The read is
   guarded and typed `unknown`. With neither, creation throws `HttpConfigError`: a server runtime
   fails loudly instead of resolving a path against a guess. `origin` also lets one test file run
   under Node and Chromium and lets an embedded runtime state its origin.

3. **Only a 401 from `url` is `OAuth2TokenRefusedError`; every other non-2xx and every network
   error is `OAuth2TokenError`.** A second refusal signs every tab out (ADR-0033, decision 4), so a
   refusal has to mean the session is dead. `clientCredentials` also treats 400 as a refusal because
   RFC 6749 token endpoints answer `invalid_grant` with 400; this endpoint is the app's own, where a
   400 is a malformed request or a server fault and signing out every tab on it would turn a
   transient failure into a lost session.
   *Rejected: 400 and 401 for uniformity with `clientCredentials`.*

4. **A missing, non-numeric or non-positive `expires_in` is a failure, never "valid forever".** The
   token response is parsed by the helper `clientCredentials` also uses, so the two sources cannot
   drift on what a valid response is.

5. **Redirects are errors.** Both POSTs use `redirect: "manual"`, which follows nothing, so no
   host the origin check did not see can receive the request or answer it. A redirect surfaces as
   `OAuth2TokenError` and is not `unreachable`: `"manual"` tells a redirect from a network failure,
   which `"error"` does not allow, since it rejects both with a `TypeError`.

6. **`headers` is a static map sent on both POSTs, beside `accept: application/json`.** A
   cookie-authenticated endpoint commonly requires a CSRF header. Header values are configuration
   that can carry a secret, so no message, `reason` or log ever includes them. The POST has no body.

7. **`signOut` POSTs to `logoutUrl` and is absent when `logoutUrl` is not given.** A refused refresh
   still never calls it (ADR-0033, decision 7). A non-2xx, a redirect or a network error from
   `logoutUrl` rejects with `OAuth2TokenError` (with `logoutUrl` as its `tokenUrl`), which the
   coordinator attaches to the `SignedOutEvent`; the request's `signal` is honoured.

No error message or log carries a token or response content; the URL in a message passes through
`redactUrl`.
