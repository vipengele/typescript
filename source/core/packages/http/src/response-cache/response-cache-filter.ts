import { type Clock, systemClock } from "@vipengele/ts-core-common";
import { REQUEST_ID_HEADER } from "@vipengele/ts-core-common/execution-context";
import type { HttpContext } from "../context";
import { type Filter, filter, Order } from "../filter";
import type { ResponseGeneration, ResponseKey, ResponseStore, StoredResponse } from "./store";
import { snapshotVary, varyMatches, varyNames } from "./vary";

/**
 * The attribute key choosing how a call uses the store, set through `RequestBuilder.attribute`:
 * `"revalidate"` (the default) asks the server on every read, `"stale-ok"` answers from the store
 * without a request when it holds a matching entry.
 */
export const ResponseCacheMode: unique symbol = Symbol.for("vipengele:http:response-cache-mode");

/** The values {@link ResponseCacheMode} takes. */
export type ResponseCacheMode = "revalidate" | "stale-ok";

/** What a {@link responseCacheFilter} keeps responses in and whose requests they are. */
export type ResponseCacheFilterOptions = {
  /** Where entries are kept. */
  readonly store: ResponseStore;
  /** The Partition a request's entry is kept under; `undefined` leaves the store out of the call, read and write. */
  readonly partition: (ctx: HttpContext) => string | undefined;
  /** Gives the time entries are stored and validated at, and that `Age` counts from; `systemClock` when omitted. */
  readonly clock?: Clock;
  /**
   * The largest body, in bytes, kept in the store; 5 MiB when omitted. A `200` whose `Content-Length`
   * is above it is not cloned or read, and one whose body grows past it is cancelled mid-read; either
   * way nothing is stored and the entry for the request is deleted, as for any `200` that cannot be kept.
   */
  readonly maxBodyBytes?: number;
};

const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024;

const CACHED_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

/** Headers that make a request the caller's own conditional or partial request, which the store must not answer. */
const CALLER_CONDITIONS = ["if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "if-range", "range"] as const;

/** The headers of a `304` that replace the stored ones. */
const REFRESHED_HEADERS = ["etag", "last-modified", "date", "cache-control"] as const;

/**
 * Runs `work`, giving `undefined` when it throws or rejects. A store promises never to reject; this
 * keeps a store that breaks the promise from failing the request or leaving an unhandled rejection.
 */
async function quietly<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch {
    return undefined;
  }
}

const headersOf = (stored: StoredResponse): Headers => new Headers(stored.headers as [string, string][]);

function forbidsStorage(headers: Headers): boolean {
  return (headers.get("cache-control") ?? "")
    .split(",")
    .some((directive) => (directive.split("=")[0] as string).trim().toLowerCase() === "no-store");
}

/** The entry `ctx`'s request may be answered from or revalidated against: one whose `Vary` values match. */
function matching(stored: StoredResponse | undefined, ctx: HttpContext): StoredResponse | undefined {
  return stored !== undefined && varyMatches(stored.vary, ctx.request.headers) ? stored : undefined;
}

/**
 * A response with the stored status, headers and body, `Age` in whole seconds since `validatedAt`, and
 * `url` set. Its `X-Request-Id` is `requestId`, absent when that is `null`, never the stored one, which
 * names the request that fetched the entry.
 */
function serve(stored: StoredResponse, ctx: HttpContext, now: number, requestId: string | null): Response {
  const headers = headersOf(stored);
  headers.delete(REQUEST_ID_HEADER);
  if (requestId !== null) {
    headers.set(REQUEST_ID_HEADER, requestId);
  }
  headers.set("age", String(Math.max(0, Math.floor((now - stored.validatedAt) / 1000))));
  const body = ctx.request.method === "HEAD" ? null : (stored.body as Uint8Array<ArrayBuffer>);
  const response = new Response(body, { status: stored.status, statusText: stored.statusText, headers });
  Object.defineProperty(response, "url", { value: ctx.request.url.href });
  return response;
}

/** `stored`'s headers with a `304`'s validators, `Date` and `Cache-Control` in place of their own. */
function refreshedHeaders(stored: StoredResponse, notModified: Response): StoredResponse["headers"] {
  const headers = headersOf(stored);
  for (const name of REFRESHED_HEADERS) {
    const value = notModified.headers.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  return [...headers];
}

/**
 * One response's claim on its key's entry, taken when the response decides what the entry becomes.
 * `current` is false once a later response for the key has taken its own claim; `settle` forgets the
 * claim once its write has gone to the store, unless a later one has replaced it.
 */
type Claim = { readonly current: () => boolean; readonly settle: () => void };

/** Deletes `key`'s entry at once, which supersedes every earlier claim on it. */
function erase(store: ResponseStore, key: ResponseKey, claim: Claim): void {
  void quietly(() => store.delete(key)).then(claim.settle);
}

/**
 * Reads `body` whole, giving `undefined` when it grows past `limit` bytes or `signal` aborts; the
 * reader is cancelled then, so the unread remainder is not pulled through the tee.
 */
async function readBounded(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<{ readonly bytes: Uint8Array<ArrayBuffer> } | { readonly tooLarge: true } | undefined> {
  if (body === null) {
    return { bytes: new Uint8Array(0) };
  }
  const reader = body.getReader();
  const cancel = (): void => void quietly(() => reader.cancel());
  signal?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted === true) {
        return undefined;
      }
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > limit) {
        cancel();
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes };
}

/**
 * Starts writing `response` to `store` under `key` when it can be kept: a `200` carrying `ETag` or
 * `Last-Modified`, without `Cache-Control: no-store` and without `Vary: *`. The body is read from a
 * clone, so the caller reads the original at once; the entry is written only once the clone has
 * been read whole within `maxBodyBytes` and the request was not aborted, and only while the Partition is still at
 * `generation`, read before the request went out: a body that finishes after a delete of its
 * Partition, such as one on sign-out, is never written back. Without a `generation` nothing is
 * written. A storable or unstorable `200` takes a claim on the key first; a body that finishes after
 * a later response claimed the key writes nothing, so an older response never lands over a newer one
 * or over the delete a newer one made. Nothing here is awaited and nothing rejects.
 */
function keep(
  store: ResponseStore,
  key: ResponseKey,
  generation: ResponseGeneration | undefined,
  ctx: HttpContext,
  response: Response,
  clock: Clock,
  maxBodyBytes: number,
  claimKey: () => Claim,
): void {
  const { headers } = response;
  const etag = headers.get("etag") ?? undefined;
  const lastModified = headers.get("last-modified") ?? undefined;
  const names = varyNames(headers);
  if (generation === undefined || response.status !== 200) {
    return;
  }
  const claim = claimKey();
  if ((etag === undefined && lastModified === undefined) || forbidsStorage(headers) || names === "*") {
    erase(store, key, claim);
    return;
  }
  const length = Number(headers.get("content-length"));
  if (ctx.request.method !== "HEAD" && length > maxBodyBytes) {
    erase(store, key, claim);
    return;
  }
  const vary = snapshotVary(names, ctx.request.headers);
  const { signal } = ctx.request;
  const copy = response.clone();
  void quietly(async () => {
    const read = await readBounded(copy.body, maxBodyBytes, signal);
    // Nothing may be awaited between this check and the store call below, or a later claim slips in between.
    if (read === undefined || !claim.current()) {
      return;
    }
    if ("tooLarge" in read) {
      await store.delete(key);
      return;
    }
    const { bytes: body } = read;
    const kept = new Headers(headers);
    kept.delete("age");
    const now = clock();
    await store.put(
      key,
      {
        status: response.status,
        statusText: response.statusText,
        headers: [...kept],
        body,
        ...(etag === undefined ? {} : { etag }),
        ...(lastModified === undefined ? {} : { lastModified }),
        vary,
        storedAt: now,
        validatedAt: now,
      },
      generation,
    );
  }).then(claim.settle);
}

/**
 * A filter, named `"response-cache"` at {@link Order.RESPONSE_CACHE}, that keeps `200` responses to
 * GET and HEAD next to their `ETag` or `Last-Modified` in `store` and answers a `304` with what it
 * kept.
 *
 * A request is left to the rest of the chain untouched when `partition` gives `undefined`, its
 * method is not GET or HEAD, its body is not replayable, or it carries its own `If-None-Match`,
 * `If-Modified-Since`, `If-Match`, `If-Unmodified-Since`, `If-Range` or `Range`, or `Cache-Control: no-store`. Otherwise its entry
 * is the one under its Partition, method and URL, matched only when the request's values for the
 * stored `Vary` names are the ones recorded; `Authorization` and `Cookie` are never compared, even
 * when `Vary` names them. A constant Partition, or one keyed by tenant or device, shares entries
 * across every credential, so the Partition must identify the signed-in user.
 *
 * Under `"revalidate"` (see {@link ResponseCacheMode}) a matching entry's validators go out as
 * `If-None-Match` and `If-Modified-Since`, and a `304` refreshes the entry and is answered with it.
 * Under `"stale-ok"` a matching entry answers without a request; without one the call revalidates.
 * An answer from the store carries `Age`, in whole seconds since the entry was last validated, and
 * the request URL as `url`. Its `X-Request-Id` is the `304`'s, and it has none when the `304` has none
 * or no request was made.
 *
 * Any other response is returned as it is, a failure never replaced by the entry: a `404` deletes
 * the entry, a storable `200` replaces it in the background, a `200` that cannot be stored (`no-store`, `Vary: *`, no validator) deletes it, and nothing else touches it.
 * Of the responses for one key that reach the filter, the last to arrive decides the entry, even
 * when an earlier one's body finishes later. A `200` is kept only when its Partition has not been deleted since the request went out (see
 * {@link ResponseStore.generation}). A `200` whose body is over `maxBodyBytes` (5 MiB when omitted)
 * is not stored and deletes the entry: a `Content-Length` above it skips the clone, and a body that
 * grows past it is cancelled mid-read. A store call that fails never fails the request.
 *
 * The filter sits outside authentication and knows nothing of sign-out: `"stale-ok"` keeps answering
 * a signed-out user's entries, and a `401` or `403` deletes nothing. `partition` must stop returning
 * that user's Partition, and the app deletes the entries itself on sign-out, for example
 * `coordinator.signedOut.on(() => store.deletePartition(partition))` or `store.clear()`.
 */
export function responseCacheFilter(options: ResponseCacheFilterOptions): Filter {
  const { store, partition, clock = systemClock, maxBodyBytes = DEFAULT_MAX_BODY_BYTES } = options;
  // Orders writes within this filter instance only, not across tabs or across filters sharing one store.
  const latest = new Map<string, number>();
  let sequence = 0;
  const claimKey = (key: ResponseKey): Claim => {
    const id = JSON.stringify([key.partition, key.method, key.url]);
    const ticket = ++sequence;
    latest.set(id, ticket);
    return {
      current: () => latest.get(id) === ticket,
      settle: () => {
        if (latest.get(id) === ticket) {
          latest.delete(id);
        }
      },
    };
  };
  return filter({
    name: "response-cache",
    order: Order.RESPONSE_CACHE,
    async handle(ctx, next) {
      const { request } = ctx;
      if (
        !CACHED_METHODS.has(request.method) ||
        !ctx.replayable ||
        CALLER_CONDITIONS.some((name) => request.headers.has(name)) ||
        forbidsStorage(request.headers)
      ) {
        return next(ctx);
      }
      const name = partition(ctx);
      if (name === undefined) {
        return next(ctx);
      }
      const key: ResponseKey = { partition: name, method: request.method, url: request.url.href };
      const [found, generation] = await Promise.all([quietly(() => store.get(key)), quietly(() => store.generation(name))]);
      const stored = matching(found, ctx);
      if (stored !== undefined && ctx.attributes.get(ResponseCacheMode) === "stale-ok") {
        return serve(stored, ctx, clock(), null);
      }

      const added = stored === undefined ? [] : addValidators(request.headers, stored);
      let response: Response;
      try {
        response = await next(ctx);
      } finally {
        for (const header of added) {
          request.headers.delete(header);
        }
      }

      if (stored !== undefined && response.status === 304) {
        const validatedAt = clock();
        const headers = refreshedHeaders(stored, response);
        void quietly(() => store.touch(key, { validatedAt, headers }));
        return serve({ ...stored, headers, validatedAt }, ctx, validatedAt, response.headers.get(REQUEST_ID_HEADER));
      }
      if (response.status === 404) {
        erase(store, key, claimKey(key));
        return response;
      }
      keep(store, key, generation, ctx, response, clock, maxBodyBytes, () => claimKey(key));
      return response;
    },
  });
}

/**
 * Sets `stored`'s validators on the request's `headers` and gives the names set, for removal once
 * the rest of the chain settles, so a filter further out that runs the chain again sees the
 * request as the caller built it. A validator a 304 refreshed lives in the stored headers, so those
 * are read before the fields set when the entry was first stored.
 */
function addValidators(headers: Headers, stored: StoredResponse): string[] {
  const added: string[] = [];
  const current = headersOf(stored);
  const etag = current.get("etag") ?? stored.etag;
  if (etag !== undefined) {
    headers.set("if-none-match", etag);
    added.push("if-none-match");
  }
  const lastModified = current.get("last-modified") ?? stored.lastModified;
  if (lastModified !== undefined) {
    headers.set("if-modified-since", lastModified);
    added.push("if-modified-since");
  }
  return added;
}
