import { createEmitter } from "../emitter";
import type { ResponseKey, ResponseStore, ResponseStoreEvent, StoredResponse } from "./store";

type Entry = { readonly key: ResponseKey; readonly response: StoredResponse };

const idOf = ({ partition, method, url }: ResponseKey): string => JSON.stringify([partition, method, url]);

/** A {@link ResponseStore} held in memory, with no size bound; it never fails, so its `events` never fire. */
export function memoryResponseStore(): ResponseStore {
  const entries = new Map<string, Entry>();
  const events = createEmitter<ResponseStoreEvent>();

  const deleteWhere = (predicate: (key: ResponseKey) => boolean): void => {
    for (const [id, { key }] of entries) {
      if (predicate(key)) {
        entries.delete(id);
      }
    }
  };

  return {
    async get(key) {
      return entries.get(idOf(key))?.response;
    },
    async put(key, response) {
      entries.set(idOf(key), { key, response });
    },
    async touch(key, { validatedAt, headers }) {
      const id = idOf(key);
      const entry = entries.get(id);
      if (entry !== undefined) {
        entries.set(id, { key: entry.key, response: { ...entry.response, validatedAt, headers } });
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
      entries.clear();
    },
    events: events.listenable,
  };
}
