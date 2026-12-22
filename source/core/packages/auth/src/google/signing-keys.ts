import type { Clock } from "@vipengele/ts-core-common";
import type { RefusalReason } from "../refusal";
import { isJsonObject } from "./token";

const KEYS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_LIFETIME_MS = 300_000;
const PAUSE_AFTER_FAILURE_MS = 10_000;
const UNKNOWN_KEY_REFETCH_INTERVAL_MS = 60_000;

/** The parameters Google's keys are imported and signatures are checked with. */
export const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

type KeySet = { readonly keys: ReadonlyMap<string, CryptoKey>; readonly lifetimeMs: number };

export type SigningKeys = {
  /** Resolves to the key named `kid`, or to the reason there is none. Never rejects. */
  find(kid: string): Promise<CryptoKey | Extract<RefusalReason, "keys-unavailable" | "unknown-key">>;
};

/**
 * Whether `now` falls in the `durationMs` that start at `since`. A clock set back to before `since`
 * is outside it, so stepping the clock never prolongs a key's lifetime or a pause; so is `NaN`.
 */
function isWithin(now: number, since: number, durationMs: number): boolean {
  return now >= since && now - since < durationMs;
}

function lifetimeMs(headers: Headers): number {
  const maxAge = /max-age=(\d+)/i.exec(headers.get("cache-control") ?? "")?.[1];
  if (maxAge === undefined) {
    return DEFAULT_LIFETIME_MS;
  }
  const age = /^\d+/.exec(headers.get("age") ?? "")?.[0] ?? 0;
  return (Number(maxAge) - Number(age)) * 1000;
}

async function importKeys(jwks: Iterable<unknown>): Promise<Map<string, CryptoKey>> {
  const keys = new Map<string, CryptoKey>();
  for (const jwk of jwks) {
    if (isJsonObject(jwk) && jwk.kty === "RSA" && jwk.use === "sig" && typeof jwk.kid === "string") {
      try {
        keys.set(jwk.kid, await crypto.subtle.importKey("jwk", jwk, RS256, false, ["verify"]));
      } catch {
        // One key that does not import leaves the others usable.
      }
    }
  }
  return keys;
}

/** Fetches Google's current keys; `undefined` when that gives no usable key, whatever the cause. */
async function fetchKeys(fetch: typeof globalThis.fetch): Promise<KeySet | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    // workerd rejects some values of `redirect`, `credentials`, `cache` and `mode`, so none is sent.
    const response = await fetch(KEYS_URL, { signal: controller.signal });
    if (response.status !== 200) {
      return undefined;
    }
    const body = (await response.json()) as { keys: Iterable<unknown> };
    const keys = await importKeys(body.keys);
    return keys.size > 0 ? { keys, lifetimeMs: lifetimeMs(response.headers) } : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    // Releases the connection of a response whose body was not read.
    controller.abort();
  }
}

/**
 * Google's signing keys, cached for as long as the response that carried them allows.
 *
 * Only fetched keys are shared between calls, never a fetch in flight: workerd does not let one
 * request await I/O another started, so concurrent calls without a usable key each fetch.
 * Those fetches can settle in any order, and the set from the one that started last is kept.
 */
export function createSigningKeys(fetch: typeof globalThis.fetch, clock: Clock): SigningKeys {
  let cached: KeySet = { keys: new Map(), lifetimeMs: 0 };
  let fetchedAt = Number.NEGATIVE_INFINITY;
  let failedAt = Number.NEGATIVE_INFINITY;
  let refetchedAt = Number.NEGATIVE_INFINITY;
  let fetchesStarted = 0;
  let cachedFetch = 0;

  return {
    async find(kid) {
      const now = clock();
      const fresh = isWithin(now, fetchedAt, cached.lifetimeMs);
      const key = fresh ? cached.keys.get(kid) : undefined;
      if (key !== undefined) {
        return key;
      }
      if (isWithin(now, failedAt, PAUSE_AFTER_FAILURE_MS)) {
        return "keys-unavailable";
      }
      if (fresh) {
        if (isWithin(now, refetchedAt, UNKNOWN_KEY_REFETCH_INTERVAL_MS)) {
          return "unknown-key";
        }
        refetchedAt = now;
      }

      const thisFetch = ++fetchesStarted;
      const fetched = await fetchKeys(fetch);
      if (fetched === undefined) {
        // A failure older than the cached set's fetch pauses nothing: a later fetch has succeeded.
        if (thisFetch > cachedFetch) {
          failedAt = clock();
        }
        return "keys-unavailable";
      }
      // Ordered by number, not by time: after the clock is set back, a newer set has an earlier time.
      if (thisFetch > cachedFetch) {
        cachedFetch = thisFetch;
        cached = fetched;
        // The time the request started, so a slow response never lengthens the lifetime.
        fetchedAt = now;
      }
      return fetched.keys.get(kid) ?? "unknown-key";
    },
  };
}
