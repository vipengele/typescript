/**
 * The realm-wide slot holding the state of every Coordination Scope. `Symbol.for` gives every
 * resolved copy of this package the same key, and the module keeps no state of its own, so every
 * copy in a page shares one state per scope. A state stays while a coordinator holds it open, or while
 * it is signed out, so the next coordinator for the scope finds the sign-out; otherwise it is released
 * when its last coordinator closes, and the next one for the scope starts afresh. The `v1` names the
 * shape of what the slot holds: a copy that changes that shape takes a new key rather than reading a
 * state it does not understand.
 */
const COORDINATOR_SLOT = Symbol.for("vipengele.http.token-coordinator.v1");

type RealmSlot = Record<typeof COORDINATOR_SLOT, Map<string, unknown> | undefined>;

/**
 * The state every coordinator for `scope` in this realm shares. The first call for a scope creates
 * it with `create`; every later call, from any copy of the package, returns that state and never
 * calls its own `create`. When `create` throws, nothing is kept and the next call creates afresh.
 */
export function scopeState<T>(scope: string, create: () => T): T {
  const realm = globalThis as unknown as RealmSlot;
  let scopes = realm[COORDINATOR_SLOT];
  if (scopes === undefined) {
    scopes = new Map();
    realm[COORDINATOR_SLOT] = scopes;
  }
  if (!scopes.has(scope)) {
    scopes.set(scope, create());
  }
  return scopes.get(scope) as T;
}

/** The state `scope`'s slot holds, or `undefined` when it holds none; it never creates one. */
export function peekScopeState(scope: string): unknown {
  return (globalThis as unknown as RealmSlot)[COORDINATOR_SLOT]?.get(scope);
}

/**
 * Releases `state` from `scope`'s slot, so the next coordinator for the scope creates its own. The
 * entry is removed only while it is still `state`: a state already replaced never removes its
 * replacement.
 */
export function releaseScopeState(scope: string, state: unknown): void {
  const scopes = (globalThis as unknown as RealmSlot)[COORDINATOR_SLOT];
  if (scopes !== undefined && scopes.get(scope) === state) {
    scopes.delete(scope);
  }
}

/**
 * @internal Forgets every scope's state, so the next coordinator for a scope starts afresh, as a
 * coordinator in another tab would. It closes nothing; a test closes the coordinators it made.
 */
export function resetCoordinatorRealm(): void {
  (globalThis as unknown as RealmSlot)[COORDINATOR_SLOT] = undefined;
}
