# Incoming token verification is its own package and fails closed

ID token verification is `@vipengele/ts-core-auth`, one sub-path per provider (`./google`), and not part of `@vipengele/ts-core-http`: it authenticates incoming callers, and a server that only verifies tokens should not install an HTTP client. The umbrella does not re-export it: only an application that accepts callers needs it.

- Audiences and allowed emails are both required. Any account of the provider can obtain a token for a client ID, so an omitted email list would admit everyone. Matching ignores case, and a regular expression must match the whole address, or `/@acme\.com/` accepts `eve@acme.com.evil.net`.
- The only other options are `fetch` and `clock`. Nothing configures the issuer, the keys URL, the algorithm or the keys.
- Signing keys past their cache lifetime are never used. A failed refresh refuses, so a withdrawn key is never trusted, at the cost of an outage longer than the lifetime refusing everyone.
- Concurrent verifications do not share an in-flight key fetch, only fetched keys: workerd does not let one request await I/O started by another.
- The default clock is the wall clock, not `systemClock`: expiry times are wall-clock times, and a monotonic clock falls behind after a suspend or a frozen instance.
- Verifying returns claims or a Refusal and does not throw.
