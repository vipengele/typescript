# The response cache revalidates every read and never substitutes a stored response for a failure

`responseCacheFilter({ store, partition })` (`@vipengele/ts-core-http/response-cache`) keeps a GET or
HEAD `200` next to its `ETag` or `Last-Modified` in a `ResponseStore`, and on the next identical
read sends the validator and turns a `304` into the stored response. The filter sits at
`Order.RESPONSE_CACHE` (150), outside retry and the breaker (`0030-http-resilience-filters.md`) and
outside `Order.AUTH` (`0031-oauth2-filter-single-flight-refresh-and-replay-once.md`), so a response
answered from the store never reaches authentication and never forces a token refresh.

## Decisions

1. **Every `"revalidate"` read asks the server; there are no freshness lifetimes.** `max-age` and
   heuristic freshness are not read. A response the caller sees was either sent by the server or
   confirmed by it with a `304`, which GitHub does not count against the rate limit.
   *Rejected: honouring `max-age`. A lifetime answers without a request and so shows a value the
   server may have changed; a caller that wants that asks for `"stale-ok"`.*

2. **A failed revalidation is returned as it is, never replaced by the stored response.** A network
   error, 5xx, 429 or 403 passes through. A caller must be able to tell a refresh that failed from a
   fresh answer. A `404` deletes the entry and passes through; a `401` or `403` deletes nothing,
   because what it means for the Partition is the caller's decision.
   *Rejected: serving the stored response on failure (stale-if-error). It hides the failure behind a
   value that looks current.*

3. **Every response served from the store carries `Age`, in whole seconds since the entry was last
   validated, and the request URL as `url`.** A `304` answer carries `Age: 0`. The header
   survives every terminal, which a context attribute would not (`#exchange` does not expose
   attributes to the caller).

4. **The Partition is the cache's only notion of whose request it is.** `partition(ctx)` is required
   and `undefined` bypasses the store entirely, read and write. The key is Partition, method and URL;
   `Authorization` and `Cookie` are never part of it, so a rotated token still hits.
   A request that carries its own `If-None-Match`, `If-Modified-Since`, `If-Match`,
   `If-Unmodified-Since`, `If-Range` or `Range`, or `Cache-Control: no-store`, or that is not a replayable GET or HEAD, bypasses too.

5. **One entry per Partition, method and URL, matched on `Vary`.** The entry records the `Vary`
   header names and the request's values for them; a lookup hits only when the current request has
   the same values, and a miss on mismatch is replaced by the new response. `Vary: *`, `no-store`
   and a response with no validator are never stored, and a `200` that cannot be kept deletes the
   entry under its key.
   *Rejected: several variants per URL. A client that alternates between two variants of one URL
   misses on each request, in exchange for a store with one entry per key and a prefix delete that
   stays a prefix match on the URL.*

6. **A store failure never fails a request, and the IndexedDB store never falls back to memory on
   its own.** An open, read or write failure, a full quota and a missing `indexedDB` each make that
   call a bypass and emit a `ResponseStoreEvent` through the store's `events`. A consumer that wants
   a memory fallback composes `fallbackResponseStore(primary, secondary)`.
   *Rejected: an automatic memory fallback. It would move a persistent cache into memory without the
   consumer asking, with a different lifetime and a different size bound.*
