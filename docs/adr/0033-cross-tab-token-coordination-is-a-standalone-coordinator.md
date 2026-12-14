# Cross-tab token coordination is a standalone coordinator the caller holds

`oauth2Filter` (`0031-oauth2-filter-single-flight-refresh-and-replay-once.md`) coordinates requests
inside one JS realm. Where the provider rotates the refresh token on every grant, each refresh
invalidates the previous access token, so two tabs refreshing independently invalidate each other
and the loser holds a dead token it believes is live. This records how tabs share one token.

## Context

The refresh token is held server-side in an `HttpOnly` cookie, so a tab cannot read it and cannot
hand it to a sibling; only the access token can be shared. A tab needs to know that a token it sent
has been superseded, that a refused refresh is usually a sibling's rotation landing first, and that
a sign-out must reach every tab. `HttpClient.builder().oauth2()` hides the filter it builds, so
anything the caller must call, such as a sign-out, cannot hang off the filter.

## Decisions

1. **A `TokenCoordinator` is a handle the caller creates and passes as `coordinator`.**
   `createTokenCoordinator({ scope, source, ... })` owns the token, its generation, the lock, the
   channel, `signOut()` and the `signedOut` event. `oauth2Filter` and `.oauth2()` take it in place
   of `source` and `store`; giving both is an `HttpConfigError`. The filter asks it for the current
   token and generation and for a refresh, instead of running its own single flight.
   *Rejected: a `coordination` option on `oauth2Filter` that returns the handle with the filter.*
   It changes the return type of a shipped function, and the builder gives the caller no way to
   reach it.

2. **A required, explicit `scope` names the Web Lock and the `BroadcastChannel`.** It is never
   derived from a URL, so two clients on one origin share a token only when they say so. State for a
   scope lives behind a `globalThis` slot keyed by `Symbol.for`, so every copy of the package in a
   page shares one coordinator per scope. That state is bound to one `source`. While a coordinator
   for the scope is open, a later one must pass the same `source` object or creation throws an
   `HttpConfigError` naming the scope and no token, before any handle registers. A scope keyed by
   name alone would otherwise hand one source's token to another source's requests: a per-user
   source in a server-rendering realm, or two micro-frontends with different issuers in one page.
   Once every coordinator for the scope is closed its state is released from the slot, and the next
   coordinator for the scope starts as a fresh tab of the scope: a new tab id, generation 0, its own
   source, listeners and channel. It asks its siblings and may adopt a sibling's token, since a scope
   is one issuer's session across the origin; an account switch goes through `signOut()`, which ends
   every tab's session. A source rebuilt by a hot reload or a component mounting again then works
   without a page reload. A signed-out state is the exception: it stays in the slot with its channel
   closed and its listener removed, so it hears no sibling while no coordinator for the scope is open
   and a resume broadcast then is not heard in this realm. The next coordinator with the same source
   stays signed out until its own `resume()` instead of signing back in, and one with a different source releases it and starts on a fresh state. A
   closed handle's `token()` and `refresh()` reject with an `OAuth2TokenError` and never reach a
   state, and its `current()` returns `undefined`, so a stale handle never hands out a token a later
   sign-out ended, and no refresh starts on a released state. A refresh already running when its
   state is released installs no token and signs nothing out, and once the state is released a
   refresh makes no further call to the source: its waiters get the refusal or the closed error, and no broadcast of its reaches the
   state that replaces it, which shares its channel name in the realm. Its `signOut()` acts
   on the scope's current state, or on its own when the slot holds none: a sign-out is the caller's
   intent for the scope and fails safe, so it reaches the live session and every sibling tab, over a
   channel opened for the message when none is open, and the signed-out state goes back into the
   slot. Its `resume()` reaches only its own state, and only while the slot still holds it: a resume
   reaching a later coordinator's state would undo a sign-out the closed handle never issued and let
   that state's source be called again. Its listeners stay on the state it was created on and never
   hear a later one.
   Because the `BroadcastChannel` is origin-wide, a scope names one issuer's session and is unique
   per issuer across the origin; a coordinator is one session per realm, not per-user state in a
   server realm many users share.

   *Rejected: keying the realm state by scope and source.* Two sources under one scope name would
   still share its lock and channel across tabs, so a mismatch is a configuration error to surface,
   not a second state to create silently.

   *Rejected: rebinding a closed scope's state to a new source.* One state outliving its handles
   keeps the listeners registered through a closed handle and carries generations heard while
   detached into the new session. A closed handle reaches the new state only through `signOut()`,
   which ends whichever session the scope holds; its `resume()` reaches only its own state, and it
   never reaches the new state through a token request.

3. **A generation is one monotonic number shared by every tab of a scope, and every token carries
   it.** A refresh sets it to `max(own, highest seen) + 1` and broadcasts it with the token. A tab
   adopts a received token only when its generation is higher than its own, and takes that
   generation rather than adding one. A new tab starts at 0 and adopts the first answer it hears.
   Two tokens at one generation (a broadcast that lagged the lock release) resolve to the token
   installed by the lexicographically lower tab id, so every tab converges on one; an answer names
   that installing tab beside its own, and a tab never re-adopts a copy of a token it holds, so a
   server's rejection of it stands. An attempt records the generation it was sent with. A 401 on an
   attempt sent with an older generation than the current one replays with the current token and
   does not refresh; that replay is the filter's one replay.
   A tab that acquired the lock and finds the generation moved while it waited adopts that token.
   *Rejected: a per-tab counter with the lock holder's broadcast always winning.* A new tab would
   broadcast generation 1, tabs already at generation 5 would ignore it, and they would keep a dead
   token.
   *Rejected: comparing access-token strings as ADR-0031 does within a realm.* Another tab's token
   arrives as a string over the channel; a generation orders tokens, a string comparison only says
   they differ.

4. **A refused refresh is retried once under the lock, and a second refusal signs every tab out.**
   `OAuth2TokenRefusedError` is the refusal, unchanged. If a sibling broadcast a newer generation
   meanwhile, the tab adopts it. A transport failure (`OAuth2TokenError`) never signs out; the next
   request tries again.
   *Rejected: signing out on the first refusal.* The refusal is most often a sibling's rotation
   landing between this tab's read of the cookie and its request, and it would sign every tab out.

5. **A tab holding no token asks before it refreshes.** It posts a request on the channel and
   every sibling answers with its generation; a sibling whose token is beyond the refresh safety
   margin adds the token and the id of the tab that installed it. The asking tab raises its
   generation to the highest answered, so a token it then refreshes is never ignored as older, and
   adopts a token that came with an answer. With no token within a timeout on the injected scheduler
   it refreshes under the lock. A tab whose token
   is stale or rejected does not ask: it takes the lock, and the generation check adopts what a
   sibling refreshed meanwhile.

6. **Web Locks and `BroadcastChannel` are detected lazily through `detectCapability`** (`webLocks`
   and `broadcastChannel`, ADR-0004), and a coordinator takes injectable locks and channel for
   tests. Where either is missing, coordination falls back to in-realm single flight plus the
   generation check, without an error.

7. **Sign-out is an event and an error.** `signOut()` calls the source's optional `signOut`, drops
   the token, bumps the generation and broadcasts. A sign-out caused by a second refusal does not
   call the source's `signOut`: the provider-side cookie is left alone. A requested sign-out ends
   every tab's session regardless of generation, since a token a sibling installed while the
   sign-out was in transit was minted around the revocation; a refused one ends only the session of
   a tab not holding a newer token, which is the refusal's answer. A coordinator stays signed
   out, rejecting every request with the error, until `resume()`; a refresh in flight when a
   sign-out lands discards its token. A signed-out tab never adopts a sibling's token, so
   `resume()` is broadcast as a `resumed` message carrying the tab id and generation: every tab of
   the scope leaves the signed-out state, unless the sign-out that ended its session was at a
   higher generation than the one resumed, fires `resumed` without broadcasting it again, and
   acquires a token the way a fresh tab does; a resume heard while signed in fires nothing.
   `signedOut` is a `Listenable` with `reason: "refused" | "requested"`, fired in every tab; a
   failed logout call still signs the tab out and reports the failure on the event. `resumed` is a
   `Listenable` with the `generation` of the resume that ended the signed-out state, fired in the
   resuming tab and in every sibling that follows it, and never carries a token. A resumed tab
   acquires whatever session the provider now has, possibly another user's, so an app holding
   per-user state resets it on `signedOut` and may check identity on `resumed` before sending
   requests. Requests waiting on a token reject with an
   `OAuth2SignedOutError` (`http.oauth2-signed-out`) and its guard, from `./errors`.

8. **Waiting is bounded.** `refreshTimeoutMs` bounds the wait for the lock and each `getToken`
   call; a waiter's own request signal aborts only that waiter. A coordinator has `close()`, which
   closes its channel: an open channel keeps a Node process alive.

## Consequences

- A consumer with a rotating refresh token creates one coordinator per scope and passes it to
  `.oauth2()`; a consumer without one is unaffected.
- The access token lives in memory and in other tabs' memory only; nothing is persisted.
- Release notes are written at release time, not with this decision.
