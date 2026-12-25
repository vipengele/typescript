import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { createRetry, fixedBackoff } from "@vipengele/ts-core-resilience";
import { describe, expect, test } from "vitest";
import { oauth2Filter } from "./auth/oauth2-filter";
import { HttpClient, type HttpClientBuilder } from "./client";
import { createRootContext, type HttpFetch } from "./context";
import { dispatch } from "./dispatch";
import { type DispatchRecord, readDispatchRecord } from "./dispatch-record";
import { isHttpConfigError } from "./errors/http-errors";
import { filter, Order } from "./filter";
import { retryFilter } from "./resilience/retry-filter";

const execution = ExecutionContext.root();
const URL_A = "https://h.test/a";

/** A fetch answering each call with the next status, or throwing the next non-number, the last one repeating. */
function scripted(...replies: unknown[]): HttpFetch {
  let calls = 0;
  return async () => {
    const reply = replies[Math.min(++calls, replies.length) - 1];
    if (typeof reply === "number") {
      return new Response(null, { status: reply });
    }
    throw reply;
  };
}

/** Sends one GET through `builder` and gives the call's dispatch record, whether the call succeeds or fails. */
async function recordOf(builder: HttpClientBuilder): Promise<DispatchRecord> {
  let attributes: Map<string | symbol, unknown> = new Map();
  const probe = filter({
    name: "probe",
    order: Order.OBSERVABILITY,
    handle: (ctx, next) => {
      attributes = ctx.attributes;
      return next();
    },
  });
  await builder
    .filter(probe)
    .build()
    .get(URL_A)
    .send(execution)
    .catch(() => {});
  return readDispatchRecord(attributes);
}

const retry = () => retryFilter(createRetry("http", { maxAttempts: 3, backoff: fixedBackoff(0) }));

describe("dispatch record", () => {
  test("reads as nothing dispatched when dispatch never ran", () => {
    expect(readDispatchRecord(new Map())).toEqual({
      fetchCount: 0,
      lastStatus: undefined,
      sawServerError: false,
      fetchError: undefined,
    });
  });

  test("counts every attempt, keeps the last status and remembers a 5xx a later attempt recovered from", async () => {
    const record = await recordOf(HttpClient.builder().fetch(scripted(503, 200)).filter(retry()));

    expect(record).toEqual({ fetchCount: 2, lastStatus: 200, sawServerError: true, fetchError: undefined });
  });

  test("sees no server error in statuses below 500", async () => {
    const record = await recordOf(HttpClient.builder().fetch(scripted(499)));

    expect(record).toMatchObject({ fetchCount: 1, lastStatus: 499, sawServerError: false });
  });

  test("counts a fetch that throws and keeps the thrown value through a later response", async () => {
    const failure = new TypeError("network down");
    const record = await recordOf(HttpClient.builder().fetch(scripted(failure, 200)).filter(retry()));

    expect(record).toMatchObject({ fetchCount: 2, lastStatus: 200 });
    expect(record.fetchError?.thrown).toBe(failure);
  });

  test.each([undefined, null, false, "down"])("records a fetch rejecting with %o as an error", async (reason) => {
    const record = await recordOf(HttpClient.builder().fetch(scripted(reason)));

    expect(record).toMatchObject({ fetchCount: 1, lastStatus: undefined, fetchError: { thrown: reason } });
  });

  test("counts and records a fetch that throws synchronously", async () => {
    const failure = new TypeError("Illegal invocation");
    const fetch: HttpFetch = () => {
      throw failure;
    };
    const ctx = createRootContext({ url: new URL(URL_A), method: "GET", headers: new Headers() }, fetch, execution);

    await expect(dispatch(ctx)).rejects.toBe(failure);

    expect(readDispatchRecord(ctx.attributes)).toMatchObject({ fetchCount: 1, fetchError: { thrown: failure } });
  });

  test("does not count a one-shot body refused before fetch", async () => {
    const body = new ReadableStream<Uint8Array>();
    const ctx = createRootContext({ url: new URL(URL_A), method: "POST", headers: new Headers(), body }, scripted(200), execution);
    await dispatch(ctx);

    await expect(dispatch(ctx.fork())).rejects.toSatisfy(isHttpConfigError);

    expect(readDispatchRecord(ctx.attributes).fetchCount).toBe(1);
  });

  test("counts both sends of a 401 replay and not the token requests", async () => {
    const api = scripted(401, 200);
    let tokenRequests = 0;
    const fetch: HttpFetch = async (input, init) => {
      if (input !== URL_A) {
        tokenRequests++;
        return new Response("", { status: 500 });
      }
      return api(input, init);
    };
    const auth = oauth2Filter({
      source: {
        async getToken(request) {
          await request.fetch("https://auth.test/token", {});
          return { accessToken: `t${tokenRequests}` };
        },
      },
      authorize: () => true,
    });

    const record = await recordOf(HttpClient.builder().fetch(fetch).filter(auth));

    expect(tokenRequests).toBe(2);
    expect(record).toEqual({ fetchCount: 2, lastStatus: 200, sawServerError: false, fetchError: undefined });
  });

  test("counts nothing for a response a filter serves without sending", async () => {
    const served = filter({ name: "served", order: Order.RESPONSE_CACHE, handle: async () => new Response("cached") });

    const record = await recordOf(HttpClient.builder().fetch(scripted(200)).filter(served));

    expect(record.fetchCount).toBe(0);
  });
});
