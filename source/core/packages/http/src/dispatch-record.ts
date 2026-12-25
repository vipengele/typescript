/**
 * What dispatch sent for one logical call, kept in `HttpContext.attributes`, which every fork and
 * attempt of the call shares.
 *
 * The values are plain and sit under `Symbol.for` keys, so a reader from another resolved copy of
 * the package finds what this copy's dispatch wrote.
 */

/** The number of times dispatch called `fetch`. */
const FETCH_COUNT = Symbol.for("vipengele:http:fetch-count");
/** The status of the last response `fetch` resolved with. */
const LAST_STATUS = Symbol.for("vipengele:http:last-status");
/** Present once any response carried a 5xx status. */
const SAW_SERVER_ERROR = Symbol.for("vipengele:http:saw-server-error");
/** The last value `fetch` threw; the key's presence says one was thrown, whatever the value. */
const FETCH_ERROR = Symbol.for("vipengele:http:fetch-error");

type Attributes = Map<string | symbol, unknown>;

/** The dispatch record of one call, as read by {@link readDispatchRecord}. */
export type DispatchRecord = {
  readonly fetchCount: number;
  readonly lastStatus: number | undefined;
  readonly sawServerError: boolean;
  /**
   * The last value `fetch` threw, which a later response does not clear: an error a call fails with
   * came from `fetch` when it is this very value. `undefined` when `fetch` never threw.
   */
  readonly fetchError: { readonly thrown: unknown } | undefined;
};

export function recordFetch(attributes: Attributes): void {
  attributes.set(FETCH_COUNT, ((attributes.get(FETCH_COUNT) as number | undefined) ?? 0) + 1);
}

export function recordStatus(attributes: Attributes, status: number): void {
  attributes.set(LAST_STATUS, status);
  if (status >= 500) {
    attributes.set(SAW_SERVER_ERROR, true);
  }
}

export function recordFetchError(attributes: Attributes, thrown: unknown): void {
  attributes.set(FETCH_ERROR, thrown);
}

/** Reads the call's dispatch record; a call that dispatched nothing has a `fetchCount` of 0. */
export function readDispatchRecord(attributes: ReadonlyMap<string | symbol, unknown>): DispatchRecord {
  return {
    fetchCount: (attributes.get(FETCH_COUNT) as number | undefined) ?? 0,
    lastStatus: attributes.get(LAST_STATUS) as number | undefined,
    sawServerError: attributes.has(SAW_SERVER_ERROR),
    fetchError: attributes.has(FETCH_ERROR) ? { thrown: attributes.get(FETCH_ERROR) } : undefined,
  };
}
