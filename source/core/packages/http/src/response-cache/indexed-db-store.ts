import { createEmitter } from "../emitter";
import type {
  ResponseKey,
  ResponseStore,
  ResponseStoreEvent,
  ResponseStoreEventKind,
  ResponseStoreOperation,
  StoredResponse,
} from "./store";

/** The schema version; the object stores and their indexes are created when the database is first opened. */
const VERSION = 1;
/** Each entry's metadata: everything but the body, small enough that recording a use rewrites no body bytes. */
const RESPONSES = "responses";
/** Each entry's body, under the same key as its `responses` row; every transaction that deletes a row deletes its body. */
const BODIES = "bodies";
/** Rows in order of last use, oldest first; the index key carries each row's size so a key cursor reads it. */
const BY_USE = "use";
/** Rows of one Partition in URL order, so a URL prefix is one contiguous run; the key carries each row's size. */
const BY_URL = "url";
/** Holds the {@link Total} and {@link Generation} records, outside `responses` so they never appear in that store's indexes. */
const META = "meta";
const TOTAL = "total";
const GENERATION = "generation";
/**
 * How long an open may take before the call that started it becomes a bypass. An open request that
 * never settles, or one held `blocked` by another connection, otherwise stalls every call queued on it.
 */
export const OPEN_DEADLINE_MS = 3_000;

/** Where an {@link indexedDbResponseStore} keeps its entries and how much it keeps. */
export type IndexedDbResponseStoreOptions = {
  /** The database name; every store opened on one name, in any tab, shares its entries and its bound. */
  readonly name: string;
  /** How many bytes the entries hold together: body bytes plus the UTF-8 length of key and serialised headers. */
  readonly maxBytes: number;
  /** Where the database is opened; `globalThis.indexedDB` when omitted, looked up at the first call. */
  readonly indexedDB?: IDBFactory;
};

type Row = {
  readonly partition: string;
  readonly method: string;
  readonly url: string;
  readonly size: number;
  /** Strictly greater than every other row's at the time it was written, so ties never blur the LRU order. */
  readonly usedAt: number;
  readonly response: Omit<StoredResponse, "body">;
};

type BodyRow = ResponseKey & { readonly body: Uint8Array };

/**
 * The bytes every row holds together. Each transaction that changes a row's size rewrites it, so it
 * always equals the sum of the rows' `size`; a database without it holds no rows.
 */
type Total = { readonly id: typeof TOTAL; readonly bytes: number };

/**
 * The one generation of every Partition, moved by `deletePartition`, `deleteMatching` and `clear` in
 * their own transaction and compared by `put` in its own, so a delete on any connection drops a put
 * on any other whose generation was read before it; a database without it is at generation 0.
 */
type Generation = { readonly id: typeof GENERATION; readonly value: number };

/** The object stores of one transaction; every writer spans all three. */
type Stores = { readonly responses: IDBObjectStore; readonly bodies: IDBObjectStore; readonly meta: IDBObjectStore };

type Connection = { readonly database: IDBDatabase; readonly factory: IDBFactory };

/** What made a transaction abort: what a callback threw, or else the transaction's own error. */
type Failure = { readonly error: unknown };

/** Wraps a request callback so a throw inside it aborts the transaction instead of escaping. */
type Guard = (callback: () => void) => () => void;

/** Picks how many bytes the other rows may hold beside the new one, given what they hold now. */
type Budget = (others: number) => number;

const encoder = new TextEncoder();

const idOf = ({ partition, method, url }: ResponseKey): IDBValidKey => [partition, method, url];

/** The entry under `key` as a string, so it can key a `Map`. */
const entryOf = (key: ResponseKey): string => JSON.stringify(idOf(key));

const headerBytes = (headers: StoredResponse["headers"]): number => encoder.encode(JSON.stringify(headers)).byteLength;

const sizeOf = ({ partition, method, url }: ResponseKey, response: StoredResponse): number =>
  response.body.byteLength + encoder.encode(partition + method + url).byteLength + headerBytes(response.headers);

const nextUse = (latest: number): number => Math.max(Date.now(), latest + 1);

const isQuotaError = (error: unknown): boolean => error instanceof Error && error.name === "QuotaExceededError";

function createSchema(database: IDBDatabase): void {
  const responses = database.createObjectStore(RESPONSES, { keyPath: ["partition", "method", "url"] });
  responses.createIndex(BY_USE, ["usedAt", "size"]);
  responses.createIndex(BY_URL, ["partition", "url", "size"]);
  database.createObjectStore(BODIES, { keyPath: ["partition", "method", "url"] });
  database.createObjectStore(META, { keyPath: "id" });
}

/**
 * Runs `body` in one transaction over `names` (every object store unless given); resolves `undefined` once it
 * commits, or the {@link Failure} once it aborts. Spanning `meta` makes every writer of the {@link Total} wait
 * for every other.
 */
function runTransaction(
  database: IDBDatabase,
  mode: IDBTransactionMode,
  body: (stores: Stores, guard: Guard) => void,
  names: string[] = [RESPONSES, BODIES, META],
): Promise<Failure | undefined> {
  return new Promise((resolve) => {
    let transaction: IDBTransaction;
    try {
      transaction = database.transaction(names, mode);
    } catch (error) {
      resolve({ error });
      return;
    }
    let thrown: Failure | undefined;
    const guard: Guard = (callback) => () => {
      try {
        callback();
      } catch (error) {
        thrown = { error };
        transaction.abort();
      }
    };
    transaction.oncomplete = () => resolve(undefined);
    transaction.onabort = () => resolve(thrown ?? { error: transaction.error });
    // An object store outside `names` is absent from the transaction; reading it throws, so it is looked up on use.
    const stores: Stores = {
      get responses() {
        return transaction.objectStore(RESPONSES);
      },
      get bodies() {
        return transaction.objectStore(BODIES);
      },
      get meta() {
        return transaction.objectStore(META);
      },
    };
    guard(() => body(stores, guard))();
  });
}

/** Deletes the entry under `id` from both the metadata and the body store. */
function deleteEntry({ responses, bodies }: Stores, id: IDBValidKey): void {
  responses.delete(id);
  bodies.delete(id);
}

/** Reads the {@link Total} and hands its bytes to `then`. */
function readTotal(meta: IDBObjectStore, guard: Guard, then: (total: number) => void): void {
  const request = meta.get(TOTAL);
  request.onsuccess = guard(() => then((request.result as Total | undefined)?.bytes ?? 0));
}

function writeTotal(meta: IDBObjectStore, bytes: number): void {
  const total: Total = { id: TOTAL, bytes };
  meta.put(total);
}

/** Reads the {@link Generation} and hands its value to `then`. */
function readGeneration(meta: IDBObjectStore, guard: Guard, then: (generation: number) => void): void {
  const request = meta.get(GENERATION);
  request.onsuccess = guard(() => then((request.result as Generation | undefined)?.value ?? 0));
}

/** Moves the {@link Generation} on, dropping every put whose generation was read before. */
function advanceGeneration(meta: IDBObjectStore, guard: Guard): void {
  readGeneration(meta, guard, (value) => {
    const generation: Generation = { id: GENERATION, value: value + 1 };
    meta.put(generation);
  });
}

/**
 * Walks the URL index's keys of `partition` from `urlPrefix` while `visit` returns `true`, then calls
 * `done`. The cursor opens unbounded and jumps to the prefix, since a key range needs the global
 * `IDBKeyRange`, which a factory handed in as an option does not bring.
 */
function walkUrls(
  responses: IDBObjectStore,
  factory: IDBFactory,
  guard: Guard,
  partition: string,
  urlPrefix: string,
  visit: (url: string, size: number, primaryKey: IDBValidKey) => boolean,
  done: () => void,
): void {
  const start = [partition, urlPrefix];
  const scan = responses.index(BY_URL).openKeyCursor();
  scan.onsuccess = guard(() => {
    const cursor = scan.result;
    if (cursor === null) {
      done();
      return;
    }
    if (factory.cmp(cursor.key, start) < 0) {
      cursor.continue(start);
      return;
    }
    const [rowPartition, url, size] = cursor.key as [string, string, number];
    if (rowPartition === partition && url.startsWith(urlPrefix) && visit(url, size, cursor.primaryKey)) {
      cursor.continue();
      return;
    }
    done();
  });
}

/** Hands `then` the size of the row under `key`, or 0 when there is none, reading index keys rather than the row's body. */
function findSize(responses: IDBObjectStore, factory: IDBFactory, guard: Guard, key: ResponseKey, then: (size: number) => void): void {
  const id = idOf(key);
  let found = 0;
  walkUrls(
    responses,
    factory,
    guard,
    key.partition,
    key.url,
    (url, size, primaryKey) => {
      if (factory.cmp(primaryKey, id) === 0) {
        found = size;
        return false;
      }
      return url === key.url;
    },
    () => then(found),
  );
}

/**
 * Writes `row`, and `body` when given, in place of a row of `replaced` bytes, first deleting least-recently-used rows while the
 * others, `total` less `replaced`, do not fit within `budget` beside it. A write that fits reads only
 * the newest key; one that does not visits the rows it deletes and no others. The total is read and
 * written in the writing transaction, so writers on other connections, which IndexedDB runs one after
 * another over the same stores, never take it past the bound together.
 */
function evictAndPut(
  stores: Stores,
  factory: IDBFactory,
  guard: Guard,
  row: Omit<Row, "usedAt">,
  body: Uint8Array | undefined,
  total: number,
  replaced: number,
  budget: Budget,
): void {
  const { responses, bodies, meta } = stores;
  const id = idOf(row);
  let others = total - replaced;
  const limit = budget(others);
  const newest = responses.index(BY_USE).openKeyCursor(null, "prev");
  newest.onsuccess = guard(() => {
    const latest = newest.result === null ? 0 : (newest.result.key as [number, number])[0];
    const put = (): void => {
      responses.put({ ...row, usedAt: nextUse(latest) });
      if (body !== undefined) {
        const { partition, method, url } = row;
        const stored: BodyRow = { partition, method, url, body };
        bodies.put(stored);
      }
      writeTotal(meta, others + row.size);
    };
    if (others + row.size <= limit) {
      put();
      return;
    }
    const oldest = responses.index(BY_USE).openKeyCursor();
    oldest.onsuccess = guard(() => {
      const cursor = oldest.result;
      if (cursor === null || others + row.size <= limit) {
        put();
        return;
      }
      if (factory.cmp(cursor.primaryKey, id) !== 0) {
        deleteEntry(stores, cursor.primaryKey);
        others -= (cursor.key as [number, number])[1];
      }
      cursor.continue();
    });
  });
}

/**
 * A {@link ResponseStore} in the IndexedDB database `name`, bounded by `maxBytes` across every
 * connection to it. Each entry is a metadata row and a body row under one key, in two object stores.
 * A read runs in a `readonly` transaction over both; the use it records, and a `touch`, rewrite the
 * metadata row alone, so neither writes the body again. The recorded use follows in a
 * transaction of its own, whose failure never changes what the read returned, and which writes
 * nothing for an entry deleted in between. A write deletes least-recently-used entries until it fits; an entry larger than `maxBytes` is never stored.
 * The bytes held are a running total kept beside the entries, so a write that fits visits no other entry.
 * One generation, kept beside them too, covers every Partition: a delete of any Partition, on any
 * connection, drops every put whose generation was read before it, a missed fill for the others. A write the quota refuses
 * is retried once after deleting enough for it not to grow the store, then skipped; the retry is skipped too
 * when a later write to the same entry, or a `clear`, `deletePartition` or `deleteMatching`, was issued on this store
 * after the refused one, so it never lands over that write. Every call runs
 * its own transaction. A `versionchange` from another connection closes this one, and the next call
 * opens it again. A missing `indexedDB` or a failed open is reported once and makes every later call
 * a bypass. An open that is `blocked` or outlasts {@link OPEN_DEADLINE_MS} is reported as
 * `open-failed` for the calls waiting on it, and the next call opens again; a database such an open
 * delivers late is closed.
 */
export function indexedDbResponseStore(options: IndexedDbResponseStoreOptions): ResponseStore {
  const { maxBytes } = options;
  const events = createEmitter<ResponseStoreEvent>();
  let connection: Promise<Connection | undefined> | undefined;
  /** Numbers every mutating call in the order it was issued; each takes its number synchronously, before it awaits. */
  let sequence = 0;
  /** The number of the latest `clear`, `deletePartition` or `deleteMatching` issued. */
  let wide = 0;
  /** The number of the latest pending put, touch or delete of each entry, keyed by {@link entryOf}; a settled one leaves no trace. */
  const latest = new Map<string, number>();

  const connect = (operation: ResponseStoreOperation): Promise<Connection | undefined> => {
    const factory = options.indexedDB ?? (globalThis.indexedDB as IDBFactory | undefined);
    if (factory === undefined) {
      events.emit({ kind: "unavailable", operation });
      return Promise.resolve(undefined);
    }
    return new Promise((resolve) => {
      let settled = false;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const settle = (value: Connection | undefined): boolean => {
        if (settled) {
          return false;
        }
        settled = true;
        clearTimeout(deadline);
        resolve(value);
        return true;
      };
      const failed = (error: unknown): void => {
        if (settle(undefined)) {
          events.emit({ kind: "open-failed", operation, error });
        }
      };
      /** Fails the open without making it final: the next call opens again. */
      const abandon = (): void => {
        if (settle(undefined)) {
          connection = undefined;
          events.emit({ kind: "open-failed", operation });
        }
      };
      let request: IDBOpenDBRequest;
      try {
        request = factory.open(options.name, VERSION);
      } catch (error) {
        failed(error);
        return;
      }
      deadline = setTimeout(abandon, OPEN_DEADLINE_MS);
      request.onblocked = abandon;
      request.onupgradeneeded = () => createSchema(request.result);
      request.onsuccess = () => {
        const database = request.result;
        if (!settle({ database, factory })) {
          database.close();
          return;
        }
        database.onversionchange = () => {
          database.close();
          connection = undefined;
        };
      };
      request.onerror = () => failed(request.error);
    });
  };

  /**
   * Runs `body` in a `mode` transaction on the open connection; resolves the connection once it
   * commits, or `undefined` when the call became a bypass, which is reported.
   */
  const run = async (
    operation: ResponseStoreOperation,
    mode: IDBTransactionMode,
    body: (stores: Stores, guard: Guard, factory: IDBFactory) => void,
    failureKind: (error: unknown) => ResponseStoreEventKind | undefined = () =>
      operation === "get" || operation === "generation" ? "read-failed" : "write-failed",
    names?: string[],
  ): Promise<Connection | undefined> => {
    connection ??= connect(operation);
    const open = await connection;
    if (open === undefined) {
      return undefined;
    }
    const failure = await runTransaction(open.database, mode, (stores, guard) => body(stores, guard, open.factory), names);
    if (failure === undefined) {
      return open;
    }
    const kind = failureKind(failure.error);
    if (kind !== undefined) {
      events.emit({ kind, operation, error: failure.error });
    }
    return undefined;
  };

  /**
   * Numbers a put, touch or delete of `key` and runs it as `call`, forgetting the number once it settles unless
   * a later call on the same entry has taken its place.
   */
  const claim = async (key: ResponseKey, call: (entry: string, mine: number) => Promise<unknown>): Promise<void> => {
    const entry = entryOf(key);
    const mine = ++sequence;
    latest.set(entry, mine);
    try {
      await call(entry, mine);
    } finally {
      if (latest.get(entry) === mine) {
        latest.delete(entry);
      }
    }
  };

  /**
   * Runs write number `mine` of `entry`; a quota refusal is retried once with `retryBudget`, then reported as
   * `quota-exceeded`. The retry runs in a second transaction, so a write issued in the gap would commit first and
   * be overwritten by it; the retry reads the total and the entry's size afresh, so only a later put, touch or
   * delete of the same entry, or a `clear`, `deletePartition` or `deleteMatching`, conflicts with it, and when one
   * was issued the retry is skipped and reported as `quota-exceeded`.
   */
  const write = async (
    operation: "put" | "touch",
    entry: string,
    mine: number,
    body: (stores: Stores, guard: Guard, factory: IDBFactory, budget: Budget) => void,
  ) => {
    let quota: Failure | undefined;
    const firstBudget: Budget = () => maxBytes;
    const retryBudget: Budget = (others) => Math.min(maxBytes, others);
    const quietOnQuota = (error: unknown): ResponseStoreEventKind | undefined => {
      quota = isQuotaError(error) ? { error } : undefined;
      return quota === undefined ? "write-failed" : undefined;
    };
    await run(operation, "readwrite", (stores, guard, factory) => body(stores, guard, factory, firstBudget), quietOnQuota);
    if (quota === undefined) {
      return;
    }
    if (latest.get(entry) !== mine || wide > mine) {
      events.emit({ kind: "quota-exceeded", operation, error: quota.error });
      return;
    }
    await run(
      operation,
      "readwrite",
      (stores, guard, factory) => body(stores, guard, factory, retryBudget),
      (error) => (isQuotaError(error) ? "quota-exceeded" : "write-failed"),
    );
  };

  /** Deletes every row of `partition` whose URL starts with `urlPrefix`, walking the URL index from that prefix. */
  const deleteFrom = (operation: ResponseStoreOperation, partition: string, urlPrefix: string): Promise<Connection | undefined> => {
    wide = ++sequence;
    return run(operation, "readwrite", (stores, guard, factory) => {
      const { meta } = stores;
      advanceGeneration(meta, guard);
      readTotal(meta, guard, (total) => {
        let removed = 0;
        walkUrls(
          stores.responses,
          factory,
          guard,
          partition,
          urlPrefix,
          (_url, size, primaryKey) => {
            deleteEntry(stores, primaryKey);
            removed += size;
            return true;
          },
          () => writeTotal(meta, total - removed),
        );
      });
    });
  };

  return {
    async get(key) {
      let found: StoredResponse | undefined;
      const open = await run(
        "get",
        "readonly",
        ({ responses, bodies }, guard) => {
          const row = responses.get(idOf(key));
          const body = bodies.get(idOf(key));
          // Requests in one transaction succeed in the order they were made, so the body's comes last.
          body.onsuccess = guard(() => {
            const metadata = row.result as Row | undefined;
            // Every transaction writes or deletes a row and its body together, so a row always has one.
            found = metadata === undefined ? undefined : { ...metadata.response, body: (body.result as BodyRow).body };
          });
        },
        undefined,
        [RESPONSES, BODIES],
      );
      if (open === undefined || found === undefined) {
        return undefined;
      }
      // The use is recorded best-effort and not awaited, so a hit never waits behind a writer; it
      // spans `responses` alone, so it never waits on a body, on the same connection so a closed one reports nothing.
      // The row is read again: writing back the one read above would resurrect an entry a delete
      // or clear removed in between. A use leaves every size, and so the total, as it is.
      void runTransaction(
        open.database,
        "readwrite",
        ({ responses }, guard) => {
          const request = responses.get(idOf(key));
          request.onsuccess = guard(() => {
            const row = request.result as Row | undefined;
            if (row === undefined) {
              return;
            }
            const latest = responses.index(BY_USE).openKeyCursor(null, "prev");
            latest.onsuccess = guard(() => {
              const [usedAt] = (latest.result as IDBCursor).key as [number, number];
              responses.put({ ...row, usedAt: nextUse(usedAt) });
            });
          });
        },
        [RESPONSES],
      );
      return found;
    },
    async generation() {
      let found: number | undefined;
      const open = await run("generation", "readonly", ({ meta }, guard) =>
        readGeneration(meta, guard, (value) => {
          found = value;
        }),
      );
      return open === undefined ? undefined : found;
    },
    async put(key, response, generation) {
      const size = sizeOf(key, response);
      if (size > maxBytes) {
        return;
      }
      const { partition, method, url } = key;
      const { body, ...metadata } = response;
      await claim(key, (entry, mine) =>
        write("put", entry, mine, (stores, guard, factory, budget) =>
          readGeneration(stores.meta, guard, (current) => {
            if (generation !== undefined && generation !== current) {
              return;
            }
            readTotal(stores.meta, guard, (total) =>
              findSize(stores.responses, factory, guard, key, (replaced) =>
                evictAndPut(stores, factory, guard, { partition, method, url, size, response: metadata }, body, total, replaced, budget),
              ),
            );
          }),
        ),
      );
    },
    async touch(key, { validatedAt, headers }) {
      await claim(key, (entry, mine) =>
        write("touch", entry, mine, (stores, guard, factory, budget) =>
          readTotal(stores.meta, guard, (total) => {
            const id = idOf(key);
            const request = stores.responses.get(id);
            request.onsuccess = guard(() => {
              const row = request.result as Row | undefined;
              if (row === undefined) {
                return;
              }
              const response = { ...row.response, validatedAt, headers };
              const size = row.size - headerBytes(row.response.headers) + headerBytes(headers);
              if (size > maxBytes) {
                deleteEntry(stores, id);
                writeTotal(stores.meta, total - row.size);
                return;
              }
              const { partition, method, url } = row;
              evictAndPut(stores, factory, guard, { partition, method, url, size, response }, undefined, total, row.size, budget);
            });
          }),
        ),
      );
    },
    async delete(key) {
      await claim(key, () =>
        run("delete", "readwrite", (stores, guard, factory) =>
          readTotal(stores.meta, guard, (total) =>
            findSize(stores.responses, factory, guard, key, (size) => {
              deleteEntry(stores, idOf(key));
              writeTotal(stores.meta, total - size);
            }),
          ),
        ),
      );
    },
    async deletePartition(partition) {
      await deleteFrom("deletePartition", partition, "");
    },
    async deleteMatching(partition, urlPrefix) {
      await deleteFrom("deleteMatching", partition, urlPrefix);
    },
    async clear() {
      wide = ++sequence;
      await run("clear", "readwrite", ({ responses, bodies, meta }, guard) => {
        advanceGeneration(meta, guard);
        responses.clear();
        bodies.clear();
        writeTotal(meta, 0);
      });
    },
    events: events.listenable,
  };
}
