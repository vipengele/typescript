import type { Listenable } from "@vipengele/ts-core-resilience";

/** Identifies one entry: the Partition it belongs to, the request method and the request URL. */
export type ResponseKey = {
  readonly partition: string;
  readonly method: string;
  readonly url: string;
};

/** The `Vary` header names of a response and the request's value for each, `null` when it sent none. */
export type VarySnapshot = ReadonlyArray<readonly [name: string, value: string | null]>;

/** A response kept next to its validators. Times are epoch milliseconds. */
export type StoredResponse = {
  readonly status: number;
  readonly statusText: string;
  readonly headers: ReadonlyArray<readonly [name: string, value: string]>;
  readonly body: Uint8Array;
  readonly etag?: string;
  readonly lastModified?: string;
  readonly vary: VarySnapshot;
  readonly storedAt: number;
  readonly validatedAt: number;
};

/** What a `304` revalidation changes on an existing entry. */
export type ResponseTouch = {
  readonly validatedAt: number;
  readonly headers: StoredResponse["headers"];
};

/**
 * A token for the state of a store's Partitions, from {@link ResponseStore.generation}. It is opaque:
 * only the store that gave it compares it.
 */
export type ResponseGeneration = number | readonly (ResponseGeneration | undefined)[];

/** The store call a {@link ResponseStoreEvent} came from. */
export type ResponseStoreOperation = "get" | "generation" | "put" | "touch" | "delete" | "deletePartition" | "deleteMatching" | "clear";

/** Why a store call became a bypass. */
export type ResponseStoreEventKind = "unavailable" | "open-failed" | "read-failed" | "write-failed" | "quota-exceeded";

/** Reported through {@link ResponseStore.events} when a store call fails; the call itself never throws. */
export type ResponseStoreEvent = {
  readonly kind: ResponseStoreEventKind;
  readonly operation: ResponseStoreOperation;
  /** What the underlying storage threw, when it threw. */
  readonly error?: unknown;
};

/**
 * Where a Response Cache keeps its entries. A call the store cannot serve resolves as a bypass
 * (`get` gives `undefined`, the others do nothing) and emits a {@link ResponseStoreEvent}; it never rejects.
 */
export interface ResponseStore {
  get(key: ResponseKey): Promise<StoredResponse | undefined>;
  /**
   * The current generation of `partition`, which `deletePartition`, `deleteMatching` and `clear`
   * move on; `undefined` when the store cannot read it. A store may keep one generation for every
   * Partition, so a delete in one also moves the others'.
   */
  generation(partition: string): Promise<ResponseGeneration | undefined>;
  /**
   * Writes `response` under `key`. Given a `generation` read earlier for `key`'s Partition, writes
   * nothing once that Partition's generation has moved, so a response fetched before a delete is
   * never kept after it.
   */
  put(key: ResponseKey, response: StoredResponse, generation?: ResponseGeneration): Promise<void>;
  /** Updates an existing entry's validation time and headers; does nothing when the entry is gone. */
  touch(key: ResponseKey, update: ResponseTouch): Promise<void>;
  delete(key: ResponseKey): Promise<void>;
  deletePartition(partition: string): Promise<void>;
  /** Deletes every entry of `partition` whose URL starts with `urlPrefix`. */
  deleteMatching(partition: string, urlPrefix: string): Promise<void>;
  clear(): Promise<void>;
  readonly events: Listenable<ResponseStoreEvent>;
}
