# @vipengele/ts-core-auth

Verifies the identity tokens callers present to an application. It verifies Google ID tokens and
fails closed: a token is accepted only when every check passes, and no option skips one.

| Entry point | What it holds |
|-------------|---------------|
| `@vipengele/ts-core-auth/google` | `createGoogleIdTokenVerifier`, its options, claims and result types |
| `@vipengele/ts-core-auth` | The `Refusal` and `RefusalReason` types, `AuthConfigError`, `AUTH_CONFIG_ERROR_CODE` and `isAuthConfigError` |

```sh
pnpm add @vipengele/ts-core-auth
```

ESM only, side-effect free. It needs `fetch` and Web Crypto, and runs in the browser, Node 24+ and
workerd (without `nodejs_compat`). The suite runs in Node and Chromium; one smoke test that runs the
built package in workerd is the only coverage there.

A request handler that answers 401 and 503 is in the
[usage guide](https://github.com/vipengele/typescript/blob/main/docs/guides/auth.md).

## `./google`

```ts
import { createGoogleIdTokenVerifier } from "@vipengele/ts-core-auth/google";

const verifier = createGoogleIdTokenVerifier({
  audiences: ["1234.apps.googleusercontent.com"],
  allowedEmails: ["ada@example.com", /[^@]+@acme\.com/],
});

const result = await verifier.verify(token);
if (result.ok) {
  console.log(result.claims.sub, result.claims.email);
} else {
  console.warn(result.reason);
}
```

Create one verifier and reuse it: the key cache belongs to the verifier.

### Options

| Option | Meaning |
|--------|---------|
| `audiences` | The client IDs a token may be issued for. Required, never empty. |
| `allowedEmails` | The emails accepted, as strings or regular expressions. Required, never empty. |
| `fetch` | Fetches Google's keys; the runtime's `fetch` by default. It must honour `signal`. |
| `clock` | The current time in epoch milliseconds; `() => Date.now()` by default. It has to follow the wall clock, which a monotonic clock does not after a suspend. |

Email matching ignores case and covers the whole address. A string equals it. A regular expression
has to match all of it, so `/@acme\.com/` matches no address: write `/[^@]+@acme\.com/`. The `g`,
`y` and `m` flags are dropped. An address holding a control character, a line break, `ſ` (U+017F) or
the Kelvin sign (U+212A) is refused whatever the list says: ignoring case turns the last two into `s`
and `k`. Other non-ASCII letters match as listed.

A missing or empty list, an empty string or an entry of another type throws `AuthConfigError`
(`code` `auth.config`) when the verifier is created. The message names the option, not its value.

```ts
import { isAuthConfigError } from "@vipengele/ts-core-auth";
```

### Claims

`claims` is the token's payload under the token's own names: `iss`, `sub`, `aud`, `exp`, `iat`,
`email`, `email_verified`, and optionally `hd`, `name` and `picture`. `sub` identifies the account
and never changes; `email` can.

### Refusals

`verify` resolves to `{ ok: false, reason }` for a token it does not accept, and never rejects
because of one. The reason is for the application to log and act on, never to show the caller.

| `reason` | The token |
|----------|-----------|
| `malformed` | is not three base64url parts with a JSON object header and payload, has a `crit` header or has no string `kid` |
| `unsupported-algorithm` | is not signed with `RS256` |
| `keys-unavailable` | could not be judged: Google's keys could not be fetched |
| `unknown-key` | names a key Google does not publish |
| `signature` | has a signature that does not match |
| `issuer` | is not from `https://accounts.google.com` or `accounts.google.com` |
| `expired` | is past `exp`, or has no numeric `exp` |
| `not-yet-valid` | is before its `nbf` |
| `audience` | has an `aud` that is not one of `audiences`; an array is refused |
| `email-unverified` | has an `email_verified` that is not the boolean `true` |
| `email-not-allowed` | has no `email`, one that `allowedEmails` does not match, or one holding a control character, a line break, U+017F or U+212A |

`exp` and `nbf` are read with a fixed 60 seconds of leeway.

### Signing keys

The keys come from `https://www.googleapis.com/oauth2/v3/certs`.

- They are cached for the response's `Cache-Control: max-age` less its `Age`, or 300 seconds without
  a `max-age`. Keys past that are never used.
- A token naming a key that is not in the cache fetches again, at most once every 60 seconds.
- A fetch times out after 10 seconds. A failed one is `keys-unavailable`, and no new fetch starts for
  10 seconds, unless a fetch that started after it has already succeeded.
- Calls that arrive while there is no usable key each fetch: workerd does not let one request await
  I/O another started.
