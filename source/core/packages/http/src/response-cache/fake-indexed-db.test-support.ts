// `IDBFactory` doubles for tests; nothing in shipped code imports this file.
import { IDBFactory as FakeIndexedDb } from "fake-indexeddb";

/** The runtime's own `indexedDB` where there is one, or an empty in-memory one under Node. */
export function freshIndexedDb(): IDBFactory {
  return (globalThis.indexedDB as IDBFactory | undefined) ?? (new FakeIndexedDb() as unknown as IDBFactory);
}

/** A database name no other test uses. */
export function uniqueName(): string {
  return `vipengele-response-store-test-${crypto.randomUUID()}`;
}

/** Resolves once `request` succeeds or fails. */
export function settled(request: IDBRequest): Promise<void> {
  return new Promise((resolve) => {
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
  });
}

/** An error the storage quota raises. */
export function quotaError(): DOMException {
  return new DOMException("quota", "QuotaExceededError");
}

/** An open request whose events fire only when a test calls its handlers; `result` and `error` are set by the test. */
export type PendingOpen = {
  result: unknown;
  error: unknown;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
  onblocked: (() => void) | null;
  onupgradeneeded: (() => void) | null;
};

/** A {@link PendingOpen} with no result and no handlers. */
export function pendingOpen(): PendingOpen {
  return { result: undefined, error: null, onsuccess: null, onerror: null, onblocked: null, onupgradeneeded: null };
}

/** Replacements for the calls a store makes on the objects `factory` hands out; each receives the real object. */
export type IndexedDbScript = {
  readonly open?: (factory: IDBFactory, name: string, version?: number) => IDBOpenDBRequest;
  readonly transaction?: (database: IDBDatabase, names: string | string[], mode?: IDBTransactionMode) => IDBTransaction;
  readonly get?: (store: IDBObjectStore, key: IDBValidKey) => IDBRequest;
  readonly put?: (store: IDBObjectStore, value: unknown) => IDBRequest;
  /** Observes each `continue` on a key cursor opened over the index named `index`, before it runs. */
  readonly continued?: (index: string) => void;
};

/**
 * Forwards to `target`, with `overrides` computing chosen properties from it. Properties are read and
 * written on `target` itself, since a native IndexedDB accessor refuses a proxy as its receiver.
 */
function intercept<T extends object>(target: T, overrides: Record<string, (target: T) => unknown>): T {
  return new Proxy(target, {
    get(real, property) {
      const override = typeof property === "string" ? overrides[property] : undefined;
      if (override !== undefined) {
        return override(real);
      }
      const value: unknown = Reflect.get(real, property, real);
      return typeof value === "function" ? value.bind(real) : value;
    },
    set(real, property, value) {
      return Reflect.set(real, property, value, real);
    },
  });
}

/** `factory`, with the calls `script` names replaced on every database, transaction and object store it opens. */
export function scriptedIndexedDb(factory: IDBFactory, script: IndexedDbScript): IDBFactory {
  const cursor = (real: IDBCursor, index: string): IDBCursor =>
    intercept(real, {
      continue:
        (target) =>
        (...key: [IDBValidKey?]) => {
          script.continued?.(index);
          target.continue(...key);
        },
    });
  const keyCursor = (real: IDBRequest<IDBCursor | null>, index: string): IDBRequest<IDBCursor | null> =>
    intercept(real, { result: (target) => (target.result === null ? null : cursor(target.result, index)) });
  const index = (real: IDBIndex): IDBIndex =>
    intercept(real, {
      openKeyCursor:
        (target) =>
        (...args: Parameters<IDBIndex["openKeyCursor"]>) =>
          keyCursor(target.openKeyCursor(...args), target.name),
    });
  const store = (real: IDBObjectStore): IDBObjectStore =>
    intercept(real, {
      get: (target) => (key: IDBValidKey) => (script.get ?? ((s, k) => s.get(k)))(target, key),
      put: (target) => (value: unknown) => (script.put ?? ((s, v) => s.put(v)))(target, value),
      index: (target) => (name: string) => index(target.index(name)),
    });
  const transaction = (real: IDBTransaction): IDBTransaction =>
    intercept(real, { objectStore: (target) => (name: string) => store(target.objectStore(name)) });
  const database = (real: IDBDatabase): IDBDatabase =>
    intercept(real, {
      transaction: (target) => (names: string | string[], mode?: IDBTransactionMode) =>
        transaction((script.transaction ?? ((d, n, m) => d.transaction(n, m)))(target, names, mode)),
    });
  const request = (real: IDBOpenDBRequest): IDBOpenDBRequest => intercept(real, { result: (target) => database(target.result) });
  return intercept(factory, {
    open: (target) => (name: string, version?: number) => request((script.open ?? ((f, n, v) => f.open(n, v)))(target, name, version)),
  });
}
