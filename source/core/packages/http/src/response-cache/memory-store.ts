import { createEmitter } from "../emitter";
import type { ResponseKey, ResponseStore, ResponseStoreEvent, StoredResponse } from "./store";

type Entry = { readonly key: ResponseKey; readonly response: StoredResponse };

const idOf = ({ partition, method, url }: ResponseKey): string => JSON.stringify([partition, method, url]);

/** What {@link memoryResponseStore} accepts. */
export interface MemoryResponseStoreOptions {
  /**
   * The most entries kept. A write past it deletes the least-recently-used entries (a `get`, `touch` or
   * `put` of a key makes it the most recent); below 1 nothing is stored. Unbounded when omitted.
   */
  readonly maxEntries?: number;
}

/**
 * A {@link ResponseStore} held in memory; it never fails, so its `events` never fire. It is unbounded
 * unless `maxEntries` is given, so a store used as the secondary of `fallbackResponseStore`, which
 * copies every write, should be given one.
 */
export function memoryResponseStore(options: MemoryResponseStoreOptions = {}): ResponseStore {
  const { maxEntries = Number.POSITIVE_INFINITY } = options;
  const entries = new Map<string, Entry>();
  const events = createEmitter<ResponseStoreEvent>();
  /** One generation for every Partition, moved by `deletePartition`, `deleteMatching` and `clear`. */
  let current = 0;

  const deleteWhere = (predicate: (key: ResponseKey) => boolean): void => {
    current += 1;
    for (const [id, { key }] of entries) {
      if (predicate(key)) {
        entries.delete(id);
      }
    }
  };

  /** Sets an entry as the most recent and deletes the oldest ones while over the bound. */
  const store = (id: string, entry: Entry): void => {
    entries.delete(id);
    entries.set(id, entry);
    for (const oldest of entries.keys()) {
      if (entries.size <= maxEntries) {
        break;
      }
      entries.delete(oldest);
    }
  };

  return {
    async get(key) {
      const id = idOf(key);
      const entry = entries.get(id);
      if (entry === undefined) {
        return undefined;
      }
      store(id, entry);
      return entry.response;
    },
    async generation() {
      return current;
    },
    async put(key, response, generation) {
      if (generation === undefined || generation === current) {
        store(idOf(key), { key, response });
      }
    },
    async touch(key, { validatedAt, headers }) {
      const id = idOf(key);
      const entry = entries.get(id);
      if (entry !== undefined) {
        store(id, { key: entry.key, response: { ...entry.response, validatedAt, headers } });
      }
    },
    async delete(key) {
      entries.delete(idOf(key));
    },
    async deletePartition(partition) {
      deleteWhere((key) => key.partition === partition);
    },
    async deleteMatching(partition, urlPrefix) {
      deleteWhere((key) => key.partition === partition && key.url.startsWith(urlPrefix));
    },
    async clear() {
      current += 1;
      entries.clear();
    },
    events: events.listenable,
  };
}
