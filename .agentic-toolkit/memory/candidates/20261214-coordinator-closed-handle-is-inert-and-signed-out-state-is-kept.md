---
about: "a closed token coordinator rejects token()/refresh(), resumes only its own state, and a signed-out scope state stays in the realm slot"
saw:
  - source/core/packages/http/src/auth/coordinator.ts
  - source/core/packages/http/src/auth/coordinator-realm.ts
  - docs/adr/0033-cross-tab-token-coordination-is-a-standalone-coordinator.md
---
`createTokenCoordinator` returns a handle over one shared state per Coordination Scope, kept in the
`Symbol.for("vipengele.http.token-coordinator.v1")` slot (`coordinator-realm.ts`). When the last handle
closes, the state is released from the slot, except while it is signed out: a signed-out state stays,
with its channel closed, so a remount with the same source stays signed out until `resume()`.

A closed handle is inert for tokens: `token()` and `refresh()` reject with an `OAuth2TokenError`.
`signOut()` on it ends whichever session the scope holds now (ending fails safe, and a broadcast goes
over a one-shot channel when none is open). `resume()` on it acts only on the handle's own state: a
stale closed handle must never undo a sign-out a later coordinator with another source issued
(`coordinator-stale-resume.test.ts`). A different `source` for a scope with an open handle throws
`HttpConfigError`; with no open handle it replaces the state.

A scope's state is never rebound to a new source: a different source gets a fresh state. A rebound state
would keep the listeners registered through closed handles, carry a `highestSeen` heard while detached
into the new session, and let closed handles reach the new session (ADR-0033, decision 2, rejected:
rebinding a closed scope's state to a new source).
