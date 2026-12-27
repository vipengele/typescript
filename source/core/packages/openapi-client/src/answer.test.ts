import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { serializeError } from "@vipengele/ts-core-common/serialization";
import { HttpClient } from "@vipengele/ts-core-http";
import { memoryResponseStore, responseCacheFilter } from "@vipengele/ts-core-http/response-cache";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { paths } from "./fixtures/api.test-support";
import {
  createOpenApiClient,
  type FromOpenApiTypescript,
  isOpenApiUnexpectedAnswerError,
  type OpenApiUnexpectedAnswerError,
} from "./index";

type Api = FromOpenApiTypescript<paths>;

const ctx = ExecutionContext.root();
const PROBLEM = "application/problem+json";

/** A client every request of which `response` answers. */
function answering(response: Response | ((signal: AbortSignal | undefined) => Response)) {
  const http = HttpClient.builder()
    .baseUrl("https://api.test")
    .fetch(async (_url, init) => (typeof response === "function" ? response(init?.signal ?? undefined) : response))
    .build();
  return createOpenApiClient<Api>(http);
}

/** A response of `text` under `contentType`, or under none. */
function answer(text: string, contentType?: string, status = 200): Response {
  const headers: Record<string, string> = contentType === undefined ? {} : { "content-type": contentType };
  // Bytes, since a string body is given a Content-Type of its own.
  return new Response(new TextEncoder().encode(text), { status, headers });
}

/** A response whose body gives `chunks` and then stays open, with whether it was cancelled. */
function endless(contentType: string | undefined, chunks: string[] = ["data: 1\n\n"], status = 200) {
  const state = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      for (const chunk of chunks) {
        stream.enqueue(new TextEncoder().encode(chunk));
      }
    },
    cancel() {
      state.cancelled = true;
    },
  });
  const headers: Record<string, string> = contentType === undefined ? {} : { "content-type": contentType };
  return { response: new Response(body, { status, headers }), state };
}

/** A response of `contentType` whose body fails when `signal` aborts. */
function abortable(contentType: string, status: number, signal: AbortSignal | undefined): Response {
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      signal?.addEventListener("abort", () => stream.error(signal.reason));
    },
  });
  return new Response(body, { status, headers: { "content-type": contentType } });
}

const health = (response: Response) => answering(response).get("/health").send(ctx);
const thing = (response: Response) => answering(response).get("/things/{thingId}").path({ thingId: "a" });
const logo = (response: Response) => answering(response).get("/things/{thingId}/logo").path({ thingId: "a" }).accept("image/svg+xml");
const exported = (response: Response) => answering(response).get("/export");

async function failure(call: Promise<unknown>): Promise<OpenApiUnexpectedAnswerError> {
  const error: unknown = await call.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!isOpenApiUnexpectedAnswerError(error)) {
    throw new Error("expected an unexpected answer");
  }
  return error;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a status", () => {
  test("named by handle gives its code", async () => {
    const api = answering(answer('{"code":"name_taken"}', PROBLEM, 409));
    const result = await api.put("/things/{thingId}").path({ thingId: "a" }).body({ name: "b" }).handle(409).send(ctx);
    expect(result).toMatchObject({ status: 409, body: { code: "name_taken" } });
  });

  test("not named rejects with the status and the problem", async () => {
    const api = answering(answer('{"code":"name_taken","detail":"secret"}', `${PROBLEM.toUpperCase()}; charset=utf-8`, 409));
    const error = await failure(api.put("/things/{thingId}").path({ thingId: "private" }).body({ name: "b" }).send(ctx));
    expect(error).toMatchObject({ status: 409, reason: "status", method: "PUT", path: "/things/{thingId}" });
    expect(error.problem?.code).toBe("name_taken");
    expect(error.headers.get("content-type")).toContain("charset");
    const written = JSON.stringify([error.message, serializeError(error)]);
    expect(written).not.toContain("secret");
    expect(written).not.toContain("private");
  });

  test.each(["not json", "null", "[1]", '"text"', "3", ""])("has no problem when the problem body is %j", async (text) => {
    const error = await failure(health(answer(text, PROBLEM, 500)));
    expect(error).toMatchObject({ status: 500, reason: "status" });
    expect(error.problem).toBeUndefined();
  });

  test("has no problem for a body that is not application/problem+json, which is cancelled", async () => {
    const { response, state } = endless("text/html", ["<html>"], 502);
    const error = await failure(health(response));
    expect(error).toMatchObject({ status: 502, reason: "status" });
    expect(error.problem).toBeUndefined();
    expect(state.cancelled).toBe(true);
  });

  test("is reported when the body it cancels has already failed", async () => {
    const body = new ReadableStream({ start: (stream) => stream.error(new TypeError("reset")) });
    const error = await failure(health(new Response(body, { status: 500 })));
    expect(error).toMatchObject({ status: 500, reason: "status" });
  });

  test("is reported without a problem when the problem body cannot be read", async () => {
    const body = new ReadableStream({ start: (stream) => stream.error(new TypeError("reset")) });
    const error = await failure(health(new Response(body, { status: 500, headers: { "content-type": PROBLEM } })));
    expect(error).toMatchObject({ status: 500, reason: "status" });
    expect(error.problem).toBeUndefined();
  });

  test("304 named by handle has no body", async () => {
    const result = await thing(new Response(null, { status: 304 }))
      .handle(304)
      .send(ctx);
    expect(result).toMatchObject({ status: 304, body: undefined });
  });
});

describe("a problem that is reported", () => {
  test.each([
    [500, "status"],
    [200, "media-type"],
  ])("is left out of a %i and cancelled when it does not end in time", async (status, reason) => {
    vi.useFakeTimers();
    const { response, state } = endless(PROBLEM, ['{"code":"x"}'], status);
    const call = failure(logo(response).send(ctx));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(state.cancelled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await call;
    expect(error).toMatchObject({ status, reason });
    expect(error.problem).toBeUndefined();
    expect(state.cancelled).toBe(true);
  });

  test.each([
    [500, "status"],
    [200, "media-type"],
  ])("is left out of a %i and cancelled when it is too large", async (status, reason) => {
    const { response, state } = endless(PROBLEM, ['{"code":"x"}', " ".repeat(65_536)], status);
    const error = await failure(logo(response).send(ctx));
    expect(error).toMatchObject({ status, reason });
    expect(error.problem).toBeUndefined();
    expect(state.cancelled).toBe(true);
  });

  test("is reported when it is exactly as large as allowed", async () => {
    const error = await failure(health(answer('{"code":"x"}'.padEnd(65_536), PROBLEM, 500)));
    expect(error.problem).toEqual({ code: "x" });
  });

  test("leaves no timer once it is read", async () => {
    vi.useFakeTimers();
    const error = await failure(health(answer('\uFEFF{"code":"é"}', PROBLEM, 500)));
    expect(error.problem).toEqual({ code: "é" });
    expect(vi.getTimerCount()).toBe(0);
  });

  test("is absent when the response has no body", async () => {
    const error = await failure(health(new Response(null, { status: 500, headers: { "content-type": PROBLEM } })));
    expect(error).toMatchObject({ status: 500, reason: "status" });
    expect(error.problem).toBeUndefined();
  });
});

describe("a body that is not returned", () => {
  test.each(["text/html", undefined, PROBLEM])("is rejected and cancelled when it stalls before a byte under %s", async (contentType) => {
    vi.useFakeTimers();
    const { response, state } = endless(contentType, [""]);
    const settled = vi.fn();
    const call = failure(logo(response).send(ctx)).finally(settled);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).not.toHaveBeenCalled();
    expect(state.cancelled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalled();
    const error = await call;
    expect(error).toMatchObject({ status: 200, reason: "media-type" });
    expect(error.problem).toBeUndefined();
    expect(state.cancelled).toBe(true);
  });

  test.each(["", "<html>"])("leaves no timer once %j is read", async (text) => {
    vi.useFakeTimers();
    await health(answer(text, "text/html")).catch(() => undefined);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("that fails to be read rejects as it failed", async () => {
    const body = new ReadableStream({ start: (stream) => stream.error(new TypeError("reset")) });
    await expect(health(new Response(body, { headers: { "content-type": "text/html" } }))).rejects.toBeInstanceOf(TypeError);
  });

  test.each([
    [PROBLEM, 500],
    ["text/html", 200],
  ])("of %s under a %i gives way to the caller's abort while it stalls, and leaves no timer", async (contentType, status) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const call = answering((signal) => abortable(contentType, status, signal))
      .get("/health")
      .signal(controller.signal)
      .send(ctx);
    const rejected = expect(call).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a JSON answer", () => {
  test("keeps unknown fields and unknown enumeration values", async () => {
    await expect(health(answer('{"state":"sideways","extra":1}', "application/json"))).resolves.toMatchObject({
      body: { state: "sideways", extra: 1 },
    });
  });

  test.each(["Application/JSON; charset=utf-8", "application/vnd.health+json"])("is read under %s", async (contentType) => {
    await expect(health(answer("1", contentType))).resolves.toMatchObject({ body: 1 });
  });

  test("of an undeclared 2xx is returned", async () => {
    await expect(health(answer("1", "application/json", 201))).resolves.toMatchObject({ status: 201, body: 1 });
  });

  test.each(['{"token":"secret', " \n "])("that does not parse, %j, rejects without quoting it", async (text) => {
    const error = await failure(health(answer(text, "application/json")));
    expect(error).toMatchObject({ status: 200, reason: "body" });
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify(serializeError(error))).not.toContain("secret");
  });

  test("that fails to be read rejects as it failed", async () => {
    const body = new ReadableStream({ start: (stream) => stream.error(new TypeError("reset")) });
    await expect(health(new Response(body, { headers: { "content-type": "application/json" } }))).rejects.toBeInstanceOf(TypeError);
  });
});

describe("an empty body", () => {
  test.each([undefined, "application/json", "text/html", PROBLEM])("is undefined under %s", async (contentType) => {
    await expect(health(answer("", contentType))).resolves.toMatchObject({ status: 200, body: undefined });
  });

  test("is undefined when the response has none", async () => {
    await expect(health(new Response(null))).resolves.toMatchObject({ body: undefined });
  });

  test("is undefined under the accepted type, as text and as a Blob", async () => {
    await expect(exported(answer("", "text/csv")).accept("text/csv").send(ctx)).resolves.toMatchObject({ body: undefined });
    await expect(exported(answer("", "application/pdf")).accept("application/pdf").send(ctx)).resolves.toMatchObject({ body: undefined });
  });

  test("is undefined when it ends after chunks without bytes", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new Uint8Array(0));
        stream.close();
      },
    });
    await expect(health(new Response(body))).resolves.toMatchObject({ body: undefined });
  });
});

describe("an answer without a body", () => {
  test.each([204, 205])("is what a %i gives, whatever its headers say", async (status) => {
    const response = new Response(null, { status, headers: { "content-type": "text/html" } });
    await expect(health(response)).resolves.toMatchObject({ status, body: undefined });
  });

  test("is what HEAD gives, and a body sent anyway is cancelled", async () => {
    const { response, state } = endless("image/svg+xml");
    const result = await answering(response).head("/things/{thingId}").path({ thingId: "a" }).send(ctx);
    expect(result).toMatchObject({ status: 200, body: undefined });
    expect(state.cancelled).toBe(true);
  });
});

describe("a body in another media type", () => {
  test.each(["text/html", "text/event-stream", undefined])("rejects under %s without waiting for its end", async (contentType) => {
    const { response, state } = endless(contentType, ["", "data: 1\n\n"]);
    const error = await failure(health(response));
    expect(error).toMatchObject({ status: 200, reason: "media-type" });
    expect(error.problem).toBeUndefined();
    expect(state.cancelled).toBe(true);
  });

  test("rejects an event stream before it sends anything", async () => {
    const { response, state } = endless("text/event-stream", []);
    const error = await failure(health(response));
    expect(error).toMatchObject({ status: 200, reason: "media-type" });
    expect(state.cancelled).toBe(true);
  });

  test.each(["text/*", "*/*"])("rejects an event stream unread when %s is accepted", async (accepted) => {
    const { response, state } = endless("text/event-stream", []);
    const error = await failure(
      exported(response)
        .accept(accepted as "image/*")
        .send(ctx),
    );
    expect(error).toMatchObject({ status: 200, reason: "media-type" });
    expect(state.cancelled).toBe(true);
  });

  test("rejects for a refusal named by handle too", async () => {
    const error = await failure(
      thing(answer("<html>", "text/html", 404))
        .handle(404)
        .send(ctx),
    );
    expect(error).toMatchObject({ status: 404, reason: "media-type" });
  });

  test("gives the problem when it is one, under accept", async () => {
    const error = await failure(logo(answer('{"code":"x"}', PROBLEM)).send(ctx));
    expect(error).toMatchObject({ reason: "media-type", problem: { code: "x" } });
  });

  test("is an empty problem returned as no body, under accept", async () => {
    await expect(logo(answer("", PROBLEM)).send(ctx)).resolves.toMatchObject({ body: undefined });
  });
});

describe("an accepted answer", () => {
  test.each(["text/csv", "application/xml"] as const)("of %s is a string", async (mediaType) => {
    const result = await exported(answer("a,b", `${mediaType}; charset=utf-8`))
      .accept(mediaType)
      .send(ctx);
    expect(result.body).toBe("a,b");
  });

  const latin = (contentType: string) => new Response(new Uint8Array([0xe9]), { headers: { "content-type": contentType } });

  test.each(["text/csv; charset=iso-8859-1", 'text/csv; header=present ; CHARSET = "ISO-8859-1"'])(
    "is decoded by the charset of %s",
    async (contentType) => {
      await expect(exported(latin(contentType)).accept("text/csv").send(ctx)).resolves.toMatchObject({ body: "é" });
    },
  );

  test("is decoded as UTF-8 when no charset is declared", async () => {
    await expect(exported(answer("é", "text/csv")).accept("text/csv").send(ctx)).resolves.toMatchObject({ body: "é" });
  });

  test("in an unknown charset rejects, and its body is cancelled", async () => {
    const { response, state } = endless("text/csv; charset=nonsense", ["a"]);
    const error = await failure(exported(response).accept("text/csv").send(ctx));
    expect(error).toMatchObject({ status: 200, reason: "media-type" });
    expect(state.cancelled).toBe(true);
  });

  test("of +xml is a string", async () => {
    await expect(logo(answer("<svg/>", "image/svg+xml")).send(ctx)).resolves.toMatchObject({ body: "<svg/>" });
  });

  test.each([
    ["application/pdf", "application/pdf"],
    ["image/*", "image/png"],
  ] as const)("of %s is a Blob", async (accepted, contentType) => {
    const result = await exported(answer("abc", contentType)).accept(accepted).send(ctx);
    expect(result.body).toBeInstanceOf(Blob);
    await expect((result.body as Blob).text()).resolves.toBe("abc");
  });

  test("of */* takes any media type, but not a missing one", async () => {
    const accept = (response: Response) =>
      exported(response)
        .accept("*/*" as "image/*")
        .send(ctx);
    await expect(accept(answer("1", "application/json"))).resolves.toMatchObject({ body: expect.any(Blob) });
    await expect(accept(answer("1"))).rejects.toMatchObject({ reason: "media-type" });
  });

  test("of */* is the parsed value for a JSON refusal", async () => {
    const send = exported(answer('{"refusal":"no"}', PROBLEM, 406))
      .accept("*/*" as "image/*")
      .handle(406)
      .send(ctx);
    await expect(send).resolves.toMatchObject({ body: { refusal: "no" } });
  });

  test("of application/*+xml takes a +xml type as text, and no other", async () => {
    const accept = (response: Response) =>
      exported(response)
        .accept("application/*+xml" as "image/*")
        .send(ctx);
    await expect(accept(answer("<feed/>", "application/atom+xml"))).resolves.toMatchObject({ body: "<feed/>" });
    await expect(accept(answer("abc", "application/pdf"))).rejects.toMatchObject({ reason: "media-type" });
  });

  test("outside the range rejects", async () => {
    const error = await failure(exported(answer("a", "text/html")).accept("image/*").send(ctx));
    expect(error.reason).toBe("media-type");
  });

  test("in JSON instead rejects for a 2xx", async () => {
    const error = await failure(logo(answer("{}", "application/json")).send(ctx));
    expect(error.reason).toBe("media-type");
  });

  test("of a named refusal may be JSON or the accepted type", async () => {
    const send = (response: Response) => exported(response).accept("text/csv").handle(406).send(ctx);
    await expect(send(answer('{"refusal":"no"}', PROBLEM, 406))).resolves.toMatchObject({ body: { refusal: "no" } });
    await expect(send(answer("a,b", "text/csv", 406))).resolves.toMatchObject({ body: "a,b" });
  });
});

describe("a response a filter has cloned", () => {
  test("does not make the call wait for the other branch to be cancelled", async () => {
    const { response } = endless("text/html");
    response.headers.set("etag", '"1"');
    const http = HttpClient.builder()
      .baseUrl("https://api.test")
      .filter(responseCacheFilter({ store: memoryResponseStore(), partition: () => "user" }))
      .fetch(async () => response)
      .build();
    const error = await failure(createOpenApiClient<Api>(http).get("/health").send(ctx));
    expect(error.reason).toBe("media-type");
  });
});
