import type { VarySnapshot } from "./store";

/**
 * Request headers a stored response is never matched on. The Partition already says whose request
 * it is, so a rotated token or a refreshed cookie still finds the entry.
 */
const NEVER_COMPARED: ReadonlySet<string> = new Set(["authorization", "cookie"]);

/**
 * The request header names a response's `Vary` header lists, lower-cased and without duplicates,
 * `Authorization` and `Cookie` left out; `"*"` when it lists `*`, which no request can be matched on.
 */
export function varyNames(response: Headers): readonly string[] | "*" {
  const names = new Set<string>();
  for (const part of (response.get("vary") ?? "").split(",")) {
    const name = part.trim().toLowerCase();
    if (name === "*") {
      return "*";
    }
    if (name.length > 0 && !NEVER_COMPARED.has(name)) {
      names.add(name);
    }
  }
  return [...names];
}

/** The request's value for each of `names`, `null` where it sent none. */
export function snapshotVary(names: readonly string[], request: Headers): VarySnapshot {
  return names.map((name) => [name, request.get(name)] as const);
}

/** Whether `request` carries the same value, or the same absence, for every header `snapshot` recorded. */
export function varyMatches(snapshot: VarySnapshot, request: Headers): boolean {
  return snapshot.every(([name, value]) => request.get(name) === value);
}
