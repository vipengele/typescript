import { createEmitter } from "../emitter";
import type {
  ResponseKey,
  ResponseStore,
  ResponseStoreEvent,
  ResponseStoreEventKind,
  ResponseStoreOperation,
  StoredResponse,
} from "./store";

/** The schema version; the object store and its indexes are created when the database is first opened. */
const VERSION = 1;
const RESPONSES = "responses";
/** Rows in order of last use, oldest first; the index key carries each row's size so a key cursor can total them. */
const BY_USE = "use";
/** Rows of one Partition in URL order, so a URL prefix is one contiguous run. */
const BY_URL = "url";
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
  readonly response: StoredResponse;
};

type Connection = { readonly database: IDBDatabase; readonly factory: IDBFactory };

/** What made a transaction abort: what a callback threw, or else the transaction's own error. */
type Failure = { readonly error: unknown };

/** Wraps a request callback so a throw inside it aborts the transaction instead of escaping. */
type Guard = (callback: () => void) => () => void;

/** Picks how many bytes the other rows may hold beside the new one, given what they hold now. */
type Budget = (others: number) => number;

const encoder = new TextEncoder();

const idOf = ({ partition, method, url }: ResponseKey): IDBValidKey => [partition, method, url];

const sizeOf = ({ partition, method, url }: ResponseKey, response: StoredResponse): number =>
  response.body.byteLength +
  encoder.encode(partition + method + url).byteLength +
  encoder.encode(JSON.stringify(response.headers)).byteLength;

const nextUse = (latest: number): number => Math.max(Date.now(), latest + 1);

const isQuotaError = (error: unknown): boolean => error instanceof Error && error.name === "QuotaExceededError";

function createSchema(database: IDBDatabase): void {
  const responses = database.createObjectStore(RESPONSES, { keyPath: ["partition", "method", "url"] });
  responses.createIndex(BY_USE, ["usedAt", "size"]);
  responses.createIndex(BY_URL, ["partition", "url"]);
}

/** Runs `body` in one transaction; resolves `undefined` once it commits, or the {@link Failure} once it aborts. */
function runTransaction(
  database: IDBDatabase,
  mode: IDBTransactionMode,
  body: (store: IDBObjectStore, guard: Guard) => void,
): Promise<Failure | undefined> {
  return new Promise((resolve) => {
    let transaction: IDBTransaction;
    try {
      transaction = database.transaction(RESPONSES, mode);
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
    guard(() => body(transaction.objectStore(RESPONSES), guard))();
  });
}

/**
 * Writes `row`, first deleting least-recently-used rows until the others fit within `budget` beside
 * it. The sizes are read in the writing transaction, so writers on other connections, which IndexedDB
 * runs one after another over the same store, never take the total past the bound together.
 */
function evictAndPut(store: IDBObjectStore, factory: IDBFactory, guard: Guard, row: Omit<Row, "usedAt">, budget: Budget): void {
  const id = idOf(row);
  const others: { readonly key: IDBValidKey; readonly size: number }[] = [];
  let total = 0;
  let latest = 0;
  const scan = store.index(BY_USE).openKeyCursor();
  scan.onsuccess = guard(() => {
    const cursor = scan.result;
    if (cursor !== null) {
      const [usedAt, size] = cursor.key as [number, number];
      latest = usedAt;
      if (factory.cmp(cursor.primaryKey, id) !== 0) {
        others.push({ key: cursor.primaryKey, size });
        total += size;
      }
      cursor.continue();
      return;
    }
    const limit = budget(total);
    for (const { key, size } of others) {
      if (total + row.size <= limit) {
        break;
      }
      store.delete(key);
      total -= size;
    }
    store.put({ ...row, usedAt: nextUse(latest) });
  });
}

/**
 * A {@link ResponseStore} in the IndexedDB database `name`, bounded by `maxBytes` across every
 * connection to it. A read runs in a `readonly` transaction; the use it records follows in a
 * transaction of its own, whose failure never changes what the read returned, and which writes
 * nothing for an entry deleted in between. A write deletes least-recently-used entries until it fits; an entry larger than `maxBytes` is never stored. A write the quota refuses
 * is retried once after deleting enough for it not to grow the store, then skipped. Every call runs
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
    body: (store: IDBObjectStore, guard: Guard, factory: IDBFactory) => void,
    failureKind: (error: unknown) => ResponseStoreEventKind | undefined = () => (operation === "get" ? "read-failed" : "write-failed"),
  ): Promise<Connection | undefined> => {
    connection ??= connect(operation);
    const open = await connection;
    if (open === undefined) {
      return undefined;
    }
    const failure = await runTransaction(open.database, mode, (store, guard) => body(store, guard, open.factory));
    if (failure === undefined) {
      return open;
    }
    const kind = failureKind(failure.error);
    if (kind !== undefined) {
      events.emit({ kind, operation, error: failure.error });
    }
    return undefined;
  };

  /** Runs a write; a quota refusal is retried once with `retryBudget`, then reported as `quota-exceeded`. */
  const write = async (
    operation: "put" | "touch",
    body: (store: IDBObjectStore, guard: Guard, factory: IDBFactory, budget: Budget) => void,
  ) => {
    let quota = false;
    const firstBudget: Budget = () => maxBytes;
    const retryBudget: Budget = (others) => Math.min(maxBytes, others);
    const quietOnQuota = (error: unknown): ResponseStoreEventKind | undefined => {
      quota = isQuotaError(error);
      return quota ? undefined : "write-failed";
    };
    await run(operation, "readwrite", (store, guard, factory) => body(store, guard, factory, firstBudget), quietOnQuota);
    if (quota) {
      await run(
        operation,
        "readwrite",
        (store, guard, factory) => body(store, guard, factory, retryBudget),
        (error) => (isQuotaError(error) ? "quota-exceeded" : "write-failed"),
      );
    }
  };

  /** Deletes every row of `partition` whose URL starts with `urlPrefix`, walking the URL index from that prefix. */
  const deleteFrom = (operation: ResponseStoreOperation, partition: string, urlPrefix: string): Promise<Connection | undefined> =>
    run(operation, "readwrite", (store, guard, factory) => {
      const start = [partition, urlPrefix];
      const scan = store.index(BY_URL).openKeyCursor();
      scan.onsuccess = guard(() => {
        const cursor = scan.result;
        if (cursor === null) {
          return;
        }
        if (factory.cmp(cursor.key, start) < 0) {
          cursor.continue(start);
          return;
        }
        const [rowPartition, url] = cursor.key as [string, string];
        if (rowPartition === partition && url.startsWith(urlPrefix)) {
          store.delete(cursor.primaryKey);
          cursor.continue();
        }
      });
    });

  return {
    async get(key) {
      let found: StoredResponse | undefined;
      const open = await run("get", "readonly", (store, guard) => {
        const request = store.get(idOf(key));
        request.onsuccess = guard(() => {
          found = (request.result as Row | undefined)?.response;
        });
      });
      if (open === undefined || found === undefined) {
        return undefined;
      }
      // The use is recorded best-effort, on the same connection so a closed one reports nothing.
      // The row is read again: writing back the one read above would resurrect an entry a delete
      // or clear removed in between.
      await runTransaction(open.database, "readwrite", (store, guard) => {
        const request = store.get(idOf(key));
        request.onsuccess = guard(() => {
          const row = request.result as Row | undefined;
          if (row === undefined) {
            return;
          }
          const latest = store.index(BY_USE).openKeyCursor(null, "prev");
          latest.onsuccess = guard(() => {
            const [usedAt] = (latest.result as IDBCursor).key as [number, number];
            store.put({ ...row, usedAt: nextUse(usedAt) });
          });
        });
      });
      return found;
    },
    async put(key, response) {
      const size = sizeOf(key, response);
      if (size > maxBytes) {
        return;
      }
      const { partition, method, url } = key;
      await write("put", (store, guard, factory, budget) =>
        evictAndPut(store, factory, guard, { partition, method, url, size, response }, budget),
      );
    },
    async touch(key, { validatedAt, headers }) {
      await write("touch", (store, guard, factory, budget) => {
        const id = idOf(key);
        const request = store.get(id);
        request.onsuccess = guard(() => {
          const row = request.result as Row | undefined;
          if (row === undefined) {
            return;
          }
          const response = { ...row.response, validatedAt, headers };
          const size = sizeOf(key, response);
          if (size > maxBytes) {
            store.delete(id);
            return;
          }
          evictAndPut(store, factory, guard, { partition: row.partition, method: row.method, url: row.url, size, response }, budget);
        });
      });
    },
    async delete(key) {
      await run("delete", "readwrite", (store) => {
        store.delete(idOf(key));
      });
    },
    async deletePartition(partition) {
      await deleteFrom("deletePartition", partition, "");
    },
    async deleteMatching(partition, urlPrefix) {
      await deleteFrom("deleteMatching", partition, urlPrefix);
    },
    async clear() {
      await run("clear", "readwrite", (store) => {
        store.clear();
      });
    },
    events: events.listenable,
  };
}
