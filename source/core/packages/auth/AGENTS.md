# @vipengele/ts-core-auth

Verification of incoming identity tokens. Entry points: `.` (the `Refusal` types, `AuthConfigError`,
its code and guard) and `./google` (`createGoogleIdTokenVerifier` and its types). Run commands from
`source/core` (`pnpm build`, `pnpm type-check`, `pnpm test`, `pnpm lint`, `pnpm format:check`).
ADR-0042 records the decisions.

## Invariants

- This is an application's whole access control. A check that is loose passes any test that only
  tries a good token and no token, so each refusal has a test asserting its reason.
- The options are `audiences`, `allowedEmails`, `fetch` and `clock`. Nothing configures the issuer,
  the keys URL, the algorithm or the keys, and no option skips a check.
- `verify` resolves to claims or a Refusal; a token never makes it reject. A Refusal carries only its
  `reason`, and `AuthConfigError` names an option, never its value.
- A provider other than Google is a further sub-path, and `@vipengele/ts` re-exports none of the
  package.
- The only dependency is `@vipengele/ts-core-common`, resolved through its built `dist/`, so it is
  built before this package's tests run.

## Layout

- `src/google/token.ts` splits and decodes a token, checking nothing about its contents.
- `src/google/id-token-verifier.ts` validates the options and orders the checks: shape, `crit` and
  `kid`, algorithm, key, signature, then `iss`, `exp`, `nbf`, `aud`, `email_verified` and `email`.
  The header checks come before the key lookup, so a token they refuse fetches nothing. The time
  comparisons are written so that a `NaN` clock refuses. An email holding a control character, a line
  break, U+017F or U+212A is refused before any matcher runs, since case folding makes the last two
  `s` and `k`.
- Claims are returned as the signed payload: only the claims a check reads are validated at runtime.
- The default clock is the wall clock, not `systemClock`, which is monotonic and falls behind after a
  suspend.
- `src/google/signing-keys.ts` fetches and caches the keys. It caches fetched keys, never a fetch in
  flight (workerd does not let one request await I/O another started), keeps the set of the
  fetch that started last whatever order they settle in, and never uses keys past their lifetime.
  The request sends no `redirect`, `credentials`, `cache` or `mode`, some of whose values workerd
  rejects. Its timeout is `setTimeout` with an `AbortController`, so fake timers drive it.
- `tsup.config.ts` has one entry per export and `package-exports.test.ts` fails when an `exports` key
  and a tsup entry disagree.

## Tests

- The suite signs tokens with a generated key, serves the matching keys through `fetch` and drives
  time with `createManualTime`.
- `src/google/workerd.node.test.ts` is the only workerd coverage. It bundles a Worker (a string in the
  test file) over the built package with `esbuild` and runs it in the `workerd` binary without
  `nodejs_compat`, with a second service answering the keys URL, so the default `fetch` and clock are
  what run. It needs `dist/`: `turbo.json` makes `test` depend on `build`, and the lydite setup in
  `.lydite/components.yml` builds it. It adds nothing to coverage.
