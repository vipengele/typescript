---
about: "the IndexedDB response store keeps its byte total and partition generation in a meta store so every bound and delete-race check runs inside the writing transaction"
saw:
  - source/core/packages/http/src/response-cache/indexed-db-store.ts
  - source/core/packages/http/src/response-cache/response-cache-filter.ts
---
`indexedDbResponseStore` keeps the byte total and one partition generation as records in a `meta`
object store, and every write transaction spans `[responses, meta]`
(`indexed-db-store.ts`, `createSchema` and `runTransaction`). Both are read and rewritten inside the
transaction that writes, so two tabs on one database stay within `maxBytes`, and a `put` carrying a
generation read before a `deletePartition`/`deleteMatching`/`clear` writes nothing. A bound or a
generation compared outside the transaction passes every single-tab test.

`responseCacheFilter` reads `store.generation(partition)` before it calls `next` and hands it to `put`
(`response-cache-filter.ts`, `keep`), which is what stops a 200 still downloading at sign-out from
re-filling a deleted Partition. A hit's read and use-record transactions span `responses` only, so a hit
never waits on a `meta` writer.

`walkUrls` finds a URL prefix by an unbounded key cursor and `continue(start)` instead of
`IDBKeyRange`, because a factory passed in as an option does not bring the global `IDBKeyRange` under Node.
