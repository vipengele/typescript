import { createEmitter } from "../emitter";
import type { ResponseStore, ResponseStoreEvent, ResponseStoreOperation } from "./store";

/**
 * Composes two stores. `get` reads `primary` and, on a miss or a bypass, `secondary`, never copying
 * an entry back; `put`, `touch` and the deletes go to both. A store that throws is absorbed and
 * reported through `events`, which also forwards both stores' own events.
 */
export function fallbackResponseStore(primary: ResponseStore, secondary: ResponseStore): ResponseStore {
  const own = createEmitter<ResponseStoreEvent>();

  const absorb = async <T>(operation: ResponseStoreOperation, call: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await call();
    } catch (error) {
      own.emit({ kind: operation === "get" ? "read-failed" : "write-failed", operation, error });
      return undefined;
    }
  };

  const both = async (operation: ResponseStoreOperation, call: (store: ResponseStore) => Promise<void>): Promise<void> => {
    await Promise.all([absorb(operation, () => call(primary)), absorb(operation, () => call(secondary))]);
  };

  return {
    async get(key) {
      return (await absorb("get", () => primary.get(key))) ?? (await absorb("get", () => secondary.get(key)));
    },
    put: (key, response) => both("put", (store) => store.put(key, response)),
    touch: (key, update) => both("touch", (store) => store.touch(key, update)),
    delete: (key) => both("delete", (store) => store.delete(key)),
    deletePartition: (partition) => both("deletePartition", (store) => store.deletePartition(partition)),
    deleteMatching: (partition, urlPrefix) => both("deleteMatching", (store) => store.deleteMatching(partition, urlPrefix)),
    clear: () => both("clear", (store) => store.clear()),
    events: {
      on(listener) {
        const unsubscribes = [own.listenable.on(listener), primary.events.on(listener), secondary.events.on(listener)];
        return () => {
          for (const unsubscribe of unsubscribes) {
            unsubscribe();
          }
        };
      },
    },
  };
}
