/**
 * The realm-wide slot holding the state of every Coordination Scope. `Symbol.for` gives every
 * resolved copy of this package the same key, and the module keeps no state of its own, so every
 * copy in a page shares one state per scope. The `v1` names the shape of what the slot holds: a
 * copy that changes that shape takes a new key rather than reading a state it does not understand.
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

/**
 * @internal Forgets every scope's state, so the next coordinator for a scope starts afresh, as a
 * coordinator in another tab would. It closes nothing; a test closes the coordinators it made.
 */
export function resetCoordinatorRealm(): void {
  (globalThis as unknown as RealmSlot)[COORDINATOR_SLOT] = undefined;
}
